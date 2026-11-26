import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateClassification, readEvaluationCases, type EvaluationCase } from "../evaluate-classification.js";
import type { ClassificationProvider, ClassificationDecision } from "../../src/classification-provider.js";

const suggestion: ClassificationDecision = {
  classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null,
  reason: "Synthetic test", evidence: [], warnings: [], knowledgeIds: [],
  confidence: { kind: "heuristic", score: null }, requiresCorrection: false,
};

describe("offline classification evaluation", () => {
  it("counts wrong suggestions and abstentions without inflating accuracy", async () => {
    const first = readEvaluationCases()[0];
    const cases: EvaluationCase[] = [
      { ...first, id: "wrong", features: { ...first.features, id: "wrong" }, knowledge: [], gold: { classification: "expense", category: "Shopping", requiresReview: false } },
      { ...first, id: "abstain", features: { ...first.features, id: "abstain" }, knowledge: [], gold: { classification: "expense", category: "Groceries", requiresReview: true } },
      { ...first, id: "right", features: { ...first.features, id: "right" }, knowledge: [], gold: { classification: "expense", category: "Groceries", requiresReview: false } },
    ];
    const provider: ClassificationProvider = { id: "synthetic", version: "1", async classify({ features }) {
      return features.id === "abstain" ? { ...suggestion, classification: null, category: null, excludeFromSpending: null,
        requiresCorrection: true, confidence: { kind: "abstain", score: null } } : suggestion;
    } };
    const result = await evaluateClassification(cases, provider);
    assert.equal(result.suggestions, 2);
    assert.equal(result.abstentions, 1);
    assert.equal(result.category.accuracyOnPredicted, .5);
    assert.equal(result.category.endToEndAccuracy, .3333);
    assert.equal(result.economicKind.endToEndAccuracy, .6667);
    assert.equal(result.review.recall, 1);
  });

  it("counts provider failure as missing coverage and terminates ignored cancellation", async () => {
    const fixture = readEvaluationCases()[0];
    const provider: ClassificationProvider = { id: "hung", version: "1", classify: () => new Promise(() => undefined) };
    const result = await evaluateClassification([fixture], provider, 5);
    assert.equal(result.providerFailures, 1);
    assert.equal(result.suggestions, 0);
    assert.equal(result.category.endToEndAccuracy, 0);
    assert.equal(result.category.accuracyOnPredicted, null);
  });

  it("has synthetic cases for unknowns, transfers, settlements, refunds and project ambiguity", () => {
    assert.deepEqual(readEvaluationCases().map((item) => item.id), [
      "known-groceries", "unknown-purpose", "ambiguous-transfer", "canonical-card-settlement", "unresolved-card-refund", "renovation-or-household",
    ]);
  });
});
