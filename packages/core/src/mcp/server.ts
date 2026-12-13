/**
 * `saldo mcp`: the capability registry served as MCP tools over stdio, with
 * the v2 TypeScript SDK (`@modelcontextprotocol/server`).
 *
 * - Read tools are annotated read-only; write tools (batch draft, apply, undo,
 *   discard) destructive, so the client asks before running them.
 * - Output is redacted by default (D9). Only the server's start-up
 *   configuration (`saldo mcp --unredacted`) turns that off; no tool argument
 *   can.
 * - In read-only mode (`saldo --read-only mcp` or SALDO_READ_ONLY, set by the
 *   owner at start-up) the write tools are not registered at all, so
 *   `tools/list` shows only read tools; no tool argument can change that.
 * - Results never carry raw provider payloads or file-system paths, and
 *   errors return Saldo's structured codes, never a stack trace.
 */
import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { openDatabase, openLedgerForReading, type SqliteDatabase } from "../database.js";
import { SaldoError } from "../errors.js";
import { createOutputRedactor, readRedactionNamesAt } from "../ledger-redaction.js";
import type { MigrationSet } from "../migrations.js";
import type { Capability, CapabilityContext } from "./registry.js";

export interface SaldoMcpOptions {
  databasePath: string;
  capabilities: Capability[];
  migrations: MigrationSet[];
  redact: boolean;
  /** What turned read-only mode on, or null/absent when it is off: then no write tool is registered. */
  readOnly?: string | null;
  name?: string;
  version?: string;
}

/** The one place a read tool opens the database: read-only, like the CLI's
 * read commands. It never creates or migrates the file, and a schema that is
 * behind is refused with a pointer to `saldo migrate`. */
export function openForReadTool(databasePath: string, migrations: MigrationSet[]): SqliteDatabase {
  return openLedgerForReading(databasePath, { migrations });
}

/** The one place a write tool opens the database. */
export function openForWriteTool(databasePath: string, migrations: MigrationSet[]): SqliteDatabase {
  return openDatabase(databasePath, { migrations });
}

const RAW_KEY = /^(?:raw_?json|payment_?data_?json|rawPayload)$/i;
// What a file or folder name may hold, as text quotes it: anything but whitespace, a separator and the characters
// Windows forbids in names (so commas, parentheses, dots, hyphens and accented letters all count).
const NAME_CHAR = String.raw`[^\s\\/:*?"<>|]`;
// The last name, as the doc comment below explains. A word never ends in sentence punctuation.
const WORD = String.raw`${NAME_CHAR}+`, NEXT = " (?!~)";
const WORD_END = String.raw`${NAME_CHAR}*[^\s\\/:*?"<>|.,;!)\]}'’”]`;
const ENDS = String.raw`(?=[.,;!)\]}'’”]*(?![^\s\\/:*?"<>|]))`;
const EXTENSION = String.raw`\.(?=[A-Za-z0-9]{0,4}[A-Za-z])[A-Za-z0-9]{1,5}`;
const LAST = new RegExp(String.raw`(?:${WORD}(?:${NEXT}${WORD}){0,2}${NEXT}${NAME_CHAR}*${EXTENSION}${ENDS}|${NAME_CHAR}*${EXTENSION}${ENDS}|${WORD}(?:${NEXT}(?=\p{Lu})${WORD}){0,2}${NEXT}(?=\p{Lu})${WORD_END}|${WORD_END})?`, "uy");
// Where a path may start; the code below finds where it ends. Each start is a prefix that a name follows.
const START = new RegExp([
  // file:// URLs, which percent-encode their spaces: the whole URL.
  String.raw`(?<file>(?<![\w])file://(?:\S*[^\s.,;:!?)\]}'’”])?)`,
  // Extended-length and device paths (\\?\C:\..., \\?\UNC\..., \\.\C:\..., \\.\pipe\...), UNC shares (\\server\share,
  // //server/share, never the // of a URL) and drive letters with either slash.
  String.raw`(?<windows>(?:(?<![\w\\/:])[\\/]{2}(?:[?.][\\/](?:[A-Za-z]:[\\/]+)?)?|(?<![A-Za-z0-9_])[A-Za-z]:[\\/]+)(?=${NAME_CHAR}))`,
  // POSIX absolute or home-relative, not glued to a word (so "PIX/TED" and "12/11/2026" stay).
  String.raw`(?<posix>(?<![\w.~:/\\])~?/(?=${NAME_CHAR}))`,
].join("|"), "gu");
const WINDOWS_TOKEN = /[^\s:*?"<>|]*/y, POSIX_TOKEN = /[^\s\\:*?"<>|]*/y;
const SPACED_WORD = / +(\S+)/y;
const NAME_WORD = new RegExp(String.raw`^${NAME_CHAR}+$`, "u");
// A word that starts another path: it is masked on its own, never as more of the one before.
const NEW_PATH = /^(?:[\\/]|~\/|[A-Za-z]:[\\/]|file:)/;
// A sentence ends at "!" or ";", and at "." after a file name with an extension ("bill.pdf."): not at an initial or an
// abbreviation ("Maria J. Silva", "Dr. Maria"), which a folder name may hold.
const SENTENCE_END = new RegExp(String.raw`(?:[!;]|${EXTENSION}\.)$`);
// Dates, fractions and URLs have slashes but are not paths.
const NOT_A_PATH = /^\d+(?:\/\d+)+[^\w/]*$|^[A-Za-z][\w+.-]*:\/\/|^www\./;
// Words of prose a forward-slash path may skip to reach more of itself: prose often has slashes ("PIX/TED", "and/or").
const MAX_FORWARD_GAP = 3;

