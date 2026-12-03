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

/** What opens the ledger for the chat's drafting tool, the one call that writes: it adds a draft change batch. It is
 * core's `openLedgerForWriting`, which neither migrates nor re-creates views. */
export interface ProposalToolOpener { openLedgerForWriting(databasePath: string, options: { migrations: MigrationSet[] }): SqliteDatabase; engineMigrations: MigrationSet }

/** The CapabilityContext for the drafting tool: unredacted like the read context, and every `db()` a fresh connection
 * opened for writing, which the tool bridge closes after the call. The read tools never get it. Unlike the MCP
 * server's write tools it never migrates: model output must not change what the ledger shows, and bringing the schema
 * or views up to date would (an older command line may have put its own views back while the app was open). A ledger
 * whose schema is not this build's is refused, so the draft fails and the model is told so. The backend gives this
 * context only while the ledger is not in read-only mode. */
export function proposalToolContext(databasePath: string, opener: ProposalToolOpener): CapabilityContext {
  return { databasePath, redact: false, readOnly: null, db: () => opener.openLedgerForWriting(databasePath, { migrations: [opener.engineMigrations] }) };
}

/** What opens the ledger to clean up drafts: core's `openExistingLedger`, writable and with no schema check, since the
 * only write made through it marks a draft discarded (core's `discardDraft`), which reads no view and means the same
 * in every schema version. So a stopped answer's draft can be discarded even on a ledger the drafting open refuses. */
export interface DraftCleanupOpener { openExistingLedger(databasePath: string): SqliteDatabase }

/** The ledger contexts the chat engine gets: the read context always, the drafting one and the cleanup connection
 * only when the ledger is not in read-only mode, so that in read-only mode the model is not offered the drafting tool
 * at all and nothing is written. `companyCache` is the connection company_lookup saves registry answers through, only
 * when not in read-only mode: in read-only mode the tool still answers, but saves nothing. It is opened like the
 * drafting tool's, with `openLedgerForWriting`, so it never migrates and a ledger whose schema is not this build's is
 * refused (the answer is then used but not saved). It writes only the `company_registry` table, which no view reads. */
export function chatLedger(databasePath: string, opener: ReadToolOpener & ProposalToolOpener & DraftCleanupOpener, readOnly: boolean):
  { context: () => CapabilityContext; proposals?: () => CapabilityContext; cleanup?: () => SqliteDatabase; companyCache?: () => SqliteDatabase } {
  return { context: () => readToolContext(databasePath, opener),
    ...(readOnly ? {} : { proposals: () => proposalToolContext(databasePath, opener), cleanup: () => opener.openExistingLedger(databasePath),
      companyCache: () => opener.openLedgerForWriting(databasePath, { migrations: [opener.engineMigrations] }) }) };
}

/** At start-up, before any turn: discards the chat's drafts left from an earlier run (core's `discardAdvisorDrafts`).
 * Chats are not saved, so no window can show them. Nothing in read-only mode. Returns how many, or null when the
 * ledger could not be cleaned up (it is tried again at the next start). */
export function discardLeftoverDrafts(databasePath: string, opener: DraftCleanupOpener & { discardAdvisorDrafts(db: SqliteDatabase): number }, readOnly: boolean): number | null {
  if (readOnly) return 0;
  let db: SqliteDatabase | undefined;
  try {
    db = opener.openExistingLedger(databasePath);
    return opener.discardAdvisorDrafts(db);
  } catch { return null; } finally { if (db?.open) db.close(); }
}
