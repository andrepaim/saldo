import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { benchmarkReviewedExamples } from "../benchmark-reviewed-classification.js";
import { fitReviewedClassifier } from "../fit-reviewed-classification.js";
import type { ValidatedExample } from "../../src/classification-model.js";

function example(index: number): ValidatedExample {
  const grocery = index % 2 === 0, date = `2026-01-${String(index + 1).padStart(2, "0")}`;
  return { id: `id-${index}`, merchantGroup: `group-${index}`, occurredAt: date,
    features: { id: `id-${index}`, description: `${grocery ? "Grocery market" : "City transit"} ${index}`, amount: 20 + index,
      currency: "BRL", date, accountId: "bank", accountType: "BANK", transactionType: "DEBIT", rail: "CARD",
      category: "Uncategorized", classification: "expense", excludeFromSpending: false, hasOverride: false, status: "POSTED",
      isForecast: false, purchaseDate: null, totalInstallments: null, installmentNumber: null, planningMonth: "2026-01", projectId: null },
    decision: { classification: "expense", category: grocery ? "Groceries" : "Transport", excludeFromSpending: false, projectId: null },
    provenance: { kind: "human_review", reviewId: `review-${index}`, reviewedAt: "2026-02-01T00:00:00Z", approvedFields: ["classification", "category"] },
    synthetic: true };
}

describe("reviewed classifier benchmark", () => {
  it("keeps merchant groups out of their training fold and reports aggregates only", () => {
    const report = benchmarkReviewedExamples(Array.from({ length: 20 }, (_, index) => example(index)));
    assert.equal(report.validation.noMerchantGroupLeakage, true);
    assert.equal(report.validation.examples, 20);
    assert.equal(report.fields.category.newMerchant.labeled, 20);
    assert.equal(report.fields.category.productionThresholdValidated, false);
    assert.doesNotMatch(JSON.stringify(report), /Grocery market|City transit|Groceries|Transport/);
  });

  it("writes an uncalibrated review-only model without overwriting artifacts", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-reviewed-fit-"));
    try {
      const rows = Array.from({ length: 20 }, (_, index) => ({ ...example(index), synthetic: false }));
      const input = path.join(temporary, "examples.json"), output = path.join(temporary, "model");
      fs.writeFileSync(input, JSON.stringify({ version: 1, examples: rows }));
      const report = fitReviewedClassifier(input, output);
      assert.equal(report.state, "review_only_ready");
      assert.equal(report.calibration.productionReady, false);
      assert.equal(report.automaticAssignmentEnabled, false);
      assert.deepEqual(fs.readdirSync(output).sort(), ["calibration.json", "model.json", "report.json"]);
      assert.throws(() => fitReviewedClassifier(input, output), /already exists/);
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  });
});
