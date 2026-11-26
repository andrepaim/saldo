import { basename } from "node:path";
import type { SqliteDatabase } from "./database.js";
import { reattachmentSummary } from "./reattachment.js";
import { publicSyncError } from "./sync.js";

/** Local database and sync status: the file's name (never its path), row
 * counts, re-attachment candidates and the latest sync run, plus `readOnly`
 * with what turned it on when read-only mode is on. `saldo status` and the
 * MCP `status` tool both print it. */
export function getLedgerStatus(db: SqliteDatabase, databasePath: string, readOnly?: string | null) {
  const latest = db.prepare("SELECT status, started_at AS startedAt, completed_at AS completedAt, error FROM sync_runs ORDER BY id DESC LIMIT 1").get() as { error: unknown } | undefined;
  // Only a stored code is shown: older importers wrote response text here (L5).
  const sync = latest ? { ...latest, error: publicSyncError(latest.error) } : null;
  const counts = db.prepare(`SELECT (SELECT COUNT(*) FROM items) AS items, (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM transactions) AS transactions,
    (SELECT COUNT(*) FROM transaction_overrides) AS overrides, (SELECT COUNT(*) FROM detached_overlays WHERE restored_at IS NULL) AS detachedOverlays`).get();
  // Candidates to review with `saldo reattach list`; never applied automatically.
  const candidates = reattachmentSummary(db);
  return { database: basename(databasePath), ...counts as object,
    reattachmentCandidates: candidates.ready + candidates.ambiguous, ambiguousReattachmentCandidates: candidates.ambiguous, latestSync: sync,
    ...(readOnly ? { readOnly: { turnedOnBy: readOnly } } : {}) };
}
