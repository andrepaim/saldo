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
// A folder: a name of up to four words joined by single spaces, then its separator(s). A word starting with "~" is the
// next path, not more of this name.
const folder = (separator: string) => String.raw`${NAME_CHAR}+(?: (?!~)${NAME_CHAR}+){0,3}${separator}+`;
// The last name, as the doc comment below explains. A word never ends in sentence punctuation, and one starting with
// "~" is the next path.
const WORD = String.raw`${NAME_CHAR}+`, NEXT = String.raw` (?!~)`;
const WORD_END = String.raw`${NAME_CHAR}*[^\s\\/:*?"<>|.,;!)\]}'’”]`;
const ENDS = String.raw`(?=[.,;!)\]}'’”]*(?![^\s\\/:*?"<>|]))`;
const EXTENSION = String.raw`\.(?=[A-Za-z0-9]{0,4}[A-Za-z])[A-Za-z0-9]{1,5}${ENDS}`;
const LAST = String.raw`(?:${WORD}(?:${NEXT}${WORD}){0,2}${NEXT}${NAME_CHAR}*${EXTENSION}|${NAME_CHAR}*${EXTENSION}|${WORD}(?:${NEXT}(?=\p{Lu})${WORD}){0,2}${NEXT}(?=\p{Lu})${WORD_END}|${WORD_END})?`;
const ANY = String.raw`[\\/]`;
const PATH = new RegExp([
  // file:// URLs, which percent-encode their spaces.
  String.raw`(?<![\w])file://(?:\S*[^\s.,;:!?)\]}'’”])?`,
  // Extended-length and device paths: \\?\C:\..., \\?\UNC\server\share\..., \\.\C:\..., \\.\pipe\...
  String.raw`(?<![\w\\/:])${ANY}{2}[?.]${ANY}(?:[A-Za-z]:${ANY}+)?(?=${NAME_CHAR})(?:${folder(ANY)})*${LAST}`,
  // UNC: \\server\share\... or //server/share/..., never the // of a URL.
  String.raw`(?<![\w\\/:])${ANY}{2}(?=${NAME_CHAR})(?:${folder(ANY)})*${LAST}`,
  // A drive letter with either slash.
  String.raw`(?<![A-Za-z0-9_])[A-Za-z]:${ANY}+(?=${NAME_CHAR})(?:${folder(ANY)})*${LAST}`,
  // POSIX absolute or home-relative, with at least one folder, not glued to a word (so "PIX/TED" and "12/11/2026" stay).
  String.raw`(?<![\w.~:/\\])~?/(?:${folder("/")})+${LAST}`,
].join("|"), "gu");

/** Drop raw provider payloads and replace file-system paths, whatever a handler returns.
 *
 * A path is a drive letter (`C:\`, `C:/`), a UNC share (`\\server\share`, `//server/share`), an extended-length or
 * device path (`\\?\`, `\\?\UNC\`, `\\.\`), a `file://` URL, or a POSIX absolute or `~/` path with at least one folder.
 * Where it ends: a folder's name runs across single spaces only while a separator still follows within four words, so
 * every folder is masked whole ("Jane Doe\", "My Documents\"). The last name is one word, or up to four when they end
 * in a file extension ("Annual Report.pdf") or, without one, when the words after the first are capitalised
 * ("C:\Users\Jane Doe"). Sentence punctuation after it stays outside the mask. Known limits:
 * - Otherwise a last name with spaces keeps its tail visible ("notas fiscais" becomes "[PATH] fiscais"). Masking on to
 *   the end of the line instead would swallow what follows the path, such as an amount or a date the answer needs, and
 *   the names that identify someone, the profile and folder names, are masked by the rules above. Redacted output
 *   masks the names the ledger knows again after this.
 * - Capitalised words right after a last folder join it ("C:\Users\Jane BRL 230" keeps only "230"), and up to four
 *   words of prose before a later separator or a file extension join the path ("/tmp/x and PIX/TED" is masked whole):
 *   more text is hidden, never more of the path shown.
 * - Text that only looks like a path stays: dates and fractions ("12/11/2026", "1/2"), web URLs, and a backslash
 *   between two words with no drive or share ("Food\Drinks").
 */
export function sanitizeToolValue(value: unknown): unknown {
  if (typeof value === "string") return value.replace(PATH, "[PATH]");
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
  const server = new McpServer({ name: options.name ?? "saldo", version: options.version ?? "0.1.0" }, {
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
