/**
 * What Brazil's public company registry says about a CNPJ: its legal and trade names, its official main activity
 * (a CNAE code and description, which tells the sector), city, state and registration status.
 *
 * The provider is Minha Receita (https://minhareceita.org), a free, keyless and open-source API over the Receita
 * Federal's open data, which by its own policy logs neither the caller's address nor the CNPJ asked for. BrasilAPI's
 * CNPJ endpoint only forwards to it, so it would be no fallback. Only a CNPJ, validated here first, is ever sent, to
 * the one fixed host below, over HTTPS, with no redirect followed, a timeout, a cap on the answer's size and a generic
 * User-Agent. The answer is parsed strictly into Saldo's own shape: the registry also publishes partners' names,
 * addresses and phone numbers, which are dropped on parsing and never stored or returned. Everything kept is outside
 * text, so it is cleaned (no control or format characters) and bounded.
 *
 * The network is behind an injected `fetch`, so tests never touch it. The cache is the `company_registry` table
 * (core migration 0008), which nothing that shows the ledger reads.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { config } from "./config.js";
import type { SqliteDatabase } from "./database.js";

/** The provider, as the app names it to people and records it as each entry's source. */
export const COMPANY_REGISTRY = { name: "Minha Receita", host: "minhareceita.org", origin: "https://minhareceita.org" } as const;

/** How long a found company is served from the cache before it is fetched again, and an answer that no company has
 * the CNPJ. */
export const FOUND_TTL_MS = 180 * 24 * 60 * 60 * 1000;
export const NOT_FOUND_TTL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 8_000;
/** A large company's answer, its partners included, is some tens of kilobytes. */
const MAX_RESPONSE_BYTES = 1_048_576;
/** Requests in flight at once, and the least time between two starting. */
const MAX_IN_FLIGHT = 2;
const SPACING_MS = 150;
const MAX_SECONDARY = 5;

// --- CNPJ ----------------------------------------------------------------------------------------------------------

const CNPJ_SHAPE = /^[0-9A-Z]{12}[0-9]{2}$/;
const PUNCTUATION = /[\s./-]/g;

/** The two check digits of a CNPJ's first 12 characters. Receita Federal's rule, the same for the numeric CNPJ and
 * the alphanumeric one introduced in 2026: each character is worth its ASCII code minus 48 (so a digit its own value
 * and A to Z 17 to 42), weighted 2 to 9 from the right and starting again; a remainder of 0 or 1 modulo 11 gives 0,
 * any other r gives 11 - r. The second digit is computed the same way over the first 12 and the first check digit. */
