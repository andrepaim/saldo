/**
 * The one redactor (L4, D9). Every path that masks personal data before it
 * leaves Saldo calls `createRedactor`: the hosted Jev payload, the engine's
 * classification features and evidence summaries, the Jev narrow scope's
 * person-name masking, and the agent-facing output mode (`--redact`, MCP).
 *
 * The policy is the Jev redactor's. Older call sites masked less, and stored
 * hashes depend on their exact bytes, so their behaviour is kept reachable
 * through explicit options instead of being unified:
 *
 * - `identifiers` picks the rule set: "outbound" (the Jev set), "features"
 *   (formatted CPF/CNPJ, 11+ digit runs, links, e-mails; lower-case
 *   placeholders) or "evidence" (links, e-mails, digit runs with separators;
 *   lower-case placeholders).
 * - `text` picks how text is matched and returned: "fold" (lower-case,
 *   accent-free wire text, as Jev sends it), "raw" (matched and returned as
 *   given) or "preserve" (matched on a folded copy, unmasked text keeps its
 *   original case and accents).
 *
 * This module has no database access; `ledger-redaction.ts` supplies the
 * ledger's names.
 */

export type IdentifierPolicy = "outbound" | "features" | "evidence";
/** A known other party. `person` (a CPF holder) has every word masked;
 * `organisation` (a CNPJ holder) only its full name, unless it is a sole
 * trader's registered name (a tax number, then a person's name). */
export type CounterpartyName = string | { name: string; kind: "person" | "organisation" };
export type TextMode = "fold" | "raw" | "preserve";

export interface RedactorOptions {
  identifiers: IdentifierPolicy;
  text: TextMode;
  /** Owner names; each word of three or more letters, other than a name
   * particle, becomes [ACCOUNT_OWNER]. */
  ownerNames?: readonly string[];
  /** Throw when `ownerNames` yields no word to mask (fail closed). */
  requireOwnerNames?: boolean;
  /** A credential masked as [CREDENTIAL] before anything else. */
  secret?: string;
  /** Other parties' names ("preserve" only): each full name becomes
   * [COUNTERPARTY], and so does each word of a person's name. A plain string
   * is a name of unknown kind, judged by the person-name heuristic. */
  counterpartyNames?: readonly CounterpartyName[];
  /** Mask person-name-like runs as [PERSON] ("preserve" only). */
  personNames?: boolean;
  /** Replace control characters with a space ("raw" only). */
  controlCharacters?: boolean;
  /** Truncate the result ("raw" only). */
  maxLength?: number;
  /** Also mask digit runs of five or more that touch letters, such as a
   * reference glued to a word (the outbound rules need a word boundary). */
  digitRunsInWords?: boolean;
}

export interface Redactor {
  text(value: string): string;
  /** Redact every string, and every object key, in a JSON-like value. */
  clean(value: unknown): unknown;
  /** Throw when a value still carries an owner name, the secret, or an
   * identifier-like pattern (the outbound fail-closed check). */
  check(value: unknown): void;
}

type Rule = readonly [RegExp, string];

