import { randomUUID } from "node:crypto";
import type { SqliteDatabase } from "./database.js";
import { createCategory, findCategory, normalizeCategoryName } from "./categories.js";
import { SaldoError, validationError } from "./errors.js";
import { LEDGER_FINGERPRINT_VERSION, ledgerFingerprint, resolveEffectiveDecision } from "./decisions.js";
import { applyReattachment, planReattachment, plannedOverride, reattachmentOf, undoReattachment, validateCandidateIds } from "./reattachment.js";

export const CLASSIFICATIONS = ["expense", "income", "internal_transfer", "investment", "debt_payment", "other"] as const;
export type Classification = typeof CLASSIFICATIONS[number];
export type ChangeSource = "dashboard" | "advisor" | "cli";

export type OverridePatch = {
  category?: string | null;
  classification?: Classification | null;
  excludeFromSpending?: boolean | null;
  note?: string | null;
};

export type ChangeBatchInput = {
  title: string;
  summary?: string;
  source: ChangeSource;
  createCategories?: string[];
  changes: Array<OverridePatch & { transactionId: string }>;
  sessionId?: string;
  assistantMessageId?: number;
};

type OverrideSnapshot = {
  exists: boolean;
  classification: Classification | null;
  category: string | null;
  excludeFromSpending: boolean | null;
  note: string | null;
};

export type ChangeBatch = {
  id: string;
  title: string;
  summary: string | null;
  source: ChangeSource;
  status: "draft" | "applied" | "undone" | "discarded";
  /** A draft's declared categories; once applied, the ones applying created. */
  createdCategories: string[];
  /** For a draft, the declared categories applying it would create now, found the way apply finds them; otherwise
   * none. What a person approving the draft is shown. */
  pendingCategories: string[];
  sessionId: string | null;
  assistantMessageId: number | null;
  createdAt: string;
  appliedAt: string | null;
  undoneAt: string | null;
  discardedAt: string | null;
  items: Array<{ transactionId: string; before: OverrideSnapshot; after: OverrideSnapshot; preview: Record<string, unknown> }>;
};

const has = (value: object, key: string) => Object.hasOwn(value, key);
const emptySnapshot = (): OverrideSnapshot => ({ exists: false, classification: null, category: null, excludeFromSpending: null, note: null });

function currentSnapshot(db: SqliteDatabase, transactionId: string): OverrideSnapshot {
  const row = db.prepare(`
    SELECT classification, category_name AS category, exclude_from_spending AS excludeFromSpending, note
    FROM transaction_overrides WHERE transaction_id = ?
  `).get(transactionId) as { classification: Classification | null; category: string | null; excludeFromSpending: number | null; note: string | null } | undefined;
  return row ? { exists: true, classification: row.classification, category: row.category, excludeFromSpending: row.excludeFromSpending == null ? null : Boolean(row.excludeFromSpending), note: row.note } : emptySnapshot();
}

function transactionPreview(db: SqliteDatabase, transactionId: string) {
  const columns = db.prepare("PRAGMA table_info(classified_transactions)").all() as Array<{ name: string }>;
  const modern = columns.some((column) => column.name === "inferred_category");
  // The amount's currency is the transaction's own, else its account's (a blank code counts as none), else BRL, the
  // same rule analytics applies to the flows.
  const preview = db.prepare(`
    SELECT id, substr(transaction_date, 1, 10) AS date,
      effective_description AS description,
      ROUND(ABS(amount), 2) AS amount,
      COALESCE(NULLIF(currency_code, ''), NULLIF((SELECT a.currency_code FROM accounts a WHERE a.id = classified_transactions.account_id), ''), 'BRL') AS currency,
      account_name AS account,
      category_name AS importedCategory, inferred_classification AS inferredClassification, ${modern ? "inferred_category" : "NULL"} AS inferredCategory,
      effective_category AS category, classification, excluded_from_spending AS excludeFromSpending,
      has_override AS hasOverride
    FROM classified_transactions WHERE id = ?
  `).get(transactionId) as Record<string, unknown> | undefined;
  if (preview && !modern) {
    // Older ledgers compute the same fallback directly inside effective_category.
    // Read that existing SELECT with only its override-category arm disabled;
    // do not migrate the live view or substitute the imported bank category.
    const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='classified_transactions'").get() as { sql: string } | undefined;
    const declaration = /^CREATE\s+VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:classified_transactions|"classified_transactions")\s+AS\s+/i;
    const overrideCategory = /\boverrides\s*\.\s*category_name\s*,/gi;
    if (!definition || !declaration.test(definition.sql) || [...definition.sql.matchAll(overrideCategory)].length !== 1) {
      throw validationError("This legacy classification view cannot provide a safe fallback preview. No ledger migration was performed.");
    }
    const body = definition.sql.replace(declaration, "").replace(overrideCategory, "NULL,").replace(/;\s*$/, "");
    const fallback = db.prepare(`SELECT effective_category AS category FROM (${body}) WHERE id=?`).get(transactionId) as { category: string } | undefined;
    if (!fallback) throw validationError("Legacy classification fallback is unavailable.");
    preview.inferredCategory = fallback.category;
  }
  return preview;
}

