import type { SqliteDatabase } from "@saldo/core/database";
import type { CapabilityContext } from "@saldo/core/mcp/registry";
import type { MigrationSet } from "@saldo/core/migrations";

/** What opens the ledger for a read tool. The backend passes the modules it loads on `init`, so importing this file
 * loads nothing. */
export interface ReadToolOpener { openForReadTool(databasePath: string, migrations: MigrationSet[]): SqliteDatabase; engineMigrations: MigrationSet }

/** A CapabilityContext for the chat's read tools, as the MCP server gives one to a tool call but unredacted, and every
 * `db()` a fresh read-only connection. Whoever calls `db()` owns what it returns and closes it (the tool bridge does,
 * after each call); nothing here closes anything, so no connection is closed under a call still using it, and none
 * twice. The engine's migrations are checked, so a ledger that is behind is refused rather than migrated. */
export function readToolContext(databasePath: string, opener: ReadToolOpener): CapabilityContext {
  return { databasePath, redact: false, readOnly: null, db: () => opener.openForReadTool(databasePath, [opener.engineMigrations]) };
}

/** What opens the ledger for the chat's drafting tool, the one call that writes: it adds a draft change batch. */
export interface ProposalToolOpener { openForWriteTool(databasePath: string, migrations: MigrationSet[]): SqliteDatabase; engineMigrations: MigrationSet }

/** The CapabilityContext for the drafting tool: unredacted like the read context, and every `db()` a fresh connection
 * opened for writing, as the MCP server opens one for a write tool, which the tool bridge closes after the call. The
 * read tools never get it. The backend gives it only while the ledger is not in read-only mode. */
export function proposalToolContext(databasePath: string, opener: ProposalToolOpener): CapabilityContext {
  return { databasePath, redact: false, readOnly: null, db: () => opener.openForWriteTool(databasePath, [opener.engineMigrations]) };
}

/** The ledger contexts the chat engine gets: the read context always, the drafting one only when the ledger is not in
 * read-only mode, so that in read-only mode the model is not offered the drafting tool at all. */
export function chatLedger(databasePath: string, opener: ReadToolOpener & ProposalToolOpener, readOnly: boolean): { context: () => CapabilityContext; proposals?: () => CapabilityContext } {
  return { context: () => readToolContext(databasePath, opener), ...(readOnly ? {} : { proposals: () => proposalToolContext(databasePath, opener) }) };
}