const OUTBOUND_RULES: readonly Rule[] = [
  [/https?:\/\/\S+/gi, "[LINK]"], [/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[EMAIL]"],
  [/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "[IDENTIFIER]"], [/\b[0-9a-f]{24,}\b/gi, "[IDENTIFIER]"],
  [/(?<!\d)\d{2}[. ]?\d{3}[. ]?\d{3}[/ ]?\d{4}[- ]?\d{2}(?!\d)/g, "[TAX_ID]"],
  [/(?<!\d)\d{3}[. ]?\d{3}[. ]?\d{3}[- ]?\d{2}(?!\d)/g, "[TAX_ID]"],
  [/(?<!\w)(?:\+?55[ .-]?)?\(?\d{2}\)?[ .-]?\d{4,5}[ .-]?\d{4}(?!\w)/g, "[PHONE]"],
  [/\b(?:\d[ -]?){13,19}\b/g, "[CARD_NUMBER]"], [/\b(?:sk|pk|api|key)[_-][a-z0-9_-]{12,}\b/gi, "[CREDENTIAL]"],
  [/\b\d{5,}\b/g, "[IDENTIFIER]"],
  [/\b(?:agencia|ag|conta|account|cartao|card)\s*[:#-]?\s*[\d.*x -]{3,}\d\b/gi, "[ACCOUNT_NUMBER]"],
  [/\b(?:final|ending|visa|mastercard|amex)\s*[:#*-]?\s*\d{4}\b/gi, "[CARD_ENDING]"],
];
const FEATURE_RULES: readonly Rule[] = [
  [/https?:\/\/\S+/gi, "[link]"], [/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[email]"],
  [/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, "[identifier]"], [/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, "[identifier]"],
  [/\b\d{11,}\b/g, "[identifier]"],
];
const EVIDENCE_RULES: readonly Rule[] = [
  [/https?:\/\/\S+/gi, "[link]"], [/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[email]"],
  [/\b\d[\d./-]{8,}\d\b/g, "[identifier]"],
];
const RULES: Record<IdentifierPolicy, readonly Rule[]> = { outbound: OUTBOUND_RULES, features: FEATURE_RULES, evidence: EVIDENCE_RULES };
/** What the outbound check refuses outright. */
const OUTBOUND_RESIDUE = /\d{5,}|[\w.+-]+@[\w.-]+\.[a-z]{2,}|https?:\/\/|[0-9a-f]{24,}/i;

export const OWNER_PLACEHOLDER = "[ACCOUNT_OWNER]";
export const COUNTERPARTY_PLACEHOLDER = "[COUNTERPARTY]";
export const PERSON_PLACEHOLDER = "[person]";
const DISPLAY_PERSON_PLACEHOLDER = "[PERSON]";

/** The Jev fold: compatibility decomposition, combining acute/grave/tilde and
 * friends removed, lower case. */
export const foldOutbound = (value: string) => value.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
/** The person-name fold: every combining mark removed, lower case. */
export const foldPerson = (value: string) => value.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();

const PARTICLES = new Set(["de", "da", "do", "dos", "das", "e"]);

/** The distinct owner-name words that get masked: three or more letters, not a particle. */
export function ownerNameTokens(ownerNames: readonly string[]): string[] {
  return [...new Set(ownerNames.flatMap((name) => foldOutbound(name).match(/[a-z]+/g) ?? []).filter((word) => word.length >= 3 && !PARTICLES.has(word)))];
}

function ownerNamePattern(tokens: string[]) {
  return new RegExp(`(?<![a-z])(?:${tokens.sort((a, b) => b.length - a.length).join("|")})(?![a-z])`, "g");
}

export function createRedactor(options: RedactorOptions): Redactor {
  if (options.text === "raw" && options.ownerNames?.length) throw new Error("Owner-name masking needs folded matching; use text \"fold\" or \"preserve\".");
  if (options.text !== "preserve" && (options.counterpartyNames?.length || options.personNames)) throw new Error("Counterparty and person-name masking need text \"preserve\".");
  const tokens = ownerNameTokens(options.ownerNames ?? []);
  if (options.requireOwnerNames && !tokens.length) throw new Error("Owner-name redaction inputs unavailable.");
  const names = tokens.length ? ownerNamePattern(tokens) : null;
  const rules = RULES[options.identifiers];
  const secret = options.secret || undefined;

  let text: (value: string) => string;
  if (options.text === "fold") {
    text = (value) => {
      let result = value.normalize("NFKC");
      if (secret) result = result.split(secret).join("[CREDENTIAL]");
      result = foldOutbound(result);
      if (names) result = result.replace(names, OWNER_PLACEHOLDER);
      for (const [pattern, replacement] of rules) result = result.replace(pattern, replacement);
      return result;
    };
  } else if (options.text === "raw") {
    text = (value) => {
      let result = secret ? value.split(secret).join("[CREDENTIAL]") : value;
      for (const [pattern, replacement] of rules) result = result.replace(pattern, replacement);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: this pattern exists to replace control characters
      if (options.controlCharacters) result = result.replace(/[\u0000-\u001f\u007f]/g, " ");
      return options.maxLength === undefined ? result : result.slice(0, options.maxLength);
    };
  } else {
    const counterparties = counterpartyMatcher(options.counterpartyNames ?? [], new Set(tokens));
    text = (value) => {
      let units = segment(secret ? value.split(secret).join("[CREDENTIAL]") : value);
      for (const [pattern, replacement] of rules) units = replaceMatches(units, pattern, replacement);
      if (options.digitRunsInWords) units = replaceMatches(units, /(?<!\d)\d{5,}(?!\d)/g, "[IDENTIFIER]");
      if (names) units = replaceMatches(units, names, OWNER_PLACEHOLDER);
      // Companies first, then people; a person's placeholder carries an internal
      // marker in the fold so only names (not brands) extend to neighbouring words.
      if (counterparties.organisations) units = replaceSpans(units, counterparties.organisations(folded(units)), COUNTERPARTY_PLACEHOLDER);
      if (counterparties.people) units = replaceSpans(units, counterparties.people(folded(units)), COUNTERPARTY_PLACEHOLDER, PERSON_COUNTERPARTY_MARK);
      if (options.personNames) units = replaceSpans(units, personSpans(folded(units)), DISPLAY_PERSON_PLACEHOLDER);
      if (options.personNames) units = replaceSpans(units, nameNeighbourSpans(folded(units)), DISPLAY_PERSON_PLACEHOLDER);
      return units.map((unit) => unit.original).join("");
    };
  }

  const clean = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [text(key), clean(item)]));
    return value;
  };
  const check = (value: unknown): void => {
    if (typeof value === "string") {
      if (names) names.lastIndex = 0;
      if ((secret && value.includes(secret)) || (names && names.test(foldOutbound(value))) || OUTBOUND_RESIDUE.test(value)) throw new Error("Outbound privacy validation failed.");
    } else if (Array.isArray(value)) value.forEach(check);
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) { check(key); check(item); }
  };
  return { text, clean, check };
}

// "preserve" text is a list of grapheme clusters, each with its fold. Rules run
// on the joined fold; a match replaces every cluster it touches with one
// placeholder, so unmatched text keeps its exact original bytes.
type Unit = { original: string; folded: string };
const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
function segment(value: string): Unit[] {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the range is all of ASCII, control characters included
  if (/^[\x00-\x7f]*$/.test(value)) return Array.from(value, (original) => ({ original, folded: original.toLowerCase() }));
  return Array.from(graphemes.segment(value), ({ segment: original }) => ({ original, folded: foldPerson(original) }));
}
const folded = (units: Unit[]) => units.map((unit) => unit.folded).join("");

const PERSON_COUNTERPARTY_MARK = "[COUNTERPARTY*]";

function replaceMatches(units: Unit[], pattern: RegExp, placeholder: string): Unit[] {
  const spans: Array<[number, number]> = [];
  for (const match of folded(units).matchAll(pattern)) if (match[0].length) spans.push([match.index!, match.index! + match[0].length]);
  return replaceSpans(units, spans, placeholder);
}

function replaceSpans(units: Unit[], spans: Array<[number, number]>, placeholder: string, mark = placeholder): Unit[] {
  if (!spans.length) return units;
  const merged = mergeSpans(spans), result: Unit[] = [];
  let position = 0, index = 0, emitted = -1;
  for (const unit of units) {
    const start = position, end = position + unit.folded.length;
    position = end;
    while (index < merged.length && merged[index][1] <= start && !(start === end && start < merged[index][1])) index++;
    const span = merged[index];
    const inside = span && (start === end ? start > span[0] && start < span[1] : start < span[1] && end > span[0]);
    if (!inside) { result.push(unit); continue; }
    if (emitted !== index) { result.push({ original: placeholder, folded: mark }); emitted = index; }
  }
  return result;
}

function mergeSpans(spans: Array<[number, number]>): Array<[number, number]> {
  const sorted = spans.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]), merged: Array<[number, number]> = [];
  for (const span of sorted) {
    const previous = merged.at(-1);
    if (previous && span[0] <= previous[1]) previous[1] = Math.max(previous[1], span[1]); else merged.push([...span]);
  }
  return merged;
}

type Node = { next: Map<string, Node>; end: boolean };

/** Longest-match spans of the word sequences in a trie. */
function trieMatcher(root: Node) {
  return (text: string): Array<[number, number]> => {
    const words = [...text.matchAll(/[a-z]+/g)].map((match) => ({ word: match[0], start: match.index!, end: match.index! + match[0].length }));
    const spans: Array<[number, number]> = [];
    for (let index = 0; index < words.length; index++) {
      let node: Node | undefined = root, last = -1;
      for (let cursor = index; cursor < words.length && node; cursor++) {
        node = node.next.get(words[cursor].word);
        if (node?.end) last = cursor;
      }
      if (last !== -1) { spans.push([words[index].start, words[last].end]); index = last; }
    }
    return spans;
  };
}

/** Matchers for known other-party names in folded text. `people`: every
 * person's full name and each of its words. `organisations`: every other
 * full name of two or more words. A one-word name that is not a given name (a
 * bank or a brand receiving a PIX) is not searched for in free text: it would
 * mask account and merchant names everywhere. Counterparty fields still mask
 * it whole. */
function counterpartyMatcher(values: readonly CounterpartyName[], ownerTokens: Set<string>) {
  const roots = { people: { next: new Map(), end: false } as Node, organisations: { next: new Map(), end: false } as Node };
  const counts = { people: 0, organisations: 0 };
  const add = (into: keyof typeof roots, words: string[]) => {
    let node = roots[into];
    for (const word of words) { let child = node.next.get(word); if (!child) node.next.set(word, child = { next: new Map(), end: false }); node = child; }
    node.end = true;
    counts[into]++;
  };
  for (const entry of values) {
    const value = typeof entry === "string" ? entry : entry.name, kind = typeof entry === "string" ? "unknown" : entry.kind;
    const words = foldPerson(value).match(/[a-z]+/g) ?? [];
    if (words.join("").length < 3 || words.every((word) => ownerTokens.has(word) || PARTICLES.has(word))) continue;
    // Letters only, so a sole trader's name after a tax number still counts as a person's.
    // A company's name counts only when it starts with its tax number or a given name, as sole traders' do.
    const person = kind === "person" || (looksLikePersonName(words.join(" ")) && (kind === "unknown" || /^\s*\d/.test(value) || GIVEN_NAMES.has(words[0]!)));
    if (person) {
      add("people", words);
      for (const word of words) if (word.length >= 3 && !PARTICLES.has(word) && !NOT_PERSON_WORDS.has(word) && !ownerTokens.has(word)) add("people", [word]);
    } else if (words.length > 1 || GIVEN_NAMES.has(words[0]!)) add("organisations", words);
  }
  return { people: counts.people ? trieMatcher(roots.people) : null, organisations: counts.organisations ? trieMatcher(roots.organisations) : null };
}

// Person-name heuristic, used by the Jev narrow scope and the output mode.
//
// The detection is a heuristic over free text, not a name database. It has
// false negatives (a name that is not after a transfer marker and does not
// start with a listed given name) and false positives (a business named after
// a person). It reduces exposure; it does not guarantee its absence.

// Words that mark a business, a bank, a payment rail or a bank-statement verb. A run containing one is not a person.
const NOT_PERSON_WORDS = new Set([
  "ltda", "sa", "me", "mei", "eireli", "epp", "cia", "comercio", "comercial", "servicos", "servico", "banco", "bank", "mercado", "supermercado",
  "loja", "lojas", "restaurante", "farmacia", "drogaria", "posto", "padaria", "igreja", "associacao", "clube", "hotel", "pousada", "shopping",
  "pagamento", "pagamentos", "compra", "compras", "debito", "credito", "fatura", "tarifa", "saldo", "cartao", "conta", "boleto", "deposito",
  "saque", "salario", "rendimento", "investimento", "seguro", "seguros", "escola", "colegio", "clinica", "hospital", "mensalidade", "aluguel",
  "condominio", "imposto", "taxa", "pix", "ted", "doc", "transferencia", "enviada", "enviado", "recebida", "recebido", "pelo", "para", "from", "to",
  "payment", "transfer", "store", "market", "shop", "services", "group", "grupo", "digital", "tecnologia", "pagamentos", "instituicao",
]);

// Common Brazilian given names. Public, non-identifying vocabulary; a hit only starts a candidate run.
const GIVEN_NAMES = new Set([
  "maria", "jose", "joao", "ana", "antonio", "francisco", "carlos", "paulo", "pedro", "lucas", "luiz", "luis", "marcos", "luiza", "gabriel", "rafael",
  "daniel", "marcelo", "bruno", "eduardo", "felipe", "rodrigo", "manoel", "manuel", "sergio", "fernando", "fabio", "roberto", "ricardo", "andre",
  "alexandre", "jorge", "claudio", "renato", "thiago", "tiago", "diego", "vinicius", "gustavo", "leonardo", "mateus", "matheus", "guilherme",
  "juliana", "fernanda", "patricia", "aline", "camila", "amanda", "bruna", "jessica", "leticia", "luciana", "adriana", "sandra", "marcia", "claudia",
  "carla", "cristina", "beatriz", "helena", "isabela", "isabel", "larissa", "mariana", "natalia", "paula", "raquel", "renata", "sonia", "tereza",
  "teresa", "vanessa", "vera", "rosa", "regina", "elaine", "debora", "denise", "simone", "silvia", "sueli", "valeria", "viviane", "joana", "lucia",
]);

/** Markers after which a transfer statement names the other party. */
const MARKER = /\b(?:pix(?:\s+(?:enviado|recebido))?|transferencia(?:\s+(?:enviada|recebida))?(?:\s+pelo\s+pix)?|ted|doc|pagamento\s+pix|transf)\b/;

type Token = { text: string; start: number; end: number };
const tokenize = (text: string): Token[] => [...text.matchAll(/[a-z]+|[^a-z\s]+|\s+/g)].map((m) => ({ text: m[0], start: m.index!, end: m.index! + m[0].length }));
const isWord = (token: Token | undefined) => Boolean(token && /^[a-z]+$/.test(token.text));
const isNameWord = (token: Token | undefined) => isWord(token) && token!.text.length >= 2 && !NOT_PERSON_WORDS.has(token!.text);

/** Spans of consecutive name-like words from `from`, ignoring whitespace; particles may join words but not start or end a run. */
function nameRun(tokens: Token[], from: number): { first: number; last: number; words: number } | null {
  let index = from, first = -1, last = -1, words = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (/^\s+$/.test(token.text)) { index++; continue; }
    if (!isWord(token) || NOT_PERSON_WORDS.has(token.text)) break;
    if (token.text.length < 2) break;
    if (first === -1 && PARTICLES.has(token.text)) break;
    if (first === -1) first = index;
    last = index;
    if (!PARTICLES.has(token.text)) words++;
    index++;
    if (words >= 6) break;
  }
  while (last > first && PARTICLES.has(tokens[last].text)) last--;
  return first === -1 ? null : { first, last, words };
}