function targetSnapshot(before: OverrideSnapshot, patch: OverridePatch, categoryMap: Map<string, string>) {
  const after: OverrideSnapshot = before.exists ? { ...before } : { ...emptySnapshot(), exists: true };
  if (has(patch, "classification")) {
    if (patch.classification != null && !CLASSIFICATIONS.includes(patch.classification)) throw validationError(`Invalid classification: ${patch.classification}`);
    after.classification = patch.classification ?? null;
  }
  if (has(patch, "category")) {
    if (patch.category == null) after.category = null;
    else {
      if (typeof patch.category !== "string") throw validationError("Category values must be strings or null.");
      const normalized = normalizeCategoryName(patch.category);
      const canonical = categoryMap.get(normalized.toLocaleLowerCase());
      if (!canonical) throw validationError(`Unknown category: ${normalized}. Create or declare it first.`);
      after.category = canonical;
    }
  }
  if (has(patch, "excludeFromSpending")) {
    if (patch.excludeFromSpending != null && typeof patch.excludeFromSpending !== "boolean") throw validationError("excludeFromSpending must be true, false, or null.");
    after.excludeFromSpending = patch.excludeFromSpending ?? null;
  }
  if (has(patch, "note")) {
    if (patch.note != null && typeof patch.note !== "string") throw validationError("Transaction notes must be strings or null.");
    if (patch.note != null && patch.note.length > 500) throw validationError("Transaction notes cannot exceed 500 characters.");
    after.note = patch.note ?? null;
  }
  if (after.classification == null && after.category == null && after.excludeFromSpending == null && after.note == null) return emptySnapshot();
  return after;
}

function effectiveAfter(preview: Record<string, unknown>, after: OverrideSnapshot) {
  return resolveEffectiveDecision({ inferredClassification: String(preview.inferredClassification), inferredCategory: String(preview.inferredCategory) }, after);
}

function parseJson<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function snapshotEqual(left: OverrideSnapshot, right: OverrideSnapshot) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function writeSnapshot(db: SqliteDatabase, transactionId: string, snapshot: OverrideSnapshot) {
  if (!snapshot.exists) {
    db.prepare("DELETE FROM transaction_overrides WHERE transaction_id = ?").run(transactionId);
    return;
  }
  db.prepare(`
    INSERT INTO transaction_overrides
      (transaction_id, classification, category_name, exclude_from_spending, note, updated_at)
    VALUES (@id, @classification, @category, @excluded, @note, datetime('now'))
    ON CONFLICT(transaction_id) DO UPDATE SET
      classification=excluded.classification, category_name=excluded.category_name,
      exclude_from_spending=excluded.exclude_from_spending, note=excluded.note, updated_at=excluded.updated_at
  `).run({ id: transactionId, classification: snapshot.classification, category: snapshot.category,
    excluded: snapshot.excludeFromSpending == null ? null : Number(snapshot.excludeFromSpending), note: snapshot.note });
}

