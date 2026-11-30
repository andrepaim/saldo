import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it, mock } from "node:test";
import Database from "better-sqlite3";
import { connectDatabase, type SqliteDatabase } from "../src/database.js";
import type { SaldoError } from "../src/errors.js";
import { migrateDatabase } from "../src/migrations.js";
import { parsePythonJson, PluggyClient } from "../src/pluggy.js";
import { acquireSyncLock, applyItem, backupLedger, fetchItem, knownItemIds, ledgerFile, liveSyncLockHolder, overlayTables, publicSyncError, runSync, storedSyncError, SYNC_COUNT_KEYS, syncLockPath, transactionDateFrom, type SyncCounts } from "../src/sync.js";
import { diagnoseSaldo } from "../src/doctor.js";
import { encodeResponses, LEGACY_SCHEMA, stubFetch, type RecordedRequest } from "./fixtures/sync-harness.js";
import { lockProcess } from "./fixtures/sync-lock.js";
import type { RecordedResponse } from "./fixtures/sync-scenarios.js";

// Ported from the Python importer's tests, plus the port's own: run
// bookkeeping, the lock, interruption, rollback, full sync and backups. Every
// name and amount is invented.

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-sync-test-"));
// Windows cannot remove a file while a handle is open, and a child process that held the sync lock lets go of
// its handles a moment after it exits, so the removal retries briefly.
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const scratchFile = (name: string) => path.join(scratch, `${Math.random().toString(36).slice(2)}-${name}`);

const counts = (): SyncCounts => Object.fromEntries(SYNC_COUNT_KEYS.map((key) => [key, 0])) as SyncCounts;

const transaction = (id: string, date: string, description: string, amount: number) => ({
  id, date, description, amount, category: { id: "category", description: "Shopping" }, type: "DEBIT", status: "POSTED",
});

type Responses = Record<string, RecordedResponse | RecordedResponse[]>;

/** One Item "item": accounts as given (each with its transactions), plus investments. */
function itemResponses(transactionsByAccount: Record<string, unknown[]>, investments: string[] = []): Responses {
  const responses: Responses = {
    "/items/item": { body: { id: "item", status: "UPDATED", connector: { id: 1, name: "Bank" } } },
    "/consents?itemId=item": { body: { results: [] } },
    "/identity?itemId=item": { status: 404, text: "" },
    "/accounts?itemId=item": { body: { results: Object.keys(transactionsByAccount).map((id) => ({ id })) } },
    "/investments?itemId=item&page=1&pageSize=500": { body: { results: investments.map((id) => ({ id })) } },
    "/loans?itemId=item": { body: { results: [] } },
  };
  for (const [id, transactions] of Object.entries(transactionsByAccount)) {
    responses[`/accounts/${id}`] = { body: { id, type: "BANK", name: id === "account" ? "Checking" : `Account ${id}`, balance: 100 } };
    responses[`/v2/transactions?accountId=${id}`] = { body: { results: transactions, next: null } };
  }
  for (const id of investments) {
    responses[`/investments/${id}`] = { body: { id, type: "FIXED_INCOME", name: "Bond", balance: 50 } };
    responses[`/investments/${id}/transactions?page=1&pageSize=500`] = { body: { results: [] } };
  }
  return responses;
}

function client(responses: Responses, requests: RecordedRequest[] = [], extra: Partial<ConstructorParameters<typeof PluggyClient>[0]> = {}) {
  return new PluggyClient({ apiKey: "test-key", fetchImpl: stubFetch(encodeResponses(responses), requests), sleep: async () => undefined, parseJson: parsePythonJson, ...extra });
}

/** The Python tests' sync_item: fetch one Item, then apply it in a transaction. */
async function syncItem(db: SqliteDatabase, responses: Responses, syncedAt: string, deleteFrom: string | null = null, requests: RecordedRequest[] = []) {
  const snapshot = await fetchItem(client(responses, requests), "item", deleteFrom);
  const result = counts();
  db.transaction(() => applyItem(db, snapshot, syncedAt, result)).immediate();
  return result;
}

/** The ledger the Python importer tests started from: the old single schema with one account and three transactions. */
function legacyLedger(file = ":memory:") {
  const db = file === ":memory:" ? new Database(":memory:") : connectDatabase(file);
  db.pragma("foreign_keys = ON");
  db.exec(fs.readFileSync(LEGACY_SCHEMA, "utf8"));
  migrateDatabase(db);
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', 'old-sync')").run();
  db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('account', 'item', 'BANK', 'Checking', '{}', 'old-sync')").run();
  const insert = db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES (?, 'account', ?, ?, ?, 'Shopping', 'DEBIT', 'POSTED', '{}', 'old-sync')");
  for (const row of [["old", "2026-01-10", "Old history", -10], ["updated", "2026-08-10", "Before update", -20], ["deleted", "2026-08-11", "Removed upstream", -30]] as const) insert.run(...row);
  return db;
}

