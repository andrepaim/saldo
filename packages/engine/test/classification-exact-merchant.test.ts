import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { openEngineDatabase } from "../src/database.js";
import { createCategory } from "@saldo/core/categories";
import { collectReviewedTrainingExamples, exportReviewedTrainingDataset } from "../src/classification-dataset.js";
import { classificationFeatures, enqueueClassification, getClassificationReview, processNextClassification, reviewClassification } from "../src/classification.js";
import { localProvider } from "../src/classification-provider.js";
import { predictLocalClassifier, trainLocalClassifier, validateLocalClassifierModel, STALE_MODEL_MESSAGE } from "../src/classification-model.js";
import { loadClassificationProvider } from "../src/classification-config.js";
import { repositoryRoot } from "../research/output-guard.js";

describe("exact-merchant rules survive export and training (B13)", () => {
  let db: Database.Database, directory: string, databasePath: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-exact-merchant-"));
    databasePath = path.join(directory, "ledger.db");
    db = openEngineDatabase(databasePath);
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-01-01')").run();
    db.prepare("INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES ('invented-account','item','BANK','Fixture','{}','2026-01-01')").run();
    createCategory(db, "Groceries");
    db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
      VALUES ('t1','invented-account','2026-01-10','Invented Corner Market',-25,'BRL','Groceries','DEBIT','POSTED','{}','2026-01-11')`).run();
  });
  afterEach(() => { if (db.open) db.close(); fs.rmSync(directory, { recursive: true, force: true }); });

  async function review() {
    enqueueClassification(db, { from: "2026-01-01", to: "2026-01-31" }, localProvider);
    while (await processNextClassification(db, localProvider)) { /* fixture queue */ }
    const proposal = getClassificationReview(db, { from: "2026-01-01", to: "2026-01-31" }, localProvider).proposals[0];
    reviewClassification(db, proposal.id, { requestKey: "confirm", action: "correct",
      decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null } }, localProvider);
  }

  it("predicts the exact_merchant route on the database the examples came from", async () => {
    await review();
    const { examples } = collectReviewedTrainingExamples(db);
    assert.equal(examples.length, 1);
    assert.notEqual(examples[0].features.accountId, "invented-account");
    const model = trainLocalClassifier(examples, { trainedAt: "2026-02-01T00:00:00Z" });
    const prediction = predictLocalClassifier(model, classificationFeatures(db, "t1"));
    assert.equal(prediction.category.scoreKind, "exact_merchant");
    assert.equal(prediction.category.label, "Groceries");
    assert.equal(prediction.classification.scoreKind, "exact_merchant");
  });

  it("trains from a file produced by the export command and predicts exact_merchant on the same database", async (t) => {
    await review();
    db.prepare("INSERT INTO identities(id,item_id,full_name,social_name,raw_json,synced_at) VALUES ('owner','item','Invented Legal Name','Invented Social Name','{}','2026-01-01')").run();
    db.close();
    const out = path.join(directory, "export");
    const receipt = exportReviewedTrainingDataset({ databasePath, outputDirectory: out, includeContext: true });
    assert.equal(receipt.eligibleExamples, 1);
    if (process.platform === "win32") t.diagnostic("Windows has no POSIX file modes, so the export's modes are not asserted there");
    else {
      assert.equal(fs.statSync(out).mode & 0o777, 0o700);
      for (const name of ["examples.json", "receipt.json", "redaction-names.json"]) assert.equal(fs.statSync(path.join(out, name)).mode & 0o777, 0o600, name);
    }
    const text = fs.readFileSync(path.join(out, "examples.json"), "utf8");
    assert.doesNotMatch(text, /Invented Legal|Invented Social|invented-account/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, "redaction-names.json"), "utf8")).names.sort(), ["Invented Legal Name", "Invented Social Name"]);
    assert.doesNotMatch(fs.readFileSync(path.join(out, "receipt.json"), "utf8"), /Invented|Groceries/);

    const model = trainLocalClassifier(JSON.parse(text).examples, { trainedAt: "2026-02-01T00:00:00Z" });
    const again = openEngineDatabase(databasePath);
    try {
      const prediction = predictLocalClassifier(model, classificationFeatures(again, "t1"));
      assert.equal(prediction.category.scoreKind, "exact_merchant");
      assert.equal(prediction.classification.scoreKind, "exact_merchant");
      // A different account is a different merchant key.
      assert.notEqual(predictLocalClassifier(model, { ...classificationFeatures(again, "t1"), accountId: "another-account" }).category.scoreKind, "exact_merchant");
    } finally { again.close(); }
  });

  it("writes no redaction-names.json without --include-context, and refuses unsafe or empty exports without leaking", async () => {
    await review();
    db.close();
    const out = path.join(directory, "plain");
    exportReviewedTrainingDataset({ databasePath, outputDirectory: out });
    assert.deepEqual(fs.readdirSync(out).sort(), ["examples.json", "receipt.json"]);
    assert.throws(() => exportReviewedTrainingDataset({ databasePath, outputDirectory: out }), /new directory/);
    const inside = path.join(repositoryRoot(), "never-created-export");
    assert.throws(() => exportReviewedTrainingDataset({ databasePath, outputDirectory: inside }), /outside the repository/);
    assert.equal(fs.existsSync(inside), false);
    const broken = path.join(directory, "missing", "x.db"), target = path.join(directory, "none");
    assert.throws(() => exportReviewedTrainingDataset({ databasePath: broken, outputDirectory: target }), (error: Error) =>
      /Could not export/.test(error.message) && !error.message.includes(directory));
    assert.equal(fs.existsSync(target), false);
  });

  it("exports nothing when no review qualifies", () => {
    db.close();
    const out = path.join(directory, "empty");
    assert.throws(() => exportReviewedTrainingDataset({ databasePath, outputDirectory: out }), /no source-fresh reviewed labels/);
    assert.equal(fs.existsSync(out), false);
  });

  it("rejects a model trained with the old feature version and says how to fix it", async () => {
    await review();
    const model = trainLocalClassifier(collectReviewedTrainingExamples(db).examples, { trainedAt: "2026-02-01T00:00:00Z" });
    assert.equal(model.featureVersion, 6);
    assert.equal(validateLocalClassifierModel(JSON.parse(JSON.stringify(model))).featureVersion, 6);
    const old = { ...JSON.parse(JSON.stringify(model)), featureVersion: 5 };
    assert.throws(() => validateLocalClassifierModel(old), (error: Error) => error.message.startsWith(STALE_MODEL_MESSAGE) && /version 5, required 6/.test(error.message));
    const file = path.join(directory, "model.json");
    fs.writeFileSync(file, JSON.stringify(old));
    assert.throws(() => loadClassificationProvider({ modelFile: file }), (error: Error) => /older feature version/.test(error.message) && /export-reviewed/.test(error.message) && !error.message.includes(directory));
  });
});
