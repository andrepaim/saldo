import type { SqliteDatabase } from "./database.js";
import { SaldoError, validationError } from "./errors.js";
import { COUNT_TYPES, type JsonScalar, jsonScalarSql } from "./provider-json.js";
import { decodeOverlayRow, insertOverlayRow, isConstraintError, overlayReferencesResolve, overlayTables, quoteIdentifier, removeOverlayRow, type OverlayRow } from "./overlays.js";

/** Re-attaching corrections when a bank re-issues a transaction (T3.C12).
 *
 * Sync archives the user decisions of a transaction it removes and restores
 * them only if the same ID returns. Banks often re-issue a transaction under
 * a new ID instead, typically when a pending one posts, sometimes a sync or
 * more after the pending one disappeared. Sync remembers each removed
 * transaction whose decisions it archived (removed_transactions); when a sync
 * adds a transaction on the same account with the same amount, direction and
 * description a few days apart from one still archived, it records a
 * candidate here. Nothing is re-attached automatically: the owner
 * lists the candidates, drafts an audited change batch, previews it and
 * applies it, and can undo it like any batch. The archive holds whatever
 * overlay kinds the ledger's owners defined; they are handled generically,
 * by table, without naming any of them except core's own enrichment link. */

/** How far apart, in days, a removed and an added transaction may be dated,
 * unless both are the same card installment (see isReissue). */
export const REISSUE_WINDOW_DAYS = 5;

export interface RemovedTransaction {
  id: string; date: string | null; description: string | null; amount: number | null; type: string | null; status: string | null;
  /** From the bank's card metadata in raw_json; null when absent. */
  purchaseDate?: string | null; installmentNumber?: number | null; totalInstallments?: number | null;
}

/** The card metadata fields of a transactions row, as SQL select terms. A
 * payload that is not valid JSON yields nulls rather than an error. */
const cardField = (path: string, alias: string, types: readonly JsonScalar[]) =>
  `CASE WHEN json_valid(raw_json) THEN ${jsonScalarSql("raw_json", `$.creditCardMetadata.${path}`, types)} END AS ${alias}`;
export const CARD_INSTALLMENT_COLUMNS = [cardField("purchaseDate", "purchaseDate", ["text"]), cardField("installmentNumber", "installmentNumber", COUNT_TYPES),
  cardField("totalInstallments", "totalInstallments", COUNT_TYPES)].join(", ");

