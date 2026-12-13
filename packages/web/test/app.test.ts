import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/app.js";
import { createCategory } from "@saldo/core/categories";
import { createChangeBatch } from "@saldo/core/changes";
import { listLocalRules } from "@saldo/core/local-rules";
import { openEngineDatabase } from "@saldo/engine/database";

function ledger() {
  const db = openEngineDatabase(":memory:");
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-01')").run();
  db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', '{}', '2026-08-01')").run();
  db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES ('txn', 'bank', '2026-08-01', 'Shop', -20, 'Shopping', 'DEBIT', 'POSTED', '{}', '2026-08-01')").run();
  createCategory(db, "Shopping", "imported"); createCategory(db, "Groceries");
  return db;
}

describe("activity query", () => {
  const db = ledger();
  let app: FastifyInstance;
  before(async () => {
    db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, amount, transaction_type, status, raw_json, synced_at)
      VALUES ('forecast', 'bank', '2099-08-15', -10, 'DEBIT', 'PENDING', '{}', '2026-08-01')`).run();
    app = await createApp({ db, frontend: false });
  });
  after(async () => { await app.close(); db.close(); });

  it("includes forecasts only with true or 1", async () => {
    const url = "/api/activity?from=2026-08-01&to=2099-08-31";
    for (const value of [undefined, "false", "0", "true", "1"]) {
      const response = await app.inject({ url: url + (value === undefined ? "" : `&includeForecast=${value}`) });
      assert.equal(response.statusCode, 200);
      const include = value === "true" || value === "1";
      assert.equal(response.json().total, include ? 2 : 1);
      assert.equal(response.json().rows.some((row: { isForecast: number }) => row.isForecast), include);
    }
    for (const value of ["", "yes", "FALSE", "2", "false&includeForecast=true"]) {
      assert.equal((await app.inject({ url: `${url}&includeForecast=${value}` })).statusCode, 400);
    }
  });

  it("resolves historical end dates and rejects invalid or unknown filters", async () => {
    const url = "/api/activity?to=2026-08-31";
    assert.equal((await app.inject({ url })).json().total, 1);
    for (const suffix of ["rail=PIX&rail=bad", "rail=", "classification=bad", "rails=PIX", "from=", "offset=1e30"]) {
      assert.equal((await app.inject({ url: `${url}&${suffix}` })).statusCode, 400, suffix);
    }
  });
});

describe("change API", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  before(async () => {
    db = ledger();
    app = await createApp({ db, frontend: false });
  });
  after(async () => { await app.close(); db.close(); });

  it("routes manual edits through audited batches and exposes history", async () => {
    const edited = await app.inject({ method: "PATCH", headers: { "x-saldo-request": "1" }, url: "/api/transactions/txn", payload: { category: "Groceries", classification: "expense", excludeFromSpending: false } });
    assert.equal(edited.statusCode, 200);
    const batchId = edited.json().batchId as string;
    const batch = await app.inject({ method: "GET", url: `/api/change-batches/${batchId}` });
    assert.equal(batch.json().status, "applied");
    const undone = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: `/api/change-batches/${batchId}/undo` });
    assert.equal(undone.json().status, "undone");
    assert.equal((await app.inject({ method: "GET", url: "/api/transactions/txn" })).json().category, "Shopping");
  });

  it("refuses to undo an edit while a later edit to the same transaction is still applied, and says which", async () => {
    const edit = async (category: string) => (await app.inject({ method: "PATCH", headers: { "x-saldo-request": "1" }, url: "/api/transactions/txn", payload: { category } })).json().batchId as string;
    const undo = (id: string) => app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: `/api/change-batches/${id}/undo` });
    const first = await edit("Groceries"), second = await edit("Shopping"), third = await edit("Groceries");
    const refused = await undo(first);
    assert.deepEqual([refused.statusCode, refused.json().code, refused.json().details.batchId], [409, "CONFLICT", third]);
    assert.match(refused.json().error, /^A later change to this transaction is still applied: “.+” \(batch .+\)\. Undo that one first\. Nothing was changed\.$/);
    assert.equal((await app.inject({ method: "GET", url: "/api/transactions/txn" })).json().category, "Groceries");
    for (const id of [third, second, first]) assert.equal((await undo(id)).json().status, "undone");
    assert.equal((await app.inject({ method: "GET", url: "/api/transactions/txn" })).json().category, "Shopping");
  });

  it("reads a draft's rules with what each matches now, from the ledger, and applies and undoes them", async () => {
    const draft = createChangeBatch(db, { title: "Remember the shop", source: "advisor", changes: [], rules: [{ description: "shop", category: "Groceries" }] });
    const read = await app.inject({ method: "GET", url: `/api/change-batches/${draft.id}` });
    assert.equal(read.statusCode, 200);
    const [rule] = read.json().rules;
    assert.deepEqual([rule.description, rule.category, rule.ruleId], ["shop", "Groceries", undefined]);
    assert.deepEqual({ ...rule.preview, sample: rule.preview.sample.map((match: { id: string; category: string; after: { category: string }; outcome: string }) => [match.id, match.category, match.after.category, match.outcome]) },
      { count: 1, changes: 1, own: 0, proposal: 0, conflict: null, sample: [["txn", "Shopping", "Groceries", "change"]] });
    const listed = (await app.inject({ method: "GET", url: "/api/change-batches?status=draft" })).json() as Array<{ id: string; changeCount: number; ruleCount: number }>;
    assert.deepEqual(listed.filter((row) => row.id === draft.id).map((row) => [row.changeCount, row.ruleCount]), [[0, 1]]);
    assert.deepEqual(listLocalRules(db), []);

    // Applied only with the revision of the preview that was read, and only while it is still that one.
    const apply = (payload?: object) => app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: `/api/change-batches/${draft.id}/apply`, ...(payload ? { payload } : {}) });
    assert.equal((await apply()).statusCode, 400);
    const stale = await apply({ revision: "0".repeat(64) });
    assert.deepEqual([stale.statusCode, stale.json().code, stale.json().details.revision], [409, "CONFLICT", read.json().revision]);
    assert.match(stale.json().error, /This changed since you last looked/);
    assert.deepEqual(listLocalRules(db), []);
    const applied = await apply({ revision: read.json().revision });
    assert.equal(applied.json().rules[0].ruleId, listLocalRules(db)[0].id);
    assert.equal((await app.inject({ method: "GET", url: "/api/transactions/txn" })).json().category, "Groceries");
    const undone = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: `/api/change-batches/${draft.id}/undo` });
    assert.equal(undone.json().rules[0].undo, "removed");
    assert.deepEqual(listLocalRules(db), []);
    assert.equal((await app.inject({ method: "GET", url: "/api/transactions/txn" })).json().category, "Shopping");

    // The dashboard's own drafts carry no rules: the route keeps only the fields it names.
    const dashboard = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/change-batches",
      payload: { title: "Dashboard", changes: [{ transactionId: "txn", classification: "other" }], rules: [{ description: "shop", category: "Groceries" }] } });
    assert.deepEqual(dashboard.json().rules, []);
    await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: `/api/change-batches/${dashboard.json().id}/discard` });
  });

  it("serves the all-cards analysis ahead of a single card's detail", async () => {
    const response = await app.inject({ method: "GET", url: "/api/cards/spending?from=2026-08-01&to=2026-08-31" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().period, { from: "2026-08-01", to: "2026-08-31" });
    assert.equal((await app.inject({ method: "GET", url: "/api/cards/spending?from=2026-8-1" })).statusCode, 400);
  });

  it("validates categories and reports missing transactions", async () => {
    assert.equal((await app.inject({ method: "PATCH", headers: { "x-saldo-request": "1" }, url: "/api/transactions/missing", payload: { category: "Shopping" } })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/categories", payload: { name: "" } })).statusCode, 400);
  });

  it("creates, reads, revises, and assigns monthly plan items", async () => {
    const created = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/plan/lines", payload: {
      month: "2026-08", name: "Groceries", direction: "expense", mode: "variable", amount: 300,
      budgetCategory: "Groceries",
    } });
    assert.equal(created.statusCode, 200);
    const lineId = created.json().id as string;
    assert.equal((await app.inject({ method: "GET", url: "/api/plan?month=2026-08" })).json().lines.length, 1);
    assert.equal((await app.inject({ method: "PATCH", headers: { "x-saldo-request": "1" }, url: `/api/plan/lines/${lineId}`, payload: { amount: 350, propagation: "month" } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/plan/assignments", payload: { month: "2026-08", transactionId: "txn", lineId } })).statusCode, 400);
    await app.inject({ method: "PATCH", headers: { "x-saldo-request": "1" }, url: "/api/transactions/txn", payload: { category: "Groceries", classification: "expense", excludeFromSpending: false } });
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/plan/assignments", payload: { month: "2026-08", transactionId: "txn", lineId } })).statusCode, 200);
    const plan = (await app.inject({ method: "GET", url: "/api/plan?month=2026-08" })).json();
    assert.equal(plan.lines[0].baselineAmount, 300);
    assert.equal(plan.lines[0].currentAmount, 350);
    assert.equal(plan.lines[0].actual, 20);
    const flexible = await app.inject({ method: "GET", url: "/api/flexible-spending?month=2026-08" });
    assert.equal(flexible.statusCode, 200);
    assert.equal(flexible.json().summary.actual, plan.reconciliation.flexibleGroupAmount);
    assert.equal(flexible.json().reconciliation.transactionDifference, 0);

    const named = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/plan/lines", payload: {
      month: "2026-08", name: "Water", direction: "expense", mode: "variable", amount: 400,
      matchRules: [{ category: "Water" }],
    } });
    assert.equal(named.statusCode, 200);
    const hybrid = (await app.inject({ method: "GET", url: "/api/plan?month=2026-08" })).json();
    assert.ok(hybrid.namedItems.some((line: { name: string }) => line.name === "Water"));
  });
});

describe("plan and override mutation API", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  before(async () => {
    db = ledger();
    app = await createApp({ db, frontend: false });
  });
  after(async () => { await app.close(); db.close(); });

  const send = (method: "POST" | "DELETE" | "PATCH", url: string, payload?: object) => app.inject({ method, url, headers: { "x-saldo-request": "1" }, ...(payload ? { payload } : {}) });
  const rows = (table: string) => db.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>;
  const plan = async () => (await app.inject({ method: "GET", url: "/api/plan?month=2026-08" })).json();
  const addLine = async (payload: object) => (await send("POST", "/api/plan/lines", { month: "2026-08", direction: "expense", amount: 0, ...payload })).json().id as string;

  it("resets a transaction's override through an audited batch", async () => {
    await send("PATCH", "/api/transactions/txn", { category: "Groceries", note: "Invented note" });
    const reset = await send("DELETE", "/api/transactions/txn/override");
    assert.equal(reset.statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/api/change-batches/${reset.json().batchId}` })).json().status, "applied");
    const transaction = (await app.inject({ method: "GET", url: "/api/transactions/txn" })).json();
    assert.deepEqual([transaction.category, transaction.note], ["Shopping", null]);
    assert.equal(rows("transaction_overrides").length, 0);
    const batches = rows("change_batches").length;
    const again = await send("DELETE", "/api/transactions/txn/override");
    assert.deepEqual([again.statusCode, again.json().code], [400, "VALIDATION_ERROR"]);
    assert.equal(rows("change_batches").length, batches);
  });

  it("deletes a plan row this month or from this month on", async () => {
    const lineId = await addLine({ name: "Invented subscription", amount: 25 });
    assert.equal((await send("DELETE", `/api/plan/lines/${lineId}?propagation=forever`)).statusCode, 400);
    assert.equal((await send("DELETE", "/api/plan/lines/invented-line")).statusCode, 404);
    assert.ok((await plan()).lines.some((line: { id: string }) => line.id === lineId));
    const deleted = await send("DELETE", `/api/plan/lines/${lineId}?propagation=future`);
    assert.deepEqual([deleted.statusCode, deleted.json()], [200, { ok: true }]);
    assert.equal((await plan()).lines.some((line: { id: string }) => line.id === lineId), false);
    assert.equal(rows("plan_month_lines").some((line) => line.id === lineId), false);
    assert.equal(rows("plan_series").find((series) => series.name === "Invented subscription")?.active_to, "2026-07");
  });

  it("tags and untags a transaction with a project", async () => {
    const projectId = await addLine({ name: "Invented porch", scope: "project" });
    const householdId = await addLine({ name: "Invented household", budgetCategory: "Shopping" });
    assert.equal((await send("POST", "/api/plan/project-assignments", { month: "2026-8", transactionId: "txn", lineId: projectId })).statusCode, 400);
    assert.equal((await send("POST", "/api/plan/project-assignments", { month: "2026-08", transactionId: "txn", lineId: householdId })).statusCode, 404);
    assert.equal(rows("plan_project_assignments").length, 0);
    const tagged = await send("POST", "/api/plan/project-assignments", { month: "2026-08", transactionId: "txn", lineId: projectId });
    assert.equal(tagged.statusCode, 200);
    assert.deepEqual(rows("plan_project_assignments").map(({ transaction_id, month, line_id }) => ({ transaction_id, month, line_id })), [{ transaction_id: "txn", month: "2026-08", line_id: projectId }]);
    const project = (await plan()).projects.find((row: { id: string }) => row.id === projectId);
    assert.deepEqual(project.matchedTransactions.map((row: { id: string; planMatch: string }) => [row.id, row.planMatch]), [["txn", "manual"]]);
    const untagged = await send("DELETE", "/api/plan/project-assignments/txn");
    assert.deepEqual([untagged.statusCode, untagged.json()], [200, { ok: true }]);
    assert.equal(rows("plan_project_assignments").length, 0);
    assert.equal((await send("DELETE", "/api/plan/project-assignments/invented-transaction")).statusCode, 200, "removing a missing tag is a no-op");
    for (const id of [projectId, householdId]) await send("DELETE", `/api/plan/lines/${id}`);
  });

  it("removes a manual plan assignment", async () => {
    const lineId = await addLine({ name: "Invented shopping", mode: "variable", amount: 50, budgetCategory: "Shopping" });
    assert.equal((await send("POST", "/api/plan/assignments", { month: "2026-08", transactionId: "txn", lineId })).statusCode, 200);
    assert.equal(rows("plan_transaction_assignments").length, 1);
    const removed = await send("DELETE", "/api/plan/assignments/txn");
    assert.deepEqual([removed.statusCode, removed.json()], [200, { ok: true }]);
    assert.equal(rows("plan_transaction_assignments").length, 0);
    const line = (await plan()).lines.find((row: { id: string }) => row.id === lineId);
    assert.deepEqual(line.matchedTransactions.map((row: { id: string; planMatch: string }) => [row.id, row.planMatch]), [["txn", "rule"]]);
    assert.equal((await send("DELETE", "/api/plan/assignments/invented-transaction")).statusCode, 200, "removing a missing assignment is a no-op");
    await send("DELETE", `/api/plan/lines/${lineId}`);
  });

  it("ignores a transaction in plan matching and restores it", async () => {
    const lineId = await addLine({ name: "Invented shopping", mode: "variable", amount: 50, budgetCategory: "Shopping" });
    await send("POST", "/api/plan/assignments", { month: "2026-08", transactionId: "txn", lineId });
    assert.equal((await send("POST", "/api/plan/ignored", { month: "August", transactionId: "txn" })).statusCode, 400);
    assert.equal((await send("POST", "/api/plan/ignored", { month: "2026-08", transactionId: "invented-transaction" })).statusCode, 404);
    const otherMonth = await send("POST", "/api/plan/ignored", { month: "2026-09", transactionId: "txn" });
    assert.deepEqual([otherMonth.statusCode, otherMonth.json().code], [404, "NOT_FOUND"]);
    assert.equal(rows("plan_transaction_assignments").length, 1, "a refused ignore keeps the assignment");
    assert.equal(rows("plan_ignored_transactions").length, 0);
    const ignored = await send("POST", "/api/plan/ignored", { month: "2026-08", transactionId: "txn" });
    assert.deepEqual([ignored.statusCode, ignored.json()], [200, { ok: true }]);
    let current = await plan();
    assert.deepEqual(current.ignoredTransactions.map((row: { id: string }) => row.id), ["txn"]);
    assert.equal(rows("plan_transaction_assignments").length, 0, "ignoring drops the manual assignment");
    assert.equal(current.lines.find((row: { id: string }) => row.id === lineId).actual, 0);
    const restored = await send("DELETE", "/api/plan/ignored/txn");
    assert.deepEqual([restored.statusCode, restored.json()], [200, { ok: true }]);
    current = await plan();
    assert.deepEqual(current.ignoredTransactions, []);
    assert.equal(current.lines.find((row: { id: string }) => row.id === lineId).actual, 20);
    assert.equal((await send("DELETE", "/api/plan/ignored/invented-transaction")).statusCode, 200, "restoring a missing transaction is a no-op");
  });
});