export function createChangeBatch(db: SqliteDatabase, input: ChangeBatchInput) {
  if (!input || typeof input.title !== "string" || !Array.isArray(input.changes)) throw validationError("A batch requires a title and changes array.");
  if (!(["dashboard", "advisor", "cli"] as string[]).includes(input.source)) throw validationError(`Invalid change source: ${String(input.source)}`);
  if (input.summary != null && typeof input.summary !== "string") throw validationError("Batch summary must be a string.");
  const title = input.title.trim().replace(/\s+/g, " ");
  if (!title || title.length > 120) throw validationError("Batch title must contain 1 to 120 characters.");
  if (!input.changes.length) throw validationError("A batch must contain at least one change.");
  if (input.changes.length > 500) throw validationError("A batch cannot contain more than 500 changes.");
  if (input.changes.some((change) => !change || typeof change !== "object")) throw validationError("Every batch change must be an object.");

  if (input.createCategories != null && !Array.isArray(input.createCategories)) throw validationError("createCategories must be an array.");
  if ((input.createCategories?.length ?? 0) > 50) throw validationError("A batch cannot create more than 50 categories.");
  if (input.createCategories?.some((value) => typeof value !== "string")) throw validationError("Every new category must be a string.");
  const declared = [...new Set((input.createCategories ?? []).map(normalizeCategoryName))];
  // Everything the draft reads (categories, previews, snapshots, fingerprints) and its insert run in one write
  // transaction, begun at once: another connection, such as a sync from the command line, cannot change a
  // transaction between what the draft shows and the fingerprint Apply checks.
  return db.transaction(() => {
    const categoryMap = new Map<string, string>();
    for (const row of db.prepare("SELECT name FROM categories").all() as Array<{ name: string }>) categoryMap.set(row.name.toLocaleLowerCase(), row.name);
    for (const name of declared) {
      const existing = findCategory(db, name);
      categoryMap.set(name.toLocaleLowerCase(), existing?.name ?? name);
    }

    const seen = new Set<string>();
    const prepared = input.changes.map((change, position) => {
      const transactionId = String(change.transactionId ?? "").trim();
      if (!transactionId) throw validationError("Every change requires a transactionId.");
      if (seen.has(transactionId)) throw validationError(`Duplicate transaction ID: ${transactionId}`);
      seen.add(transactionId);
      const preview = transactionPreview(db, transactionId);
      if (!preview) throw new SaldoError("NOT_FOUND", `Transaction not found: ${transactionId}`, 3, 404, { transactionId });
      const patchKeys = ["category", "classification", "excludeFromSpending", "note"].filter((key) => has(change, key));
      if (!patchKeys.length) throw validationError(`Transaction ${transactionId} has no requested changes.`);
      const before = currentSnapshot(db, transactionId);
      const after = targetSnapshot(before, change, categoryMap);
      if (snapshotEqual(before, after)) throw validationError(`Transaction ${transactionId} would not change.`);
      return { transactionId, position, before, after, preview: { ...preview, inputFingerprint: ledgerFingerprint(db, transactionId), fingerprintVersion: LEDGER_FINGERPRINT_VERSION, before: {
        category: preview.category, classification: preview.classification,
        excludeFromSpending: Boolean(preview.excludeFromSpending), note: before.note,
      }, after: effectiveAfter(preview, after) } };
    });

    const id = randomUUID();
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO change_batches
        (id, title, summary, source, status, created_categories_json, session_id, assistant_message_id, created_at)
      VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)
    `).run(id, title, input.summary?.trim().slice(0, 500) || null, input.source, JSON.stringify(declared), input.sessionId ?? null, input.assistantMessageId ?? null, createdAt);
    const insert = db.prepare(`
      INSERT INTO change_batch_items (batch_id, transaction_id, position, before_json, after_json, preview_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const item of prepared) insert.run(id, item.transactionId, item.position, JSON.stringify(item.before), JSON.stringify(item.after), JSON.stringify(item.preview));
    return getChangeBatch(db, id)!;
  }).immediate();
}

// --- Re-attachment batches ---------------------------------------------------
// A re-attachment puts the archived decisions of a transaction sync removed
// onto the transaction the bank re-issued it as (see reattachment.ts). Each
// item's before and after are the new transaction's override snapshots, as for
// any batch, and its preview carries the plan: which archived rows of which
// kinds go back, and which stay archived and why.

function requireSnapshot(db: SqliteDatabase, transactionId: string, expected: OverrideSnapshot) {
  if (!snapshotEqual(currentSnapshot(db, transactionId), expected)) throw new SaldoError("CONFLICT", `Transaction override differs from the batch's record: ${transactionId}`, 4, 409, { transactionId });
}

