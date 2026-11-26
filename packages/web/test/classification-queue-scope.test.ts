import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/app.js";
import { openEngineDatabase } from "@saldo/engine/database";
import { createCategory } from "@saldo/core/categories";
import { applySingleChange } from "@saldo/core/changes";
import { createPlanLine, getPlan, setPlanTransactionMonth } from "@saldo/engine/plan";
import { localProvider } from "@saldo/engine/classification-provider";
import { enqueueClassification, processNextClassification, getClassificationReview, reviewClassification } from "@saldo/engine/classification";

const august = { from: "2026-08-01", to: "2026-08-31" };
const planningAugust = { ...august, month: "2026-08" };

describe("classification queue universe and pagination", () => {
  let db: Database.Database;
  let app: FastifyInstance | undefined;
  beforeEach(() => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('fixture-item','{}','2026-08-20')").run();
    db.prepare(`INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at)
      VALUES ('bank','fixture-item','BANK','Fixture checking','{}','2026-08-20'),
      ('card','fixture-item','CREDIT','Fixture card','{}','2026-08-20')`).run();
    for (const category of ["Shopping", "Groceries", "Uncategorized"]) createCategory(db, category);
  });
  afterEach(async () => { if (app) await app.close(); app = undefined; db.close(); });

  function add(id: string, options: { account?: string; date?: string; purchaseDate?: string; category?: string; description?: string; status?: string } = {}) {
    db.prepare(`INSERT INTO transactions
      (id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
      VALUES (?,?,?,?,-25,'BRL',?,'DEBIT',?,?,'2026-08-20')`).run(id, options.account ?? "bank", options.date ?? "2026-08-12",
        options.description ?? `Invented purchase ${id}`, options.category ?? "Shopping", options.status ?? "POSTED",
        JSON.stringify(options.purchaseDate ? { creditCardMetadata: { purchaseDate: options.purchaseDate } } : {}));
  }
  async function drain() {
    while (await processNextClassification(db, localProvider)) { /* isolated fixture */ }
  }
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;

  it("counts the full unprepared population and makes every pending item reachable beyond the first 200", async () => {
    db.transaction(() => { for (let index = 0; index < 205; index++) add(`purchase-${String(index).padStart(3, "0")}`); })();
    const empty = getClassificationReview(db, august);
    assert.equal(empty.scope.totalTransactions, 205);
    assert.equal(empty.scope.eligibleTransactions, 205);
    assert.equal(empty.scope.needsPreparation, 205);
    assert.equal(enqueueClassification(db, { ...august, limit: 100 }).queued, 100);
    await drain();
    const partial = getClassificationReview(db, august);
    assert.equal(partial.scope.pending, 100);
    assert.equal(partial.scope.needsPreparation, 105, "Preparing one batch must not hide the remaining population");
    assert.equal(enqueueClassification(db, { ...august, limit: 100 }).queued, 100);
    await drain();
    assert.equal(enqueueClassification(db, { ...august, limit: 100 }).queued, 5);
    await drain();
    const reached = new Set<string>();
    for (let page = 1; page <= 3; page++) {
      const result = getClassificationReview(db, { ...august, page, pageSize: 100 });
      assert.equal(result.pagination.page, page);
      assert.equal(result.pagination.pageSize, 100);
      assert.equal(result.pagination.total, 205);
      assert.equal(result.pagination.totalPages, 3);
      assert.equal(result.proposals.length, page === 3 ? 5 : 100);
      assert.equal(result.scope.pending, 205);
      assert.equal(result.scope.needsPreparation, 0);
      for (const proposal of result.proposals) {
        assert.equal(reached.has(proposal.transactionId), false, "Pages must not overlap");
        reached.add(proposal.transactionId);
      }
    }
    assert.equal(reached.size, 205);
    assert.equal(count("classification_proposals"), 205);
    assert.equal(count("transaction_overrides"), 0);
    assert.equal(enqueueClassification(db, { ...august, limit: 100 }).queued, 0);
  });

  it("uses the planning-month universe instead of blindly filtering posting dates", async () => {
    db.prepare("INSERT INTO plan_months(month,model_version,created_at) VALUES ('2026-08',2,'2026-08-01')").run();
    add("bank-august");
    add("card-posted-september", { account: "card", date: "2026-09-02", purchaseDate: "2026-08-15" });
    add("card-posted-august", { account: "card", date: "2026-08-16", purchaseDate: "2026-07-15" });
    add("manually-in-august", { date: "2026-07-25" });
    add("manually-out-of-august", { date: "2026-08-20" });
    setPlanTransactionMonth(db, "manually-in-august", "2026-08", "Invented fixture attribution");
    setPlanTransactionMonth(db, "manually-out-of-august", "2026-09", "Invented fixture attribution");
    const posting = getClassificationReview(db, august);
    assert.equal(posting.scope.dateBasis, "posting_date");
    assert.equal(posting.scope.totalTransactions, 3);
    const planned = getClassificationReview(db, planningAugust);
    assert.equal(planned.scope.dateBasis, "planning_month");
    assert.equal(planned.scope.month, "2026-08");
    assert.equal(planned.scope.totalTransactions, 3);
    assert.equal(enqueueClassification(db, planningAugust).queued, 3);
    await drain();
    const result = getClassificationReview(db, planningAugust);
    assert.deepEqual(new Set(result.proposals.map((item) => item.transactionId)), new Set([
      "bank-august", "manually-in-august", "card-posted-september",
    ]));
    assert.equal(result.scope.eligibleTransactions, 3);
    assert.equal(result.scope.pending, 3);
  });

  it("reads a missing planning month without creating plan snapshots or touching source rows", () => {
    add("no-plan-yet");
    const changes = (db.prepare("SELECT total_changes() AS count").get() as { count: number }).count;
    const before = db.prepare("SELECT * FROM transactions").all();
    const result = getClassificationReview(db, planningAugust);
    assert.equal(result.scope.dateBasis, "planning_month");
    assert.equal(result.scope.month, "2026-08");
    assert.equal(count("plan_months"), 0);
    assert.equal(count("plan_month_lines"), 0);
    assert.deepEqual(db.prepare("SELECT * FROM transactions").all(), before);
    assert.equal((db.prepare("SELECT total_changes() AS count").get() as { count: number }).count, changes);
  });

  it("reports forecast and protected override exclusions separately and never queues an override", async () => {
    const broad = { from: "2026-08-01", to: "2099-08-31" };
    add("ordinary");
    add("posted-override");
    add("pending-override", { status: "PENDING" });
    add("future-forecast", { date: "2099-08-12", status: "PENDING" });
    applySingleChange(db, "posted-override", { category: "Groceries" }, "cli");
    applySingleChange(db, "pending-override", { category: "Groceries" }, "cli");
    const protectedScope = getClassificationReview(db, broad).scope;
    assert.equal(protectedScope.totalTransactions, 4);
    assert.equal(protectedScope.excludedForecast, 1);
    assert.equal(protectedScope.excludedProtectedOverrides, 2);
    assert.equal(protectedScope.eligibleTransactions, 1);
    assert.equal(enqueueClassification(db, broad).queued, 1);
    await drain();
    assert.deepEqual(getClassificationReview(db, broad).proposals.map((item) => item.transactionId), ["ordinary"]);
    assert.equal(count("transaction_overrides"), 2);
  });

  it("preserves an unchanged pending proposal rather than replacing it during repeated generation", async () => {
    add("unchanged");
    enqueueClassification(db, august);
    await drain();
    const before = db.prepare("SELECT * FROM classification_proposals").all();
    assert.equal(enqueueClassification(db, august).queued, 0);
    assert.deepEqual(db.prepare("SELECT * FROM classification_proposals").all(), before);
    assert.equal(getClassificationReview(db, august).scope.pending, 1);
    assert.equal(getClassificationReview(db, august).scope.needsPreparation, 0);
  });

  it("does not reopen a saved review on repeated generation", async () => {
    add("reviewed");
    enqueueClassification(db, august);
    await drain();
    const proposal = getClassificationReview(db, august).proposals[0];
    const review = reviewClassification(db, proposal.id, { requestKey: "saved-review-scope", action: "approve" });
    const before = db.prepare("SELECT * FROM classification_reviews WHERE id=?").get(review.id);
    assert.equal(enqueueClassification(db, august).queued, 0);
    await drain();
    const result = getClassificationReview(db, august);
    assert.equal(result.scope.reviewed, 1);
    assert.equal(result.scope.needsPreparation, 0);
    assert.equal(result.scope.pending, 0);
    assert.equal(result.proposals.length, 0);
    assert.equal(count("classification_jobs"), 1);
    assert.deepEqual(db.prepare("SELECT * FROM classification_reviews WHERE id=?").get(review.id), before);
    assert.equal((db.prepare("SELECT status FROM classification_proposals WHERE id=?").get(proposal.id) as { status: string }).status, "approved");
  });

  it("keeps unplanned budget coverage distinct from whether the existing category is wrong", async () => {
    createPlanLine(db, "2026-08", { name: "Groceries budget", direction: "expense", mode: "variable", amount: 100,
      budgetCategory: "Groceries", recurring: false });
    add("unplanned-canonical", { category: "Shopping" });
    assert.ok(getPlan(db, "2026-08", { asOf: "2026-08-20" }).unplanned.some((row) => row.id === "unplanned-canonical"));
    const before = getClassificationReview(db, planningAugust);
    assert.equal(before.scope.unplannedCount, 1);
    assert.equal(before.scope.unplannedEligible, 1);
    assert.equal(before.scope.needsPreparation, 1);
    enqueueClassification(db, planningAugust);
    await drain();
    const proposal = getClassificationReview(db, planningAugust).proposals[0];
    assert.equal(proposal.features.category, "Shopping");
    assert.equal(proposal.decision.category, "Shopping", "Lack of budget coverage does not establish an incorrect category");
    assert.equal(count("transaction_overrides"), 0);
  });

  it("reports plan-rule conflicts independently of the classification candidate", () => {
    for (const name of ["Named item one", "Named item two"]) createPlanLine(db, "2026-08", { name, direction: "expense", amount: 100,
      matchRules: [{ description: "Conflict vendor" }], recurring: false });
    add("conflicting-plan", { description: "Conflict vendor", category: "Shopping" });
    assert.equal(getPlan(db, "2026-08", { asOf: "2026-08-20" }).conflicts.length, 1);
    const scope = getClassificationReview(db, planningAugust).scope;
    assert.equal(scope.conflictCount, 1);
    assert.equal(scope.conflictEligible, 1);
    assert.equal(scope.eligibleTransactions, 1);
  });

  it("validates one-based pagination and planning-month inputs at the API boundary", async () => {
    app = await createApp({ db, frontend: false });
    const base = `/api/classification/review?from=${august.from}&to=${august.to}`;
    for (const suffix of ["&page=0", "&page=-1", "&page=1.5", "&page=invalid", "&pageSize=0", "&pageSize=201", "&month=2026-13"]) {
      const statusCode: number = (await app.inject({ method: "GET", url: `${base}${suffix}` })).statusCode;
      assert.equal(statusCode, 400, `Expected invalid query ${suffix} to be rejected`);
    }
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/classification/jobs", payload: { ...august, month: "2026-00" } })).statusCode, 400);
    const valid = await app.inject({ method: "GET", url: `${base}&month=2026-08&page=1&pageSize=25` });
    assert.equal(valid.statusCode, 200);
    assert.equal(valid.json().pagination.page, 1);
    assert.equal(valid.json().pagination.pageSize, 25);
    assert.equal(valid.json().scope.dateBasis, "planning_month");
  });
});