export function cnpjCheckDigits(base: string): string {
  const digit = (text: string) => {
    let sum = 0;
    for (let index = 0; index < text.length; index++) sum += (text.charCodeAt(text.length - 1 - index) - 48) * (2 + (index % 8));
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  const first = digit(base);
  return `${first}${digit(`${base}${first}`)}`;
}

/** The CNPJ in `value` as 14 upper-case characters, or null when it is not one: punctuation (dots, slash, hyphen,
 * spaces) is dropped, letters may stand in the first 12 places, the last two are digits and must be the check digits.
 * A CNPJ of one repeated character passes the arithmetic but is never issued, so it is refused too. */
export function normalizeCnpj(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const cnpj = value.replace(PUNCTUATION, "").toUpperCase();
  if (!CNPJ_SHAPE.test(cnpj) || /^(.)\1{13}$/.test(cnpj)) return null;
  return cnpjCheckDigits(cnpj.slice(0, 12)) === cnpj.slice(12) ? cnpj : null;
}

// --- CPF -----------------------------------------------------------------------------------------------------------

/** Whether 11 digits are a CPF by its two check digits: the first nine weighted 10 down to 2, the first ten 11 down to
 * 2; ten times the sum modulo 11 is the digit, 10 counting as 0. */
export function validCpf(digits: string): boolean {
  const digit = (length: number) => {
    let sum = 0;
    for (let index = 0; index < length; index++) sum += Number(digits[index]) * (length + 1 - index);
    return (sum * 10) % 11 % 10;
  };
  return /^\d{11}$/.test(digits) && digit(9) === Number(digits[9]) && digit(10) === Number(digits[10]);
}

// The separators a CPF's digits may be apart by in text: whitespace, dot, slash, any dash, in any mix. A dash is any of
// Unicode's dash punctuation, or a character drawn like one that is not: the minus sign and its superscript, subscript
// and heavy forms, the modifier minus and the hyphen bullet.
const SEPARATOR = String.raw`\s./\p{Pd}\u2212\u207b\u208b\u2796\u02d7\u2043`;
const SEPARATORS = new RegExp(`[${SEPARATOR}]`, "gu");
/** A run of digit groups joined by separators. Groups and separators are disjoint, so it never backtracks far. */
const NUMBER_RUN = new RegExp(String.raw`\d+(?:[${SEPARATOR}]+\d+)*`, "gu");
/** A CNPJ as it is written: 14 characters, letters allowed in the first 12, bare or punctuated, as a whole token. */
const CNPJ_TOKEN = /(?<![\p{L}\p{N}])[0-9A-Za-z]{2}\.?[0-9A-Za-z]{3}\.?[0-9A-Za-z]{3}\/?[0-9A-Za-z]{4}-?\d{2}(?![\p{L}\p{N}])/gu;
/** The label CPF, not inside a word, in any case, its letters alone or apart by any characters that are neither a
 * letter nor a digit (C.P.F., C P F, C-P-F, C/P/F: every separator normalizeCnpj drops, and more), then separators or a
 * colon, if any, and a run of digit groups. */
const LABELLED_RUN = new RegExp(String.raw`(?<!\p{L})c[^\p{L}\p{N}]*p[^\p{L}\p{N}]*f[${SEPARATOR}:]*(\d+(?:[${SEPARATOR}]+\d+)*)`, "dgiu");

/** Where `text` holds the label CPF followed by a CPF with valid check digits (the run's first eleven digits, however
 * grouped), as [start, end) spans from the label to the eleventh digit: the label goes with its CPF, so a removal never
 * leaves it in front of what followed, and whatever follows (an instalment marker glued to the check digits, the next
 * token) is not taken with it. Such a CPF is a person's even when the letters of the label and its digits also read as
 * an alphanumeric CNPJ, as one in a hundred or so CPFs starting 3 or 6 do. In order. */
function labelledCpfSpans(text: string): Array<[number, number]> {
  return Array.from(text.matchAll(LABELLED_RUN)).flatMap((match) => {
    const run = match[1]!, from = match.indices![1]![0];
    let digits = "", end = from;
    for (let index = 0; index < run.length && digits.length < 11; index++) {
      if (run[index]! >= "0" && run[index]! <= "9") { digits += run[index]; end = from + index + 1; }
    }
    return digits.length === 11 && validCpf(digits) ? [[match.index, end] as [number, number]] : [];
  });
}

/** Where `text` holds a CPF, as [start, end) spans in order of their start: the one recognizer for free text, for
 * finding and stripping alike. Every labelled CPF (labelledCpfSpans) is one. A token that is a valid CNPJ (numeric or
 * alphanumeric, bare or punctuated) is set aside first, whatever its digits, unless it shares characters with a
 * labelled CPF. In what is left, every run of digit groups joined by separators is read group by group, and any groups in a row that
 * hold exactly 11 digits are a CPF when they are (a) the conventional grouping, 3-3-3-2, whatever numbers stand beside
 * it and whatever its check digits; (b) one group of 11 digits with nothing but whitespace, or no digit at all, between
 * it and any other number; or (c) any other grouping whose CPF check digits are valid, as a real CPF's always are. So a
 * CPF is found beside a date, an amount or another number, and in any grouping, while a phone number, a date followed by
 * a reference or a boleto line is a CPF only by the rare chance of valid check digits. A longer group stays whole: 12
 * digits or more without a separator, a card number in its usual groupings, an amount with a decimal comma. */
function cpfSpans(text: string): Array<[number, number]> {
  const labelled = labelledCpfSpans(text);
  // Tokens and labelled spans both come in order and neither overlaps its own kind, so one cursor walks the spans.
  let next = 0;
  const masked = text.replace(CNPJ_TOKEN, (token, at: number) => {
    while (next < labelled.length && labelled[next]![1] <= at) next++;
    const labelledCpf = next < labelled.length && labelled[next]![0] < at + token.length;
    return normalizeCnpj(token) && !labelledCpf ? "#".repeat(token.length) : token;
  });
  const spans: Array<[number, number]> = [...labelled];
  for (const run of masked.matchAll(NUMBER_RUN)) {
    const groups = Array.from(run[0].matchAll(/\d+/g), (group) => ({ start: run.index + group.index, end: run.index + group.index + group[0].length, digits: group[0] }));
    const apart = (left: number, right: number) => /\s/.test(masked.slice(groups[left]!.end, groups[right]!.start));
    for (let first = 0; first < groups.length; first++) {
      let digits = "";
      for (let last = first; last < groups.length && digits.length < 11; last++) {
        digits += groups[last]!.digits;
        if (digits.length !== 11) continue;
        const lengths = groups.slice(first, last + 1).map((group) => group.digits.length).join("-");
        const alone = first === last && (first === 0 || apart(first - 1, first)) && (last === groups.length - 1 || apart(last, last + 1));
        if (lengths === "3-3-3-2" || alone || validCpf(digits)) spans.push([groups[first]!.start, groups[last]!.end]);
      }
    }
  }
  return spans.sort((left, right) => left[0] - right[0]);
}

/** Whether `text` holds a CPF, by cpfSpans. */
export const containsCpf = (text: string) => cpfSpans(text).length > 0;

/** The most digits mayHoldCpf reads in one text; a text with more may hold a CPF. */
const MAX_CPF_SCAN_DIGITS = 256;
/** Whether `text` may hold a CPF, read the most cautious way, for what must never leave the computer (Chat's web
 * lookup): its compatibility forms folded (NFKC: full-width digits are digits), every character that is neither a letter
 * nor a digit removed (whitespace, dots, dashes of any kind, slashes, underscores, marks, anything), and then any eleven
 * digits in a row of what is left that have a CPF's valid check digits. Only letters keep digits apart, so a CPF glued to
 * an instalment marker, grouped any way, or with any sign inside counts, and so does one whose digits merely happen to
 * pass the check (about one in a hundred runs of eleven), which costs a lookup, never a disclosure. A digit other than
 * 0-9 that NFKC leaves, or more than MAX_CPF_SCAN_DIGITS digits in all, counts too, so the work stays small. */
export function mayHoldCpf(text: string): boolean {
  const compact = text.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "");
  if (/[^\P{N}0-9]/u.test(compact)) return true;
  let digits = 0;
  for (const run of compact.match(/[0-9]+/g) ?? []) {
    digits += run.length;
    if (digits > MAX_CPF_SCAN_DIGITS) return true;
    for (let start = 0; start + 11 <= run.length; start++) if (validCpf(run.slice(start, start + 11))) return true;
  }
  return false;
}