function overrideSnapshotOf(row: Record<string, unknown>): OverrideSnapshot {
  const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
  const excluded = row.exclude_from_spending;
  const snapshot: OverrideSnapshot = { exists: true, classification: text(row.classification) as Classification | null, category: text(row.category_name),
    excludeFromSpending: excluded === null || excluded === undefined ? null : Boolean(Number(excluded)), note: text(row.note) };
  return snapshot.classification == null && snapshot.category == null && snapshot.excludeFromSpending == null && snapshot.note == null ? { ...emptySnapshot(), exists: true } : snapshot;
}

/** Draft one audited batch that re-attaches the archived decisions of the
 * given candidates. Nothing changes until the batch is applied. */
export function createReattachmentBatch(db: SqliteDatabase, input: { candidateIds: number[]; title?: string; source?: ChangeSource }) {
  validateCandidateIds(input.candidateIds);
  // Read and written in one write transaction, begun at once, as createChangeBatch does and for the same reason.
  return db.transaction(() => draftReattachment(db, input)).immediate();
}

function draftReattachment(db: SqliteDatabase, input: { candidateIds: number[]; title?: string; source?: ChangeSource }) {
  const plans = input.candidateIds.map((candidateId) => planReattachment(db, candidateId));
  const claimed = new Map<string, number>();
  for (const plan of plans) {
    for (const transactionId of [plan.fromTransactionId, plan.transactionId]) {
      const other = claimed.get(transactionId);
      if (other !== undefined) throw validationError(`Candidates ${other} and ${plan.candidateId} compete for transaction ${transactionId}; draft only the one you choose.`);
      claimed.set(transactionId, plan.candidateId);
    }
    if (!plan.overlays.length) throw validationError(`Candidate ${plan.candidateId} has nothing that can be re-attached.`, { candidateId: plan.candidateId, unavailable: plan.unavailable });
    const draft = db.prepare("SELECT b.id FROM reattachment_candidates c JOIN change_batches b ON b.id=c.batch_id WHERE c.id=? AND b.status='draft'").get(plan.candidateId) as { id: string } | undefined;
    if (draft) throw new SaldoError("CONFLICT", `Candidate ${plan.candidateId} already has a draft batch: ${draft.id}. Apply or discard it first.`, 4, 409, { candidateId: plan.candidateId, batchId: draft.id });
  }
  const prepared = plans.map((plan, position) => {
    const preview = transactionPreview(db, plan.transactionId);
    if (!preview) throw new SaldoError("NOT_FOUND", `Transaction not found: ${plan.transactionId}`, 3, 404, { transactionId: plan.transactionId });
    const before = currentSnapshot(db, plan.transactionId);
    const override = plannedOverride(plan);
    const after = override ? overrideSnapshotOf(override) : before;
    return { transactionId: plan.transactionId, position, before, after, preview: { ...preview, inputFingerprint: ledgerFingerprint(db, plan.transactionId), fingerprintVersion: LEDGER_FINGERPRINT_VERSION,
      before: { category: preview.category, classification: preview.classification, excludeFromSpending: Boolean(preview.excludeFromSpending), note: before.note },
      after: effectiveAfter(preview, after), reattach: plan } };
  });
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const title = input.title?.trim() || `Re-attach decisions to ${plans.length} re-issued transaction${plans.length === 1 ? "" : "s"}`;
  db.transaction(() => {
    db.prepare("INSERT INTO change_batches (id, title, summary, source, status, created_categories_json, created_at) VALUES (?, ?, ?, ?, 'draft', '[]', ?)")
      .run(id, title.slice(0, 120), `Re-attachment candidates ${input.candidateIds.join(", ")}`.slice(0, 500), input.source ?? "cli", createdAt);
    const insert = db.prepare("INSERT INTO change_batch_items (batch_id, transaction_id, position, before_json, after_json, preview_json) VALUES (?, ?, ?, ?, ?, ?)");
    for (const item of prepared) insert.run(id, item.transactionId, item.position, JSON.stringify(item.before), JSON.stringify(item.after), JSON.stringify(item.preview));
    const link = db.prepare("UPDATE reattachment_candidates SET batch_id=?, updated_at=? WHERE id=?");
    for (const plan of plans) link.run(id, createdAt, plan.candidateId);
  })();
  return getChangeBatch(db, id)!;
}