/** Where the word that continues a path across spaces starts, or -1 when the path ends at `end` (see sanitizeToolValue). */
function continuation(text: string, tokenStart: number, end: number, backslash: boolean): number {
  if (SENTENCE_END.test(text.slice(tokenStart, end))) return -1;
  for (let at = end, gap = 0; ; gap++) {
    SPACED_WORD.lastIndex = at;
    const found = SPACED_WORD.exec(text);
    if (!found) return -1;
    const word = found[1] as string, start = at + found[0].length - word.length;
    if (NEW_PATH.test(word)) return -1;
    const separator = word.indexOf(backslash ? "\\" : "/");
    if (separator > 0) {
      const name = word.slice(0, separator);
      return NAME_WORD.test(name) && (backslash || !NOT_A_PATH.test(word)) ? start : -1;
    }
    if (!NAME_WORD.test(word) || SENTENCE_END.test(word) || (!backslash && gap >= MAX_FORWARD_GAP)) return -1;
    at = start + word.length;
  }
}

/** The end of the path whose prefix `match` is, or -1 when it is not one. */
function pathEnd(text: string, match: RegExpExecArray): number {
  if (match.groups?.file !== undefined) return match.index + match[0].length;
  const posix = match.groups?.posix !== undefined, token = posix ? POSIX_TOKEN : WINDOWS_TOKEN;
  // A path's own separator decides whether it goes on across a space: the first one after its drive or share prefix.
  const backslash = !posix && match[0][match[0].search(/[\\/]/)] === "\\";
  const consume = (from: number) => { token.lastIndex = from; token.exec(text); return token.lastIndex; };
  let tokenStart = match.index + match[0].length, end = consume(tokenStart);
  for (let next = continuation(text, tokenStart, end, backslash); next >= 0; next = continuation(text, tokenStart, end, backslash)) { tokenStart = next; end = consume(next); }
  // A POSIX path names at least one folder ("/tmp/x"), so "and /or" stays.
  if (posix && !text.slice(match.index + match[0].length, end).includes("/")) return -1;
  const word = text.slice(tokenStart, end), segment = tokenStart + 1 + Math.max(word.lastIndexOf("/"), posix ? -1 : word.lastIndexOf("\\"));
  LAST.lastIndex = segment;
  LAST.exec(text);
  return LAST.lastIndex;
}

function maskPaths(text: string): string {
  let masked = "", copied = 0;
  START.lastIndex = 0;
  for (let match = START.exec(text); match; match = START.exec(text)) {
    const end = pathEnd(text, match);
    if (end < 0) { START.lastIndex = match.index + 1; continue; }
    masked += `${text.slice(copied, match.index)}[PATH]`;
    copied = START.lastIndex = end;
  }
  return masked + text.slice(copied);
}