/** `text`, whitespace collapsed, with every CPF cpfSpans finds replaced by a space; again until none is left, since a
 * removal can join what is left into one. A labelled CPF goes with its label, so no pass, nor cleaning the result again
 * (as clean and every serving of a cached answer do), finds the label before what followed the CPF and reads a valid
 * CNPJ there, whose first eleven digits may pass as a CPF, as labelled. */
function withoutCpf(value: string): string {
  const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
  let text = collapse(value);
  // The spans come in order of their start, and may overlap.
  for (let spans = cpfSpans(text); spans.length; spans = cpfSpans(text)) {
    let kept = "", from = 0;
    for (const [start, end] of spans) {
      if (end <= from) continue;
      kept += `${text.slice(from, Math.max(from, start))} `;
      from = end;
    }
    text = collapse(kept + text.slice(from));
  }
  return text;
}

/** Whether `text` (NFKC) says the label CPF (C.P.F., C P F, C-P-F or C/P/F too, its letters apart by any sign, in any
 * case: LABELLED_RUN) and then a CPF-shaped value, eleven
 * digits or more however grouped, whatever their check digits. One value alone does not count: the label glued to
 * eleven bare digits and nothing else ("CPFnnnnnnnnnnn"), which is also how an alphanumeric CNPJ that starts with those
 * letters is written, so a CNPJ written so stays one. */
