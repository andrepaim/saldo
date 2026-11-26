import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import { trainLocalClassifier, type ValidatedExample } from "../src/classification-model.js";
import { calibrateClassifier, evaluateLearnedClassifier, groupedTemporalSplit, validateCalibrationArtifact, wilsonLowerBound } from "../src/classification-calibration.js";

function example(id: string, merchantGroup: string, occurredAt: string, income = false, synthetic = false): ValidatedExample {
  return {
    id, merchantGroup, occurredAt, synthetic,
    features: { id, description: income ? "Employer salary monthly payroll credit" : "Fresh produce grocery market basket",
      amount: income ? 1000 : 40, currency: "BRL", date: occurredAt, accountId: "test-bank", accountType: "BANK",
      transactionType: income ? "CREDIT" : "DEBIT", rail: "PIX", category: "Uncategorized", classification: "other",
      excludeFromSpending: true, hasOverride: false, status: "POSTED", isForecast: false, purchaseDate: null,
      totalInstallments: null, installmentNumber: null, planningMonth: occurredAt.slice(0, 7), projectId: null },
    decision: { classification: income ? "income" : "expense", category: income ? "Salary" : "Groceries",
      excludeFromSpending: income, projectId: null },
    provenance: { kind: "human_review", reviewId: `review-${id}`, reviewedAt: new Date(Date.parse(occurredAt) + 86400000).toISOString(),
      approvedFields: ["classification", "category"] },
  };
}

const training = () => [
  example("train-a", "training-market-a", "2026-01-01T12:00:00Z"),
  example("train-b", "training-market-b", "2026-01-02T12:00:00Z"),
  example("train-c", "training-employer-a", "2026-01-03T12:00:00Z", true),
  example("train-d", "training-employer-b", "2026-01-04T12:00:00Z", true),
];
const model = () => trainLocalClassifier(training(), { trainedAt: "2026-01-06T00:00:00Z" });
const heldout = (count = 40) => Array.from({ length: count }, (_, index) => example(`cal-${index}`, `calibration-group-${index}`,
  new Date(Date.UTC(2026, 1, 1, 12, 0, index)).toISOString(), index % 2 === 1));
const relaxed = { minSamples: 4, minGroups: 4, targetPrecision: .7, confidence: .8, thresholds: [.5], minKnownFeatureFraction: .2, minMargin: 0 };

function rehashArtifact<T extends { artifactFingerprint: string }>(artifact: T): T {
  const ordered = (value: unknown): unknown => Array.isArray(value) ? value.map(ordered)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, ordered(child)])) : value;
  const { artifactFingerprint: _fingerprint, ...payload } = artifact;
  return { ...artifact, artifactFingerprint: createHash('sha256').update(JSON.stringify(ordered(payload))).digest('hex') };
}

