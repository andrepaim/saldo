import assert from "node:assert/strict";
import fs from "node:fs";
import { beforeEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import { applyChangeBatch, createChangeBatch, createReattachmentBatch, getChangeBatch, undoChangeBatch } from "../src/changes.js";
import type { SqliteDatabase } from "../src/database.js";
import { migrateDatabase } from "../src/migrations.js";
import { parsePythonJson, PluggyClient } from "../src/pluggy.js";
import { dismissReattachmentCandidate, listReattachmentCandidates, reattachmentSummary } from "../src/reattachment.js";
import { runSync } from "../src/sync.js";
import { encodeResponses, LEGACY_SCHEMA, stubFetch } from "./fixtures/sync-harness.js";

// A bank re-issues a pending transaction under a new ID when it posts (T3.C12).
// Every name, description and amount is invented.

const posted = (id: string, date: string, description: string, amount: number, status = "POSTED") => ({
  id, date, description, amount, category: { id: "category", description: "Shopping" }, type: amount < 0 ? "DEBIT" : "CREDIT", status,
});

function client(transactions: unknown[]) {
  const responses = {
    "/items/item": { body: { id: "item", status: "UPDATED", connector: { id: 1, name: "Bank" } } },
    "/consents?itemId=item": { body: { results: [] } },
    "/identity?itemId=item": { status: 404, text: "" },
    "/accounts?itemId=item": { body: { results: [{ id: "account" }] } },
    "/accounts/account": { body: { id: "account", type: "BANK", name: "Checking", balance: 100 } },
    "/v2/transactions?accountId=account": { body: { results: transactions, next: null } },
    "/investments?itemId=item&page=1&pageSize=500": { body: { results: [] } },
    "/loans?itemId=item": { body: { results: [] } },
  };
  return new PluggyClient({ apiKey: "test-key", fetchImpl: stubFetch(encodeResponses(responses), []), sleep: async () => undefined, parseJson: parsePythonJson });
}

const sync = (db: SqliteDatabase, transactions: unknown[]) => runSync({ db, client: client(transactions), itemIds: ["item"], incremental: true });

/** A ledger with core's tables, the engine's plan tables (from the old single
 * schema) and one more owner's overlay table, so re-attachment is shown to be
 * generic over the kinds the archive holds. */
function ledger() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(fs.readFileSync(LEGACY_SCHEMA, "utf8"));
  migrateDatabase(db);
  db.exec(`
    CREATE TABLE later_owner_labels (transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE, label TEXT NOT NULL, weight REAL);
    INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', 'old-sync');
    INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('account', 'item', 'BANK', 'Checking', '{}', 'old-sync');
    INSERT INTO categories (name, source, created_at) VALUES ('Groceries', 'user', '2026-08-01');
    INSERT INTO plan_months (month, created_at) VALUES ('2026-08', '2026-08-01');
    INSERT INTO plan_month_lines (id, month, name, direction, scope, mode, baseline_amount, current_amount, created_at, updated_at)
      VALUES ('line-food', '2026-08', 'Food', 'expense', 'household', 'variable', 100, 100, '2026-08-01', '2026-08-01');
    INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES ('2026-08-15T11:20:00+00:00', '2026-08-15T11:20:00+00:00', 'completed', '["item"]');
  `);
  return db;
}

function corrected(db: SqliteDatabase, id: string, date: string, description: string, amount: number) {
  db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES (?, 'account', ?, ?, ?, 'Shopping', 'DEBIT', 'PENDING', '{}', 'old-sync')")
    .run(id, date, description, amount);
  db.prepare("INSERT INTO transaction_overrides (transaction_id, classification, category_name, exclude_from_spending, note, updated_at) VALUES (?, 'expense', 'Groceries', 0, 'Weekly shop', '2026-08-12T09:00:00.000Z')").run(id);
}