function explicitlyLabelledCpf(text: string): boolean {
  const folded = text.normalize("NFKC");
  if (/^\s*cpf\d{11}\s*$/i.test(folded)) return false;
  return Array.from(folded.matchAll(LABELLED_RUN)).some((match) => (match[1]!.match(/\d/g) ?? []).length >= 11);
}

/** Whether a payment-data `documentNumber` is a private person's (a CPF). The type comes first: typed CPF in any case
 * or spacing is a person's whatever the value. An untyped value labelled CPF (C.P.F., C-P-F or C/P/F too, in any case) and
 * followed by a valid CPF is a person's even when normalizeCnpj, which drops the dots and spacing, would read the
 * label's letters and the digits as a CNPJ. So is a value typed CNPJ or untyped that explicitly says the label and then
 * a CPF-shaped value (explicitlyLabelledCpf: "C.P.F. nnn.nnn.nnn-nn" typed CNPJ), so its digits never go to the
 * registry; only the label glued to eleven bare digits, which is also an alphanumeric CNPJ, is left to the rules below. Then a
 * value normalizeCnpj accepts, typed CNPJ or untyped, is a company's, even when 11 of its characters look like a CPF.
 * Otherwise a value of 11 digits once its separators are removed, one that holds what containsCpf calls a CPF, or one
 * that is, NFKC-folded with every character that is neither a letter nor a digit removed, exactly 11 digits with a
 * CPF's valid check digits (apart by middle dots, in full-width digits), is a person's. The one rule for company_lookup, the web lookup's list of known people and the output redaction's person
 * names. */
export function isPersonDocument(document: unknown): boolean {
  if (!document || typeof document !== "object") return false;
  const { type, value } = document as { type?: unknown; value?: unknown };
  const kind = typeof type === "string" ? type.trim().toUpperCase() : "";
  if (kind === "CPF") return true;
  const text = typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
  if (kind === "" && labelledCpfSpans(text).length) return true;
  if ((kind === "" || kind === "CNPJ") && explicitlyLabelledCpf(text)) return true;
  if ((kind === "" || kind === "CNPJ") && normalizeCnpj(text)) return false;
  // Its compatibility forms folded (full-width digits are digits) and every sign removed (a middle dot, an underscore,
  // anything): eleven digits with a CPF's check digits.
  return /^\d{11}$/.test(text.replace(SEPARATORS, "")) || containsCpf(text) || validCpf(text.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, ""));
}

// --- The record ----------------------------------------------------------------------------------------------------

export interface CompanyActivity { code: string; description: string }
/** What Saldo keeps of a registry answer. */
export interface CompanyRecord {
  cnpj: string; legalName: string; tradeName: string | null; mainActivity: CompanyActivity | null; secondaryActivities: CompanyActivity[];
  city: string | null; state: string | null; registrationStatus: string | null;
}

// Control, format (bidirectional marks, zero-width characters), private-use and lone surrogate code points.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu;
/** Registry text as data: normalised, without control or format characters, whitespace collapsed, without a CPF (a sole
 * trader's company, MEI, is registered under the owner's name and CPF, and Saldo never returns one; removed until
 * withoutCpf), at most `max` code points, and checked again once cut, since a cut can leave a longer number CPF-shaped.
 * Then, every valid CNPJ set aside, text that may still hold a CPF read the most cautious way (mayHoldCpf: a CPF apart
 * by middle dots, in full-width digits, any eleven digits in a row with valid check digits once every sign is removed)
 * is dropped whole, the field returned as absent: removal cannot find such a CPF, so nothing of it is kept. Empty
 * becomes null. */