describe("grouped temporal calibration", () => {
  it("quarantines a whole merchant group spanning a boundary", () => {
    const rows = [example("early", "same merchant", "2026-01-01T00:00:00Z"),
      example("late", " SAME MERCHANT ", "2026-03-01T00:00:00Z"),
      example("train", "train only", "2026-01-02T00:00:00Z"),
      example("cal", "cal only", "2026-02-01T00:00:00Z"),
      example("test", "test only", "2026-03-02T00:00:00Z")];
    const split = groupedTemporalSplit(rows, { trainUntil: "2026-01-31T23:59:59Z", calibrationUntil: "2026-02-28T23:59:59Z" });
    assert.deepEqual(split.train.map((row) => row.id), ["train"]);
    assert.deepEqual(split.calibration.map((row) => row.id), ["cal"]);
    assert.deepEqual(split.test.map((row) => row.id), ["test"]);
    assert.deepEqual(split.excluded.map((row) => row.id), ["early", "late"]);
  });

  it("reports insufficient dates/groups instead of random splitting", () => {
    const split = groupedTemporalSplit([example("one", "one", "2026-01-01T00:00:00Z")]);
    assert.equal(split.report.state, "insufficient_data");
    assert.equal(split.train.length, 0);
    assert.equal(split.excluded.length, 1);
    assert.throws(() => groupedTemporalSplit(training(), { trainUntil: "2026-01-02" }), /both/);
  });

  it("quarantines whole fitting groups when annotations became available after the cutoff", () => {
    const delayedTrain = example('delayed-train', 'late training labels', '2026-01-02T00:00:00Z');
    delayedTrain.provenance.reviewedAt = '2026-02-01T00:00:00Z';
    const relatedTrain = example('related-train', 'LATE TRAINING LABELS', '2026-01-01T00:00:00Z');
    const delayedCalibration = example('delayed-cal', 'late calibration labels', '2026-02-03T00:00:00Z');
    delayedCalibration.provenance.reviewedAt = '2026-03-01T00:00:00Z';
    const relatedCalibration = example('related-cal', 'LATE CALIBRATION LABELS', '2026-02-02T00:00:00Z');
    const test = example('later-test', 'future test', '2026-03-02T00:00:00Z');
    test.provenance.reviewedAt = '2026-04-01T00:00:00Z';
    const split = groupedTemporalSplit([relatedTrain, delayedTrain, relatedCalibration, delayedCalibration,
      example('valid-train', 'available train', '2026-01-10T00:00:00Z'),
      example('valid-cal', 'available cal', '2026-02-10T00:00:00Z'), test],
    { trainUntil: '2026-01-31T23:59:59Z', calibrationUntil: '2026-02-28T23:59:59Z' });
    assert.deepEqual(split.train.map((row) => row.id), ['valid-train']);
    assert.deepEqual(split.calibration.map((row) => row.id), ['valid-cal']);
    assert.deepEqual(split.test.map((row) => row.id), ['later-test'], 'Later test occurrence remains in test despite a later annotation.');
    assert.deepEqual(new Set(split.excluded.map((row) => row.id)), new Set(['related-train', 'delayed-train', 'related-cal', 'delayed-cal']));
    assert.match(split.report.warnings.join(' '), /annotated after/);
  });

  it("accepts fitting annotations available exactly at their cutoff", () => {
    const train = example('train-cutoff', 'training cutoff', '2026-01-01T00:00:00Z');
    train.provenance.reviewedAt = '2026-01-31T23:59:59Z';
    const cal = example('cal-cutoff', 'calibration cutoff', '2026-02-01T00:00:00Z');
    cal.provenance.reviewedAt = '2026-02-28T23:59:59Z';
    const split = groupedTemporalSplit([train, cal, example('test-cutoff', 'test cutoff', '2026-03-01T00:00:00Z')],
      { trainUntil: '2026-01-31T23:59:59Z', calibrationUntil: '2026-02-28T23:59:59Z' });
    assert.deepEqual(split.train.map((row) => row.id), ['train-cutoff']);
    assert.deepEqual(split.calibration.map((row) => row.id), ['cal-cutoff']);
  });

  it("rejects training IDs, normalized group leakage, and backward calibration", () => {
    const trained = model();
    assert.throws(() => calibrateClassifier(trained, [example("train-a", "new", "2026-02-01T00:00:00Z")]), /overlap/);
    assert.throws(() => calibrateClassifier(trained, [example("new", " TRAINING-MARKET-A ", "2026-02-01T00:00:00Z")]), /overlap/);
    assert.throws(() => calibrateClassifier(trained, [example("new", "new", "2026-01-04T12:00:00Z")]), /strictly after/);
  });

  it("rejects calibration observations preceding or coinciding with training label availability", () => {
    const rows = training();
    rows[0].provenance.reviewedAt = '2026-01-20T12:00:00Z';
    const trained = trainLocalClassifier(rows, { trainedAt: '2026-01-21T00:00:00Z' });
    assert.equal(Date.parse(trained.training.latestReviewedAt), Date.parse('2026-01-20T12:00:00Z'));
    assert.throws(() => calibrateClassifier(trained, [example('before-label', 'independent-before', '2026-01-15T00:00:00Z')]), /annotation availability/);
    assert.throws(() => calibrateClassifier(trained, [example('at-label', 'independent-at', '2026-01-20T12:00:00Z')]), /annotation availability/);
    assert.doesNotThrow(() => calibrateClassifier(trained, [example('after-label', 'independent-after', '2026-01-20T12:00:01Z')]));
  });

  it("does not treat repeated payments as independent support", () => {
    const rows = heldout(50).map((row) => ({ ...row, merchantGroup: "one repeated merchant" }));
    const result = calibrateClassifier(model(), rows, relaxed);
    assert.equal(result.fields.category.state, "uncalibrated");
    assert.equal(result.fields.category.groupCount, 1);
    assert.equal(result.fields.category.threshold, null);
    assert.ok(result.fields.category.reasons.includes("insufficient_independent_merchant_groups"));
  });

  it("calibrates held-out supported heads and validates a serialized artifact", () => {
    const trained = model(), result = calibrateClassifier(trained, heldout(), relaxed);
    assert.equal(result.fields.category.state, "calibrated");
    assert.equal(result.fields.classification.state, "calibrated");
    assert.equal(result.productionReady, true);
    assert.deepEqual(validateCalibrationArtifact(JSON.parse(JSON.stringify(result)), trained), result);
    assert.equal(result.calibration.latestReviewedAt, '2026-02-02T12:00:39.000Z');
    assert.throws(() => validateCalibrationArtifact(result, "different-model"), /different model/);
    const tampered = structuredClone(result); tampered.fields.category.precision = .1;
    assert.throws(() => validateCalibrationArtifact(tampered, trained), /fingerprint/);
  });

  it("validates calibration annotation chronology even when an artifact has been rehashed", () => {
    const trained = model(), result = calibrateClassifier(trained, heldout(), relaxed);
    const oldLabels = structuredClone(result);
    oldLabels.calibration.latestReviewedAt = '2026-02-01T11:59:59Z';
    assert.throws(() => validateCalibrationArtifact(rehashArtifact(oldLabels), trained), /annotation availability/);
    const missingLabels = structuredClone(result);
    missingLabels.calibration.latestReviewedAt = null;
    assert.throws(() => validateCalibrationArtifact(rehashArtifact(missingLabels), trained), /annotation availability/);
    const beforeTrainingLabels = structuredClone(result);
    beforeTrainingLabels.calibration.earliestOccurredAt = '2026-01-04T18:00:00Z';
    assert.throws(() => validateCalibrationArtifact(rehashArtifact(beforeTrainingLabels), trained), /training annotation availability/);
    const empty = calibrateClassifier(trained, []);
    assert.equal(empty.calibration.latestReviewedAt, null);
    assert.doesNotThrow(() => validateCalibrationArtifact(empty, trained));
  });

  it("never unlocks gates from synthetic training or calibration", () => {
    const result = calibrateClassifier(model(), heldout().map((row) => ({ ...row, synthetic: true })), relaxed);
    assert.equal(result.dataKind, "synthetic");
    assert.equal(result.productionReady, false);
    assert.equal(result.fields.category.threshold, null);
    const syntheticModel = trainLocalClassifier(training().map((row) => ({ ...row, synthetic: true })));
    assert.equal(calibrateClassifier(syntheticModel, heldout(), relaxed).dataKind, "synthetic");
  });

  it("leaves unsupported and out-of-vocabulary predictions uncalibrated", () => {
    const rows = heldout(5).map((row) => ({ ...row, features: { ...row.features, description: "zzzz qqqq unmappedvocabulary" } }));
    const result = calibrateClassifier(model(), rows, relaxed);
    assert.equal(result.fields.category.threshold, null);
    assert.equal(result.fields.classification.threshold, null);
    assert.equal(result.fields.category.sampleCount, 0);
  });

  it("keeps test groups/time independent from both training and calibration", () => {
    const trained = model(), calibration = calibrateClassifier(trained, heldout(), relaxed);
    const sameGroup = example("test-new", "calibration-group-0", "2026-03-01T00:00:00Z");
    assert.throws(() => evaluateLearnedClassifier(trained, [sameGroup], calibration), /overlap calibration/);
    const old = example("test-old", "test-independent", "2026-01-15T00:00:00Z");
    assert.throws(() => evaluateLearnedClassifier(trained, [old], calibration), /strictly after/);
    const test = example("test-new", "test-independent", "2026-03-01T00:00:00Z");
    const result = evaluateLearnedClassifier(trained, [test], calibration);
    assert.equal(result.exampleCount, 1);
    assert.equal(result.fields.category.acceptedCount, 1);
    assert.equal(result.fields.category.acceptedPrecision, 1);
    assert.equal(evaluateLearnedClassifier(trained, [test]).fields.category.acceptedCount, 0);
  });

  it("requires test occurrence strictly after calibration annotation availability", () => {
    const trained = model(), rows = heldout();
    rows[0].provenance.reviewedAt = '2026-02-20T12:00:00Z';
    const calibration = calibrateClassifier(trained, rows, relaxed);
    assert.equal(calibration.calibration.latestReviewedAt, '2026-02-20T12:00:00.000Z');
    assert.throws(() => evaluateLearnedClassifier(trained, [example('test-before-labels', 'independent-test-before', '2026-02-15T00:00:00Z')], calibration), /annotation availability/);
    assert.throws(() => evaluateLearnedClassifier(trained, [example('test-at-labels', 'independent-test-at', '2026-02-20T12:00:00Z')], calibration), /annotation availability/);
    assert.equal(evaluateLearnedClassifier(trained, [example('test-after-labels', 'independent-test-after', '2026-02-20T12:00:01Z')], calibration).exampleCount, 1);
  });

  it("uses a conservative one-sided group bound, not observed precision alone", () => {
    assert.equal(wilsonLowerBound(0, 0), null);
    assert.ok(wilsonLowerBound(5, 5)! < .95);
    assert.ok(wilsonLowerBound(100, 100)! > wilsonLowerBound(5, 5)!);
    assert.throws(() => wilsonLowerBound(6, 5), /Invalid/);
  });
});
