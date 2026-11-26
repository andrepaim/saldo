import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ClassificationFeatures, ReviewedDecision } from "../src/classification-provider.js";
import { LOCAL_CLASSIFIER_LIMITS, predictLocalClassifier, trainLocalClassifier, validateExamples, validateLocalClassifierModel,
  type ValidatedExample } from "../src/classification-model.js";

const transaction = (patch: Partial<ClassificationFeatures> = {}): ClassificationFeatures => ({
  id: "transaction", description: "Unknown merchant", amount: 70, currency: "BRL", date: "2026-09-05",
  accountId: "checking", accountType: "BANK", transactionType: "DEBIT", rail: "PIX", category: "Uncategorized",
  classification: "other", excludeFromSpending: true, hasOverride: false, status: "POSTED", isForecast: false,
  purchaseDate: null, totalInstallments: null, installmentNumber: null, planningMonth: "2026-09", projectId: null, ...patch,
});

function example(id: string, description: string, category: string, classification: ReviewedDecision["classification"] = "expense",
  patch: Partial<ValidatedExample> = {}): ValidatedExample {
  return { id, merchantGroup: id, occurredAt: "2026-09-05", features: transaction({ id, description,
    transactionType: classification === "income" ? "CREDIT" : "DEBIT", rail: classification === "income" ? "TED" : "PIX" }),
    decision: { category, classification, excludeFromSpending: classification !== "expense", projectId: null },
    provenance: { kind: "human_review", reviewId: `review-${id}`, reviewedAt: "2026-09-06T12:00:00Z", approvedFields: ["category", "classification"] },
    synthetic: true, ...patch };
}

