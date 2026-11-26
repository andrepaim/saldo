import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/app.js";
import { openEngineDatabase } from "@saldo/engine/database";
import { createCategory } from "@saldo/core/categories";
import { enqueueClassification, processNextClassification, getClassificationReview } from "@saldo/engine/classification";

const from = "2026-08-01", to = "2026-08-31";
const path = `/api/classification/review?from=${from}&to=${to}`;

describe("classification review API", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  beforeEach(async () => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-08-20')").run();
    db.prepare("INSERT INTO accounts(id,item_id,type,name,number,raw_json,synced_at) VALUES ('bank','item','BANK','Checking','private-account-987','{}','2026-08-20')").run();
    db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
      VALUES ('txn','bank','2026-08-12','Test Market',-25,'BRL','Shopping','DEBIT','POSTED','{"privateToken":"never-expose-raw"}','2026-08-20')`).run();
    createCategory(db, "Shopping", "imported"); createCategory(db, "Groceries");
    app = await createApp({ db, frontend: false });
  });
  afterEach(async () => { await app.close(); db.close(); });
  async function proposal() {
    enqueueClassification(db, { from, to });
    while (await processNextClassification(db)) { /* isolated fixture */ }
    return getClassificationReview(db, { from, to }).proposals[0];
  }

  it("requires bounded valid dates and validates review request bodies", async () => {
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/classification/jobs", payload: {} })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/classification/jobs", payload: { from: "yesterday", to } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/classification/jobs", payload: { from, to, limit: 501 } })).statusCode, 400);
    const item = await proposal();
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: `/api/classification/proposals/${item.id}/review`, payload: { action: "approve" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: `/api/classification/proposals/${item.id}/review`, payload: { requestKey: "invalid-action", action: "automatically-apply" } })).statusCode, 400);
  });

  it("returns only sanitized proposal evidence and provenance", async () => {
    await proposal();
    const response = await app.inject({ method: "GET", url: path });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.proposals.length, 1);
    assert.equal(body.proposals[0].features.description, "Test Market");
    assert.equal(body.proposals[0].status, "pending");
    assert.ok(Array.isArray(body.categories));
    assert.ok(Array.isArray(body.history));
    assert.doesNotMatch(response.body, /never-expose-raw|private-account-987|raw_json|payment_data_json/);
  });

  it("corrects, returns an idempotent receipt, and restores state through undo", async () => {
    const item = await proposal();
    const url = `/api/classification/proposals/${item.id}/review`;
    const payload = { requestKey: "api-correct-once", action: "correct", futurePattern: true, decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null, note: "Reviewed in the queue" } };
    const first = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url, payload });
    assert.equal(first.statusCode, 200);
    const repeated = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url, payload });
    assert.equal(repeated.statusCode, 200);
    assert.equal(repeated.json().id, first.json().id);
    const transaction = await app.inject({ method: "GET", url: "/api/transactions/txn" });
    assert.equal(transaction.json().category, "Groceries");
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url, payload: { ...payload, action: "skip" } })).statusCode, 409);
    const undone = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: `/api/classification/reviews/${first.json().id}/undo`, payload: {} });
    assert.equal(undone.statusCode, 200);
    assert.equal(undone.json().status, "undone");
    assert.equal((await app.inject({ method: "GET", url: "/api/transactions/txn" })).json().category, "Shopping");
    const history = (await app.inject({ method: "GET", url: path })).json().history;
    assert.equal(history[0].status, "undone");
  });

  it("returns conflict for a stale proposal and does not apply any correction", async () => {
    const item = await proposal();
    db.prepare("UPDATE transactions SET amount=-26 WHERE id='txn'").run();
    const response = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: `/api/classification/proposals/${item.id}/review`, payload: { requestKey: "stale-api", action: "approve" } });
    assert.equal(response.statusCode, 409);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM transaction_overrides").get() as { count: number }).count, 0);
  });

  it("accepts an explicit async request without applying resulting suggestions", async () => {
    const queued = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/classification/jobs", payload: { from, to, limit: 10 } });
    assert.equal(queued.statusCode, 200);
    assert.equal(queued.json().queued, 1);
    let response = await app.inject({ method: "GET", url: path });
    for (let attempt = 0; attempt < 100 && response.json().proposals.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      response = await app.inject({ method: "GET", url: path });
    }
    assert.equal(response.json().proposals.length, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM transaction_overrides").get() as { count: number }).count, 0);
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/classification/jobs", payload: { from, to } })).json().queued, 0);
  });

  it("obsoletes queued and running jobs from an old provider version when the app starts", async () => {
    const insert = db.prepare(`INSERT INTO classification_jobs
      (id,transaction_id,input_fingerprint,provider_version,status,created_at,started_at)
      VALUES (?,'txn',?,'retired-provider:0',?,'2026-08-20','2026-08-20')`);
    insert.run("old-queued", "old-queued-input", "queued");
    insert.run("old-running", "old-running-input", "running");
    const response = await app.inject({ method: "GET", url: path });
    assert.equal(response.statusCode, 200);
    const jobs = db.prepare("SELECT id,status FROM classification_jobs ORDER BY id").all();
    assert.deepEqual(jobs, [{ id: "old-queued", status: "obsolete" }, { id: "old-running", status: "obsolete" }]);
    assert.equal(response.json().proposals.length, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM transaction_overrides").get() as { count: number }).count, 0);
  });
});