describe("incremental sync (ported)", () => {
  let db: SqliteDatabase;
  beforeEach(() => { db = legacyLedger(); });

  it("preserves history and reconciles the window, asking Pluggy from the day before the cutoff", async () => {
    const requests: RecordedRequest[] = [];
    const result = await syncItem(db, itemResponses({ account: [transaction("updated", "2026-08-10", "After update", -25), transaction("new", "2026-08-12", "New transaction", -40)] }), "2026-08-17T12:00:00+00:00", "2026-08-08", requests);
    assert.deepEqual(db.prepare("SELECT id, description, amount FROM transactions ORDER BY id").all(), [
      { id: "new", description: "New transaction", amount: -40 },
      { id: "old", description: "Old history", amount: -10 },
      { id: "updated", description: "After update", amount: -25 },
    ]);
    assert.deepEqual(requests.filter((request) => request.key.startsWith("/v2/")).map((request) => request.dateFrom), ["2026-08-07"]);
    assert.equal(result.transactions, 2);
    assert.equal(result.transactions_deleted, 1);
  });

  it("never removes history older than the earliest transaction a full sync returned (B3)", async () => {
    // Pluggy serves 2026-08-10 onwards: 'old' predates that and stays; 'deleted' is inside and goes.
    const result = await syncItem(db, itemResponses({ account: [transaction("updated", "2026-08-10", "After update", -25), transaction("new", "2026-08-12", "New transaction", -40)] }), "2026-08-17T12:00:00+00:00");
    assert.deepEqual(db.prepare("SELECT id FROM transactions ORDER BY id").all(), [{ id: "new" }, { id: "old" }, { id: "updated" }]);
    assert.equal(result.transactions_deleted, 1);
  });

  it("removes nothing from an account a full sync returned no transactions for (B3)", async () => {
    const result = await syncItem(db, itemResponses({ account: [] }), "2026-08-17T12:00:00+00:00");
    assert.deepEqual(db.prepare("SELECT id FROM transactions ORDER BY id").all(), [{ id: "deleted" }, { id: "old" }, { id: "updated" }]);
    assert.equal(result.transactions_deleted, 0);
  });

  it("compares instants, not calendar days, against the earliest returned transaction (B3)", async () => {
    const insert = db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, transaction_type, status, raw_json, synced_at) VALUES (?, 'account', ?, 'Edge', -1, 'DEBIT', 'POSTED', '{}', 'old-sync')");
    insert.run("same-day-earlier", "2026-08-12T09:00:00.000Z");
    insert.run("same-day-later", "2026-08-12T15:00:00.000Z");
    insert.run("undated", null);
    await syncItem(db, itemResponses({ account: [transaction("new", "2026-08-12T10:00:00-03:00", "New transaction", -40)] }), "2026-08-17T12:00:00+00:00");
    const left = (db.prepare("SELECT id FROM transactions ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
    assert.deepEqual(left, ["deleted", "new", "old", "same-day-earlier", "undated", "updated"]);
  });

  it("imports the v2 category ID when the category is a string", async () => {
    await syncItem(db, itemResponses({ account: [{ ...transaction("new", "2026-08-12", "New transaction", -40), category: "Shopping", categoryId: "category-v2" }] }), "2026-08-17T12:00:00+00:00");
    assert.deepEqual(db.prepare("SELECT category_id AS id, category_name AS name FROM transactions WHERE id='new'").get(), { id: "category-v2", name: "Shopping" });
  });

  it("takes the cutoff from the last completed sync, with the lookback overlap", () => {
    const completed = "2026-08-15T11:20:00+00:00";
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES (?, ?, 'completed', '[\"item\"]')").run(completed, completed);
    assert.equal(transactionDateFrom(db, { itemId: "item", incremental: true, lookbackDays: 7 }), "2026-08-08");
    assert.equal(transactionDateFrom(db, { itemId: "item", incremental: true, lookbackDays: 7, since: "2026-07-01" }), "2026-07-01");
    assert.equal(transactionDateFrom(db, { itemId: "item", incremental: false, lookbackDays: 7 }), null);
    // A timestamp the port writes (with "Z") reads the same way.
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES ('2026-08-16T23:59:00.000Z', '2026-08-16T23:59:00.000Z', 'completed', '[\"item\"]')").run();
    assert.equal(transactionDateFrom(db, { itemId: "item", incremental: true, lookbackDays: 4 }), "2026-08-12");
  });

  it("scopes the cutoff to each Item", () => {
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES ('2026-08-15T11:20:00+00:00', '2026-08-15T11:20:00+00:00', 'completed', '[\"other-item\"]')").run();
    assert.equal(transactionDateFrom(db, { itemId: "item", incremental: true, lookbackDays: 7 }), null);
  });

  it("removes only rows at or after the cutoff day's first UTC instant (B9)", async () => {
    const insert = db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, transaction_type, status, raw_json, synced_at) VALUES (?, 'account', ?, 'Edge', -1, 'DEBIT', 'POSTED', '{}', 'old-sync')");
    insert.run("before-cutoff", "2026-08-07T23:59:59.999Z");
    insert.run("local-evening", "2026-08-07T21:30:00-03:00");
    insert.run("at-cutoff", "2026-08-08T00:00:00.000Z");
    await syncItem(db, itemResponses({ account: [] }), "2026-08-17T12:00:00+00:00", "2026-08-08");
    const left = (db.prepare("SELECT id FROM transactions ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
    assert.deepEqual(left, ["before-cutoff", "old"]);
  });
});

const FIRST_SYNC = "2026-08-17T12:00:00+00:00";
const SECOND_SYNC = "2026-08-18T12:00:00+00:00";
const ACCOUNT_ROWS = [transaction("old", "2026-01-10", "Old history", -10), transaction("updated", "2026-08-10", "Before update", -20)];
const RETURNED = transaction("deleted", "2026-08-11", "Removed upstream", -30);

describe("overlay preservation (ported)", () => {
  let db: SqliteDatabase;
  let originalOverride: unknown;
  const row = (table: string, id: string) => db.prepare(`SELECT * FROM ${table} WHERE transaction_id=?`).get(id);
  const unrestored = () => (db.prepare("SELECT kind FROM detached_overlays WHERE restored_at IS NULL ORDER BY kind").all() as Array<{ kind: string }>).map((entry) => entry.kind);
  const sync = (rows: unknown[], syncedAt: string, deleteFrom: string | null = null) => syncItem(db, itemResponses({ account: rows }), syncedAt, deleteFrom);

  beforeEach(() => {
    db = legacyLedger();
    db.exec(`
      INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('savings', 'item', 'BANK', 'Savings', '{}', 'old-sync');
      INSERT INTO transactions (id, account_id, transaction_date, description, amount, transaction_type, status, raw_json, synced_at)
        VALUES ('kept', 'savings', '2026-08-05', 'Corner bakery', -5, 'DEBIT', 'POSTED', '{}', 'old-sync');
      INSERT INTO investments (id, item_id, type, name, balance, raw_json, synced_at) VALUES ('bond', 'item', 'FIXED_INCOME', 'Bond', 50, '{}', 'old-sync');
      INSERT INTO investment_balance_snapshots (investment_id, captured_at, balance) VALUES ('bond', 'old-sync', 50);
      INSERT INTO transaction_overrides (transaction_id, classification, category_name, exclude_from_spending, note, updated_at)
        VALUES ('kept', 'expense', 'Groceries', 0, 'Checked by hand', '2026-08-12'), ('deleted', 'expense', 'Groceries', 0, 'Checked by hand', '2026-08-12');
      INSERT INTO plan_months (month, created_at) VALUES ('2026-08', '2026-08-01');
      INSERT INTO plan_month_lines (id, month, name, direction, scope, mode, baseline_amount, current_amount, created_at, updated_at)
        VALUES ('line-food', '2026-08', 'Food', 'expense', 'household', 'variable', 100, 100, '2026-08-01', '2026-08-01');
      INSERT INTO plan_transaction_assignments (transaction_id, month, line_id, created_at) VALUES ('deleted', '2026-08', 'line-food', '2026-08-12');
      INSERT INTO enrichment_imports (id, source, file_name, file_hash, row_count, matched_count, review_count, unmatched_count, imported_at)
        VALUES ('import', 'magie', 'statement.xlsx', 'hash', 1, 1, 0, 0, '2026-08-12');
      INSERT INTO enrichment_rows (id, import_id, sheet_name, row_number, occurred_at, amount, direction, enriched_description, status, transaction_id, confidence, match_reason, sanitized_row_json, created_at, updated_at)
        VALUES ('row', 'import', 'Sheet', 11, '2026-08-11', -30, 'debit', 'Pix to Example Store', 'matched', 'deleted', 0.9, 'Same amount and day', '{}', '2026-08-12', '2026-08-12');
      INSERT INTO transaction_enrichments (transaction_id, enrichment_row_id, source, enriched_description, confidence, updated_at)
        VALUES ('deleted', 'row', 'magie', 'Pix to Example Store', 0.9, '2026-08-12');
    `);
    originalOverride = row("transaction_overrides", "deleted");
  });

  it("discovers overlay tables from cascading transaction keys", () => {
    assert.deepEqual(overlayTables(db), [
      "plan_ignored_transactions", "plan_project_assignments", "plan_project_exclusions", "plan_transaction_assignments",
      "plan_transaction_months", "transaction_enrichments", "transaction_overrides",
    ]);
    db.exec(`
      CREATE TABLE later_overlay (transaction_id TEXT PRIMARY KEY REFERENCES transactions ON DELETE CASCADE, label TEXT);
      CREATE TABLE later_reference (transaction_id TEXT REFERENCES transactions(id) ON DELETE SET NULL);
      CREATE TABLE later_other_key (account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE);
    `);
    const tables = overlayTables(db);
    assert.ok(tables.includes("later_overlay"));
    assert.ok(!tables.includes("later_reference"));
    assert.ok(!tables.includes("later_other_key"));
  });

  it("keeps an omitted account and investment with their history and overrides", async () => {
    await sync([...ACCOUNT_ROWS, RETURNED], FIRST_SYNC, "2026-08-08");
    assert.deepEqual(db.prepare("SELECT id, synced_at AS syncedAt FROM accounts WHERE id='savings'").get(), { id: "savings", syncedAt: "old-sync" });
    assert.deepEqual(db.prepare("SELECT id FROM transactions WHERE account_id='savings'").all(), [{ id: "kept" }]);
    assert.ok(row("transaction_overrides", "kept"));
    assert.deepEqual(db.prepare("SELECT id, synced_at AS syncedAt FROM investments").all(), [{ id: "bond", syncedAt: "old-sync" }]);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM investment_balance_snapshots").get() as { count: number }).count, 1);
  });

  it("restores the user decisions of a removed transaction that returns", async () => {
    let result = await sync(ACCOUNT_ROWS, FIRST_SYNC, "2026-08-08");
    assert.equal(result.transactions_deleted, 1);
    assert.equal(result.overlays_detached, 3);
    assert.equal(row("transaction_overrides", "deleted"), undefined);
    assert.deepEqual(db.prepare("SELECT transaction_id AS id, kind, detached_at AS at, restored_at AS restored FROM detached_overlays ORDER BY kind").all(), [
      { id: "deleted", kind: "plan_transaction_assignments", at: FIRST_SYNC, restored: null },
      { id: "deleted", kind: "transaction_enrichments", at: FIRST_SYNC, restored: null },
      { id: "deleted", kind: "transaction_overrides", at: FIRST_SYNC, restored: null },
    ]);

    result = await sync([...ACCOUNT_ROWS, RETURNED], SECOND_SYNC, "2026-08-08");
    assert.equal(result.overlays_restored, 3);
    assert.deepEqual(row("transaction_overrides", "deleted"), originalOverride);
    assert.equal((row("plan_transaction_assignments", "deleted") as { line_id: string }).line_id, "line-food");
    assert.equal((row("transaction_enrichments", "deleted") as { enrichment_row_id: string }).enrichment_row_id, "row");
    assert.deepEqual(db.prepare("SELECT transaction_id AS id FROM enrichment_rows WHERE id='row'").get(), { id: "deleted" });
    assert.deepEqual(db.prepare("SELECT DISTINCT restored_at AS at FROM detached_overlays").all(), [{ at: SECOND_SYNC }]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });

  it("leaves a permanently removed transaction's override archived", async () => {
    const result = await sync([], FIRST_SYNC, "2026-01-01");
    assert.equal(result.transactions_deleted, 3);
    assert.equal(row("transaction_overrides", "deleted"), undefined);
    const archived = db.prepare("SELECT payload_json AS payload, restored_at AS restored FROM detached_overlays WHERE transaction_id='deleted' AND kind='transaction_overrides'").get() as { payload: string; restored: null };
    assert.deepEqual(JSON.parse(archived.payload), originalOverride);
    assert.equal(archived.restored, null);
    await sync([], SECOND_SYNC, "2026-01-01");
    assert.deepEqual(unrestored(), ["plan_transaction_assignments", "transaction_enrichments", "transaction_overrides"]);
  });

  it("keeps an overlay archived when its plan line is gone", async () => {
    await sync(ACCOUNT_ROWS, FIRST_SYNC, "2026-08-08");
    db.prepare("DELETE FROM plan_month_lines WHERE id='line-food'").run();
    const result = await sync([...ACCOUNT_ROWS, RETURNED], SECOND_SYNC, "2026-08-08");
    assert.equal(result.overlays_restored, 2);
    assert.ok(row("transaction_overrides", "deleted"));
    assert.equal(row("plan_transaction_assignments", "deleted"), undefined);
    assert.deepEqual(unrestored(), ["plan_transaction_assignments"]);
  });

  it("keeps an enrichment archived after its row was reassigned", async () => {
    await sync(ACCOUNT_ROWS, FIRST_SYNC, "2026-08-08");
    db.prepare("UPDATE enrichment_rows SET transaction_id='old' WHERE id='row'").run();
    await sync([...ACCOUNT_ROWS, RETURNED], SECOND_SYNC, "2026-08-08");
    assert.equal(row("transaction_enrichments", "deleted"), undefined);
    assert.deepEqual(unrestored(), ["transaction_enrichments"]);
  });

  it("archives and restores on a core-only ledger without plan tables", async () => {
    const core = new Database(":memory:");
    core.pragma("foreign_keys = ON");
    migrateDatabase(core);
    assert.deepEqual(overlayTables(core), ["transaction_enrichments", "transaction_overrides"]);
    const gone = transaction("gone", "2026-08-11", "Shop", -3);
    const total = counts();
    const step = async (rows: unknown[], at: string) => {
      const snapshot = await fetchItem(client(itemResponses({ account: rows })), "item", "2026-08-01");
      core.transaction(() => applyItem(core, snapshot, at, total)).immediate();
    };
    await step([gone], "2026-08-12T00:00:00+00:00");
    core.prepare("INSERT INTO transaction_overrides (transaction_id, note, updated_at) VALUES ('gone', 'Mine', 'x')").run();
    await step([], "2026-08-13T00:00:00+00:00");
    assert.equal(total.overlays_detached, 1);
    await step([gone], "2026-08-14T00:00:00+00:00");
    assert.equal(total.overlays_restored, 1);
    assert.equal(core.prepare("SELECT 1 FROM sqlite_master WHERE name LIKE 'plan_%'").get(), undefined);
    core.close();
  });
});

describe("sync runs", () => {
  const ledger = () => { const file = scratchFile("finance.db"); const db = legacyLedger(file); return { file, db }; };
  const lastRun = (db: SqliteDatabase) => db.prepare("SELECT status, error, item_ids_json AS itemIds FROM sync_runs ORDER BY id DESC LIMIT 1").get();

  it("fetches with no transaction open: another writer is never blocked (B5)", async () => {
    const { file, db } = ledger();
    let concurrent = "";
    const responses = itemResponses({ account: ACCOUNT_ROWS });
    const fetchImpl = stubFetch(encodeResponses(responses), [], (hook) => hook);
    const writer = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/v2/transactions")) {
        const other = new Database(file, { timeout: 0 });
        try { other.prepare("INSERT INTO categories (name, source, created_at) VALUES ('Concurrent', 'user', 'now')").run(); concurrent = "ok"; } catch (error) { concurrent = String(error); } finally { other.close(); }
      }
      return fetchImpl(input, init);
    }) as typeof fetch;
    const result = await runSync({ db, client: new PluggyClient({ apiKey: "k", fetchImpl: writer, parseJson: parsePythonJson }), itemIds: ["item"], incremental: true });
    assert.equal(concurrent, "ok");
    assert.equal(result.counts.transactions, 2);
    db.close();
  });

  it("records a failure with a code and status only, and writes nothing (L5, rollback)", async () => {
    const { db } = ledger();
    const before = db.prepare("SELECT id, description FROM transactions ORDER BY id").all();
    const responses = { ...itemResponses({ account: [transaction("new", "2026-08-12", "New", -1)], second: [] }), "/accounts/second": { status: 403, body: { message: "Consent revoked by Fulana Exemplo" } } };
    await assert.rejects(runSync({ db, client: client(responses), itemIds: ["item"], incremental: false }), (error: Error) => {
      assert.doesNotMatch(error.message, /Fulana|revoked/);
      return true;
    });
    assert.deepEqual(lastRun(db), { status: "failed", error: "PLUGGY_HTTP_ERROR (HTTP 403)", itemIds: '["item"]' });
    assert.deepEqual(db.prepare("SELECT id, description FROM transactions ORDER BY id").all(), before);
    db.close();
  });

  it("rolls back every Item when a later one fails while writing", async () => {
    const { db } = ledger();
    const before = db.prepare("SELECT COUNT(*) AS count FROM items").get();
    // The second Item fetches fine but has a consent without an ID, which fails only the write.
    const responses: Responses = {
      ...itemResponses({ account: ACCOUNT_ROWS }),
      "/items/other": { body: { id: "other" } }, "/consents?itemId=other": { body: { results: [{ products: [] }] } },
      "/identity?itemId=other": { status: 404 }, "/accounts?itemId=other": { body: { results: [] } },
      "/investments?itemId=other&page=1&pageSize=500": { body: { results: [] } }, "/loans?itemId=other": { body: { results: [] } },
    };
    await assert.rejects(runSync({ db, client: client(responses), itemIds: ["item", "other"], incremental: true }));
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS count FROM items").get(), before);
    assert.deepEqual(db.prepare("SELECT id FROM transactions WHERE id='deleted'").get(), { id: "deleted" });
    assert.equal((lastRun(db) as { status: string }).status, "failed");
    db.close();
  });

  it("records an interrupt as INTERRUPTED, writes nothing and releases the lock (B6)", async () => {
    const { file, db } = ledger();
    const controller = new AbortController();
    const recorded = stubFetch(encodeResponses(itemResponses({ account: [] })), []);
    const routed = (async (input: string | URL | Request, init?: RequestInit) => {
      // Ctrl-C while the account is being fetched.
      if (String(input).includes("/accounts/account")) { controller.abort(); throw new DOMException("aborted", "AbortError"); }
      return recorded(input, init);
    }) as typeof fetch;
    await assert.rejects(runSync({ db, client: new PluggyClient({ apiKey: "k", fetchImpl: routed, signal: controller.signal, parseJson: parsePythonJson }), itemIds: ["item"], incremental: false, signal: controller.signal }),
      (error: { code?: string }) => error.code === "INTERRUPTED");
    assert.deepEqual(lastRun(db), { status: "failed", error: "INTERRUPTED", itemIds: '["item"]' });
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM transactions").get() as { count: number }).count, 3);
    assert.equal(liveSyncLockHolder(file), null);
    db.close();
  });

  it("refuses to run while another process holds the lock, and runs the moment it is released (B6)", async () => {
    const { file, db } = ledger();
    const other = await lockProcess(file);
    assert.equal(other.first, "held");
    const holder = liveSyncLockHolder(file);
    assert.equal(holder?.pid, other.pid);
    assert.ok(holder?.startedAt && !Number.isNaN(Date.parse(holder.startedAt)));
    await assert.rejects(runSync({ db, client: client(itemResponses({ account: ACCOUNT_ROWS })), itemIds: ["item"], incremental: true }),
      (error: SaldoError) => error.code === "CONFLICT" && error.message === `Another sync of this database is running (process ${other.pid}).`);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sync_runs").get() as { n: number }).n, 0, "a refused run records nothing");
    assert.equal(await other.release(), "released");
    assert.equal(liveSyncLockHolder(file), null);
    await runSync({ db, client: client(itemResponses({ account: ACCOUNT_ROWS })), itemIds: ["item"], incremental: true });
    // Released at the end, so the other process can take it again at once.
    assert.equal(liveSyncLockHolder(file), null);
    const again = await lockProcess(file);
    assert.equal(again.first, "held");
    await again.kill();
    await other.exit();
    db.close();
  });

  it("never lets a killed holder block the next sync, and marks its run interrupted (B6)", async () => {
    const { file, db } = ledger();
    const lock = syncLockPath(file)!;
    for (const end of ["kill", "exit"] as const) {
      const other = await lockProcess(file);
      assert.equal(other.first, "held");
      db.prepare("INSERT INTO sync_runs (started_at, status, item_ids_json) VALUES ('2026-08-16T00:00:00+00:00', 'running', '[\"item\"]')").run();
      // Killed outright, or ended without releasing: either way the operating system drops the lock.
      await other[end]();
      assert.equal(liveSyncLockHolder(file), null, end);
      // What a crash leaves: the empty lock databases and the lock file earlier versions read, which no longer counts
      // for anything with this version.
      const ledgerName = path.basename(lock).replace(/\.sync\.lock$/, "");
      const left = () => fs.readdirSync(path.dirname(lock)).filter((name) => name.startsWith(`${ledgerName}.sync`)).sort();
      assert.deepEqual(left(), [`${ledgerName}.sync-lock`, `${ledgerName}.sync.lock`, `${ledgerName}.sync.status`], end);
      assert.equal(fs.statSync(lock).size, 0);
      await runSync({ db, client: client(itemResponses({ account: ACCOUNT_ROWS })), itemIds: ["item"], incremental: true });
      assert.deepEqual(db.prepare("SELECT status, error FROM sync_runs ORDER BY id DESC LIMIT 2").all(), [{ status: "completed", error: null }, { status: "failed", error: "INTERRUPTED" }], end);
      assert.deepEqual(left(), [`${ledgerName}.sync.lock`, `${ledgerName}.sync.status`], "a clean release removes the earlier version's file");
    }
    db.close();
  });

  it("decides ownership only by the operating system's lock, so nothing on disk can hand a held lock to another process", async () => {
    // Only the path is needed: the connection is closed at once, because Windows cannot remove a ledger that is open.
    const { file, db: unused } = ledger(); unused.close();
    const lock = syncLockPath(file)!;
    const other = await lockProcess(file);
    assert.equal(other.first, "held");
    const refused = () => assert.throws(() => acquireSyncLock(file), (error: SaldoError) => error.code === "CONFLICT");
    refused();
    // Everything a file-based protocol would have trusted: the holder named as a dead process from long ago, every file
    // aged, the name removed, a leftover takeover guard and an older build's lock file.
    const named = `${lock.replace(/\.sync\.lock$/, "")}.sync-lock`;
    fs.writeFileSync(named, JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: "2020-01-01T00:00:00.000Z", lock: "sync.lock" }));
    const longAgo = new Date("2020-01-01T00:00:00.000Z");
    for (const name of fs.readdirSync(path.dirname(lock))) fs.utimesSync(path.join(path.dirname(lock), name), longAgo, longAgo);
    refused();
    fs.rmSync(named);
    refused();
    fs.writeFileSync(`${lock}.takeover`, "{}");
    fs.writeFileSync(named, JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: "earlier" }));
    assert.throws(() => acquireSyncLock(file), (error: SaldoError) => error.code === "CONFLICT" && error.message === "Another sync of this database is starting.");
    assert.deepEqual(liveSyncLockHolder(file), { pid: null });
    // Another process is refused just the same, and the holder is undisturbed throughout.
    const third = await lockProcess(file);
    assert.match(third.first, /^conflict Another sync of this database is/);
    await third.exit();
    assert.equal(await other.release(), "released");
    acquireSyncLock(file)();
    await other.exit();
  });

  it("admits exactly one of several processes that start at the same instant", async () => {
    // Only the path is needed: the connection is closed at once, because Windows cannot remove a ledger that is open.
    const { file, db: unused } = ledger(); unused.close();
    for (let round = 0; round < 3; round += 1) {
      const contenders = await Promise.all([1, 2, 3, 4].map(() => lockProcess(file)));
      const winners = contenders.filter((contender) => contender.first === "held");
      assert.equal(winners.length, 1, contenders.map((contender) => contender.first).join(" | "));
      for (const contender of contenders) await contender.kill();
    }
  });

  it("refuses to run while an earlier version's sync holds its lock file, and leaves that run alone", async () => {
    const { file, db } = ledger();
    const earlier = await lockProcess(file, { legacy: true });
    assert.equal(earlier.first, "held");
    db.prepare("INSERT INTO sync_runs (started_at, status, item_ids_json) VALUES ('2026-08-16T00:00:00+00:00', 'running', '[\"item\"]')").run();
    assert.equal(liveSyncLockHolder(file)?.pid, earlier.pid, "a status check sees it");
    await assert.rejects(runSync({ db, client: client(itemResponses({ account: ACCOUNT_ROWS })), itemIds: ["item"], incremental: true }),
      (error: SaldoError) => error.code === "CONFLICT" && error.message === `Another sync of this database is running (process ${earlier.pid}).`);
    assert.deepEqual(db.prepare("SELECT status, error FROM sync_runs").all(), [{ status: "running", error: null }], "its run is not marked interrupted");
    // Refused, it holds nothing: the earlier version's file is untouched, and another sync of this version is not kept out.
    assert.equal(JSON.parse(fs.readFileSync(`${file}.sync-lock`, "utf8")).pid, earlier.pid);
    assert.equal(await earlier.release(), "released");
    assert.equal(liveSyncLockHolder(file), null);
    await runSync({ db, client: client(itemResponses({ account: ACCOUNT_ROWS })), itemIds: ["item"], incremental: true });
    assert.deepEqual(db.prepare("SELECT status, error FROM sync_runs ORDER BY id DESC LIMIT 1").all(), [{ status: "completed", error: null }]);
    await earlier.exit();
    db.close();
  });

  it("takes over an earlier version's lock file that no live process holds", async () => {
    const { file, db } = ledger();
    const legacy = `${file}.sync-lock`;
    const sync = () => runSync({ db, client: client(itemResponses({ account: ACCOUNT_ROWS })), itemIds: ["item"], incremental: true });
    // Left by an earlier version's sync that was killed.
    const earlier = await lockProcess(file, { legacy: true });
    assert.equal(earlier.first, "held");
    await earlier.kill();
    assert.ok(fs.existsSync(legacy));
    assert.equal(liveSyncLockHolder(file), null);
    await sync();
    assert.ok(!fs.existsSync(legacy), "replaced for the run, then removed");
    // One naming this very process can only be stale.
    fs.writeFileSync(legacy, JSON.stringify({ pid: process.pid, startedAt: "earlier" }));
    await sync();
    assert.ok(!fs.existsSync(legacy));
    // One that cannot be read whole is being written, until it has been so for two minutes.
    fs.writeFileSync(legacy, "");
    await assert.rejects(sync(), (error: SaldoError) => error.code === "CONFLICT" && error.message === "Another sync of this database is starting.");
    assert.deepEqual(liveSyncLockHolder(file), { pid: null });
    const longAgo = new Date(Date.now() - 3 * 60_000);
    fs.utimesSync(legacy, longAgo, longAgo);
    await sync();
    assert.ok(!fs.existsSync(legacy));
    db.close();
  });

  it("publishes an earlier version's lock file for the length of a run, so that version refuses meanwhile", async () => {
    const { file, db } = ledger();
    const legacy = `${file}.sync-lock`;
    const responses = encodeResponses(itemResponses({ account: ACCOUNT_ROWS }));
    const during = (check: () => Promise<void>) => {
      const recorded = stubFetch(responses, []);
      let checked = false;
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => { if (!checked) { checked = true; await check(); } return recorded(input, init); }) as typeof fetch;
      return new PluggyClient({ apiKey: "k", fetchImpl, sleep: async () => undefined, parseJson: parsePythonJson });
    };
    let seen: { pid?: number; startedAt?: string } = {}, earlier = "";
    await runSync({ db, itemIds: ["item"], incremental: true, client: during(async () => {
      seen = JSON.parse(fs.readFileSync(legacy, "utf8"));
      const other = await lockProcess(file, { legacy: true });
      earlier = other.first;
      await other.exit();
    }) });
    assert.equal(seen.pid, process.pid);
    assert.ok(seen.startedAt && !Number.isNaN(Date.parse(seen.startedAt)));
    assert.equal(earlier, `conflict Another sync of this database is running (process ${process.pid}).`);
    assert.ok(!fs.existsSync(legacy), "removed at the end");
    // A file that replaced it during the run is not this sync's to remove.
    const replaced = JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: "meanwhile" });
    await runSync({ db, itemIds: ["item"], incremental: true, client: during(async () => { fs.rmSync(legacy); fs.writeFileSync(legacy, replaced); }) });
    assert.equal(fs.readFileSync(legacy, "utf8"), replaced);
    fs.rmSync(legacy);
    // A holder in another process publishes it too, and a crash leaves nothing that keeps this version out.
    const holder = await lockProcess(file);
    assert.equal(holder.first, "held");
    const refused = await lockProcess(file, { legacy: true });
    assert.equal(refused.first, `conflict Another sync of this database is running (process ${holder.pid}).`);
    await refused.exit();
    await holder.kill();
    acquireSyncLock(file)();
    db.close();
  });

  it("shares one lock between every path to a ledger, through a linked file or a linked folder", async (t) => {
    const folder = scratchFile("real"), links = scratchFile("links");
    fs.mkdirSync(folder);
    fs.mkdirSync(links);
    const file = path.join(folder, "finance.db");
    legacyLedger(file).close();
    const viaFolder = path.join(links, "folder"), viaFile = path.join(links, "ledger.db");
    // A junction needs no privilege on Windows; a link to a file needs Developer Mode or an administrator there.
    fs.symlinkSync(folder, viaFolder, process.platform === "win32" ? "junction" : "dir");
    let fileLink = true;
    try { fs.symlinkSync(file, viaFile, "file"); } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      fileLink = false;
    }
    const paths = [path.join(viaFolder, "finance.db"), ...(fileLink ? [viaFile] : [])];
    for (const alias of paths) assert.equal(syncLockPath(alias), syncLockPath(file), alias);
    const busy = (error: SaldoError) => error.code === "CONFLICT" && error.message === `Another sync of this database is running (process ${process.pid}).`;
    for (const [holding, contending] of [[file, paths], ...paths.map((alias) => [alias, [file, ...paths.filter((other) => other !== alias)]] as const)] as Array<[string, string[]]>) {
      const release = acquireSyncLock(holding);
      for (const other of contending) assert.throws(() => acquireSyncLock(other), busy, `${holding} then ${other}`);
      assert.equal(liveSyncLockHolder(contending[0] as string)?.pid, process.pid);
      release();
    }
    // Another process through another path contends for the same lock, and an earlier version through either path sees
    // the holder.
    const release = acquireSyncLock(paths[0] as string);
    const other = await lockProcess(file);
    assert.equal(other.first, `conflict Another sync of this database is running (process ${process.pid}).`);
    await other.exit();
    if (fileLink) {
      release();
      const linked = acquireSyncLock(viaFile);
      for (const target of [file, viaFile]) {
        const earlier = await lockProcess(target, { legacy: true });
        assert.equal(earlier.first, `conflict Another sync of this database is running (process ${process.pid}).`, target);
        await earlier.exit();
      }
      linked();
      // And an earlier version holding the lock file of the link keeps out a sync through the link.
      const earlier = await lockProcess(viaFile, { legacy: true });
      assert.throws(() => acquireSyncLock(viaFile), (error: SaldoError) => error.code === "CONFLICT" && error.message === `Another sync of this database is running (process ${earlier.pid}).`);
      await earlier.release();
      await earlier.exit();
    } else {
      release();
      t.diagnostic("a link to a file needs a privilege on Windows that this machine does not grant: checked through a junction only");
    }
    acquireSyncLock(viaFolder)();
  });

  it("never lets a status check keep a sync from running, even one paused while it reads", async () => {
    const { file, db } = ledger();
    // Built once by a sync, then read the way a status check reads it, and left paused in the middle of the read.
    acquireSyncLock(file)();
    const statusFile = `${syncLockPath(file)?.replace(/\.lock$/, "")}.status`;
    assert.ok(fs.existsSync(statusFile));
    const paused = new Database(statusFile, { readonly: true });
    paused.exec("BEGIN");
    paused.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    try {
      await runSync({ db, client: client(itemResponses({ account: ACCOUNT_ROWS })), itemIds: ["item"], incremental: true });
      assert.deepEqual(lastRun(db), { status: "completed", error: null, itemIds: '["item"]' });
      // While the check is paused, a run holds the lock all the same; only the status cannot show it.
      const release = acquireSyncLock(file);
      assert.throws(() => acquireSyncLock(file), (error: SaldoError) => error.code === "CONFLICT");
      assert.equal(liveSyncLockHolder(file), null);
      release();
    } finally { paused.exec("COMMIT"); paused.close(); }
    // A status check running beside a sync, as the app runs one every few seconds, never fails it either.
    const release = acquireSyncLock(file);
    for (let index = 0; index < 20; index++) assert.equal(liveSyncLockHolder(file)?.pid, process.pid);
    release();
    db.close();
  });

  it("locks the file SQLite opened, whatever spelling the connection was opened by", async () => {
    const { file, db } = ledger();
    // The driver trims the name before opening it, so this is the same ledger under another name.
    const padded = new Database(`${file}\u00a0`);
    try {
      assert.notEqual(padded.name, db.name);
      assert.equal(ledgerFile(padded), ledgerFile(db));
      assert.equal(syncLockPath(ledgerFile(padded)), syncLockPath(file));
      const release = acquireSyncLock(ledgerFile(db), db.name);
      try {
        assert.equal(liveSyncLockHolder(ledgerFile(padded), padded.name)?.pid, process.pid);
        await assert.rejects(runSync({ db: padded, client: client(itemResponses({ account: ACCOUNT_ROWS })), itemIds: ["item"], incremental: true }), (error: SaldoError) => error.code === "CONFLICT");
      } finally { release(); }
      assert.equal(ledgerFile(new Database(":memory:")), ":memory:");
    } finally { padded.close(); db.close(); }
  });

  it("leaves another ledger's earlier-version lock file alone when its name only spells this ledger's", () => {
    // In one folder: a ledger whose name starts with a space, and one of that name without it. The driver trims the
    // name it is given, so the second can be opened by the spelling of the first.
    const folder = scratchFile("spellings"), before = process.cwd();
    fs.mkdirSync(folder);
    process.chdir(folder);
    const spaced = new Database("./ finance.db"), plain = new Database(" finance.db");
    try {
      for (const db of [spaced, plain]) db.exec("CREATE TABLE made (id INTEGER)");
      assert.equal(path.basename(ledgerFile(spaced)), " finance.db");
      assert.equal(path.basename(ledgerFile(plain)), "finance.db");
      const lockFile = `${ledgerFile(spaced)}.sync-lock`;
      const releaseSpaced = acquireSyncLock(ledgerFile(spaced), spaced.name);
      const held = fs.readFileSync(lockFile, "utf8");
      const releasePlain = acquireSyncLock(ledgerFile(plain), plain.name);
      assert.equal(fs.readFileSync(lockFile, "utf8"), held, "the other ledger's lock file was not replaced");
      releasePlain();
      assert.equal(fs.readFileSync(lockFile, "utf8"), held, "nor removed");
      releaseSpaced();
      assert.equal(fs.existsSync(lockFile), false);
    } finally { spaced.close(); plain.close(); process.chdir(before); }
  });

  it("refuses a second holder in the same process, and releases once and at once", () => {
    // Only the path is needed: the connection is closed at once, because Windows cannot remove a ledger that is open.
    const { file, db: unused } = ledger(); unused.close();
    const release = acquireSyncLock(file);
    assert.equal(liveSyncLockHolder(file)?.pid, process.pid);
    assert.throws(() => acquireSyncLock(file), (error: SaldoError) => error.code === "CONFLICT" && error.message === `Another sync of this database is running (process ${process.pid}).`);
    release();
    release();
    assert.equal(liveSyncLockHolder(file), null);
    const next = acquireSyncLock(file);
    assert.equal(liveSyncLockHolder(file)?.pid, process.pid);
    next();
    // An in-memory database has no file to lock, and nothing to share it with.
    acquireSyncLock(":memory:")();
  });

  it("fails without recording a run when the lock database cannot be opened", async () => {
    const { file, db } = ledger();
    fs.mkdirSync(syncLockPath(file)!);
    assert.equal(liveSyncLockHolder(file), null, "nothing can hold it");
    await assert.rejects(runSync({ db, client: client(itemResponses({ account: ACCOUNT_ROWS })), itemIds: ["item"], incremental: true }), (error: { code?: string }) => error.code !== "CONFLICT" && /^SQLITE_/.test(String(error.code)));
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sync_runs").get() as { n: number }).n, 0);
    fs.rmdirSync(syncLockPath(file)!);
    db.close();
  });

  it("keeps the identity when its ID changes (the Python importer failed every later sync)", async () => {
    const { db } = ledger();
    const identity = (id: string) => ({ ...itemResponses({ account: ACCOUNT_ROWS }), "/identity?itemId=item": { body: { id, fullName: "Fulana Exemplo" } } });
    await runSync({ db, client: client(identity("identity-one")), itemIds: ["item"], incremental: true });
    await runSync({ db, client: client(identity("identity-two")), itemIds: ["item"], incremental: true });
    assert.deepEqual(db.prepare("SELECT id FROM identities").all(), [{ id: "identity-two" }]);
    db.close();
  });

  it("reconciles a full sync by ID, keeping history older than Pluggy's window and its overrides (B3)", async () => {
    const { file, db } = ledger();
    db.exec(`
      INSERT INTO transaction_overrides (transaction_id, classification, note, updated_at) VALUES ('old', 'expense', 'Mine', 'x');
      INSERT INTO plan_months (month, created_at) VALUES ('2026-01', '2026-01-01');
      INSERT INTO plan_month_lines (id, month, name, direction, scope, mode, baseline_amount, current_amount, created_at, updated_at)
        VALUES ('line-old', '2026-01', 'Old line', 'expense', 'household', 'variable', 10, 10, '2026-01-01', '2026-01-01');
      INSERT INTO plan_transaction_assignments (transaction_id, month, line_id, created_at) VALUES ('old', '2026-01', 'line-old', '2026-01-11');
    `);
    // The stub serves 2026-08-10 onwards only, as Pluggy does for an old account.
    const result = await runSync({ db, client: client(itemResponses({ account: [transaction("updated", "2026-08-10", "After update", -25)] })), itemIds: ["item"], incremental: false });
    assert.equal(result.mode, "full");
    assert.deepEqual(db.prepare("SELECT id FROM transactions ORDER BY id").all(), [{ id: "old" }, { id: "updated" }]);
    assert.equal(result.counts.transactions_deleted, 1);
    assert.deepEqual(db.prepare("SELECT transaction_id AS id, note FROM transaction_overrides").all(), [{ id: "old", note: "Mine" }]);
    assert.deepEqual(db.prepare("SELECT transaction_id AS id, line_id AS line FROM plan_transaction_assignments").all(), [{ id: "old", line: "line-old" }]);
    assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
    db.close();
    const report = await diagnoseSaldo({ databasePath: file, mode: "local" });
    assert.equal(report.checks.find((entry) => entry.id === "database.foreign_keys")?.status, "pass");
  });

  it("keeps investment transactions older than the earliest one Pluggy returned (B3)", async () => {
    const { db } = ledger();
    db.exec(`
      INSERT INTO investments (id, item_id, type, name, balance, raw_json, synced_at) VALUES ('bond', 'item', 'FIXED_INCOME', 'Bond', 50, '{}', 'old-sync');
      INSERT INTO investment_transactions (id, investment_id, transaction_date, transaction_type, amount, raw_json, synced_at) VALUES
        ('buy-old', 'bond', '2024-03-01T00:00:00.000Z', 'BUY', 40, '{}', 'old-sync'),
        ('tax-gone', 'bond', '2026-08-12T00:00:00.000Z', 'TAX', -1, '{}', 'old-sync');
    `);
    const responses = { ...itemResponses({ account: ACCOUNT_ROWS }, ["bond"]),
      "/investments/bond/transactions?page=1&pageSize=500": { body: { results: [{ id: "buy-new", date: "2026-08-10T00:00:00.000Z", type: "BUY", amount: 10 }] } } };
    await runSync({ db, client: client(responses), itemIds: ["item"], incremental: true });
    assert.deepEqual(db.prepare("SELECT id FROM investment_transactions ORDER BY id").all(), [{ id: "buy-new" }, { id: "buy-old" }]);
    db.close();
  });

  it("captures balance snapshots and seeds categories in its write, which opening no longer does (C5)", async () => {
    const { db } = ledger();
    db.exec("DELETE FROM categories; DELETE FROM account_balance_snapshots;");
    const result = await runSync({ db, client: client(itemResponses({ account: ACCOUNT_ROWS })), itemIds: ["item"], incremental: true, timestamp: () => FIRST_SYNC });
    assert.deepEqual(db.prepare("SELECT account_id AS id, captured_at AS at, balance FROM account_balance_snapshots").all(), [{ id: "account", at: FIRST_SYNC, balance: 100 }]);
    assert.deepEqual(db.prepare("SELECT name, source FROM categories").all(), [{ name: "Shopping", source: "imported" }]);
    assert.equal(result.counts.items, 1);
    db.close();
  });

  it("lists the Item IDs a database knows, items first, then the sync log", () => {
    const { db } = ledger();
    db.prepare("INSERT INTO sync_runs (started_at, status, item_ids_json) VALUES ('x', 'completed', '[\"gone-item\",\"item\"]'), ('y', 'failed', 'not json')").run();
    assert.deepEqual(knownItemIds(db), ["item", "gone-item"]);
    db.close();
  });

  it("stores codes, and shows only codes from the stored column", () => {
    assert.equal(storedSyncError(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })), "SQLITE_BUSY");
    assert.equal(storedSyncError(new Error("free text with a body")), "SYNC_FAILED");
    assert.equal(publicSyncError("PLUGGY_HTTP_ERROR (HTTP 503)"), "PLUGGY_HTTP_ERROR (HTTP 503)");
    assert.equal(publicSyncError("Pluggy API returned HTTP 403: Consent revoked by Fulana Exemplo"), "LEGACY_ERROR_TEXT_HIDDEN");
    assert.equal(publicSyncError(null), null);
  });
});