/** The declared categories that applying creates: each one no category matches as findCategory looks it up (SQLite's
 * NOCASE, which folds only A to Z, so "Épargne" and "épargne" are two), once each under the same comparison. Apply
 * creates exactly these, and a draft reports them as pending, so what a person approves is what Apply does. */
function categoriesToCreate(db: SqliteDatabase, declared: string[]) {
  const same = db.prepare("SELECT ? = ? COLLATE NOCASE AS same");
  const created: string[] = [];
  for (const name of declared) {
    if (findCategory(db, name) || created.some((other) => (same.get(other, name) as { same: number }).same)) continue;
    created.push(name);
  }
  return created;
}

export function getChangeBatch(db: SqliteDatabase, id: string): ChangeBatch | null {
  const row = db.prepare(`
    SELECT id, title, summary, source, status, created_categories_json AS createdCategoriesJson,
      session_id AS sessionId, assistant_message_id AS assistantMessageId,
      created_at AS createdAt, applied_at AS appliedAt, undone_at AS undoneAt, discarded_at AS discardedAt
    FROM change_batches WHERE id = ?
  `).get(id) as Omit<ChangeBatch, "createdCategories" | "pendingCategories" | "items"> & { createdCategoriesJson: string } | undefined;
  if (!row) return null;
  const { createdCategoriesJson, ...batch } = row;
  const items = db.prepare(`SELECT transaction_id AS transactionId, before_json AS beforeJson, after_json AS afterJson, preview_json AS previewJson FROM change_batch_items WHERE batch_id = ? ORDER BY position`).all(id) as Array<Record<string, unknown>>;
  const createdCategories = parseJson<string[]>(createdCategoriesJson);
  return {
    ...batch,
    createdCategories,
    pendingCategories: batch.status === "draft" ? categoriesToCreate(db, createdCategories) : [],
    items: items.map((item) => ({ transactionId: String(item.transactionId), before: parseJson<OverrideSnapshot>(item.beforeJson), after: parseJson<OverrideSnapshot>(item.afterJson), preview: parseJson<Record<string, unknown>>(item.previewJson) })),
  };
}

export function listChangeBatches(db: SqliteDatabase, filters: { status?: string; source?: string; limit?: number } = {}) {
  const limit = Math.min(200, Math.max(1, filters.limit ?? 50));
  return db.prepare(`
    SELECT b.id, b.title, b.summary, b.source, b.status, b.created_at AS createdAt, b.applied_at AS appliedAt,
      b.undone_at AS undoneAt, b.discarded_at AS discardedAt, COUNT(i.transaction_id) AS changeCount
    FROM change_batches b LEFT JOIN change_batch_items i ON i.batch_id = b.id
    WHERE (@status IS NULL OR b.status = @status) AND (@source IS NULL OR b.source = @source)
    GROUP BY b.id ORDER BY b.created_at DESC LIMIT @limit
  `).all({ status: filters.status ?? null, source: filters.source ?? null, limit });
}

function requireBatch(db: SqliteDatabase, id: string) {
  const batch = getChangeBatch(db, id);
  if (!batch) throw new SaldoError("NOT_FOUND", `Change batch not found: ${id}`);
  return batch;
}

// Previews store the ledger fingerprint they were made from. A preview with no
// fingerprint predates fingerprinting and relies on the override snapshot
// check alone. A fingerprint without the current scheme version came from the
// retired planning-aware scheme (version 1); it cannot be recomputed in core,
// so the draft must be recreated rather than applied unverified.
function verifyPreviewFingerprint(db: SqliteDatabase, batchId: string, item: ChangeBatch["items"][number]) {
  const expected = item.preview.inputFingerprint;
  if (!expected) return;
  if (item.preview.fingerprintVersion !== LEDGER_FINGERPRINT_VERSION) {
    throw new SaldoError("CONFLICT", `Draft ${batchId} was previewed with an older fingerprint scheme, so transaction ${item.transactionId} cannot be verified. Discard this draft and create a fresh one.`,
      4, 409, { batchId, transactionId: item.transactionId, fingerprintVersion: item.preview.fingerprintVersion ?? 1 });
  }
  if (ledgerFingerprint(db, item.transactionId) !== expected) throw new SaldoError("CONFLICT", `Transaction evidence changed after preview: ${item.transactionId}`);
}

