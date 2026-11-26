import type { Command } from "commander";
import { SaldoError } from "../errors.js";

/** Which commands open the ledger read-only (T2.6, C5).
 *
 * A command listed here gets a read-only connection: it never creates the
 * database, migrates it, or writes to it, and it is refused with a pointer to
 * `saldo migrate` when the schema is behind. Every other command that opens
 * the ledger opens it for writing, which applies pending migrations first.
 * Commands that open the file themselves (`doctor`, `query run`, `query
 * provenance`, `classifier export-reviewed`) already do so read-only, and are
 * listed too, as is `query schema`, which opens nothing. Read-only mode runs
 * only the commands listed here (and `mcp`, below). Each layer adds its own
 * read commands to the program's set; paths are the command names below the
 * program, joined by spaces. */
export const CORE_READ_COMMANDS = [
  "status", "doctor", "query schema", "query run", "overview", "transaction list", "transaction show", "category list", "category summary",
  "rule list", "owner-alias list", "merchant list", "portfolio", "card list", "card spending", "card show",
  "pix summary", "spending audit", "enrichment magie preview", "enrichment imports", "enrichment rows",
  "batch list", "batch show", "reattach list",
] as const;

/** Read commands that open the file themselves, read-only, but still need a
 * current schema: the program checks it before they run. (`doctor` and
 * `query provenance` deliberately report on any schema.) */
export const SELF_OPENING_READ_COMMANDS = ["query run"] as const;

/** The command's path below the program, such as "transaction list". */
export function commandPath(command: Command): string {
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent) names.unshift(current.name());
  return names.join(" ");
}

/** Commands that run in read-only mode although they are not read commands,
 * because they apply it themselves: `mcp` then registers no write tool. */
export const READ_ONLY_AWARE_COMMANDS = ["mcp"] as const;

/** How read-only mode was turned on for this invocation. */
export type ReadOnlySource = "--read-only" | "SALDO_READ_ONLY";

/** SALDO_READ_ONLY, read like SALDO_REDACT: on for any value except `0`,
 * `false`, `no`, `off` or an empty string. */
export function readOnlyFromEnvironment(environment: NodeJS.ProcessEnv = process.env): boolean {
  const value = environment.SALDO_READ_ONLY;
  return value !== undefined && !/^(0|false|no|off|)$/i.test(value.trim());
}

/** Whether read-only mode is on for this command, and what turned it on. */
export function readOnlyMode(command: Command): ReadOnlySource | null {
  if (command.optsWithGlobals().readOnly) return "--read-only";
  return readOnlyFromEnvironment() ? "SALDO_READ_ONLY" : null;
}

/** The refusal of a command that would write to the ledger in read-only mode. */
export function readOnlyError(source: ReadOnlySource, path: string): SaldoError {
  return new SaldoError("READ_ONLY", `Saldo is in read-only mode (turned on by ${source}): \`${path}\` would write to the ledger, so it was refused. Nothing was changed.`,
    2, 403, { turnedOnBy: source, command: path });
}