function clean(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = withoutCpf(Array.from(withoutCpf(value.normalize("NFC").replace(UNSAFE, " "))).slice(0, max).join("").trim());
  return text && !mayHoldCpf(text.replace(CNPJ_TOKEN, (token) => normalizeCnpj(token) ? " " : token)) ? text : null;
}
/** A CNAE subclass code as seven digits; the registry sends it as a number, which drops a leading zero. */
function cnaeCode(value: unknown): string | null {
  const text = typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : typeof value === "string" ? value.replace(/[\s./-]/g, "") : "";
  const code = text.padStart(7, "0");
  return /^\d{7}$/.test(code) && code !== "0000000" ? code : null;
}
function activity(code: unknown, description: unknown): CompanyActivity | null {
  const parsedCode = cnaeCode(code), text = clean(description, 200);
  return parsedCode && text ? { code: parsedCode, description: text } : null;
}
/** A record as it may be served, its text cleaned again by today's `clean`: a cache row an earlier build saved cannot
 * return what `clean` now drops. Null when its legal name does not survive. */
function servable(record: CompanyRecord): CompanyRecord | null {
  const legalName = clean(record.legalName, 150);
  return legalName ? {
    ...record, legalName, tradeName: clean(record.tradeName, 150), mainActivity: record.mainActivity && activity(record.mainActivity.code, record.mainActivity.description),
    secondaryActivities: record.secondaryActivities.flatMap((item) => activity(item.code, item.description) ?? []), city: clean(record.city, 80), registrationStatus: clean(record.registrationStatus, 40),
  } : null;
}

// The answer's fields Saldo reads; everything else (partners, address, phones, e-mail) is dropped by the parse.
const text = z.string().max(2_000).nullish();
const code = z.union([z.number(), z.string().max(20)]).nullish();
const answerSchema = z.object({
  cnpj: z.string().max(40),
  razao_social: z.string().max(2_000),
  nome_fantasia: text,
  cnae_fiscal: code,
  cnae_fiscal_descricao: text,
  cnaes_secundarios: z.array(z.object({ codigo: code, descricao: text })).max(2_000).nullish(),
  municipio: text,
  uf: text,
  descricao_situacao_cadastral: text,
});

/** The record in a registry answer for `cnpj`, or null when it is not one. */
function parseAnswer(body: unknown, cnpj: string): CompanyRecord | null {
  const parsed = answerSchema.safeParse(body);
  if (!parsed.success || normalizeCnpj(parsed.data.cnpj) !== cnpj) return null;
  const answer = parsed.data, legalName = clean(answer.razao_social, 150);
  if (!legalName) return null;
  const state = clean(answer.uf, 2);
  return {
    cnpj, legalName, tradeName: clean(answer.nome_fantasia, 150), mainActivity: activity(answer.cnae_fiscal, answer.cnae_fiscal_descricao),
    secondaryActivities: (answer.cnaes_secundarios ?? []).flatMap((item) => activity(item.codigo, item.descricao) ?? []).slice(0, MAX_SECONDARY),
    city: clean(answer.municipio, 80), state: state && /^[A-Z]{2}$/.test(state) ? state : null, registrationStatus: clean(answer.descricao_situacao_cadastral, 40),
  };
}

// --- The client ----------------------------------------------------------------------------------------------------

/** The part of `fetch` the client uses, so a test can pass a fake. */
export type RegistryFetch = (url: string, init: RequestInit) => Promise<Response>;

export type RegistryFailure = "rate_limited" | "unreachable" | "timeout" | "invalid_response" | "refused";
const FAILURES: Record<RegistryFailure, string> = {
  rate_limited: "Not looked up: the company registry asked Saldo to slow down. Try again later.",
  unreachable: "The company registry could not be reached. Check the internet connection, or try again later.",
  timeout: "The company registry did not answer in time. Try again later.",
  invalid_response: "The company registry gave an answer Saldo could not read.",
  refused: "The company registry answered with a redirect, which Saldo does not follow.",
};
export class CompanyRegistryError extends Error {
  constructor(public readonly reason: RegistryFailure) { super(FAILURES[reason]); this.name = "CompanyRegistryError"; }
}