describe("spending and income API", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  const get = (url: string) => app.inject({ method: "GET", url });
  before(async () => {
    db = ledger();
    db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('card', 'item', 'CREDIT', 'Invented Card', '{}', '2026-08-01')").run();
    const add = db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, operation_type, status, raw_json, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', '{}', '2026-08-01')");
    add.run("card-buy", "card", "2026-08-03", "Invented Diner", 35, "Restaurants", "DEBIT", null);
    add.run("pix-buy", "bank", "2026-08-04", "Invented Stall", -15, "Uncategorized", "DEBIT", "PIX");
    add.run("pay", "bank", "2026-08-05", "Invented Salary", 900, "Salary", "CREDIT", null);
    app = await createApp({ db, frontend: false });
  });
  after(async () => { await app.close(); db.close(); });

  it("serves the totals, sources and breakdown of a direction", async () => {
    const response = await get("/api/flows?direction=spending&from=2026-08-01&to=2026-08-31");
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.deepEqual(body.period, { from: "2026-08-01", to: "2026-08-31" });
    assert.equal(body.total.amount, 70);
    assert.deepEqual(body.sources.map((source: { key: string }) => source.key), ["account:card", "method:pix", "method:other"]);
    assert.deepEqual(body.uncategorized, { amount: 15, count: 1 });
    assert.equal(body.breakdown.by, "category");
    assert.equal((await get("/api/flows?direction=income&from=2026-08-01&to=2026-08-31")).json().total.amount, 900);
  });

  it("takes one source as a string and several as a union", async () => {
    assert.equal((await get("/api/flows?direction=spending&from=2026-08-01&to=2026-08-31&source=account:card")).json().total.amount, 35);
    assert.equal((await get("/api/flows?direction=spending&from=2026-08-01&to=2026-08-31&source=account:card&source=method:pix")).json().total.amount, 50);
    const merchant = (await get("/api/flows?direction=spending&from=2026-08-01&to=2026-08-31&category=Restaurants&merchant=Invented%20Diner")).json();
    assert.equal(merchant.total.amount, 35);
    assert.equal(merchant.breakdown, undefined);
  });

  it("lists a scope's transactions in pages", async () => {
    const response = await get("/api/flows/transactions?direction=spending&from=2026-08-01&to=2026-08-31&sort=amount&dir=desc&limit=1&offset=0");
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.total, 3);
    assert.deepEqual(body.rows.map((row: { id: string }) => row.id), ["card-buy"]);
    assert.equal(body.rows[0].account, "Invented Card");
    assert.equal((await get("/api/flows/transactions?direction=spending&from=2026-08-01&to=2026-08-31&category=Uncategorized")).json().rows[0].id, "pix-buy");
  });

  it("refuses a malformed query", async () => {
    for (const query of ["direction=outflow", "", "direction=spending&source=account:bank", "direction=spending&source=method:cash", "direction=spending&source=card",
      "direction=spending&from=2026-8-1", "direction=spending&from=2026-08-31&to=2026-08-01", "direction=spending&category=", "direction=spending&invented=1"]) {
      assert.equal((await get(`/api/flows?${query}`)).statusCode, 400, query);
      assert.equal((await get(`/api/flows/transactions?${query}`)).statusCode, 400, query);
    }
    for (const query of ["sort=category", "dir=up", "limit=0", "limit=501", "offset=-1"]) {
      assert.equal((await get(`/api/flows/transactions?direction=spending&${query}`)).statusCode, 400, query);
    }
  });
});

