import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadClassificationProvider } from "../src/classification-config.js";
import { LOCAL_CLASSIFIER_LIMITS, trainLocalClassifier, type ValidatedExample } from "../src/classification-model.js";
import { calibrateClassifier } from "../src/classification-calibration.js";
import { localProvider, type ClassificationFeatures } from "../src/classification-provider.js";
import { SaldoError } from "@saldo/core/errors";

function example(id: string, description: string, category: string, direction = "DEBIT", date = "2026-01-10"): ValidatedExample {
  const features: ClassificationFeatures = { id, description, amount: direction === "CREDIT" ? 1500 : 25, currency: "BRL", date,
    accountId: "invented-account", accountType: "BANK", transactionType: direction, rail: null, category: "Uncategorized",
    classification: direction === "CREDIT" ? "income" : "expense", excludeFromSpending: direction === "CREDIT", hasOverride: false,
    status: "POSTED", isForecast: false, purchaseDate: null, totalInstallments: null, installmentNumber: null,
    planningMonth: date.slice(0, 7), projectId: null };
  return { id, merchantGroup: id, occurredAt: date, features, synthetic: true,
    decision: { classification: direction === "CREDIT" ? "income" : "expense", category, excludeFromSpending: direction === "CREDIT", projectId: null },
    provenance: { kind: "human_review", reviewId: `invented-${id}`, reviewedAt: `${date}T18:00:00Z`, approvedFields: ["classification", "category"] } };
}
const examples = () => [
  example("grocery-a", "Fresh grocery vegetables", "Groceries"),
  example("grocery-b", "Garden grocery vegetables", "Groceries"),
  example("salary-a", "Monthly salary payroll", "Salary", "CREDIT"),
  example("salary-b", "Employer salary payroll", "Salary", "CREDIT"),
];
const invalid = (error: unknown) => error instanceof SaldoError && error.code === "VALIDATION_ERROR";

describe("explicit local classifier configuration", () => {
  let directory: string;
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-model-config-")); });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
  const write = (name: string, artifact: unknown) => { const file = path.join(directory, name); fs.writeFileSync(file, JSON.stringify(artifact)); return file; };

  it("keeps the existing offline evidence provider when no artifacts are configured", () => {
    assert.equal(loadClassificationProvider(), localProvider);
    assert.equal(loadClassificationProvider({}), localProvider);
  });

  it("loads a trained local artifact only when its file is explicitly configured", () => {
    const model = trainLocalClassifier(examples(), { trainedAt: "2026-02-01T00:00:00Z" });
    const provider = loadClassificationProvider({ modelFile: write("model.json", model) });
    assert.notEqual(provider, localProvider);
    assert.equal(provider.readiness?.mode, "learned_local");
    assert.equal(provider.readiness?.modelVersion, model.version);
    assert.equal(provider.readiness?.calibrationState, "uncalibrated");
    assert.equal(provider.readiness?.dataKind, "synthetic");
    assert.equal(provider.readiness?.externalEnrichment, false);
  });

  it("rejects malformed or missing model files rather than silently falling back", () => {
    const malformed = path.join(directory, "malformed.json");
    fs.writeFileSync(malformed, "{not-json");
    assert.throws(() => loadClassificationProvider({ modelFile: malformed }), invalid);
    assert.throws(() => loadClassificationProvider({ modelFile: path.join(directory, "missing.json") }), invalid);
    assert.throws(() => loadClassificationProvider({ modelFile: write("unsupported.json", { algorithm: "unknown-model", formatVersion: 999 }) }), invalid);
  });

  it("uses the shared model file budget rather than a smaller generic JSON limit", () => {
    const model = trainLocalClassifier(examples());
    const file = write("padded-model.json", model);
    fs.appendFileSync(file, " ".repeat(10 * 1024 * 1024));
    assert.equal(loadClassificationProvider({ modelFile: file }).readiness?.modelVersion, model.version);
    fs.truncateSync(file, LOCAL_CLASSIFIER_LIMITS.modelBytes + 1);
    assert.throws(() => loadClassificationProvider({ modelFile: file }), invalid);
  });

  it("rejects calibration without a model and incompatible calibration artifacts", () => {
    const first = trainLocalClassifier(examples(), { trainedAt: "2026-02-01T00:00:00Z" });
    const second = trainLocalClassifier([...examples(), example("grocery-c", "Harvest grocery organic vegetables", "Groceries")], { trainedAt: "2026-02-01T00:00:00Z" });
    assert.notEqual(first.version, second.version);
    const heldOut = [
      example("later-grocery", "New grocery vegetables", "Groceries", "DEBIT", "2026-03-10"),
      example("later-salary", "New salary payroll", "Salary", "CREDIT", "2026-03-10"),
    ];
    const calibrationFile = write("calibration-for-other-model.json", calibrateClassifier(second, heldOut));
    assert.throws(() => loadClassificationProvider({ calibrationFile }), invalid);
    assert.throws(() => loadClassificationProvider({ modelFile: write("first-model.json", first), calibrationFile }), invalid);
    assert.throws(() => loadClassificationProvider({ modelFile: write("valid-model.json", first), calibrationFile: write("bad-calibration.json", {}) }), invalid);
  });

  it("does not promote a valid synthetic calibration artifact to production readiness", () => {
    const model = trainLocalClassifier(examples(), { trainedAt: "2026-02-01T00:00:00Z" });
    const calibration = calibrateClassifier(model, [
      example("heldout-grocery", "New grocery vegetables", "Groceries", "DEBIT", "2026-03-10"),
      example("heldout-salary", "New salary payroll", "Salary", "CREDIT", "2026-03-10"),
    ]);
    assert.equal(calibration.productionReady, false);
    const provider = loadClassificationProvider({ modelFile: write("model.json", model), calibrationFile: write("calibration.json", calibration) });
    assert.equal(provider.readiness?.mode, "learned_local");
    assert.equal(provider.readiness?.dataKind, "synthetic");
    assert.equal(provider.readiness?.calibrationState, "uncalibrated");
    assert.equal(provider.readiness?.externalEnrichment, false);
  });
});
