import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { openEngineDatabase } from "../src/database.js";
import { createCategory } from "@saldo/core/categories";
import { getClassificationCategoryChoices } from "../src/classification-category-choices.js";

describe("reviewed category picker preferences", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = openEngineDatabase(":memory:");
    for (const name of ["Groceries", "Shopping", "Transport", "Housing", "Health", "Travel", "Fees", "Salary"]) createCategory(db, name);
  });
  afterEach(() => db.close());

  function review(id: string, category: string, input: { action?: "approve" | "correct" | "skip"; status?: "applied" | "undone";
    fields?: unknown; absentFields?: boolean; createdAt?: string; requestJson?: string; decisionJson?: string } = {}) {
    const action = input.action ?? "approve", createdAt = input.createdAt ?? "2026-09-01T12:00:00Z";
    const request = input.requestJson ?? JSON.stringify({ action, ...(input.absentFields ? {} : { confirmedFields: input.fields ?? ["category"] }) });
    const decision = input.decisionJson ?? JSON.stringify({ category, classification: "expense", excludeFromSpending: false, projectId: null });
    db.prepare(`INSERT INTO classification_jobs(id,transaction_id,input_fingerprint,provider_version,status,created_at)
      VALUES (?,?,?,'fixture:1','completed',?)`).run(`job-${id}`, `transaction-${id}`, `fingerprint-${id}`, createdAt);
    db.prepare(`INSERT INTO classification_proposals(id,job_id,transaction_id,input_fingerprint,provider_version,features_json,decision_json,status,created_at)
      VALUES (?,?,?,?,'fixture:1','{}',?,'approved',?)`).run(`proposal-${id}`, `job-${id}`, `transaction-${id}`, `fingerprint-${id}`, decision, createdAt);
    db.prepare(`INSERT INTO classification_reviews(id,proposal_id,request_key,request_json,action,decision_json,after_fingerprint,status,created_at)
      VALUES (?,?,?,?,?,?,'fixture',?,?)`).run(id, `proposal-${id}`, `request-${id}`, request, action, decision, input.status ?? "applied", createdAt);
  }

  it("does not turn unreviewed overrides or model proposals into user preferences", () => {
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-09-01')").run();
    db.prepare("INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Fixture checking','{}','2026-09-01')").run();
    db.prepare("INSERT INTO transactions(id,account_id,description,category_name,raw_json,synced_at) VALUES ('transaction','bank','Fixture','Shopping','{}','2026-09-01')").run();
    db.prepare("INSERT INTO transaction_overrides(transaction_id,category_name,updated_at) VALUES ('transaction','Shopping','2026-09-01')").run();
    db.prepare(`INSERT INTO classification_jobs(id,transaction_id,input_fingerprint,provider_version,status,created_at)
      VALUES ('job','transaction','fingerprint','fixture:1','completed','2026-09-01')`).run();
    db.prepare(`INSERT INTO classification_proposals(id,job_id,transaction_id,input_fingerprint,provider_version,features_json,decision_json,status,created_at)
      VALUES ('proposal','job','transaction','fingerprint','fixture:1','{}','{"category":"Groceries"}','pending','2026-09-01')`).run();
    assert.deepEqual(getClassificationCategoryChoices(db), { recent: [], frequent: [] });
  });

  it("counts explicit category confirmation and legacy full reviews with current canonical casing", () => {
    review("category", "groceries");
    review("correct", "GROCERIES", { action: "correct", fields: ["classification", "category"], createdAt: "2026-09-02T12:00:00Z" });
    review("legacy", "transport", { absentFields: true, createdAt: "2026-09-03T12:00:00Z" });
    assert.deepEqual(getClassificationCategoryChoices(db), { recent: ["Transport", "Groceries"], frequent: ["Groceries"] });
    db.prepare("UPDATE categories SET name='GROCERIES' WHERE name='Groceries'").run();
    assert.deepEqual(getClassificationCategoryChoices(db), { recent: ["Transport", "GROCERIES"], frequent: ["GROCERIES"] });
  });

  it("excludes classification-only, skipped, undone, and deleted/unknown categories", () => {
    review("kind-only", "Shopping", { fields: ["classification"] });
    review("skipped", "Transport", { action: "skip", fields: ["category"] });
    review("undone", "Housing", { status: "undone" });
    review("unknown", "Unknown category");
    review("removed", "Health"); db.prepare("DELETE FROM categories WHERE name='Health'").run();
    assert.deepEqual(getClassificationCategoryChoices(db), { recent: [], frequent: [] });
  });

  it("conservatively ignores malformed JSON and invalid confirmation scopes", () => {
    review("request-malformed", "Shopping", { requestJson: "{broken" });
    review("decision-malformed", "Shopping", { decisionJson: "{broken" });
    review("request-array", "Shopping", { requestJson: "[]" });
    review("decision-array", "Shopping", { decisionJson: "[]" });
    review("null-fields", "Shopping", { requestJson: '{"confirmedFields":null}' });
    review("string-fields", "Shopping", { fields: "category" });
    review("empty-fields", "Shopping", { fields: [] });
    review("duplicate-fields", "Shopping", { fields: ["category", "category"] });
    review("unknown-fields", "Shopping", { fields: ["category", "project"] });
    review("object-field", "Shopping", { fields: [{ field: "category" }] });
    review("mismatched-action", "Shopping", { requestJson: '{"action":"skip","confirmedFields":["category"]}' });
    review("non-string-category", "Shopping", { decisionJson: '{"category":3}' });
    review("invalid-time", "Shopping", { createdAt: "invalid" });
    assert.deepEqual(getClassificationCategoryChoices(db), { recent: [], frequent: [] });
  });

  it("deduplicates recent names, uses review IDs to break timestamp ties, and caps at five", () => {
    const names = ["Groceries", "Shopping", "Transport", "Housing", "Health", "Travel", "Fees"];
    names.forEach((name, index) => review(`recent-${index}`, name));
    review("recent-9", "GROCERIES");
    assert.deepEqual(getClassificationCategoryChoices(db).recent, ["Groceries", "Fees", "Travel", "Health", "Housing"]);
    assert.deepEqual(getClassificationCategoryChoices(db).frequent, ["Groceries"]);
  });

  it("ranks frequent categories by actual qualifying count, then recency and canonical name", () => {
    review("g1", "Groceries"); review("g2", "groceries"); review("g3", "Groceries");
    review("t1", "Transport", { createdAt: "2026-09-03T12:00:00Z" }); review("t2", "Transport", { createdAt: "2026-09-03T12:00:00Z" });
    review("h1", "Housing", { createdAt: "2026-09-02T12:00:00Z" }); review("h2", "Housing", { createdAt: "2026-09-02T12:00:00Z" });
    review("s1", "Shopping", { createdAt: "2026-09-02T12:00:00Z" }); review("s2", "Shopping", { createdAt: "2026-09-02T12:00:00Z" });
    review("health1", "Health"); review("health2", "Health");
    review("travel1", "Travel"); review("travel2", "Travel");
    review("single", "Salary", { createdAt: "2026-09-10T12:00:00Z" });
    assert.deepEqual(getClassificationCategoryChoices(db).frequent, ["Groceries", "Transport", "Housing", "Shopping", "Health"]);
  });

  it("reads all workspace review history without database writes", () => {
    review("old1", "Groceries", { createdAt: "2025-01-01T12:00:00Z" });
    review("old2", "Groceries", { createdAt: "2025-02-01T12:00:00Z" });
    review("new", "Transport", { createdAt: "2026-09-01T12:00:00Z" });
    const before = (db.prepare("SELECT total_changes() AS value").get() as { value: number }).value;
    db.pragma("query_only = ON");
    assert.deepEqual(getClassificationCategoryChoices(db), { recent: ["Transport", "Groceries"], frequent: ["Groceries"] });
    assert.equal((db.prepare("SELECT total_changes() AS value").get() as { value: number }).value, before);
  });
});