describe("card bills (B33)", () => {
  /** One Item with a card account: Pluggy puts a card transaction's bill at creditCardMetadata.billId. */
  function cardResponses(bills: string[], transactions: unknown[]): Responses {
    const responses: Responses = {
      ...itemResponses({}),
      "/accounts?itemId=item": { body: { results: [{ id: "card" }] } },
      "/accounts/card": { body: { id: "card", type: "CREDIT", subtype: "CREDIT_CARD", name: "Card", balance: -90 } },
      "/v2/transactions?accountId=card": { body: { results: transactions, next: null } },
      "/bills?accountId=card": { body: { results: bills.map((id) => ({ id })) } },
    };
    for (const id of bills) responses[`/bills/${id}`] = { body: { id, dueDate: "2026-09-05T00:00:00.000Z", totalAmount: 90, currencyCode: "BRL" } };
    return responses;
  }
  const purchase = (id: string, billId: unknown, extra: Record<string, unknown> = {}) => ({
    ...transaction(id, "2026-08-09T00:00:00.000Z", "Loja Inventada", -30), creditCardMetadata: { purchaseDate: "2026-08-09T00:00:00.000Z", billId }, ...extra,
  });
  const links = (db: SqliteDatabase) => db.prepare("SELECT id, bill_id AS billId FROM transactions ORDER BY id").all();

  it("links a card transaction to its bill through creditCardMetadata.billId, keeping a top-level billId as fallback", async () => {
    const db = legacyLedger(scratchFile("finance.db"));
    db.exec("DELETE FROM transactions");
    await runSync({ db, client: client(cardResponses(["bill-a", "bill-b"], [purchase("in-metadata", "bill-a"), { ...purchase("top-level", null), billId: "bill-b" }, purchase("no-bill", null)])), itemIds: ["item"], incremental: false });
    assert.deepEqual(links(db), [{ id: "in-metadata", billId: "bill-a" }, { id: "no-bill", billId: null }, { id: "top-level", billId: "bill-b" }]);
    db.close();
  });

  it("keeps a bill that a stored transaction still refers to when Pluggy stops returning it", async () => {
    const db = legacyLedger(scratchFile("finance.db"));
    db.exec("DELETE FROM transactions");
    await runSync({ db, client: client(cardResponses(["bill-a", "bill-unused"], [purchase("tx-a", "bill-a")])), itemIds: ["item"], incremental: false });
    // Pluggy stops returning both bills but still returns the transaction.
    await runSync({ db, client: client(cardResponses([], [purchase("tx-a", "bill-a")])), itemIds: ["item"], incremental: false });
    assert.deepEqual(db.prepare("SELECT id FROM bills ORDER BY id").all(), [{ id: "bill-a" }]);
    assert.deepEqual(links(db), [{ id: "tx-a", billId: "bill-a" }]);
    db.close();
  });
});

