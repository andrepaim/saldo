import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { comparePluggyTransactions, diagnoseSaldo } from "../src/doctor.js";
import { openDatabase } from "../src/database.js";

const temporaryDirectories: string[] = [];

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-doctor-test-"));
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, "finance.db");
  const db = openDatabase(databasePath);
  db.prepare(`INSERT INTO items
    (id,status,execution_status,raw_json,synced_at)
    VALUES ('item','UPDATED','SUCCESS','{}','2026-08-21T12:00:00.000Z')`).run();
  db.prepare(`INSERT INTO accounts
    (id,item_id,type,name,raw_json,synced_at)
    VALUES ('bank','item','BANK','Checking','{}','2026-08-21T12:00:00.000Z')`).run();
  const insert = db.prepare(`INSERT INTO transactions
    (id,account_id,transaction_date,description,description_raw,amount,currency_code,category_id,category_name,transaction_type,operation_type,status,payment_data_json,raw_json,synced_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  insert.run("txn-1", "bank", "2026-08-20T00:00:00.000Z", "Market", null, -30, "BRL", "cat-food", "Food", "DEBIT", null, "POSTED", "null", "{}", "2026-08-21T12:00:00.000Z");
  insert.run("txn-2", "bank", "2026-08-21T00:00:00.000Z", "Salary", null, 100, "BRL", "cat-income", "Income", "CREDIT", null, "POSTED", "null", "{}", "2026-08-21T12:00:00.000Z");
  db.prepare("INSERT INTO categories (name,source,created_at) VALUES ('Food','imported','2026-08-21'),('Income','imported','2026-08-21'),('Groceries','user','2026-08-21')").run();
  db.prepare("INSERT INTO transaction_overrides (transaction_id,classification,category_name,updated_at) VALUES ('txn-1','expense','Groceries','2026-08-21')").run();
  db.prepare("INSERT INTO sync_runs (started_at,completed_at,status,item_ids_json) VALUES ('2026-08-21T11:59:00.000Z','2026-08-21T12:00:00.000Z','completed','[\"item\"]')").run();
  db.close();
  return databasePath;
}

afterEach(() => {
  while (temporaryDirectories.length) fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
});

function jsonResponse(value: unknown) {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
}

function remoteTransaction(id: string, date: string, description: string, amount: number, category: string, categoryId: string, type: "DEBIT" | "CREDIT") {
  return {
    id, accountId: "bank", date, description, descriptionRaw: null, amount, currencyCode: "BRL",
    category, categoryId, type, operationType: null, status: "POSTED", paymentData: null,
  };
}

describe("saldo doctor", () => {
  it("runs a healthy deep audit without treating classification overrides as source mismatches", async () => {
    const databasePath = fixture();
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
      calls.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/items/item") return jsonResponse({ id: "item", status: "UPDATED", executionStatus: "SUCCESS", consentExpiresAt: "2027-08-21T00:00:00.000Z" });
      if (url.pathname === "/accounts") return jsonResponse({ results: [{ id: "bank", itemId: "item", type: "BANK" }], totalPages: 1 });
      if (url.pathname === "/v2/transactions" && !url.searchParams.has("after")) return jsonResponse({
        results: [remoteTransaction("txn-1", "2026-08-20T00:00:00.000Z", "Market", -30, "Food", "cat-food", "DEBIT")],
        next: "?accountId=bank&after=cursor",
      });
      if (url.pathname === "/v2/transactions" && url.searchParams.get("after") === "cursor") return jsonResponse({
        results: [remoteTransaction("txn-2", "2026-08-21T00:00:00.000Z", "Salary", 100, "Income", "cat-income", "CREDIT")],
        next: null,
      });
      return new Response("not found", { status: 404 });
    };

    const result = await diagnoseSaldo({
      databasePath, mode: "deep", now: new Date("2026-08-21T13:00:00.000Z"), fetchImpl,
      environment: { PLUGGY_API_KEY: "test-key", PLUGGY_ITEM_IDS: "item" },
    });

    assert.equal(result.healthy, true);
    assert.equal(result.checks.find((entry) => entry.id === "pluggy.transactions.complete")?.status, "pass");
    assert.equal(result.checks.find((entry) => entry.id === "pluggy.transactions.fields")?.status, "pass");
    assert.equal((result.checks.find((entry) => entry.id === "pluggy.transactions.complete")?.details as { overridesIgnored: number } | undefined)?.overridesIgnored, 1);
    assert.ok(calls.some((url) => url.includes("after=cursor")), "expected cursor pagination to be followed");
  });

  it("compares a card transaction's bill where Pluggy puts it, in creditCardMetadata (B33)", () => {
    const db = openDatabase(fixture());
    try {
      db.prepare("INSERT INTO bills (id, account_id, due_date, raw_json, synced_at) VALUES ('bill-1', 'bank', '2026-09-05', '{}', 'x')").run();
      db.prepare("UPDATE transactions SET bill_id='bill-1' WHERE id='txn-1'").run();
      const remote = (billId: string) => new Map([["bank", [
        { ...remoteTransaction("txn-1", "2026-08-20T00:00:00.000Z", "Market", -30, "Food", "cat-food", "DEBIT"), creditCardMetadata: { billId } },
        remoteTransaction("txn-2", "2026-08-21T00:00:00.000Z", "Salary", 100, "Income", "cat-income", "CREDIT"),
      ]]]);
      const fields = (billId: string) => comparePluggyTransactions(db, remote(billId)).find((entry) => entry.id === "pluggy.transactions.fields")!;
      assert.equal(fields("bill-1").status, "pass");
      assert.deepEqual((fields("bill-2").details as { fields: Record<string, number> }).fields, { billId: 1 });
    } finally { db.close(); }
  });

  const localDoctor = (databasePath: string) => diagnoseSaldo({
    databasePath, mode: "local", now: new Date("2026-08-21T13:00:00.000Z"),
    configFile: path.join(path.dirname(databasePath), "missing_pluggy_config"),
    environment: { PLUGGY_ITEM_IDS: "item" },
  });

  it("warns about accounts and investments the latest sync of their Item did not return", async () => {
    const databasePath = fixture();
    const db = openDatabase(databasePath);
    db.prepare(`INSERT INTO accounts (id,item_id,type,name,raw_json,synced_at)
      VALUES ('closed','item','BANK','Old savings','{}','2026-07-01T12:00:00.000Z')`).run();
    db.prepare(`INSERT INTO investments (id,item_id,type,name,raw_json,synced_at)
      VALUES ('bond','item','FIXED_INCOME','Matured bond','{}','2026-07-01T12:00:00.000Z'),
             ('fund','item','MUTUAL_FUND','Current fund','{}','2026-08-21T12:00:00.000Z')`).run();
    db.close();

    const result = await localDoctor(databasePath);
    const finding = result.checks.find((entry) => entry.id === "sync.missing_from_source");
    assert.equal(finding?.status, "warning");
    assert.deepEqual(finding?.details, { accounts: 1, investments: 1 });
    assert.equal(result.healthy, true);
  });

  it("warns about user decisions archived when sync removed their transaction", async () => {
    const databasePath = fixture();
    let result = await localDoctor(databasePath);
    assert.equal(result.checks.find((entry) => entry.id === "sync.missing_from_source")?.status, "pass");
    assert.equal(result.checks.find((entry) => entry.id === "overlays.detached")?.status, "pass");

    const db = openDatabase(databasePath);
    const insert = db.prepare(`INSERT INTO detached_overlays (transaction_id,kind,payload_json,detached_at,restored_at)
      VALUES (?,?,?,?,?)`);
    insert.run("gone-1", "transaction_overrides", "{}", "2026-08-20T12:00:00.000Z", null);
    insert.run("gone-1", "plan_transaction_assignments", "{}", "2026-08-20T12:00:00.000Z", null);
    insert.run("back", "transaction_overrides", "{}", "2026-08-19T12:00:00.000Z", "2026-08-20T12:00:00.000Z");
    db.close();

    result = await localDoctor(databasePath);
    const finding = result.checks.find((entry) => entry.id === "overlays.detached");
    assert.equal(finding?.status, "warning");
    assert.deepEqual(finding?.details, { detached: 2, transactions: 1 });
    assert.equal(result.healthy, true);
  });

  it("warns about open re-attachment candidates without failing (T3.C12)", async () => {
    const databasePath = fixture();
    let result = await localDoctor(databasePath);
    assert.equal(result.checks.find((entry) => entry.id === "overlays.reattachment")?.status, "pass");

    const db = openDatabase(databasePath);
    db.exec(`
      INSERT INTO detached_overlays (transaction_id, kind, payload_json, detached_at) VALUES ('gone-1', 'transaction_overrides', '{}', '2026-08-20T12:00:00.000Z');
      INSERT INTO reattachment_candidates (removed_transaction_id, new_transaction_id, account_id, removed_json, detected_at)
        VALUES ('gone-1', 'txn-1', 'bank', '{}', '2026-08-21T12:00:00.000Z'), ('gone-1', 'txn-2', 'bank', '{}', '2026-08-21T12:00:00.000Z');
    `);
    db.close();
    result = await localDoctor(databasePath);
    const finding = result.checks.find((entry) => entry.id === "overlays.reattachment");
    assert.equal(finding?.status, "warning");
    assert.deepEqual(finding?.details, { ready: 0, ambiguous: 2 });
    assert.match(finding?.summary ?? "", /2 re-attachment candidates/);
    assert.equal(result.healthy, true);

    const dropped = openDatabase(databasePath);
    dropped.exec("DROP TABLE reattachment_candidates");
    dropped.close();
    assert.equal((await localDoctor(databasePath)).checks.find((entry) => entry.id === "overlays.reattachment")?.status, "pass");
  });

  it("reads a database created before detached overlays existed", async () => {
    const databasePath = fixture();
    const db = openDatabase(databasePath);
    db.exec("DROP TABLE detached_overlays");
    db.close();

    const result = await localDoctor(databasePath);
    assert.equal(result.checks.find((entry) => entry.id === "overlays.detached")?.status, "pass");
  });

  it("reports missing Pluggy transactions without modifying the database", async () => {
    const databasePath = fixture();
    const missing = remoteTransaction("txn-missing", "2026-08-21T01:00:00.000Z", "Missing", -12, "Food", "cat-food", "DEBIT");
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/items/item") return jsonResponse({ id: "item", status: "UPDATED", executionStatus: "SUCCESS" });
      if (url.pathname === "/accounts") return jsonResponse({ results: [{ id: "bank", itemId: "item" }], totalPages: 1 });
      if (url.pathname === "/v2/transactions") return jsonResponse({ results: [
        remoteTransaction("txn-1", "2026-08-20T00:00:00.000Z", "Market", -30, "Food", "cat-food", "DEBIT"),
        remoteTransaction("txn-2", "2026-08-21T00:00:00.000Z", "Salary", 100, "Income", "cat-income", "CREDIT"),
        missing,
      ], next: null });
      return new Response("not found", { status: 404 });
    };

    const result = await diagnoseSaldo({
      databasePath, mode: "deep", now: new Date("2026-08-21T13:00:00.000Z"), fetchImpl,
      environment: { PLUGGY_API_KEY: "test-key", PLUGGY_ITEM_IDS: "item" },
    });
    assert.equal(result.healthy, false);
    const completeness = result.checks.find((entry) => entry.id === "pluggy.transactions.complete");
    assert.equal(completeness?.status, "fail");
    assert.equal((completeness?.details as { missing: number } | undefined)?.missing, 1);

    const db = openDatabase(databasePath);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM transactions").get() as { count: number }).count, 2);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM transaction_overrides").get() as { count: number }).count, 1);
    db.close();
  });

  it("skips the deep comparison when any configured Item failed to load (B15)", async () => {
    const databasePath = fixture();
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
      calls.push(url.pathname);
      if (url.pathname === "/items/item") return jsonResponse({ id: "item", status: "UPDATED", executionStatus: "SUCCESS" });
      if (url.pathname === "/items/second-item") return new Response("missing", { status: 404 });
      if (url.pathname === "/accounts") return jsonResponse({ results: [{ id: "bank", itemId: "item" }], totalPages: 1 });
      if (url.pathname === "/v2/transactions") return jsonResponse({ results: [], next: null });
      return new Response("not found", { status: 404 });
    };
    const result = await diagnoseSaldo({
      databasePath, mode: "deep", now: new Date("2026-08-21T13:00:00.000Z"), fetchImpl,
      environment: { PLUGGY_API_KEY: "test-key", PLUGGY_ITEM_IDS: "item,second-item" },
    });
    assert.equal(result.checks.find((entry) => entry.id === "pluggy.items.reachable")?.status, "fail");
    assert.equal(result.checks.find((entry) => entry.id === "pluggy.transactions.audit")?.status, "skipped");
    assert.equal(result.checks.find((entry) => entry.id === "pluggy.transactions.complete"), undefined);
    assert.ok(!calls.includes("/v2/transactions"), "no transactions are fetched for an incomplete audit");
  });

  const onlineDoctor = (databasePath: string, items: Record<string, Record<string, unknown>>) => diagnoseSaldo({
    databasePath, mode: "online", now: new Date("2026-08-21T13:00:00.000Z"),
    environment: { PLUGGY_API_KEY: "test-key", PLUGGY_ITEM_IDS: Object.keys(items).join(",") },
    fetchImpl: async (input) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
      const itemId = url.pathname.match(/^\/items\/(.+)$/)?.[1];
      if (itemId && items[itemId]) return jsonResponse({ id: itemId, ...items[itemId] });
      if (url.pathname === "/accounts") return jsonResponse({ results: url.searchParams.get("itemId") === "item" ? [{ id: "bank", itemId: "item" }] : [], totalPages: 1 });
      return new Response("not found", { status: 404 });
    },
  });
  const withSecondItem = () => {
    const databasePath = fixture();
    const db = openDatabase(databasePath);
    db.prepare("INSERT INTO items (id,status,execution_status,raw_json,synced_at) VALUES ('item-b','UPDATED','SUCCESS','{}','2026-08-21T12:00:00.000Z')").run();
    db.close();
    return databasePath;
  };
  const onlineCheck = (result: Awaited<ReturnType<typeof diagnoseSaldo>>, id: string) => {
    const { status, summary, details, remediation } = result.checks.find((entry) => entry.id === id)!;
    return { status, summary, details, remediation };
  };

  it("fails online when an Item has no successful update or a consent has expired", async () => {
    const result = await onlineDoctor(withSecondItem(), {
      item: { status: "LOGIN_ERROR", executionStatus: "ERROR", consentExpiresAt: "2026-08-20T00:00:00.000Z" },
      // A partial run that did not update transactions is as unhealthy as an error.
      "item-b": { status: "UPDATED", executionStatus: "PARTIAL_SUCCESS", statusDetail: { transactions: { isUpdated: false } }, consentExpiresAt: "2026-09-10T00:00:00.000Z" },
    });
    assert.equal(result.healthy, false);
    assert.equal(onlineCheck(result, "pluggy.items.reachable").status, "pass");
    assert.deepEqual(onlineCheck(result, "pluggy.items.fresh"), { status: "fail", summary: "2 Pluggy Items do not report a successful transaction update",
      details: { healthy: 0, partial: 0, unhealthy: 2 }, remediation: "Resolve connector, consent, credential, or MFA errors before trusting completeness." });
    assert.deepEqual(onlineCheck(result, "pluggy.consents"), { status: "fail", summary: "1 Pluggy consent has expired",
      details: { expired: 1, expiringSoon: 1 }, remediation: "Reconnect the affected Item to renew consent." });
  });

  it("warns online about a partial update with fresh transactions and a consent that expires within 30 days", async () => {
    const result = await onlineDoctor(withSecondItem(), {
      item: { status: "UPDATED", executionStatus: "PARTIAL_SUCCESS", statusDetail: { transactions: { isUpdated: true } }, consentExpiresAt: "2026-09-15T00:00:00.000Z" },
      "item-b": { status: "UPDATED", executionStatus: "SUCCESS", consentExpiresAt: "2026-09-25T00:00:00.000Z" },
    });
    assert.equal(result.healthy, true, JSON.stringify(result.checks.filter((entry) => entry.status === "fail")));
    assert.deepEqual(onlineCheck(result, "pluggy.items.fresh"), { status: "warning", summary: "1 Items completed partially but report transactions as updated",
      details: { healthy: 1, partial: 1 }, remediation: undefined });
    assert.deepEqual(onlineCheck(result, "pluggy.consents"), { status: "warning", summary: "1 Pluggy consent expires within 30 days",
      details: { expiringSoon: 1 }, remediation: "Plan to renew the affected consent before it expires." });
    assert.equal(onlineCheck(result, "pluggy.accounts.complete").status, "pass");
  });

  it("reports a fresh install with no sync yet as healthy with warnings (B21)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-doctor-test-"));
    temporaryDirectories.push(directory);
    const databasePath = path.join(directory, "finance.db");
    openDatabase(databasePath).close();
    const result = await diagnoseSaldo({ databasePath, mode: "local", now: new Date("2026-08-21T13:00:00.000Z"), configFile: path.join(directory, "missing"), environment: {} });
    assert.equal(result.healthy, true, JSON.stringify(result.checks.filter((entry) => entry.status === "fail")));
    for (const id of ["sync.latest", "items.local_state", "transactions.available"]) {
      assert.equal(result.checks.find((entry) => entry.id === id)?.status, "warning", id);
    }
  });

  it("reports a sync that is running now as a warning, and one with no live process as interrupted (B21, B6)", async () => {
    const databasePath = fixture();
    const db = openDatabase(databasePath);
    db.prepare("INSERT INTO sync_runs (started_at,status,item_ids_json) VALUES ('2026-08-21T12:59:00.000Z','running','[\"item\"]')").run();
    db.close();
    fs.writeFileSync(`${databasePath}.sync-lock`, JSON.stringify({ pid: process.pid, startedAt: "2026-08-21T12:59:00.000Z" }), { mode: 0o600 });
    let result = await localDoctor(databasePath);
    let latest = result.checks.find((entry) => entry.id === "sync.latest");
    assert.equal(latest?.status, "warning");
    assert.match(latest!.summary, /in progress/);
    assert.equal(result.healthy, true);

    // The holder is gone: the run was interrupted.
    fs.writeFileSync(`${databasePath}.sync-lock`, JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: "2026-08-21T12:59:00.000Z" }), { mode: 0o600 });
    result = await localDoctor(databasePath);
    latest = result.checks.find((entry) => entry.id === "sync.latest");
    assert.equal(latest?.status, "fail");
    assert.match(latest!.summary, /interrupted/);
    fs.rmSync(`${databasePath}.sync-lock`);
    result = await localDoctor(databasePath);
    assert.equal(result.checks.find((entry) => entry.id === "sync.latest")?.status, "fail");
  });

  it("runs registered local checks after their anchor, last without one, and reports a check that throws", async () => {
    const databasePath = fixture();
    const plain = (await localDoctor(databasePath)).checks.map((entry) => entry.id);
    const result = await diagnoseSaldo({
      databasePath, mode: "local", now: new Date("2026-08-21T13:00:00.000Z"),
      configFile: path.join(path.dirname(databasePath), "missing_pluggy_config"), environment: { PLUGGY_ITEM_IDS: "item" },
      checks: [
        { id: "fixture.anchored", after: "categories.integrity", run: (db) => ({ id: "fixture.anchored", status: "pass", summary: `${(db.prepare("SELECT COUNT(*) AS n FROM transactions").get() as { n: number }).n} rows` }) },
        { id: "fixture.last", run: () => ({ id: "fixture.last", status: "warning", summary: "Last" }) },
        { id: "fixture.broken", after: "unknown.anchor", run: () => { throw new Error("private detail"); } },
      ],
    });
    const ids = result.checks.map((entry) => entry.id);
    const anchor = plain.indexOf("categories.integrity");
    assert.deepEqual(ids, [...plain.slice(0, anchor + 1), "fixture.anchored", ...plain.slice(anchor + 1, plain.indexOf("config.pluggy")), "fixture.last", "fixture.broken", "config.pluggy"]);
    assert.equal(result.checks.find((entry) => entry.id === "fixture.anchored")?.summary, "2 rows");
    const broken = result.checks.find((entry) => entry.id === "fixture.broken")!;
    assert.equal(broken.status, "fail");
    assert.doesNotMatch(JSON.stringify(broken), /private detail/);
    assert.equal(result.healthy, false);
  });
});