export function applyChangeBatch(db: SqliteDatabase, id: string) {
  const batch = requireBatch(db, id);
  if (batch.status !== "draft") throw new SaldoError("CONFLICT", `Only draft batches can be applied; this batch is ${batch.status}.`);
  db.transaction(() => {
    for (const item of batch.items) {
      verifyPreviewFingerprint(db, batch.id, item);
      if (!snapshotEqual(currentSnapshot(db, item.transactionId), item.before)) throw new SaldoError("CONFLICT", `Transaction changed after preview: ${item.transactionId}`, 4, 409, { transactionId: item.transactionId });
    }
    const created = categoriesToCreate(db, batch.createdCategories);
    for (const category of created) createCategory(db, category);
    const appliedAt = new Date().toISOString();
    for (const item of batch.items) {
      const reattach = reattachmentOf(item.preview);
      if (!reattach) { writeSnapshot(db, item.transactionId, item.after); continue; }
      applyReattachment(db, reattach, batch.id, appliedAt);
      requireSnapshot(db, item.transactionId, item.after);
    }
    // Still a draft as it is marked applied, or nothing is: another connection may have discarded it meanwhile.
    if (db.prepare("UPDATE change_batches SET status='applied', applied_at=?, created_categories_json=? WHERE id=? AND status='draft'")
      .run(appliedAt, JSON.stringify(created), id).changes !== 1) throw new SaldoError("CONFLICT", `Only draft batches can be applied; this batch is ${requireBatch(db, id).status}.`);
  })();
  return getChangeBatch(db, id)!;
}

// --- Batch guards ------------------------------------------------------------
// A guard says that `owner` applied this batch as part of a larger operation
// and must undo it itself. Core neither knows nor names the owners: each one
// stores the message a refused undo shows, and presents its owner to undo.

export type ChangeBatchGuard = { batchId: string; owner: string; message: string; createdAt: string };

/** Guards on a batch, in the order a refused undo reports them: oldest first,
 * then in insertion order. */
export function listChangeBatchGuards(db: SqliteDatabase, batchId: string): ChangeBatchGuard[] {
  return db.prepare(`SELECT batch_id AS batchId, owner, message, created_at AS createdAt
    FROM change_batch_guards WHERE batch_id = ? ORDER BY created_at, rowid`).all(batchId) as ChangeBatchGuard[];
}

/** Guard a batch for `owner`. Call it in the transaction that links the batch,
 * so the batch is never applied and unguarded. Re-adding replaces the message. */
export function addChangeBatchGuard(db: SqliteDatabase, batchId: string, owner: string, message: string) {
  if (!owner.trim()) throw validationError("A batch guard requires an owner.");
  if (!message.trim()) throw validationError("A batch guard requires a message.");
  requireBatch(db, batchId);
  db.prepare(`INSERT INTO change_batch_guards (batch_id, owner, message, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (batch_id, owner) DO UPDATE SET message = excluded.message`).run(batchId, owner, message, new Date().toISOString());
}

/** Release `owner`'s guard on a batch. Returns whether one was removed. A
 * ledger that predates guards has none to remove. */
export function removeChangeBatchGuard(db: SqliteDatabase, batchId: string, owner: string): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='change_batch_guards'").get()) return false;
  return db.prepare("DELETE FROM change_batch_guards WHERE batch_id = ? AND owner = ?").run(batchId, owner).changes > 0;
}

export type UndoChangeBatchOptions = {
  /** The guard owner the caller undoes on behalf of. Its own guard does not
   * block the undo and is released with it; every other guard still does. */
  owner?: string;
};

