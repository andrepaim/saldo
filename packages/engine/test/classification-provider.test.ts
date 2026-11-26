import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { knowledgeScope, localProvider, matchesScope, type ClassificationFeatures, type KnowledgeExample, type ReviewedDecision } from "../src/classification-provider.js";

const features = (patch: Partial<ClassificationFeatures> = {}): ClassificationFeatures => ({
  id: "transaction", description: "Corner Market", amount: 30, currency: "BRL", date: "2026-09-12T15:00:00Z",
  accountId: "bank", accountType: "BANK", transactionType: "DEBIT", rail: "PIX", category: "Groceries",
  classification: "expense", excludeFromSpending: false, hasOverride: false, status: "POSTED", isForecast: false,
  purchaseDate: null, totalInstallments: null, installmentNumber: null, planningMonth: "2026-09", projectId: null, ...patch,
});
const reviewed = (patch: Partial<ReviewedDecision> = {}): ReviewedDecision => ({ classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null, ...patch });
const example = (row: ClassificationFeatures, patch: Partial<ReviewedDecision> = {}, id = "knowledge"): KnowledgeExample => ({ id, scope: knowledgeScope(row), decision: reviewed(patch) });
const classify = (row = features(), knowledge: KnowledgeExample[] = [], categories = ["Groceries", "Shopping", "Credit card payment", "Uncategorized"]) =>
  localProvider.classify({ features: row, categories, knowledge }, new AbortController().signal);

describe("local classification evidence provider", () => {
  it("preserves a canonical imported suggestion without presenting an invented confidence", async () => {
    const decision = await classify();
    assert.equal(decision.category, "Groceries");
    assert.equal(decision.classification, "expense");
    assert.equal(decision.requiresCorrection, false);
    assert.deepEqual(decision.confidence, { kind: "heuristic", score: null });
    assert.deepEqual(decision.knowledgeIds, []);
  });

  it("does not fabricate merchant keyword categories", async () => {
    const result = await classify(features({ description: "GROCERY SUPERMARKET", category: "Uncategorized" }));
    assert.equal(result.category, null);
    assert.equal(result.requiresCorrection, true);
  });

  it("uses only explicitly scoped approved knowledge, with canonical spelling", async () => {
    const row = features({ category: "Uncategorized" });
    const result = await classify(row, [example(row, { category: "groceries", note: "Reviewed receipt" })]);
    assert.equal(result.category, "Groceries");
    assert.equal(result.confidence.kind, "validated_pattern");
    assert.equal(result.confidence.score, null);
    assert.deepEqual(result.knowledgeIds, ["knowledge"]);
  });

  it("abstains on conflicting labels rather than taking the newest or majority", async () => {
    const row = features();
    const result = await classify(row, [example(row), example(row, { category: "Shopping" }, "conflict")]);
    assert.equal(result.confidence.kind, "abstain");
    assert.equal(result.requiresCorrection, true);
    assert.deepEqual(result.knowledgeIds, ["knowledge", "conflict"]);
  });

  it("does not mistake differing factual notes for conflicting labels", async () => {
    const row = features();
    const result = await classify(row, [example(row, { note: "Receipt A" }), example(row, { note: "Receipt B" }, "second")]);
    assert.equal(result.confidence.kind, "validated_pattern");
  });

  it("does not use a learned category that has been removed", async () => {
    const row = features();
    const result = await classify(row, [example(row, { category: "Deleted category" })]);
    assert.equal(result.requiresCorrection, true);
    assert.equal(result.category, null);
  });

  it("preserves explicit overrides instead of replacing them with knowledge", async () => {
    const row = features({ hasOverride: true, category: "Shopping", projectId: "project" });
    const result = await classify(row, [example(row)]);
    assert.equal(result.category, "Shopping");
    assert.equal(result.projectId, "project");
    assert.equal(result.requiresCorrection, true);
  });

  it("requires review of generic external and self-transfer interpretations", async () => {
    for (const patch of [
      { category: "Transfer - PIX", classification: "expense" as const },
      { category: "Same person transfer", classification: "internal_transfer" as const },
      { category: "Groceries", classification: "internal_transfer" as const },
    ]) assert.equal((await classify(features(patch))).requiresCorrection, true);
  });

  it("can propose a user-confirmed purpose for a narrowly scoped transfer", async () => {
    const row = features({ description: "PIX to property manager", category: "Transfers", classification: "internal_transfer", excludeFromSpending: true });
    const result = await classify(row, [example(row)]);
    assert.equal(result.classification, "expense");
    assert.equal(result.excludeFromSpending, false);
    assert.equal(result.confidence.kind, "validated_pattern");
  });

  it("recognizes explicit settlements but abstains on suspected mislabeled bill payments", async () => {
    const settlement = features({ description: "Card payment", category: "Credit card payment", classification: "debt_payment", excludeFromSpending: true, accountType: "CREDIT", transactionType: "CREDIT" });
    assert.equal((await classify(settlement)).classification, "debt_payment");
    assert.equal((await classify(settlement)).requiresCorrection, false);
    for (const description of ["Pagamento de cartão", "Pagamento cartão", "Pagamento cartao", "Fatura mensal", "Credit card payment"]) {
      assert.equal((await classify(features({ description }))).requiresCorrection, true, description);
    }
  });

  it("keeps refunds and card credits review-required even when a learned scope matches", async () => {
    for (const patch of [
      { description: "Estorno Corner Market" }, { description: "Refund Corner Market" }, { description: "Devolução Corner Market" },
      { accountType: "CREDIT", transactionType: "CREDIT", classification: "income" as const },
    ]) {
      const row = features(patch);
      const result = await classify(row, [example(row)]);
      assert.equal(result.requiresCorrection, true);
      assert.equal(result.classification, null);
      assert.match(result.reason, /refund|reversal|card credit/i);
    }
  });

  it("does not infer project attribution from a household merchant category", async () => {
    assert.equal((await classify(features({ category: "Shopping" }))).projectId, null);
    const row = features();
    assert.equal((await classify(row, [example(row, { projectId: "renovation" })])).projectId, "renovation");
  });

  it("requires an explicit household-versus-project decision for broad housing evidence", async () => {
    for (const category of ["Housing", "Houseware", "Home renovation"]) {
      const result = await classify(features({ category }), [], [category]);
      assert.equal(result.category, category);
      assert.equal(result.requiresCorrection, true, category);
      assert.match(result.reason, /household.*project/i);
      assert.ok(result.warnings.some((warning) => /Choose household or a specific project/.test(warning)));
    }
    for (const description of ["Reforma materials", "Construção contractor", "Renovation merchant", "Obras materiais"]) {
      const result = await classify(features({ description, category: "Shopping" }));
      assert.equal(result.requiresCorrection, true, description);
    }
  });

  it("preserves an already identified project or an explicitly approved household scope", async () => {
    const row = features({ category: "Housing" });
    const identified = await classify({ ...row, projectId: "existing-project" }, [], ["Housing"]);
    assert.equal(identified.requiresCorrection, false);
    assert.equal(identified.projectId, "existing-project");
    const validated = await classify(row, [example(row, { category: "Housing", projectId: null })], ["Housing"]);
    assert.equal(validated.requiresCorrection, false);
    assert.equal(validated.confidence.kind, "validated_pattern");
    assert.equal(validated.projectId, null);
  });

  it("does not learn from pending or incomplete transaction evidence", async () => {
    for (const patch of [{ status: "PENDING" }, { isForecast: true }, { amount: Number.NaN }, { amount: 0 }, { transactionType: "UNKNOWN" }, { description: " " }]) {
      assert.equal((await classify(features(patch))).requiresCorrection, true);
    }
  });

  it("respects cancellation before doing work", async () => {
    const controller = new AbortController(); controller.abort();
    await assert.rejects(localProvider.classify({ features: features(), categories: [], knowledge: [] }, controller.signal));
  });
});