export type RegistryAnswer = { status: "found"; record: CompanyRecord } | { status: "not_found" };

let packageVersion: string | undefined;
function coreVersion(): string {
  try { packageVersion ??= String((JSON.parse(fs.readFileSync(path.join(config.packageDir, "package.json"), "utf8")) as { version?: unknown }).version ?? "0"); } catch { packageVersion = "0"; }
  return packageVersion;
}

async function readCapped(response: Response, max: number): Promise<string | null> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > max) { await response.body?.cancel().catch(() => undefined); return null; }
  if (!response.body) return "";
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

export interface CompanyRegistryClient {
  /** The registry's answer for a CNPJ `normalizeCnpj` accepted, sent in its turn at the client's spacing. Throws
   * CompanyRegistryError when there is none to give, `rate_limited` with nothing sent when `proceed` says no once its
   * turn has come, and the signal's reason when it fires. */
  lookup(cnpj: string, signal?: AbortSignal, options?: { proceed?: () => boolean }): Promise<RegistryAnswer>;
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return; }
  const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
  function stop() { clearTimeout(timer); reject(signal!.reason); }
  signal?.addEventListener("abort", stop, { once: true });
});

/** A client and its one start gate: every request it sends, whichever call or batch it is for, waits for the one before
 * it to have been sent, then until `spacingMs` after the moment that one was sent, by the clock read again after every
 * wait, so a wait that ends late never brings the next start closer, nor one that ends early the next start sooner. The assistant service makes one client per app run. */
export function createCompanyRegistryClient(options: {
  fetch: RegistryFetch; version?: string; timeoutMs?: number; maxBytes?: number; spacingMs?: number;
  /** The clock the spacing is measured on (milliseconds), monotonic by default (performance.now) so a change of the
   * system's time neither removes the spacing nor asks for a long wait; and the wait. Tests pass virtual ones. */
  clock?: () => number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): CompanyRegistryClient {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS, maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const spacing = options.spacingMs ?? SPACING_MS, clock = options.clock ?? (() => performance.now()), pause = options.sleep ?? sleep;
  let gate: Promise<void> = Promise.resolve(), lastStart = Number.NEGATIVE_INFINITY;
  return {
    async lookup(cnpj, signal, turn = {}) {
      // The only place a request is built: the fixed origin and a CNPJ checked here again, nothing else.
      if (normalizeCnpj(cnpj) !== cnpj) throw new TypeError("not a normalised CNPJ");
      signal?.throwIfAborted();
      const url = `${COMPANY_REGISTRY.origin}/${cnpj}`;
      // This request's place in the queue, given up once it is sent or will not be.
      const before = gate;
      let release: () => void = () => undefined;
      gate = new Promise<void>((resolve) => { release = resolve; });
      try {
        await before;
        // A timer can wake a little before the clock says the time is up: after each wait the clock is read again and
        // whatever is left is waited out, so no start comes sooner than the spacing.
        for (let wait = lastStart + spacing - clock(); wait > 0; wait = lastStart + spacing - clock()) await pause(wait, signal);
        signal?.throwIfAborted();
        if (turn.proceed && !turn.proceed()) throw new CompanyRegistryError("rate_limited");
      } catch (error) { release(); throw error; }
      const timer = new AbortController(), timeout = setTimeout(() => timer.abort(), timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
      try {
        let response: Response;
        try {
          // The start is recorded as the request is sent; the next in the queue goes on only after it.
          lastStart = clock();
          release();
          response = await options.fetch(url, { method: "GET", redirect: "manual", credentials: "omit", signal: combined,
            headers: { Accept: "application/json", "User-Agent": `Saldo/${options.version ?? coreVersion()}` } });
        } catch {
          signal?.throwIfAborted();
          throw new CompanyRegistryError(timer.signal.aborted ? "timeout" : "unreachable");
        }
        // A redirect is never followed, wherever it points; nor is an answer that came from anywhere else.
        if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect" || response.redirected
          || (response.url && new URL(response.url).origin !== COMPANY_REGISTRY.origin)) {
          await response.body?.cancel().catch(() => undefined);
          throw new CompanyRegistryError("refused");
        }
        if (response.status === 404) { await response.body?.cancel().catch(() => undefined); return { status: "not_found" }; }
        if (response.status === 429) { await response.body?.cancel().catch(() => undefined); throw new CompanyRegistryError("rate_limited"); }
        if (response.status >= 500) { await response.body?.cancel().catch(() => undefined); throw new CompanyRegistryError("unreachable"); }
        if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); throw new CompanyRegistryError("invalid_response"); }
        let body: string | null;
        try { body = await readCapped(response, maxBytes); } catch {
          signal?.throwIfAborted();
          throw new CompanyRegistryError(timer.signal.aborted ? "timeout" : "unreachable");
        }
        if (body === null) throw new CompanyRegistryError("invalid_response");
        let json: unknown;
        try { json = JSON.parse(body); } catch { throw new CompanyRegistryError("invalid_response"); }
        const record = parseAnswer(json, cnpj);
        if (!record) throw new CompanyRegistryError("invalid_response");
        return { status: "found", record };
      } finally { clearTimeout(timeout); }
    },
  };
}