describe("spending drill-down keys", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  const get = (url: string) => app.inject({ method: "GET", url });
  const longMerchant = "Invented Market ".repeat(13).trim();
  const longCategory = "Invented Category ".repeat(5).trim();
  before(async () => {
    db = ledger();
    const add = db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES (?, 'bank', ?, ?, ?, ?, 'DEBIT', 'POSTED', '{}', '2026-08-01')");
    add.run("long-1", "2026-08-02", longMerchant, -10, "Shopping");
    add.run("long-2", "2026-08-03", `${longMerchant} 01/02`, -12, "Shopping");
    add.run("blank-1", "2026-08-04", "   ", -7, "Shopping");
    add.run("blank-2", "2026-08-05", "", -8, "Shopping");
    add.run("long-category", "2026-08-06", "Invented Stall", -9, longCategory);
    app = await createApp({ db, frontend: false });
  });
  after(async () => { await app.close(); db.close(); });

  it("emits only keys that open their own scope", async () => {
    assert.ok(longMerchant.length > 200 && longCategory.length > 80);
    const scope = "direction=spending&from=2026-08-01&to=2026-08-31";
    const top = (await get(`/api/flows?${scope}`)).json();
    let merchants = 0;
    for (const category of top.breakdown.rows as Array<{ key: string; count: number }>) {
      const opened = await get(`/api/flows?${scope}&${new URLSearchParams({ category: category.key })}`);
      assert.equal(opened.statusCode, 200, category.key);
      const body = opened.json();
      assert.equal(body.total.count, category.count, category.key);
      for (const merchant of body.breakdown.rows as Array<{ key: string; label: string; count: number }>) {
        merchants += 1;
        assert.ok(merchant.key.trim(), "a blank description still has a key");
        const list = await get(`/api/flows/transactions?${scope}&${new URLSearchParams({ category: category.key, merchant: merchant.key })}`);
        assert.equal(list.statusCode, 200, merchant.key);
        assert.equal(list.json().total, merchant.count, merchant.key);
      }
    }
    assert.equal(merchants, 4, "Shop, the long merchant, the blank ones, and the long category's stall");
    const shopping = (await get(`/api/flows?${scope}&category=Shopping`)).json().breakdown.rows as Array<{ key: string; label: string; count: number }>;
    assert.equal(shopping.find((row) => row.count === 2 && row.key.startsWith("Invented Market"))?.key.length, 200, "the two installments are one merchant");
    const blank = shopping.find((row) => row.label === "No description");
    assert.deepEqual(blank && [blank.key, blank.count], ["No description", 2]);
  });

  it("names the chosen category and merchant in full and as the page shows them", async () => {
    const scope = "direction=spending&from=2026-08-01&to=2026-08-31";
    const long = ((await get(`/api/flows?${scope}&category=Shopping`)).json().breakdown.rows as Array<{ key: string; label: string; count: number }>)
      .find((row) => row.count === 2 && row.label.startsWith("Invented Market"));
    assert.ok(long && long.key !== long.label, "the long merchant's key is not its label");
    const opened = (await get(`/api/flows?${scope}&${new URLSearchParams({ category: "Shopping", merchant: long.key })}`)).json();
    assert.deepEqual(opened.selected.category, { key: "Shopping", label: "Shopping", name: "Shopping" });
    assert.deepEqual(opened.selected.merchant, { key: long.key, label: long.label, name: longMerchant });
    assert.ok(opened.selected.merchant.label.endsWith("…") && !opened.selected.merchant.label.includes(long.key.slice(-8)), "the label carries no hash");
    const category = ((await get(`/api/flows?${scope}`)).json().breakdown.rows as Array<{ key: string }>).find((row) => row.key.startsWith("Invented Category"));
    assert.ok(category);
    assert.equal((await get(`/api/flows?${scope}&${new URLSearchParams({ category: category.key })}`)).json().selected.category.name, longCategory);
    assert.deepEqual((await get(`/api/flows?${scope}`)).json().selected, {});
  });
});