describe("validated knowledge scopes", () => {
  it("requires the same account, direction, rail, amount, currency, and full description", () => {
    const row = features({ description: "PIX to Person 12" });
    const scope = knowledgeScope(row);
    assert.equal(matchesScope(scope, features({ description: "  pix   TO Person 12  " })), true);
    for (const patch of [{ accountId: "other-bank" }, { accountType: "CREDIT" }, { transactionType: "CREDIT" }, { rail: "TED" }, { amount: 31 }, { currency: "USD" }, { description: "PIX to Person 13" }, { description: "PIX to Person 12 junior" }]) {
      assert.equal(matchesScope(scope, features({ ...row, ...patch })), false, JSON.stringify(patch));
    }
  });

  it("groups confirmed installment markers only within the same identified purchase", () => {
    const row = features({ description: "Furniture Store 01/06", accountType: "CREDIT", purchaseDate: "2026-09-01", totalInstallments: 6, installmentNumber: 1 });
    const scope = knowledgeScope(row);
    assert.equal(scope.descriptionKey, "furniture store");
    assert.equal(matchesScope(scope, { ...row, description: "Furniture Store 02/06", installmentNumber: 2 }), true);
    for (const patch of [{ purchaseDate: "2026-10-01" }, { totalInstallments: 8 }, { purchaseDate: null }, { amount: 31 }, { totalInstallments: null, installmentNumber: null }]) {
      assert.equal(matchesScope(scope, { ...row, ...patch }), false);
    }
  });

  it("retains number-like suffixes without confirming metadata", () => {
    assert.equal(knowledgeScope(features({ description: "Person 01/06" })).descriptionKey, "person 01/06");
    assert.equal(knowledgeScope(features({ description: "Store 02/06", totalInstallments: 6, installmentNumber: 1, purchaseDate: "2026-09-01" })).descriptionKey, "store 02/06");
  });

  it("does not match installment knowledge with a missing purchase date", async () => {
    const row = features({ totalInstallments: 6, installmentNumber: 1 });
    assert.equal(matchesScope(knowledgeScope(row), row), false);
    assert.equal((await classify(row)).requiresCorrection, true);
  });
});