const overlaysOf = (db: SqliteDatabase, id: string) => ({
  override: db.prepare("SELECT classification, category_name AS category, exclude_from_spending AS excluded, note, updated_at AS updatedAt FROM transaction_overrides WHERE transaction_id=?").get(id),
  plan: db.prepare("SELECT month, line_id AS line FROM plan_transaction_assignments WHERE transaction_id=?").get(id),
  label: db.prepare("SELECT label, weight FROM later_owner_labels WHERE transaction_id=?").get(id),
});
const archived = (db: SqliteDatabase) => db.prepare("SELECT id, kind, payload_json AS payload, restored_at AS restoredAt FROM detached_overlays ORDER BY id").all() as Array<{ id: number; kind: string; payload: string; restoredAt: string | null }>;

describe("re-attaching corrections to a re-issued transaction", () => {
  let db: SqliteDatabase;
  beforeEach(() => { db = ledger(); });

  it("records a candidate for a pending-to-posted re-issue, applies it only through an approved batch, and undoes it", async () => {
    corrected(db, "pending-1", "2026-08-11T10:00:00.000Z", "Mercado Exemplo", -30.5);
    db.exec(`
      INSERT INTO plan_transaction_assignments (transaction_id, month, line_id, created_at) VALUES ('pending-1', '2026-08', 'line-food', '2026-08-12');
      INSERT INTO later_owner_labels (transaction_id, label, weight) VALUES ('pending-1', 'checked', 0.5);
    `);
    const original = overlaysOf(db, "pending-1");

    // The bank drops the pending row and serves the posted one under a new ID.
    const result = await sync(db, [posted("posted-1", "2026-08-13T00:00:00.000Z", "  MERCADO   exemplo ", -30.5)]);
    assert.equal(result.counts.transactions_deleted, 1);
    assert.equal(result.counts.overlays_detached, 3);
    assert.equal(result.counts.reattachment_candidates, 1);
    // Never re-attached automatically.
    assert.deepEqual(overlaysOf(db, "posted-1"), { override: undefined, plan: undefined, label: undefined });
    assert.deepEqual(reattachmentSummary(db), { ready: 1, ambiguous: 0, stale: 0 });
    const [candidate] = listReattachmentCandidates(db);
    assert.equal(candidate.state, "ready");
    assert.equal(candidate.removedTransactionId, "pending-1");
    assert.equal(candidate.newTransactionId, "posted-1");
    assert.deepEqual(candidate.archived, { later_owner_labels: 1, plan_transaction_assignments: 1, transaction_overrides: 1 });
    assert.equal(candidate.removed.status, "PENDING");
    const archiveBefore = archived(db);

    // Draft and preview: nothing changes yet.
    const draft = createReattachmentBatch(db, { candidateIds: [candidate.id] });
    assert.equal(draft.status, "draft");
    assert.equal(draft.items.length, 1);
    const [item] = draft.items;
    assert.equal(item.transactionId, "posted-1");
    assert.deepEqual(item.before, { exists: false, classification: null, category: null, excludeFromSpending: null, note: null });
    assert.deepEqual(item.after, { exists: true, classification: "expense", category: "Groceries", excludeFromSpending: false, note: "Weekly shop" });
    const plan = item.preview.reattach as { fromTransactionId: string; overlays: Array<{ kind: string }>; unavailable: unknown[] };
    assert.equal(plan.fromTransactionId, "pending-1");
    assert.deepEqual(plan.overlays.map((overlay) => overlay.kind).sort(), ["later_owner_labels", "plan_transaction_assignments", "transaction_overrides"]);
    assert.deepEqual(plan.unavailable, []);
    assert.deepEqual(overlaysOf(db, "posted-1"), { override: undefined, plan: undefined, label: undefined });
    assert.deepEqual(archived(db), archiveBefore);

    // Apply: every kind is back on the new ID, exactly as archived.
    applyChangeBatch(db, draft.id);
    assert.deepEqual(overlaysOf(db, "posted-1"), original);
    assert.ok(archived(db).every((entry) => entry.restoredAt !== null));
    assert.equal(listReattachmentCandidates(db, { all: true })[0].state, "applied");
    assert.deepEqual(reattachmentSummary(db), { ready: 0, ambiguous: 0, stale: 0 });
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

    // Undo: the new ID is bare again and the archive is as it was.
    undoChangeBatch(db, draft.id);
    assert.equal(getChangeBatch(db, draft.id)?.status, "undone");
    assert.deepEqual(overlaysOf(db, "posted-1"), { override: undefined, plan: undefined, label: undefined });
    assert.deepEqual(archived(db), archiveBefore);
    assert.deepEqual(reattachmentSummary(db), { ready: 1, ambiguous: 0, stale: 0 });
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });

  it("leaves an ambiguous case with two candidates for the owner, with nothing applied", async () => {
    corrected(db, "pending-2", "2026-08-11T10:00:00.000Z", "Farmacia Exemplo", -12);
    await sync(db, [posted("posted-2a", "2026-08-12T00:00:00.000Z", "Farmacia Exemplo", -12), posted("posted-2b", "2026-08-13T00:00:00.000Z", "Farmacia Exemplo", -12)]);
    const candidates = listReattachmentCandidates(db);
    assert.deepEqual(candidates.map((candidate) => [candidate.newTransactionId, candidate.state]), [["posted-2a", "ambiguous"], ["posted-2b", "ambiguous"]]);
    assert.deepEqual(reattachmentSummary(db), { ready: 0, ambiguous: 2, stale: 0 });
    assert.throws(() => createReattachmentBatch(db, { candidateIds: candidates.map((candidate) => candidate.id) }), /compete for transaction pending-2/);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM change_batches").get() as { count: number }).count, 0);
    assert.equal(overlaysOf(db, "posted-2a").override, undefined);
    assert.equal(overlaysOf(db, "posted-2b").override, undefined);
    assert.ok(archived(db).every((entry) => entry.restoredAt === null));

    // The owner may choose one by ID; the other then goes stale.
    const chosen = createReattachmentBatch(db, { candidateIds: [candidates[1].id] });
    applyChangeBatch(db, chosen.id);
    assert.equal((overlaysOf(db, "posted-2b").override as { note: string }).note, "Weekly shop");
    assert.equal(overlaysOf(db, "posted-2a").override, undefined);
    assert.equal(listReattachmentCandidates(db)[0].state, "stale");
  });

  it("matches a re-issue that arrives in a later sync than the removal", async () => {
    corrected(db, "pending-x", "2026-08-11T10:00:00.000Z", "Mercado Exemplo", -30.5);
    db.exec("INSERT INTO plan_transaction_assignments (transaction_id, month, line_id, created_at) VALUES ('pending-x', '2026-08', 'line-food', '2026-08-12')");
    // Sync 1: the pending row is gone and nothing replaces it yet.
    let result = await sync(db, []);
    assert.equal(result.counts.transactions_deleted, 1);
    assert.equal(result.counts.reattachment_candidates, 0);
    // Sync 2: the posted row appears under a new ID.
    result = await sync(db, [posted("posted-x", "2026-08-14T00:00:00.000Z", "Mercado Exemplo", -30.5)]);
    assert.equal(result.counts.reattachment_candidates, 1);
    const [candidate] = listReattachmentCandidates(db);
    assert.deepEqual([candidate.removedTransactionId, candidate.newTransactionId, candidate.state], ["pending-x", "posted-x", "ready"]);
    assert.deepEqual(candidate.removed, { date: "2026-08-11T10:00:00.000Z", description: "Mercado Exemplo", amount: -30.5, type: "DEBIT", status: "PENDING" });
    assert.equal(overlaysOf(db, "posted-x").override, undefined);
    // Applied only through the audited batch, as for a same-sync re-issue.
    applyChangeBatch(db, createReattachmentBatch(db, { candidateIds: [candidate.id] }).id);
    assert.equal((overlaysOf(db, "posted-x").plan as { line: string }).line, "line-food");
  });

  it("does not match a later re-issue dated outside the window", async () => {
    corrected(db, "pending-y", "2026-08-11T10:00:00.000Z", "Mercado Exemplo", -30.5);
    await sync(db, []);
    const result = await sync(db, [posted("posted-y", "2026-08-16T12:00:00.000Z", "Mercado Exemplo", -30.5)]);
    assert.equal(result.counts.reattachment_candidates, 0);
    assert.deepEqual(listReattachmentCandidates(db, { all: true }), []);
  });

  it("does not match against an archive already restored to its own ID", async () => {
    corrected(db, "pending-z", "2026-08-11T10:00:00.000Z", "Mercado Exemplo", -30.5);
    await sync(db, []);
    // The same ID returns and gets its decisions back...
    let result = await sync(db, [posted("pending-z", "2026-08-11T10:00:00.000Z", "Mercado Exemplo", -30.5, "PENDING")]);
    assert.equal(result.counts.overlays_restored, 1);
    // ...so a look-alike arriving later, or alongside it, is no candidate.
    result = await sync(db, [posted("pending-z", "2026-08-11T10:00:00.000Z", "Mercado Exemplo", -30.5, "PENDING"), posted("posted-z", "2026-08-12T00:00:00.000Z", "Mercado Exemplo", -30.5)]);
    assert.equal(result.counts.reattachment_candidates, 0);
    assert.deepEqual(listReattachmentCandidates(db, { all: true }), []);
  });

  it("does not match against an archive whose decisions were already re-attached", async () => {
    corrected(db, "pending-w", "2026-08-11T10:00:00.000Z", "Mercado Exemplo", -30.5);
    await sync(db, [posted("posted-w1", "2026-08-12T00:00:00.000Z", "Mercado Exemplo", -30.5)]);
    const [candidate] = listReattachmentCandidates(db);
    applyChangeBatch(db, createReattachmentBatch(db, { candidateIds: [candidate.id] }).id);
    const result = await sync(db, [posted("posted-w1", "2026-08-12T00:00:00.000Z", "Mercado Exemplo", -30.5), posted("posted-w2", "2026-08-13T00:00:00.000Z", "Mercado Exemplo", -30.5)]);
    assert.equal(result.counts.reattachment_candidates, 0);
    assert.deepEqual(listReattachmentCandidates(db).map((entry) => entry.id), []);
  });

  it("never offers a candidate on amount alone, across accounts, or too many days apart", async () => {
    corrected(db, "pending-3", "2026-08-11T10:00:00.000Z", "Padaria Exemplo", -8);
    const result = await sync(db, [
      posted("other-description", "2026-08-11T12:00:00.000Z", "Livraria Exemplo", -8),
      posted("other-direction", "2026-08-11T12:00:00.000Z", "Padaria Exemplo", 8),
      posted("too-late", "2026-08-17T12:00:00.000Z", "Padaria Exemplo", -8),
      posted("other-amount", "2026-08-11T12:00:00.000Z", "Padaria Exemplo", -8.5),
    ]);
    assert.equal(result.counts.transactions_deleted, 1);
    assert.equal(result.counts.reattachment_candidates, 0);
    assert.deepEqual(listReattachmentCandidates(db), []);
  });

  it("does not offer a removed transaction without archived decisions, and lets the owner dismiss a candidate", async () => {
    db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, transaction_type, status, raw_json, synced_at) VALUES ('bare', 'account', '2026-08-11', 'Banca Exemplo', -3, 'DEBIT', 'PENDING', '{}', 'old-sync')").run();
    corrected(db, "pending-4", "2026-08-11T10:00:00.000Z", "Posto Exemplo", -50);
    const result = await sync(db, [posted("bare-posted", "2026-08-12", "Banca Exemplo", -3), posted("posted-4", "2026-08-12", "Posto Exemplo", -50)]);
    assert.equal(result.counts.reattachment_candidates, 1);
    const [candidate] = listReattachmentCandidates(db);
    assert.equal(dismissReattachmentCandidate(db, candidate.id).state, "dismissed");
    assert.deepEqual(listReattachmentCandidates(db), []);
    assert.throws(() => createReattachmentBatch(db, { candidateIds: [candidate.id] }), /Only open candidates/);
  });

  it("keeps what cannot go back archived, refuses a stale preview, and leaves ordinary batches alone", async () => {
    corrected(db, "pending-5", "2026-08-11T10:00:00.000Z", "Feira Exemplo", -20);
    db.exec("INSERT INTO plan_transaction_assignments (transaction_id, month, line_id, created_at) VALUES ('pending-5', '2026-08', 'line-food', '2026-08-12')");
    await sync(db, [posted("posted-5", "2026-08-12", "Feira Exemplo", -20)]);
    // The owner corrected the new transaction already: its own override wins.
    const own = applyChangeBatch(db, createChangeBatch(db, { title: "Own", source: "cli", changes: [{ transactionId: "posted-5", note: "Set by hand" }] }).id);
    const [candidate] = listReattachmentCandidates(db);
    const draft = createReattachmentBatch(db, { candidateIds: [candidate.id] });
    const plan = draft.items[0].preview.reattach as { overlays: Array<{ kind: string }>; unavailable: Array<{ kind: string; reason: string }> };
    assert.deepEqual(plan.overlays.map((overlay) => overlay.kind), ["plan_transaction_assignments"]);
    assert.deepEqual(plan.unavailable.map((entry) => [entry.kind, entry.reason]), [["transaction_overrides", "already-set"]]);
    assert.throws(() => createReattachmentBatch(db, { candidateIds: [candidate.id] }), /already has a draft batch/);
    // Evidence changes after preview: the batch refuses to apply.
    db.prepare("DELETE FROM plan_month_lines WHERE id='line-food'").run();
    assert.throws(() => applyChangeBatch(db, draft.id), /no longer fits|changed after preview/);
    assert.equal(getChangeBatch(db, draft.id)?.status, "draft");
    assert.equal(getChangeBatch(db, own.id)?.status, "applied");
  });
});