const examples = () => [
  example("grocery-a", "Central Grocery", "Groceries"), example("grocery-b", "Fresh Grocery", "Groceries"),
  example("transit-a", "Metro Transit", "Transport"), example("transit-b", "City Transit", "Transport"),
  example("salary-a", "Acme Payroll", "Salary", "income"), example("salary-b", "North Payroll", "Salary", "income"),
];
const train = (rows = examples()) => trainLocalClassifier(rows, { trainedAt: "2026-09-07T12:00:00Z" });
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("learned local multinomial classifier", () => {
  it("learns category and economic kind for an unseen merchant with meaningful shared text", () => {
    const model = train();
    const prediction = predictLocalClassifier(model, transaction({ description: "Harbor Grocery" }));
    assert.equal(prediction.category.label, "Groceries");
    assert.equal(prediction.classification.label, "expense");
    assert.equal(prediction.modelVersion, model.version);
    assert.equal(prediction.category.scoreKind, "normalized_class_score");
    assert.ok(prediction.category.knownFeatureFraction > 0);
    assert.ok(prediction.category.rawScore != null && prediction.category.rawScore > 0);
    assert.ok(Math.abs(Object.values(prediction.category.scores).reduce((sum, value) => sum + value, 0) - 1) < 1e-10);
    const incoming = predictLocalClassifier(model, transaction({ description: "Eastern Payroll", transactionType: "CREDIT", rail: "TED" }));
    assert.equal(incoming.classification.label, "income");
    assert.equal(incoming.category.label, "Salary");
  });

  it("learns character n-gram evidence across different word forms", () => {
    const model = train();
    const prediction = predictLocalClassifier(model, transaction({ description: "Harbor Groceries" }));
    assert.equal(prediction.category.label, "Groceries");
    assert.equal(prediction.classification.label, "expense");
  });

  it("round-trips a bounded serializable model and deterministically fingerprints learned content", () => {
    const model = train();
    assert.equal(model.algorithm, "hybrid-exact-naive-bayes");
    assert.equal(model.formatVersion, 1);
    assert.equal(model.training.syntheticExampleCount, 6);
    assert.equal(model.training.exampleCount, 6);
    assert.equal(model.training.latestOccurredAt, "2026-09-05");
    assert.equal(model.training.latestReviewedAt, "2026-09-06T12:00:00Z");
    assert.ok(model.vocabulary.length <= LOCAL_CLASSIFIER_LIMITS.vocabulary);
    const restored = validateLocalClassifierModel(clone(model));
    assert.deepEqual(restored, model);
    assert.deepEqual(predictLocalClassifier(restored, transaction({ description: "Harbor Grocery" })), predictLocalClassifier(model, transaction({ description: "Harbor Grocery" })));
    assert.equal(trainLocalClassifier(examples().reverse(), { trainedAt: "2026-09-08" }).version, model.version);
    const changed = examples(); changed[0].decision.category = "Transport";
    assert.notEqual(train(changed).version, model.version);
    const laterReview = examples(); laterReview[0].provenance.reviewedAt = "2026-09-10T12:00:00Z";
    const laterModel = train(laterReview);
    assert.equal(laterModel.training.latestReviewedAt, "2026-09-10T12:00:00Z");
    assert.notEqual(laterModel.version, model.version);
  });

  it("compares label availability and occurrence as UTC instants, including offset dates", () => {
    const rows = examples();
    for (const row of rows) {
      row.occurredAt = "2026-09-05T01:00:00Z";
      row.provenance.reviewedAt = "2026-09-04T23:30:00-03:00";
    }
    rows[0].provenance.reviewedAt = "2026-09-05T00:30:00-03:00";
    const model = train(rows);
    assert.equal(model.training.latestReviewedAt, "2026-09-05T00:30:00-03:00");
    assert.equal(validateLocalClassifierModel(clone(model)).version, model.version);
    const invalid = clone(model); invalid.training.latestReviewedAt = "2026-09-05T00:30:00Z";
    assert.throws(() => validateLocalClassifierModel(invalid), /availability cutoff/);
    const missing = clone(model) as unknown as { training: Record<string, unknown> };
    delete missing.training.latestReviewedAt;
    assert.throws(() => validateLocalClassifierModel(missing), /Invalid or unsupported/);
  });

  it("uses hashed source evidence but never stores user override labels, raw identifiers, projects, notes, or group names as features", () => {
    const rows = examples();
    const base = train(rows);
    for (const row of rows) {
      row.features.id = "sourceidentifierleak";
      row.features.accountId = "accountidentifierleak";
      row.features.category = "importedcategoryleak";
      row.features.hasOverride = true;
      row.features.classification = "debt_payment";
      row.features.projectId = "projectidentifierleak";
      row.decision.note = "notefieldleak";
      row.merchantGroup = `merchantgroupleak-${row.id}`;
    }
    const altered = train(rows);
    const overriddenBase = examples(); overriddenBase.forEach((row) => { row.features.hasOverride = true; });
    assert.deepEqual(altered.heads.classification.labels, train(overriddenBase).heads.classification.labels);
    assert.deepEqual(altered.heads.category.labels, train(overriddenBase).heads.category.labels);
    assert.ok(!altered.vocabulary.some((token) => /leak/.test(token)));
    const changedImported = examples(); changedImported.forEach((row) => { row.features.category = "Different imported evidence"; });
    assert.notDeepEqual(train(changedImported).vocabulary, base.vocabulary);
    const input = transaction({ description: "Harbor Grocery", hasOverride: true });
    const original = predictLocalClassifier(base, input);
    const poisoned = predictLocalClassifier(base, { ...input, id: "Salary", accountId: "Salary", category: "Salary",
      classification: "income", projectId: "Salary", hasOverride: true, planningMonth: "2030-12" });
    assert.deepEqual(poisoned, original);
  });

  it("trains each head only on the fields a human actually approved", () => {
    const categoryOnly = examples().map((row) => ({ ...row, provenance: { ...row.provenance, approvedFields: ["category" as const] } }));
    const model = train(categoryOnly);
    assert.equal(model.heads.classification.exampleCount, 0);
    assert.equal(model.heads.category.exampleCount, categoryOnly.length);
    assert.equal(predictLocalClassifier(model, transaction({ description: "Harbor Grocery" })).classification.label, null);
    assert.equal(predictLocalClassifier(model, transaction({ description: "Harbor Grocery" })).category.label, "Groceries");
    categoryOnly.forEach((row) => { row.decision.classification = "other"; });
    assert.equal(train(categoryOnly).version, model.version);
    const kindOnly = examples().map((row) => ({ ...row, provenance: { ...row.provenance, approvedFields: ["classification" as const] } }));
    const kindModel = train(kindOnly);
    assert.equal(predictLocalClassifier(kindModel, transaction({ description: "Harbor Grocery" })).category.label, null);
    assert.equal(predictLocalClassifier(kindModel, transaction({ description: "Harbor Grocery" })).classification.label, "expense");
  });

  it("abstains on unseen text even when account, rail, currency and amount match perfectly", () => {
    const model = train();
    const prediction = predictLocalClassifier(model, transaction({ description: "Qxzv Wqjq" }));
    for (const head of [prediction.category, prediction.classification]) {
      assert.equal(head.label, null);
      assert.equal(head.rawScore, null);
      assert.equal(head.margin, null);
      assert.equal(head.knownFeatureFraction, 0);
      assert.deepEqual(Object.keys(head.scores), []);
    }
    const generic = predictLocalClassifier(model, transaction({ description: "PIX enviado merchant payment" }));
    assert.equal(generic.category.label, null);
    assert.equal(generic.classification.label, null);
  });

  it("abstains on unseen one-class evidence while permitting an exact reviewed merchant suggestion", () => {
    const oneClass = examples().map((row) => ({ ...row, decision: { ...row.decision, category: "Groceries", classification: "expense" as const } }));
    const model = train(oneClass);
    const prediction = predictLocalClassifier(model, transaction({ description: "Harbor Grocery" }));
    assert.equal(prediction.category.label, null);
    assert.equal(prediction.classification.label, null);
    const tiny = train(examples().filter((row) => ["grocery-a", "salary-a"].includes(row.id)));
    assert.equal(predictLocalClassifier(tiny, transaction({ description: "Central Grocery" })).category.label, "Groceries");
  });

  it("can use bounded merchant descriptors in a second pass without changing source labels", () => {
    const model = train();
    const input = transaction({ description: "Qxzv Wqjq" });
    assert.equal(predictLocalClassifier(model, input).category.label, null);
    const contextual = predictLocalClassifier(model, input, ["grocery market"]);
    assert.equal(contextual.category.label, "Groceries");
    assert.equal(contextual.classification.label, "expense");
    assert.equal(input.category, "Uncategorized");
    for (const term of ["category Groceries", "review-grocery-a", "https://grocery.example", "grocery-a-123", "account Salary"]) {
      assert.equal(predictLocalClassifier(model, input, [term]).category.label, null, term);
    }
  });

  it("rejects missing, model-generated, duplicated, or incomplete approval provenance", () => {
    const rows = examples();
    const without = clone(rows) as unknown as Array<Record<string, unknown>>;
    delete without[0].provenance;
    assert.throws(() => validateExamples(without), /human-review provenance/);
    const syntheticProvenance = clone(rows) as unknown as Array<{ provenance: { kind: string } }>;
    syntheticProvenance[0].provenance.kind = "model_prediction";
    assert.throws(() => validateExamples(syntheticProvenance), /human-review provenance/);
    const duplicates = clone(rows); duplicates[1].id = duplicates[0].id;
    assert.throws(() => validateExamples(duplicates), /unique explicit human-review/);
    const duplicateReview = clone(rows); duplicateReview[1].provenance.reviewId = duplicateReview[0].provenance.reviewId;
    assert.throws(() => validateExamples(duplicateReview), /unique explicit human-review/);
    const fields = clone(rows); fields[0].provenance.approvedFields = [];
    assert.throws(() => validateExamples(fields), /human-review provenance/);
    const repeatedField = clone(rows); repeatedField[0].provenance.approvedFields = ["category", "category"];
    assert.throws(() => validateExamples(repeatedField), /human-review provenance/);
    const backdated = clone(rows); backdated[0].provenance.reviewedAt = "2026-09-04";
    assert.throws(() => validateExamples(backdated), /human-review provenance/);
  });

  it("validates finite amounts, real calendar dates, labels and feature/input budgets", () => {
    for (const patch of [{ amount: Number.NaN }, { amount: Number.POSITIVE_INFINITY }, { date: "2026-02-30" },
      { description: "x".repeat(LOCAL_CLASSIFIER_LIMITS.description + 1) }]) {
      const rows = examples(); rows[0].features = { ...rows[0].features, ...patch };
      assert.throws(() => train(rows));
    }
    const rows = examples(); rows[0].occurredAt = "not-a-date";
    assert.throws(() => train(rows));
    const invalidReview = examples(); invalidReview[0].provenance.reviewedAt = "2026-13-01";
    assert.throws(() => train(invalidReview));
    assert.throws(() => trainLocalClassifier(examples(), { trainedAt: "tomorrow" }));
    assert.throws(() => validateExamples([]));
    const model = train();
    assert.throws(() => predictLocalClassifier(model, transaction(), ["x".repeat(65)]), /feature budget/);
    assert.throws(() => predictLocalClassifier(model, transaction(), Array.from({ length: 13 }, () => "grocery")), /Too many/);
    assert.throws(() => predictLocalClassifier(model, transaction({ amount: Number.NaN })), /Invalid transaction features/);
  });

  it("rejects damaged models instead of silently accepting inconsistent counts or a stale version", () => {
    const model = train();
    const badVersion = clone(model); badVersion.version = "0".repeat(64);
    assert.throws(() => validateLocalClassifierModel(badVersion), /fingerprint/);
    const badCount = clone(model); badCount.heads.category.documentCounts[0]++;
    assert.throws(() => validateLocalClassifierModel(badCount), /counts/);
    const badToken = clone(model); badToken.heads.category.tokenCounts[0][0][0] = model.vocabulary.length + 1;
    assert.throws(() => validateLocalClassifierModel(badToken), /counts|Invalid/);
    const duplicateVocabulary = clone(model); duplicateVocabulary.vocabulary[1] = duplicateVocabulary.vocabulary[0];
    assert.throws(() => validateLocalClassifierModel(duplicateVocabulary), /vocabulary/);
    const malformed: unknown = { ...model, formatVersion: 2 };
    assert.throws(() => validateLocalClassifierModel(malformed), /unsupported/);
  });
});
