import type { SqliteDatabase } from "@saldo/core/database";
import type { CapabilityContext } from "@saldo/core/mcp/registry";
import type { MigrationSet } from "@saldo/core/migrations";

/** What opens the ledger for a read tool. The backend passes the modules it loads on `init`, so importing this file
 * loads nothing. */
export interface ReadToolOpener { openForReadTool(databasePath: string, migrations: MigrationSet[]): SqliteDatabase; engineMigrations: MigrationSet }

/** A CapabilityContext for the chat's read tools, as the MCP server gives one to a tool call: redacted, and every
 * `db()` a fresh read-only connection. Whoever calls `db()` owns what it returns and closes it (the tool bridge does,
 * after each call); nothing here closes anything, so no connection is closed under a call still using it, and none
 * twice. The engine's migrations are checked, so a ledger that is behind is refused rather than migrated. */
export function readToolContext(databasePath: string, opener: ReadToolOpener): CapabilityContext {
  return { databasePath, redact: true, readOnly: null, db: () => opener.openForReadTool(databasePath, [opener.engineMigrations]) };
}