describe("backups (B12)", () => {
  const posixOnly = process.platform === "win32" ? "Windows has no POSIX file modes, so the backup's modes are not checked there" : false;
  /** Every path reports group and other bits, whatever chmod does, as on Windows. */
  const looseModes = () => {
    const statSync = fs.statSync;
    return mock.method(fs, "statSync", ((target: fs.PathLike, ...rest: unknown[]) => {
      const stats = (statSync as (...args: unknown[]) => fs.Stats)(target, ...rest);
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { mode: stats.mode | 0o066 });
    }) as typeof fs.statSync);
  };

  it("writes a 600 backup and item list into a 700 directory regardless of the umask", { skip: posixOnly }, async () => {
    const file = scratchFile("finance.db");
    const db = legacyLedger(file);
    const directory = path.join(scratch, `backups-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(directory, { mode: 0o755 });
    fs.chmodSync(directory, 0o755);
    const umask = process.umask(0o022);
    try {
      const backup = await backupLedger(db, { directory, itemIds: ["item"], now: new Date("2026-08-17T12:34:56.789Z") });
      assert.equal(path.basename(backup), `${path.basename(file)}.20260817T123456Z.bak`);
      assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
      assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
      assert.equal(fs.statSync(`${backup}.items.txt`).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(`${backup}.items.txt`, "utf8"), "item\n");
      const copy = new Database(backup, { readonly: true });
      try { assert.equal((copy.prepare("SELECT COUNT(*) AS count FROM transactions").get() as { count: number }).count, 3); } finally { copy.close(); }
    } finally { process.umask(umask); db.close(); }
  });

  it("skips the mode checks on Windows, and only there", async () => {
    const file = scratchFile("finance.db");
    const db = legacyLedger(file);
    const directory = path.join(scratch, `backups-${Math.random().toString(36).slice(2)}`);
    const stat = looseModes();
    try {
      await assert.rejects(backupLedger(db, { directory, itemIds: ["item"], platform: "linux" }), /could not be made private \(mode 700\)/);
      const backup = await backupLedger(db, { directory, itemIds: ["item"], platform: "win32", now: new Date("2026-08-17T12:34:56.789Z") });
      assert.equal(path.basename(backup), `${path.basename(file)}.20260817T123456Z.bak`);
      assert.equal(fs.readFileSync(`${backup}.items.txt`, "utf8"), "item\n");
      const copy = new Database(backup, { readonly: true });
      try { assert.equal((copy.prepare("SELECT COUNT(*) AS count FROM transactions").get() as { count: number }).count, 3); } finally { copy.close(); }
    } finally { stat.mock.restore(); db.close(); }
  });

  it("refuses a backup file it cannot make private on POSIX", async () => {
    const db = legacyLedger(scratchFile("finance.db"));
    const directory = path.join(scratch, `backups-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(directory, { mode: 0o700 });
    // Only the backup file reports loose modes: the directory passes, the file does not. The directory is reported
    // private whatever the file system says, so the file's check is reached on Windows as well.
    const statSync = fs.statSync;
    const stat = mock.method(fs, "statSync", ((target: fs.PathLike, ...rest: unknown[]) => {
      const stats = (statSync as (...args: unknown[]) => fs.Stats)(target, ...rest);
      const mode = String(target).endsWith(".bak") ? stats.mode | 0o044 : stats.mode & ~0o077;
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { mode });
    }) as typeof fs.statSync);
    try {
      await assert.rejects(backupLedger(db, { directory, itemIds: [], platform: "linux" }), /could not be made private \(mode 600\)/);
      assert.deepEqual(fs.readdirSync(directory), [], "the loose copy is removed");
      assert.match(await backupLedger(db, { directory, itemIds: [], platform: "win32" }), /\.bak$/);
    } finally { stat.mock.restore(); db.close(); }
  });

  it("refuses a backup location it cannot make private", async () => {
    const db = legacyLedger(scratchFile("finance.db"));
    const notADirectory = scratchFile("plain-file");
    fs.writeFileSync(notADirectory, "");
    await assert.rejects(backupLedger(db, { directory: notADirectory, itemIds: [] }));
    db.close();
  });
});