/** Drop raw provider payloads and replace file-system paths, whatever a handler returns.
 *
 * This is a privacy filter over free text, so where the text is ambiguous it hides more rather than show part of a
 * path. A path starts at a drive letter (`C:\`, `C:/`), a UNC share (`\\server\share`, `//server/share`), an
 * extended-length or device prefix (`\\?\`, `\\?\UNC\`, `\\.\`), `file://` (the whole URL), or a POSIX absolute or
 * `~/` path that names at least one folder. Within a word it runs over every name and separator. Whether it goes on
 * across a space is decided by its own separator, the first one after its prefix:
 * - A backslash path goes on over any number of words while a later word, before the end of the line or of the
 *   sentence, holds another backslash ("C:\Users\Maria da Silva e Costa\Documents" is one path). It stops at a word
 *   no Windows name can be part of: one with a forward slash (a date, a URL), a colon or another forbidden character,
 *   or one that starts another path. A sentence ends at "!" or ";", and at "." after a file name with an extension.
 * - A forward-slash path goes on only to a later word that is itself path-like (a name, a slash, more), within three
 *   words of prose, and never to a date or fraction ("12/11/2026", "1/2"), a URL or a word that starts another path.
 * - The last name ends at the first whitespace, except that up to three more words join it when they end in a file
 *   extension ("Annual Report.pdf") or, without one, when they are capitalised ("C:\Users\Jane Doe"). Sentence
 *   punctuation after it stays outside the mask.
 * Known limits, each pinned by a test:
 * - A last name with spaces otherwise keeps its tail visible ("notas fiscais" becomes "[PATH] fiscais"), as does a file
 *   name of more than four words. Masking on to the end of the line instead would swallow what follows a path, such
 *   as an amount or a date the answer needs;
 *   the names that identify someone, the profile and folder names, are masked by the rules above, and redacted output
 *   masks the names the ledger knows again after this.
 * - Text between a backslash path and a later backslash on the same line and in the same sentence is masked with it
 *   ("C:\a\b.txt then Food\Drinks"), as are capitalised words after a last name ("C:\Users\Jane BRL 230" keeps only
 *   "230") and up to three words of prose before a later slash word ("/tmp/x and PIX/TED"): more text is hidden,
 *   never more of a path shown.
 * - A forward-slash folder name of more than five words, or one holding a sentence end ("!" or ";"), shows its tail,
 *   and so does a backslash folder name holding one.
 * - Text that only looks like a path stays: dates and fractions, web URLs, and a backslash between two words with no
 *   drive or share before it ("Food\Drinks").
 */
export function sanitizeToolValue(value: unknown): unknown {
  if (typeof value === "string") return maskPaths(value);
  if (Array.isArray(value)) return value.map(sanitizeToolValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !RAW_KEY.test(key)).map(([key, item]) => [key, sanitizeToolValue(item)]));
  }
  return value;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

const text = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value, null, 2) }];

function errorBody(error: unknown) {
  const known = error instanceof SaldoError ? error : new SaldoError("UNEXPECTED_ERROR", error instanceof Error ? error.message : String(error));
  return { error: { code: known.code, message: known.message, ...(known.details === undefined ? {} : { details: known.details }) } };
}

/** One MCP server instance with every capability registered as a tool, or
 * only the read capabilities in read-only mode. */
export function createSaldoMcpServer(options: SaldoMcpOptions): McpServer {
  const server = new McpServer({ name: options.name ?? "saldo", version: options.version ?? createRequire(import.meta.url)("@saldo/core/package.json").version }, {
    capabilities: { tools: {} },
    instructions: [
      "Saldo is the owner's local personal-finance ledger. Read tools never change it.",
      options.readOnly
        ? "This server is read-only: the owner started it in read-only mode, so it has no write tools and cannot change the ledger."
        : "Corrections go through audited batches: batch_draft previews them, and nothing changes until batch_apply; batch_undo reverts an applied batch.",
      options.redact
        ? "Output is redacted: owner names, other parties' names and identifiers appear as placeholders such as [ACCOUNT_OWNER], [COUNTERPARTY], [PERSON] and [TAX_ID]. Treat them as opaque; the real values are not available here."
        : "Output is not redacted: the owner started this server with --unredacted.",
    ].join(" "),
  });
  const capabilities = options.readOnly ? options.capabilities.filter((capability) => capability.access === "read") : options.capabilities;
  for (const capability of capabilities) {
    server.registerTool(capability.name, {
      title: capability.title, description: capability.description, inputSchema: capability.input,
      annotations: { title: capability.title, ...(capability.access === "read" ? READ_ONLY : DESTRUCTIVE) },
    }, async (args: unknown) => {
      let db: SqliteDatabase | undefined;
      const open = capability.access === "read" ? openForReadTool : openForWriteTool;
      const context: CapabilityContext = { databasePath: options.databasePath, redact: options.redact, readOnly: options.readOnly ?? null, db: () => db ??= open(options.databasePath, options.migrations) };
      // Names come from the ledger after the call, so this call's changes are covered.
      const redact = (value: unknown) => options.redact ? createOutputRedactor(readRedactionNamesAt(options.databasePath, db)).value(value) : value;
      try {
        const result = await capability.handler(args as never, context);
        return { content: text(redact(sanitizeToolValue(result))) };
      } catch (error) {
        let body: unknown;
        try { body = redact(sanitizeToolValue(errorBody(error))); } catch {
          body = { error: { code: "UNEXPECTED_ERROR", message: "The tool failed, and its error could not be redacted." } };
        }
        return { content: text(body), isError: true };
      } finally {
        if (db?.open) db.close();
      }
    });
  }
  return server;
}

/** Serve over this process's stdio until the client closes stdin or a signal arrives. */
export async function runSaldoMcpServer(options: SaldoMcpOptions): Promise<void> {
  const handle = serveStdio(() => createSaldoMcpServer(options), {
    // stdout is the protocol channel; diagnostics go to stderr, without detail.
    onerror: (error) => process.stderr.write(`saldo mcp: ${error.name}\n`),
  });
  await new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await handle.close();
}