export function undoChangeBatch(db: SqliteDatabase, id: string, options: UndoChangeBatchOptions = {}) {
  const batch = requireBatch(db, id);
  if (batch.status !== "applied") throw new SaldoError("CONFLICT", `Only applied batches can be undone; this batch is ${batch.status}.`);
  const blocking = listChangeBatchGuards(db, id).find((guard) => guard.owner !== options.owner);
  if (blocking) throw new SaldoError("CONFLICT", blocking.message);
  db.transaction(() => {
    if (options.owner !== undefined) removeChangeBatchGuard(db, id, options.owner);
    for (const item of batch.items) {
      if (!snapshotEqual(currentSnapshot(db, item.transactionId), item.after)) throw new SaldoError("CONFLICT", `Transaction changed after this batch was applied: ${item.transactionId}`, 4, 409, { transactionId: item.transactionId });
    }
    const undoneAt = new Date().toISOString();
    for (const item of [...batch.items].reverse()) {
      const reattach = reattachmentOf(item.preview);
      if (!reattach) { writeSnapshot(db, item.transactionId, item.before); continue; }
      undoReattachment(db, reattach, undoneAt);
      requireSnapshot(db, item.transactionId, item.before);
    }
    // Only categories this batch created, and only while nothing else refers to them.
    for (const category of batch.createdCategories) {
      const inUse = db.prepare("SELECT 1 FROM transaction_overrides WHERE category_name = ? COLLATE NOCASE LIMIT 1").get(category)
        ?? db.prepare("SELECT 1 FROM transactions WHERE category_name = ? COLLATE NOCASE LIMIT 1").get(category);
      if (!inUse) db.prepare("DELETE FROM categories WHERE name = ? COLLATE NOCASE").run(category);
    }
    db.prepare("UPDATE change_batches SET status='undone', undone_at=? WHERE id=?").run(undoneAt, id);
  })();
  return getChangeBatch(db, id)!;
}

export function discardChangeBatch(db: SqliteDatabase, id: string) {
  requireBatch(db, id);
  // In one statement, so a batch applied meanwhile on another connection is never marked discarded.
  if (db.prepare("UPDATE change_batches SET status='discarded', discarded_at=? WHERE id=? AND status='draft'").run(new Date().toISOString(), id).changes !== 1) {
    throw new SaldoError("CONFLICT", `Only draft batches can be discarded; this batch is ${requireBatch(db, id).status}.`);
  }
  return getChangeBatch(db, id)!;
}

/** Mark one batch discarded if it is still a draft, and touch nothing else: no view, no override, no category. It
 * works on a ledger whatever its schema version, since `change_batches` and these columns are in every one. Returns
 * the batch's status afterwards (`discarded` when this or an earlier discard did it), or null when there is no such
 * batch. */
export function discardDraft(db: SqliteDatabase, id: string): ChangeBatch["status"] | null {
  db.prepare("UPDATE change_batches SET status='discarded', discarded_at=? WHERE id=? AND status='draft'").run(new Date().toISOString(), id);
  return (db.prepare("SELECT status FROM change_batches WHERE id=?").get(id) as { status: ChangeBatch["status"] } | undefined)?.status ?? null;
}

/** Discard every draft the desktop chat left behind in an earlier run: the advisor's drafts, which only the chat's
 * drafting tool makes, and which no window can show once that run has ended, since chats are not saved. Drafts an
 * older advisor recorded with a session or message are left alone. Status only, as `discardDraft`. Returns how many. */
export function discardAdvisorDrafts(db: SqliteDatabase): number {
  return db.prepare(`UPDATE change_batches SET status='discarded', discarded_at=?
    WHERE source='advisor' AND status='draft' AND session_id IS NULL AND assistant_message_id IS NULL`).run(new Date().toISOString()).changes;
}

export function applySingleChange(db: SqliteDatabase, transactionId: string, patch: OverridePatch, source: ChangeSource, title?: string) {
  const batch = createChangeBatch(db, { title: title ?? `Edit transaction ${transactionId}`, source, changes: [{ transactionId, ...patch }] });
  return applyChangeBatch(db, batch.id);
}

export function resetTransaction(db: SqliteDatabase, transactionId: string, source: ChangeSource) {
  const before = currentSnapshot(db, transactionId);
  if (!before.exists) throw validationError(`Transaction ${transactionId} has no override to reset.`);
  return applySingleChange(db, transactionId, { classification: null, category: null, excludeFromSpending: null, note: null }, source, `Reset transaction ${transactionId}`);
}