// --- The cache -----------------------------------------------------------------------------------------------------

export type CompanyCacheEntry =
  | { cnpj: string; status: "found"; record: CompanyRecord; source: string; fetchedAt: string }
  | { cnpj: string; status: "not_found"; source: string; fetchedAt: string };

const activitySchema = z.object({ code: z.string().regex(/^\d{7}$/), description: z.string().min(1).max(200) }).strict();
const recordSchema = z.object({
  cnpj: z.string(), legalName: z.string().min(1).max(150), tradeName: z.string().max(150).nullable(), mainActivity: activitySchema.nullable(),
  secondaryActivities: z.array(activitySchema).max(MAX_SECONDARY), city: z.string().max(80).nullable(), state: z.string().regex(/^[A-Z]{2}$/).nullable(),
  registrationStatus: z.string().max(40).nullable(),
}).strict();

/** The cached entries for these CNPJs, fresh or not. A row that does not read as an entry counts as absent. */
export function readCompanyCache(db: SqliteDatabase, cnpjs: string[]): Map<string, CompanyCacheEntry> {
  const entries = new Map<string, CompanyCacheEntry>();
  const select = db.prepare("SELECT cnpj, status, record_json, source, fetched_at FROM company_registry WHERE cnpj = ?");
  for (const cnpj of new Set(cnpjs)) {
    const row = select.get(cnpj) as { cnpj: string; status: string; record_json: string | null; source: string; fetched_at: string } | undefined;
    if (!row || Number.isNaN(Date.parse(row.fetched_at))) continue;
    if (row.status === "not_found") { entries.set(cnpj, { cnpj, status: "not_found", source: row.source, fetchedAt: row.fetched_at }); continue; }
    let record: unknown;
    try { record = JSON.parse(row.record_json ?? ""); } catch { continue; }
    const parsed = recordSchema.safeParse(record);
    if (parsed.success && parsed.data.cnpj === cnpj) entries.set(cnpj, { cnpj, status: "found", record: parsed.data, source: row.source, fetchedAt: row.fetched_at });
  }
  return entries;
}

/** Saves entries, replacing older ones for the same CNPJ, in one transaction. */
export function writeCompanyCache(db: SqliteDatabase, entries: CompanyCacheEntry[]): void {
  const upsert = db.prepare(`INSERT INTO company_registry (cnpj, status, record_json, source, fetched_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(cnpj) DO UPDATE SET status = excluded.status, record_json = excluded.record_json, source = excluded.source, fetched_at = excluded.fetched_at`);
  db.transaction(() => {
    for (const entry of entries) upsert.run(entry.cnpj, entry.status, entry.status === "found" ? JSON.stringify(entry.record) : null, entry.source, entry.fetchedAt);
  })();
}

