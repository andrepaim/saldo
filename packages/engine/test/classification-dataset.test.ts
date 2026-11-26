import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { openEngineDatabase } from "../src/database.js";
import { createCategory } from "@saldo/core/categories";
import { collectReviewedTrainingExamples } from "../src/classification-dataset.js";
import { enqueueClassification, getClassificationReview, processNextClassification, reviewClassification } from "../src/classification.js";
import { localProvider } from "../src/classification-provider.js";

describe("reviewed classifier dataset", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-01-01')").run();
    db.prepare("INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Fixture','{}','2026-01-01')").run();
    createCategory(db, "Groceries");
    db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
      VALUES ('private-id','bank','2026-01-10','Private merchant 1234',-25,'BRL','Groceries','DEBIT','POSTED','{}','2026-01-11')`).run();
  });
  afterEach(() => db.close());

  async function confirm() {
    enqueueClassification(db, { from: "2026-01-01", to: "2026-01-31" }, localProvider);
    while (await processNextClassification(db, localProvider)) { /* fixture queue */ }
    const proposal = getClassificationReview(db, { from: "2026-01-01", to: "2026-01-31" }, localProvider).proposals[0];
    reviewClassification(db, proposal.id, { requestKey: "confirm", action: "correct",
      decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null } }, localProvider);
  }

  it("exports only current source-fresh approved fields with pseudonymous identifiers", async () => {
    await confirm();
    const result = collectReviewedTrainingExamples(db);
    assert.equal(result.examples.length, 1);
    assert.deepEqual(result.examples[0].provenance.approvedFields, ["classification", "category"]);
    assert.notEqual(result.examples[0].id, "private-id");
    assert.notEqual(result.examples[0].features.accountId, "bank");
    assert.doesNotMatch(JSON.stringify(result.receipt), /Private merchant|Groceries|private-id|bank/);
    assert.equal(result.receipt.approvedFields.category, 1);
  });

  it("excludes a review after its source evidence changes", async () => {
    await confirm();
    db.prepare("UPDATE transactions SET description='Changed after review' WHERE id='private-id'").run();
    const result = collectReviewedTrainingExamples(db);
    assert.equal(result.examples.length, 0);
    assert.equal(result.receipt.excluded.source_changed_after_review, 1);
  });

  it("exports context only on request and excludes effective decisions and review notes", async () => {
    await confirm();
    db.prepare("INSERT INTO identities(id,item_id,full_name,social_name,raw_json,synced_at) VALUES ('owner','item','Invented Legal Name','Invented Social Name','{}','2026-01-01')").run();
    assert.equal(collectReviewedTrainingExamples(db).benchmarkContext, undefined);
    const result = collectReviewedTrainingExamples(db, { includeContext: true });
    const context = result.benchmarkContext!;
    const transaction = context.transactions[result.examples[0].id] as Record<string, unknown>;
    assert.equal(transaction.originalBankCategory, "Groceries");
    assert.equal(transaction.importedDescription, "Private merchant 1234");
    // Redaction inputs travel beside the dataset, never inside it (L7).
    assert.equal("privateRedactionNames" in context, false);
    assert.deepEqual(result.redactionNames!.slice().sort(), ["Invented Legal Name", "Invented Social Name"]);
    assert.doesNotMatch(JSON.stringify({ examples: result.examples, benchmarkContext: result.benchmarkContext }), /Invented Legal|Invented Social/);
    assert.equal(collectReviewedTrainingExamples(db).redactionNames, undefined);
    for (const field of ["category", "classification", "note", "suggestedCategory", "projectId", "accountId", "id"]) assert.equal(field in transaction, false);
    assert.doesNotMatch(JSON.stringify(result.receipt), /Private merchant|Groceries|private-id|bank/);
    assert.doesNotMatch(JSON.stringify(result.receipt), /Invented Legal|Invented Social/);
  });
});