/** Character spans in folded text that look like a person's name. */
function personSpans(text: string): Array<[number, number]> {
  const tokens = tokenize(text), spans: Array<[number, number]> = [];
  const add = (run: { first: number; last: number }) => spans.push([tokens[run.first].start, tokens[run.last].end]);
  // (a) after a transfer marker: the run of name-like words that follows names the other party.
  for (const marker of text.matchAll(new RegExp(MARKER, "g"))) {
    const end = marker.index! + marker[0].length;
    let from = tokens.findIndex((token) => token.start >= end);
    // Statements separate the marker from the name with punctuation such as " - " or ": ".
    while (from !== -1 && from < tokens.length && /^[\s\-:.,|/*•]+$/.test(tokens[from].text)) from++;
    if (from === -1 || from >= tokens.length) continue;
    const run = nameRun(tokens, from);
    if (run && run.words >= 2) add(run);
  }
  // (b) anywhere: a given name followed by at least one more name-like word.
  for (let index = 0; index < tokens.length; index++) {
    if (!isNameWord(tokens[index]) || !GIVEN_NAMES.has(tokens[index].text)) continue;
    const run = nameRun(tokens, index);
    if (run && run.first === index && run.words >= 2) { add(run); index = run.last; }
  }
  return spans;
}

// Words that sit next to a name without being one.
const FUNCTION_WORDS = new Set(["with", "and", "for", "the", "paid", "pay", "via", "ref", "com", "por", "pela", "pelo", "sem", "ao", "em", "no", "na", "pgto", "pagto", "transf", "of", "by",
  "cpf", "cnpj", "chave", "key", "tel", "fone", "celular", "email", "agencia", "parcela", "ltda"]);
// Placeholders of a person's name, as they appear in the fold.
const NAME_PLACEHOLDER = /\[(?:ACCOUNT_OWNER|COUNTERPARTY\*|PERSON)\]/;

/** Words joined to a masked name: up to two before it and one after it, such
 * as a relative's first name before the owner's masked surname. */
function nameNeighbourSpans(text: string): Array<[number, number]> {
  const tokens = tokenize(text), spans: Array<[number, number]> = [];
  const eligible = (token: Token) => isWord(token) && token.text.length >= 3 && !PARTICLES.has(token.text) && !NOT_PERSON_WORDS.has(token.text) && !FUNCTION_WORDS.has(token.text);
  const walk = (from: number, step: number, limit: number) => {
    for (let index = from + step, taken = 0; index >= 0 && index < tokens.length && taken < limit; index += step) {
      if (/^\s+$/.test(tokens[index].text)) continue;
      if (!eligible(tokens[index])) return;
      spans.push([tokens[index].start, tokens[index].end]);
      taken++;
    }
  };
  tokens.forEach((token, index) => {
    if (!NAME_PLACEHOLDER.test(token.text)) return;
    walk(index, -1, 2);
    walk(index, 1, 1);
  });
  return spans;
}

/** True when free text contains a person-name-like run. */
export function containsPersonName(text: string): boolean {
  return personSpans(foldPerson(text)).length > 0;
}

/** True when a counterparty-like field holds a person-name-like value (no business word, two or more words, or a given name first). */
export function looksLikePersonName(value: string): boolean {
  const text = foldPerson(value).trim();
  const words = tokenize(text).filter(isWord);
  if (!words.length || words.some((token) => NOT_PERSON_WORDS.has(token.text))) return false;
  const content = words.filter((token) => !PARTICLES.has(token.text));
  return /^[a-z\s]+$/.test(text) && ((content.length >= 2 && content.length <= 6) || GIVEN_NAMES.has(content[0]?.text ?? ""));
}

/** Replace person-name-like runs with `[person]` (the Jev narrow scope's
 * masking). Text without a match is returned unchanged; when folding changes
 * the length, the folded text is returned with the mask, as it always was. */
export function maskPersonNames(text: string): string {
  const fold = foldPerson(text);
  const spans = personSpans(fold);
  if (!spans.length) return text;
  const source = fold.length !== text.length ? fold : text;
  let result = "", cursor = 0;
  for (const [start, end] of mergeSpans(spans)) { result += source.slice(cursor, start) + PERSON_PLACEHOLDER; cursor = end; }
  return result + source.slice(cursor);
}