const fresh = (entry: CompanyCacheEntry, now: Date) =>
  now.valueOf() - Date.parse(entry.fetchedAt) < (entry.status === "found" ? FOUND_TTL_MS : NOT_FOUND_TTL_MS);

// --- A batch -------------------------------------------------------------------------------------------------------

export type CompanyLookup =
  | { status: "found"; record: CompanyRecord; source: string; fetchedAt: string; stale: boolean }
  | { status: "not_found"; source: string; fetchedAt: string }
  | { status: "error"; reason: RegistryFailure; message: string };

/** Looks up CNPJs that `normalizeCnpj` accepted, each once: a fresh cache entry is served (its text cleaned again, as
 * every cached record is when served), anything else is
 * fetched through the client, whose gate spaces the starts, at most MAX_IN_FLIGHT at a time. When a refresh fails, an older entry for a company is
 * served marked stale. The first answer that asks Saldo to slow down (HTTP 429) ends the batch: what was not started
 * gets a rate-limited error. Returns every CNPJ's outcome and the entries to save, which the caller writes (or, in
 * read-only mode, does not). Throws the signal's reason when it fires. */
export async function lookupCompanies(input: {
  cnpjs: string[]; cached: Map<string, CompanyCacheEntry>; client: CompanyRegistryClient; now?: () => Date; signal?: AbortSignal;
}): Promise<{ results: Map<string, CompanyLookup>; save: CompanyCacheEntry[] }> {
  const now = input.now ?? (() => new Date());
  const results = new Map<string, CompanyLookup>(), save: CompanyCacheEntry[] = [], queue: string[] = [];
  // Every cached record cleaned by today's rule before anything is served from it, fresh or stale; one that does not
  // survive counts as absent.
  const cached = new Map([...input.cached].flatMap(([cnpj, entry]): Array<[string, CompanyCacheEntry]> => {
    if (entry.status !== "found") return [[cnpj, entry]];
    const record = servable(entry.record);
    return record ? [[cnpj, { ...entry, record }]] : [];
  }));
  const served = (entry: CompanyCacheEntry, stale: boolean): CompanyLookup => entry.status === "found"
    ? { status: "found", record: entry.record, source: entry.source, fetchedAt: entry.fetchedAt, stale }
    : { status: "not_found", source: entry.source, fetchedAt: entry.fetchedAt };
  for (const cnpj of new Set(input.cnpjs)) {
    const entry = cached.get(cnpj);
    if (entry && fresh(entry, now())) results.set(cnpj, served(entry, false)); else queue.push(cnpj);
  }
  let limited = false;
  const one = async (cnpj: string) => {
    if (limited) { results.set(cnpj, { status: "error", reason: "rate_limited", message: FAILURES.rate_limited }); return; }
    try {
      // Checked again when its turn at the gate comes: a batch told to slow down sends nothing more.
      const answer = await input.client.lookup(cnpj, input.signal, { proceed: () => !limited });
      const fetchedAt = now().toISOString(), source = COMPANY_REGISTRY.host;
      const entry: CompanyCacheEntry = answer.status === "found" ? { cnpj, status: "found", record: answer.record, source, fetchedAt } : { cnpj, status: "not_found", source, fetchedAt };
      save.push(entry);
      results.set(cnpj, served(entry, false));
    } catch (error) {
      if (!(error instanceof CompanyRegistryError)) throw error;
      if (error.reason === "rate_limited") limited = true;
      const old = cached.get(cnpj);
      results.set(cnpj, old?.status === "found" ? served(old, true) : { status: "error", reason: error.reason, message: error.message });
    }
  };
  const workers = Array.from({ length: Math.min(MAX_IN_FLIGHT, queue.length) }, async () => {
    for (let cnpj = queue.shift(); cnpj !== undefined; cnpj = queue.shift()) {
      input.signal?.throwIfAborted();
      await one(cnpj);
    }
  });
  await Promise.all(workers);
  return { results, save };
}