// A card installment the bank first projected as a future-dated pending row
// and later issued as posted, with the real bill date, under a new ID. Shaped
// like the evidence from a real full sync (counts and structure only); the
// purchase, store and amounts are invented.
describe("re-attaching corrections to a re-issued card installment", () => {
  let db: SqliteDatabase;
  beforeEach(() => { db = ledger(); });

  const card = (purchaseDate: string | null, installmentNumber: number | null, totalInstallments: number | null) => ({ creditCardMetadata: { purchaseDate, installmentNumber, totalInstallments } });
  const marker = (k: number, n: number) => `${String(k).padStart(2, "0")}/${String(n).padStart(2, "0")}`;
  const installment = (id: string, date: string, k: number, n: number, options: { description?: string; purchaseDate?: string } = {}) => ({
    ...posted(id, date, options.description ?? `Loja Exemplo ${marker(k, n)}`, -50),
    ...card(options.purchaseDate ?? "2026-06-15T00:00:00.000Z", k, n),
  });
  /** The projected pending installment k/n, corrected by the owner. */
  function projected(id: string, date: string, k: number, n: number, description = `Loja Exemplo ${marker(k, n)}`) {
    db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES (?, 'account', ?, ?, -50, 'Shopping', 'DEBIT', 'PENDING', ?, 'old-sync')")
      .run(id, date, description, JSON.stringify(card("2026-06-15T00:00:00.000Z", k, n)));
    db.prepare("INSERT INTO transaction_overrides (transaction_id, classification, category_name, note, updated_at) VALUES (?, 'expense', 'Groceries', 'Split with a friend', '2026-08-12T09:00:00.000Z')").run(id);
  }
  const pairs = () => listReattachmentCandidates(db, { all: true }).map((candidate) => [candidate.removedTransactionId, candidate.newTransactionId, candidate.state]);

  it("matches installment k/n posted 36 days earlier, and never the next installment 6 days away", async () => {
    projected("pending-3", "2026-09-20T00:00:00.000Z", 3, 10);
    const result = await sync(db, [
      installment("posted-3", "2026-08-15T00:00:00.000Z", 3, 10),
      installment("posted-4", "2026-09-26T00:00:00.000Z", 4, 10),
    ]);
    assert.equal(result.counts.transactions_deleted, 1);
    assert.equal(result.counts.reattachment_candidates, 1);
    assert.deepEqual(pairs(), [["pending-3", "posted-3", "ready"]]);
    // Still only through the audited batch.
    assert.equal(overlaysOf(db, "posted-3").override, undefined);
    const [candidate] = listReattachmentCandidates(db);
    applyChangeBatch(db, createReattachmentBatch(db, { candidateIds: [candidate.id] }).id);
    assert.equal((overlaysOf(db, "posted-3").override as { note: string }).note, "Split with a friend");
  });

  it("never matches a different installment number, even with the same description and dates a day apart", async () => {
    projected("pending-5", "2026-09-20T00:00:00.000Z", 5, 10, "Loja Exemplo parcelado");
    const result = await sync(db, [installment("posted-6", "2026-09-21T00:00:00.000Z", 6, 10, { description: "Loja Exemplo parcelado" })]);
    assert.equal(result.counts.reattachment_candidates, 0);
    assert.deepEqual(pairs(), []);
  });

  it("never matches a different purchase date or installment count", async () => {
    projected("pending-7", "2026-09-20T00:00:00.000Z", 3, 10);
    const result = await sync(db, [
      installment("other-purchase", "2026-08-15T00:00:00.000Z", 3, 10, { purchaseDate: "2026-06-16T00:00:00.000Z" }),
      installment("other-count", "2026-09-20T00:00:00.000Z", 3, 12, { description: `Loja Exemplo ${marker(3, 10)}` }),
    ]);
    assert.equal(result.counts.reattachment_candidates, 0);
  });

  it("matches the installment when it is posted a sync after the projection disappeared", async () => {
    projected("pending-8", "2026-09-20T00:00:00.000Z", 3, 10);
    assert.equal((await sync(db, [])).counts.reattachment_candidates, 0);
    assert.deepEqual(db.prepare("SELECT card_purchase_date AS purchase, card_installment_number AS k, card_total_installments AS n FROM removed_transactions WHERE transaction_id='pending-8'").get(),
      { purchase: "2026-06-15T00:00:00.000Z", k: 3, n: 10 });
    const result = await sync(db, [installment("posted-8", "2026-08-15T00:00:00.000Z", 3, 10), installment("posted-9", "2026-09-26T00:00:00.000Z", 4, 10)]);
    assert.equal(result.counts.reattachment_candidates, 1);
    assert.deepEqual(pairs(), [["pending-8", "posted-8", "ready"]]);
  });

  it("leaves two posted rows of the same purchase and installment for the owner", async () => {
    projected("pending-10", "2026-09-20T00:00:00.000Z", 3, 10);
    await sync(db, [installment("posted-10a", "2026-08-15T00:00:00.000Z", 3, 10), installment("posted-10b", "2026-08-16T00:00:00.000Z", 3, 10)]);
    assert.deepEqual(pairs(), [["pending-10", "posted-10a", "ambiguous"], ["pending-10", "posted-10b", "ambiguous"]]);
    assert.deepEqual(reattachmentSummary(db), { ready: 0, ambiguous: 2, stale: 0 });
    assert.equal(overlaysOf(db, "posted-10a").override, undefined);
    assert.equal(overlaysOf(db, "posted-10b").override, undefined);
  });

  it("leaves a row archived before the card fields were remembered to the five-day rule", async () => {
    projected("pending-11", "2026-09-20T00:00:00.000Z", 3, 10);
    await sync(db, []);
    // As a row remembered by migration 0004 alone.
    db.prepare("UPDATE removed_transactions SET card_purchase_date=NULL, card_installment_number=NULL, card_total_installments=NULL").run();
    const result = await sync(db, [installment("posted-11", "2026-08-15T00:00:00.000Z", 3, 10)]);
    assert.equal(result.counts.reattachment_candidates, 0);
  });
});