const hasTable = (db: SqliteDatabase, name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
const normalized = (text: string | null) => (text ?? "").trim().replace(/\s+/g, " ").toLocaleLowerCase();
const details = (db: SqliteDatabase, id: string) => db.prepare(`SELECT id, transaction_date AS date, description, amount, transaction_type AS type, status, ${CARD_INSTALLMENT_COLUMNS} FROM transactions WHERE id=?`).get(id) as RemovedTransaction | undefined;

/** A card installment's identity: the purchase date and the installment
 * number and count, all present; null for anything else. */
function installmentOf(row: RemovedTransaction): { purchaseDate: string; number: number; total: number } | null {
  const purchaseDate = typeof row.purchaseDate === "string" ? row.purchaseDate.trim() : "";
  const number = Number(row.installmentNumber), total = Number(row.totalInstallments);
  if (!purchaseDate || row.installmentNumber == null || row.totalInstallments == null || !Number.isInteger(number) || !Number.isInteger(total)) return null;
  return { purchaseDate, number, total };
}

/** Same amount (and so the same sign), the same bank direction when both
 * carry one, the same non-empty description, and then either of:
 * - both are card installments with the same purchase date, installment
 *   number and installment count, however far apart they are dated: banks
 *   project a future installment as pending and post it later on the real
 *   bill date, often a month or more earlier, and those three fields name
 *   one installment of one purchase;
 * - otherwise, dated at most REISSUE_WINDOW_DAYS apart.
 * Two installments with different numbers never match, however close.
 * Never on amount alone. */
export function isReissue(db: SqliteDatabase, removed: RemovedTransaction, added: RemovedTransaction): boolean {
  if (typeof removed.amount !== "number" || typeof added.amount !== "number" || removed.amount === 0) return false;
  if (Math.abs(removed.amount - added.amount) >= 0.005) return false;
  if (removed.type && added.type && removed.type !== added.type) return false;
  const description = normalized(removed.description);
  if (!description || description !== normalized(added.description)) return false;
  const [was, now] = [installmentOf(removed), installmentOf(added)];
  if (was && now) return was.purchaseDate === now.purchaseDate && was.number === now.number && was.total === now.total;
  const apart = (db.prepare("SELECT abs(julianday(?) - julianday(?)) AS days").get(removed.date, added.date) as { days: number | null }).days;
  return apart !== null && apart <= REISSUE_WINDOW_DAYS;
}

const hasUnrestoredArchive = (db: SqliteDatabase, transactionId: string) =>
  db.prepare("SELECT 1 FROM detached_overlays WHERE transaction_id=? AND restored_at IS NULL").get(transactionId) !== undefined;

/** Remember the removed transactions whose decisions are archived, then
 * record a candidate for every pair of such a removed transaction on the
 * account (removed by this sync or an earlier one, still archived and not
 * back under its own ID) and a transaction this sync added that looks like its
 * re-issue. Returns how many new candidates were recorded. Call inside sync's
 * write transaction, after the removal and the restores. */
export function recordReattachmentCandidates(db: SqliteDatabase, input: { accountId: string; removed: RemovedTransaction[]; added: string[]; detectedAt: string }): number {
  const remembered = hasTable(db, "removed_transactions");
  // Migration 0005 adds the card fields; a ledger without them remembers the rest.
  const withCard = remembered && (db.prepare("PRAGMA table_info(removed_transactions)").all() as Array<{ name: string }>).some((column) => column.name === "card_installment_number");
  const archivedNow = input.removed.filter((row) => hasUnrestoredArchive(db, row.id));
  if (remembered) {
    const card = withCard ? ["card_purchase_date", "card_installment_number", "card_total_installments"] : [];
    const columns = ["transaction_id", "account_id", "transaction_date", "description", "amount", "transaction_type", "status", "removed_at", ...card];
    const remember = db.prepare(`INSERT INTO removed_transactions (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
      ON CONFLICT (transaction_id) DO UPDATE SET ${columns.slice(1).map((column) => `${column}=excluded.${column}`).join(", ")}`);
    for (const row of archivedNow) {
      remember.run(row.id, input.accountId, row.date, row.description, row.amount, row.type, row.status, input.detectedAt,
        ...(withCard ? [row.purchaseDate ?? null, row.installmentNumber ?? null, row.totalInstallments ?? null] : []));
    }
  }
  if (!input.added.length || !hasTable(db, "reattachment_candidates")) return 0;
  const pool = new Map(archivedNow.map((row) => [row.id, row]));
  if (remembered) {
    // Earlier removals: an archive restored to its own ID or re-attached by an
    // applied batch is no longer unrestored, so it is never offered again.
    const card = withCard ? ", card_purchase_date AS purchaseDate, card_installment_number AS installmentNumber, card_total_installments AS totalInstallments" : "";
    const earlier = db.prepare(`SELECT transaction_id AS id, transaction_date AS date, description, amount, transaction_type AS type, status${card} FROM removed_transactions r
      WHERE account_id=? AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id=r.transaction_id)
        AND EXISTS (SELECT 1 FROM detached_overlays d WHERE d.transaction_id=r.transaction_id AND d.restored_at IS NULL)`).all(input.accountId) as RemovedTransaction[];
    for (const row of earlier) if (!pool.has(row.id)) pool.set(row.id, row);
  }
  if (!pool.size) return 0;
  const added = input.added.map((id) => details(db, id)).filter((row): row is RemovedTransaction => row !== undefined);
  const insert = db.prepare(`INSERT OR IGNORE INTO reattachment_candidates
    (removed_transaction_id, new_transaction_id, account_id, removed_json, detected_at, status) VALUES (?, ?, ?, ?, ?, 'open')`);
  let recorded = 0;
  for (const removed of pool.values()) {
    for (const candidate of added) {
      if (!isReissue(db, removed, candidate)) continue;
      const { id: _id, ...fields } = removed;
      const evidence = Object.fromEntries(Object.entries(fields).filter(([key, value]) => !["purchaseDate", "installmentNumber", "totalInstallments"].includes(key) || value != null));
      recorded += insert.run(removed.id, candidate.id, input.accountId, JSON.stringify(evidence), input.detectedAt).changes;
    }
  }
  return recorded;
}

export type CandidateState = "ready" | "ambiguous" | "stale" | "dismissed" | "applied";

export interface ReattachmentCandidate {
  id: number;
  state: CandidateState;
  removedTransactionId: string;
  newTransactionId: string;
  accountId: string;
  detectedAt: string;
  /** The removed transaction as it was stored. */
  removed: Omit<RemovedTransaction, "id">;
  /** The added transaction as it is stored now, or null when it is gone. */
  added: Omit<RemovedTransaction, "id"> | null;
  /** Archived decisions waiting for the removed transaction, by kind. */
  archived: Record<string, number>;
  batchId: string | null;
  /** Why a stale candidate can no longer be applied. */
  reason?: string;
}

type CandidateRow = { id: number; removedId: string; newId: string; accountId: string; removedJson: string; detectedAt: string; status: "open" | "dismissed" | "applied"; batchId: string | null };

function candidateRows(db: SqliteDatabase, where = "1=1", params: unknown[] = []): CandidateRow[] {
  if (!hasTable(db, "reattachment_candidates")) return [];
  return db.prepare(`SELECT id, removed_transaction_id AS removedId, new_transaction_id AS newId, account_id AS accountId,
    removed_json AS removedJson, detected_at AS detectedAt, status, batch_id AS batchId FROM reattachment_candidates WHERE ${where} ORDER BY id`).all(...params) as CandidateRow[];
}

function archivedKinds(db: SqliteDatabase, transactionId: string): Record<string, number> {
  return Object.fromEntries((db.prepare("SELECT kind, COUNT(*) AS count FROM detached_overlays WHERE transaction_id=? AND restored_at IS NULL GROUP BY kind ORDER BY kind")
    .all(transactionId) as Array<{ kind: string; count: number }>).map((row) => [row.kind, row.count]));
}

function describe(db: SqliteDatabase, rows: CandidateRow[]): ReattachmentCandidate[] {
  const all = candidateRows(db);
  const staleness = (row: CandidateRow): string | null => {
    if (!db.prepare("SELECT 1 FROM transactions WHERE id=?").get(row.newId)) return "the added transaction is no longer stored";
    if (db.prepare("SELECT 1 FROM transactions WHERE id=?").get(row.removedId)) return "the removed transaction came back under its own ID";
    if (!Object.keys(archivedKinds(db, row.removedId)).length) return "no archived decisions are left for the removed transaction";
    if (all.some((other) => other.id !== row.id && other.status === "applied" && (other.removedId === row.removedId || other.newId === row.newId))) return "another candidate for the same transaction was applied";
    return null;
  };
  const live = new Map(all.filter((row) => row.status === "open").map((row) => [row.id, staleness(row)] as const));
  return rows.map((row) => {
    const reason = row.status !== "open" ? null : live.has(row.id) ? live.get(row.id)! : staleness(row);
    const rivals = all.filter((other) => other.id !== row.id && other.status === "open" && live.get(other.id) === null && (other.removedId === row.removedId || other.newId === row.newId));
    const state: CandidateState = row.status !== "open" ? row.status : reason ? "stale" : rivals.length ? "ambiguous" : "ready";
    const added = details(db, row.newId);
    return {
      id: row.id, state, removedTransactionId: row.removedId, newTransactionId: row.newId, accountId: row.accountId, detectedAt: row.detectedAt,
      removed: JSON.parse(row.removedJson), added: added ? (({ id: _id, ...rest }) => rest)(added) : null,
      archived: archivedKinds(db, row.removedId), batchId: row.batchId, ...(reason ? { reason } : {}),
    };
  });
}

/** Candidates, open ones only unless `all`. */
export function listReattachmentCandidates(db: SqliteDatabase, options: { all?: boolean } = {}): ReattachmentCandidate[] {
  return describe(db, options.all ? candidateRows(db) : candidateRows(db, "status='open'"));
}

/** Counts for `saldo status`: open candidates that can be drafted, the subset
 * that competes for the same transaction, and the ones gone stale. */
export function reattachmentSummary(db: SqliteDatabase) {
  const open = listReattachmentCandidates(db);
  return {
    ready: open.filter((candidate) => candidate.state === "ready").length,
    ambiguous: open.filter((candidate) => candidate.state === "ambiguous").length,
    stale: open.filter((candidate) => candidate.state === "stale").length,
  };
}

export function dismissReattachmentCandidate(db: SqliteDatabase, id: number): ReattachmentCandidate {
  const [row] = candidateRows(db, "id=?", [id]);
  if (!row) throw new SaldoError("NOT_FOUND", `Re-attachment candidate not found: ${id}`);
  if (row.status !== "open") throw new SaldoError("CONFLICT", `Only open candidates can be dismissed; this one is ${row.status}.`);
  db.prepare("UPDATE reattachment_candidates SET status='dismissed', updated_at=? WHERE id=?").run(new Date().toISOString(), id);
  return describe(db, candidateRows(db, "id=?", [id]))[0];
}

// ---------------------------------------------------------------------------
// Planning, applying and undoing one candidate. changes.ts drives these from
// an audited change batch; the batch item's preview stores the plan.
// ---------------------------------------------------------------------------

/** One archived row to put back, with its payload exactly as archived. */
export interface PlannedOverlay { archiveId: number; kind: string; payload: string }
export interface ReattachmentPlan {
  candidateId: number;
  fromTransactionId: string;
  transactionId: string;
  removed: Omit<RemovedTransaction, "id">;
  overlays: PlannedOverlay[];
  /** Archived rows that cannot be re-attached, and why. They stay archived. */
  unavailable: Array<{ archiveId: number; kind: string; reason: "kind-not-in-ledger" | "already-set" | "reference-gone" }>;
}

const ROLLBACK = Symbol("rollback");

/** What re-attaching a candidate would write, found by trying each insert in
 * a transaction that is always rolled back. */
export function planReattachment(db: SqliteDatabase, candidateId: number): ReattachmentPlan {
  const [candidate] = describe(db, candidateRows(db, "id=?", [candidateId]));
  if (!candidate) throw new SaldoError("NOT_FOUND", `Re-attachment candidate not found: ${candidateId}`);
  if (candidate.state === "stale") throw new SaldoError("CONFLICT", `Candidate ${candidateId} can no longer be applied: ${candidate.reason}.`);
  if (candidate.state !== "ready" && candidate.state !== "ambiguous") throw new SaldoError("CONFLICT", `Only open candidates can be drafted; candidate ${candidateId} is ${candidate.state}.`);
  const target = candidate.newTransactionId;
  const archives = db.prepare("SELECT id, kind, payload_json AS payload FROM detached_overlays WHERE transaction_id=? AND restored_at IS NULL ORDER BY id")
    .all(candidate.removedTransactionId) as Array<{ id: number; kind: string; payload: string }>;
  const tables = new Set(overlayTables(db));
  const taken = new Set([...tables].filter((kind) => db.prepare(`SELECT 1 FROM ${quoteIdentifier(kind)} WHERE transaction_id=?`).get(target)));
  const plan: ReattachmentPlan = { candidateId, fromTransactionId: candidate.removedTransactionId, transactionId: target, removed: candidate.removed, overlays: [], unavailable: [] };
  try {
    db.transaction(() => {
      for (const archive of archives) {
        const row = decodeOverlayRow(archive.payload);
        const reason = !tables.has(archive.kind) ? "kind-not-in-ledger" : taken.has(archive.kind) ? "already-set"
          : !overlayReferencesResolve(db, archive.kind, row, target) ? "reference-gone" : null;
        if (reason) { plan.unavailable.push({ archiveId: archive.id, kind: archive.kind, reason }); continue; }
        try {
          insertOverlayRow(db, archive.kind, row, target);
          plan.overlays.push({ archiveId: archive.id, kind: archive.kind, payload: archive.payload });
        } catch (error) {
          if (!isConstraintError(error)) throw error;
          plan.unavailable.push({ archiveId: archive.id, kind: archive.kind, reason: "reference-gone" });
        }
      }
      throw ROLLBACK;
    })();
  } catch (error) { if (error !== ROLLBACK) throw error; }
  return plan;
}

/** The archived override in a plan, if it re-attaches one. */
export function plannedOverride(plan: Pick<ReattachmentPlan, "overlays">): OverlayRow | null {
  const found = plan.overlays.find((overlay) => overlay.kind === "transaction_overrides");
  return found ? decodeOverlayRow(found.payload) : null;
}

const conflict = (message: string, details?: unknown) => new SaldoError("CONFLICT", message, 4, 409, details);

/** Put a planned candidate's archived rows on its new transaction. Call inside
 * the batch's write transaction; any failure rolls the whole batch back. */
export function applyReattachment(db: SqliteDatabase, plan: ReattachmentPlan, batchId: string, at: string): void {
  const [candidate] = candidateRows(db, "id=?", [plan.candidateId]);
  if (!candidate || candidate.status !== "open") throw conflict(`Re-attachment candidate ${plan.candidateId} is no longer open.`, { candidateId: plan.candidateId });
  if (db.prepare("SELECT 1 FROM transactions WHERE id=?").get(plan.fromTransactionId)) throw conflict(`Transaction ${plan.fromTransactionId} came back under its own ID; its decisions were restored there.`);
  for (const kind of new Set(plan.overlays.map((overlay) => overlay.kind))) {
    if (db.prepare(`SELECT 1 FROM ${quoteIdentifier(kind)} WHERE transaction_id=?`).get(plan.transactionId)) throw conflict(`Transaction ${plan.transactionId} gained its own ${kind} after preview.`, { transactionId: plan.transactionId, kind });
  }
  const archive = db.prepare("SELECT payload_json AS payload FROM detached_overlays WHERE id=? AND transaction_id=? AND restored_at IS NULL");
  for (const overlay of plan.overlays) {
    const stored = archive.get(overlay.archiveId, plan.fromTransactionId) as { payload: string } | undefined;
    if (stored?.payload !== overlay.payload) throw conflict(`An archived decision of ${plan.fromTransactionId} changed after preview.`, { archiveId: overlay.archiveId });
    try { insertOverlayRow(db, overlay.kind, decodeOverlayRow(overlay.payload), plan.transactionId); } catch (error) {
      if (isConstraintError(error)) throw conflict(`An archived ${overlay.kind} decision no longer fits transaction ${plan.transactionId}.`, { archiveId: overlay.archiveId });
      throw error;
    }
    db.prepare("UPDATE detached_overlays SET restored_at=? WHERE id=?").run(at, overlay.archiveId);
  }
  db.prepare("UPDATE reattachment_candidates SET status='applied', batch_id=?, updated_at=? WHERE id=?").run(batchId, at, plan.candidateId);
}

/** Take a re-attachment back off: remove exactly the rows it wrote and
 * return them to the archive. Refuses when any was changed since. */
export function undoReattachment(db: SqliteDatabase, plan: ReattachmentPlan, at: string): void {
  for (const overlay of [...plan.overlays].reverse()) {
    if (!removeOverlayRow(db, overlay.kind, decodeOverlayRow(overlay.payload), plan.transactionId)) {
      throw conflict(`The re-attached ${overlay.kind} decision of ${plan.transactionId} changed after this batch was applied.`, { transactionId: plan.transactionId, kind: overlay.kind });
    }
    db.prepare("UPDATE detached_overlays SET restored_at=NULL WHERE id=?").run(overlay.archiveId);
  }
  db.prepare("UPDATE reattachment_candidates SET status='open', updated_at=? WHERE id=?").run(at, plan.candidateId);
}

/** The plan a batch item carries, or null for an ordinary override change. */
export function reattachmentOf(preview: Record<string, unknown>): ReattachmentPlan | null {
  const value = preview.reattach;
  return value && typeof value === "object" && Array.isArray((value as ReattachmentPlan).overlays) ? value as ReattachmentPlan : null;
}

export const validateCandidateIds = (ids: number[]) => {
  if (!ids.length) throw validationError("Name at least one re-attachment candidate.");
  if (ids.length > 500) throw validationError("A batch cannot re-attach more than 500 candidates.");
  if (new Set(ids).size !== ids.length) throw validationError("Each candidate can appear only once.");
};
