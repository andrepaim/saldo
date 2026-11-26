import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { openEngineDatabase } from "../src/database.js";
import { createCategory } from "@saldo/core/categories";
import { getTransaction } from "@saldo/core/analytics";
import { applySingleChange, listChangeBatchGuards, undoChangeBatch } from "@saldo/core/changes";
import { REVIEW_GUARD_MESSAGE, reviewGuardOwner } from "../src/batch-guards.js";
import { createPlanLine, getPlan } from "../src/plan.js";
import { SaldoError } from "@saldo/core/errors";
import { localProvider, type ClassificationProvider } from "../src/classification-provider.js";
import { enqueueClassification, processNextClassification, getClassificationReview, reviewClassification, undoClassificationReview } from "../src/classification.js";

const range = { from: "2026-08-01", to: "2026-08-31" };
const corrected = { classification: "expense" as const, category: "Groceries", excludeFromSpending: false, projectId: null, note: "Reviewed market purchase" };
const conflict = (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT";

describe("classification review lifecycle", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-08-20')").run();
    db.prepare("INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Checking','{}','2026-08-20'),('card','item','CREDIT','Card','{}','2026-08-20')").run();
    createCategory(db, "Shopping", "imported");
    createCategory(db, "Uncategorized", "imported");
    createCategory(db, "Groceries");
    createCategory(db, "Housing");
    createCategory(db, "Credit card payment", "imported");
    add("one");
  });
  afterEach(() => db.close());

  function add(id: string, options: { description?: string; account?: string; amount?: number; category?: string; direction?: string; rail?: string; date?: string; status?: string } = {}) {
    db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,operation_type,status,raw_json,synced_at)
      VALUES (?,?,?,?,?,'BRL',?,?,?,?,'{}','2026-08-20')`).run(id, options.account ?? "bank", options.date ?? "2026-08-12T12:00:00Z", options.description ?? "Corner Market", options.amount ?? -25, options.category ?? "Shopping", options.direction ?? "DEBIT", options.rail ?? null, options.status ?? "POSTED");
  }
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
  const transaction = (id = "one") => getTransaction(db, id) as { category: string; classification: string; excludeFromSpending: number; hasOverride: number };
  const view = () => getClassificationReview(db, range);
  async function propose(id = "one") {
    enqueueClassification(db, range);
    while (await processNextClassification(db)) { /* drain only this isolated fixture */ }
    const proposal = view().proposals.find((item) => item.transactionId === id);
    assert.ok(proposal, `No proposal for ${id}`);
    return proposal;
  }

  it("deduplicates jobs and records versioned suggestions without changing ledger rows", async () => {
    assert.equal(enqueueClassification(db, range).queued, 1);
    assert.equal(enqueueClassification(db, range).queued, 0);
    assert.equal(count("classification_jobs"), 1);
    assert.equal(await processNextClassification(db), true);
    assert.equal(await processNextClassification(db), false);
    assert.equal(count("transaction_overrides"), 0);
    assert.equal(transaction().category, "Shopping");
    const proposal = view().proposals[0];
    assert.equal(proposal.version, 1);
    assert.equal(proposal.status, "pending");
    assert.equal(proposal.decision.category, "Shopping");
    assert.ok(proposal.providerVersion);
    assert.ok(proposal.inputFingerprint);
    assert.equal(proposal.stale, false);
    assert.equal(enqueueClassification(db, range).queued, 0);
  });

  it("retires approval when the active model or routing policy changes", async () => {
    const proposal = await propose();
    const replacement = { ...localProvider, version: `${localProvider.version}-new-policy` };
    const retired = getClassificationReview(db, range, replacement);
    assert.equal(retired.proposals.length, 0);
    assert.equal(retired.pagination.total, 0);
    assert.equal(retired.scope.pending, 0);
    assert.equal(retired.scope.needsPreparation, 1);
    assert.throws(() => reviewClassification(db, proposal.id, { requestKey: "revoked-policy", action: "approve" }, replacement), conflict);
    assert.throws(() => reviewClassification(db, proposal.id, { requestKey: "revoked-correction", action: "correct", decision: corrected }, replacement), conflict);
    assert.equal(count("transaction_overrides"), 0);
    assert.equal(enqueueClassification(db, range, replacement).queued, 1);
    await processNextClassification(db, replacement);
    const fresh = getClassificationReview(db, range, replacement).proposals[0];
    assert.equal(fresh.stale, false);
    assert.notEqual(fresh.id, proposal.id);
    const input = { requestKey: "new-policy-approved", action: "approve" as const };
    const receipt = reviewClassification(db, fresh.id, input, replacement);
    // Replaying an already completed operation returns its existing receipt,
    // even after another configuration change; it does not apply it twice.
    assert.equal(reviewClassification(db, fresh.id, input, localProvider).id, receipt.id);
  });

  it("advances a limited queue past transactions that already have a job", async () => {
    add("two", { description: "Another shop" });
    assert.equal(enqueueClassification(db, { ...range, limit: 1 }).queued, 1);
    assert.equal(await processNextClassification(db), true);
    assert.equal(enqueueClassification(db, { ...range, limit: 1 }).queued, 1);
    assert.equal(await processNextClassification(db), true);
    assert.deepEqual(new Set(view().proposals.map((item) => item.transactionId)), new Set(["one", "two"]));
    assert.equal(enqueueClassification(db, { ...range, limit: 1 }).queued, 0);
    assert.equal(count("classification_jobs"), 2);
  });

  it("does not queue manually overridden or forecast transactions", async () => {
    applySingleChange(db, "one", { category: "Groceries", note: "User correction" }, "cli");
    add("forecast", { date: "2099-08-20", status: "PENDING" });
    assert.equal(enqueueClassification(db, range).queued, 0);
    assert.equal(transaction().category, "Groceries");
    assert.equal(count("classification_proposals"), 0);
  });

  it("rejects changed source evidence and removes the stale proposal from the actionable queue", async () => {
    const proposal = await propose();
    db.prepare("UPDATE transactions SET amount=-27 WHERE id='one'").run();
    const changed = view();
    assert.equal(changed.proposals.length, 0);
    assert.equal(changed.pagination.total, 0);
    assert.equal(changed.scope.pending, 0);
    assert.equal(changed.scope.needsPreparation, 1);
    assert.throws(() => reviewClassification(db, proposal.id, { requestKey: "stale-source", action: "approve" }), conflict);
    assert.equal(count("transaction_overrides"), 0);
    assert.equal(count("classification_reviews"), 0);
  });

  it("protects a correction made after a suggestion was generated", async () => {
    const proposal = await propose();
    applySingleChange(db, "one", { category: "Housing", note: "Later human correction" }, "dashboard");
    assert.throws(() => reviewClassification(db, proposal.id, { requestKey: "stale-override", action: "correct", decision: corrected }), conflict);
    assert.equal(transaction().category, "Housing");
  });

  it("retires a stale pending card after an explicit refresh when a manual correction is now authoritative", async () => {
    const proposal = await propose();
    applySingleChange(db, "one", { category: "Housing", note: "Later manual correction" }, "dashboard");
    assert.equal(view().proposals.some((item) => item.id === proposal.id), false);
    assert.equal((db.prepare("SELECT status FROM classification_proposals WHERE id=?").get(proposal.id) as { status: string }).status, "pending",
      "Hiding a stale card must retain its audit record until explicit refresh");
    assert.equal(enqueueClassification(db, range).queued, 0);
    assert.equal(view().proposals.some((item) => item.id === proposal.id), false);
    assert.equal((db.prepare("SELECT status FROM classification_proposals WHERE id=?").get(proposal.id) as { status: string }).status, "superseded");
    assert.equal(count("classification_proposals"), 1, "Refresh retains the superseded proposal receipt");
    assert.equal(transaction().category, "Housing");
    assert.equal((getTransaction(db, "one") as { note: string }).note, "Later manual correction");
  });

  it("hides sibling proposals invalidated by newly approved pattern knowledge until refresh", async () => {
    add("two");
    enqueueClassification(db, range);
    while (await processNextClassification(db)) { /* drain both matching fixtures */ }
    const before = view();
    assert.equal(before.proposals.length, 2);
    const first = before.proposals.find((item) => item.transactionId === "one");
    const sibling = before.proposals.find((item) => item.transactionId === "two");
    assert.ok(first); assert.ok(sibling);

    reviewClassification(db, first.id, { requestKey: "learn-before-sibling", action: "correct", decision: corrected, futurePattern: true });
    const invalidated = view();
    assert.equal(invalidated.proposals.length, 0);
    assert.equal(invalidated.pagination.total, 0);
    assert.equal(invalidated.scope.pending, 0);
    assert.equal(invalidated.scope.needsPreparation, 1);
    assert.equal((db.prepare("SELECT status FROM classification_proposals WHERE id=?").get(sibling.id) as { status: string }).status, "pending");

    assert.equal(enqueueClassification(db, range).queued, 1);
    while (await processNextClassification(db)) { /* regenerate the invalidated sibling */ }
    const fresh = view().proposals;
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].transactionId, "two");
    assert.equal(fresh[0].stale, false);
    assert.equal(fresh[0].decision.category, "Groceries");
    assert.notEqual(fresh[0].id, sibling.id);
  });

  it("approves atomically, repeats an identical request safely and rejects reused keys", async () => {
    const proposal = await propose();
    const input = { requestKey: "approve-once", action: "approve" as const, futurePattern: false };
    const first = reviewClassification(db, proposal.id, input);
    const second = reviewClassification(db, proposal.id, input);
    assert.equal(first.id, second.id);
    assert.equal(count("classification_reviews"), 1);
    assert.equal(count("change_batches"), 1);
    assert.equal(transaction().hasOverride, 1);
    assert.throws(() => reviewClassification(db, proposal.id, { ...input, action: "skip" }), conflict);
    assert.throws(() => reviewClassification(db, proposal.id, { ...input, requestKey: "different-request" }), conflict);
  });

  it("corrects only to canonical categories and rolls back invalid review attempts", async () => {
    const proposal = await propose();
    assert.throws(() => reviewClassification(db, proposal.id, { requestKey: "unknown-category", action: "correct", decision: { ...corrected, category: "Invented category" } }), (error: unknown) => error instanceof SaldoError && error.code === "VALIDATION_ERROR");
    assert.equal(count("transaction_overrides"), 0);
    assert.equal(count("classification_reviews"), 0);
    assert.equal(count("classification_knowledge"), 0);
  });

  it("supports reversible skip without creating ledger or knowledge changes", async () => {
    const proposal = await propose();
    const review = reviewClassification(db, proposal.id, { requestKey: "skip-once", action: "skip" });
    assert.equal(review.action, "skip");
    assert.equal(count("transaction_overrides"), 0);
    assert.equal(count("classification_knowledge"), 0);
    assert.equal(undoClassificationReview(db, review.id).status, "undone");
    assert.equal(view().proposals.find((item) => item.id === proposal.id)?.status, "pending");
    const reconsidered = reviewClassification(db, proposal.id, { requestKey: "approve-after-skip-undo", action: "approve" });
    assert.equal(reconsidered.action, "approve");
    assert.equal(undoClassificationReview(db, review.id).status, "undone");
  });

  it("learns only after explicit opt-in and suggests the exact reviewed pattern", async () => {
    const first = await propose();
    reviewClassification(db, first.id, { requestKey: "learn-pattern", action: "correct", decision: corrected, futurePattern: true });
    assert.equal(count("classification_knowledge"), 1);
    add("repeat");
    const repeated = await propose("repeat");
    assert.equal(repeated.decision.category, "Groceries");
    assert.equal(repeated.decision.confidence.kind, "validated_pattern");
    assert.equal(repeated.decision.knowledgeIds.length, 1);
    assert.equal(transaction("repeat").category, "Shopping", "Learning must not apply a new override automatically");
  });

  it("does not turn an ordinary correction into reusable knowledge", async () => {
    const proposal = await propose();
    reviewClassification(db, proposal.id, { requestKey: "this-one-only", action: "correct", decision: corrected });
    assert.equal(count("classification_knowledge"), 0);
    assert.equal(transaction().category, "Groceries");
  });

  it("undo restores overrides and deactivates the learned scope", async () => {
    const proposal = await propose();
    const review = reviewClassification(db, proposal.id, { requestKey: "undo-with-knowledge", action: "correct", decision: corrected, futurePattern: true });
    assert.equal(transaction().category, "Groceries");
    const undone = undoClassificationReview(db, review.id);
    assert.equal(undone.status, "undone");
    assert.equal(transaction().category, "Shopping");
    assert.equal(transaction().hasOverride, 0);
    assert.equal((db.prepare("SELECT active FROM classification_knowledge").get() as { active: number }).active, 0);
    assert.equal(count("classification_reviews"), 1, "Undo keeps the original review receipt");
  });

  it("requires linked review undo so its batch, project overlay and knowledge stay together", async () => {
    const project = createPlanLine(db, "2026-08", { name: "Renovation", direction: "expense", scope: "project", amount: 100, recurring: false });
    const proposal = await propose();
    const review = reviewClassification(db, proposal.id, { requestKey: "linked-batch-undo", action: "correct", decision: { ...corrected, category: "Housing", projectId: project.id }, futurePattern: true });
    const linked = db.prepare("SELECT batch_id AS batchId FROM classification_reviews WHERE id=?").get(review.id) as { batchId: string };
    assert.throws(() => undoChangeBatch(db, linked.batchId), conflict);
    assert.deepEqual(listChangeBatchGuards(db, linked.batchId).map(({ owner, message }) => ({ owner, message })), [{ owner: reviewGuardOwner(review.id), message: REVIEW_GUARD_MESSAGE }]);
    assert.equal(transaction().category, "Housing");
    assert.equal(count("plan_project_assignments"), 1);
    assert.equal((db.prepare("SELECT active FROM classification_knowledge").get() as { active: number }).active, 1);
    undoClassificationReview(db, review.id);
    assert.equal(transaction().category, "Shopping");
    assert.equal(count("plan_project_assignments"), 0);
    assert.equal((db.prepare("SELECT active FROM classification_knowledge").get() as { active: number }).active, 0);
    assert.equal((db.prepare("SELECT status FROM change_batches WHERE id=?").get(linked.batchId) as { status: string }).status, "undone");
    assert.deepEqual(listChangeBatchGuards(db, linked.batchId), []);
  });

  it("rejects undo after a later human correction without discarding learned history", async () => {
    const proposal = await propose();
    const review = reviewClassification(db, proposal.id, { requestKey: "undo-conflict", action: "correct", decision: corrected, futurePattern: true });
    applySingleChange(db, "one", { category: "Housing" }, "cli");
    assert.throws(() => undoClassificationReview(db, review.id), conflict);
    assert.equal(transaction().category, "Housing");
    assert.equal((db.prepare("SELECT active FROM classification_knowledge").get() as { active: number }).active, 1);
  });

  it("keeps project attribution separate and undoes it with the correction", async () => {
    const project = createPlanLine(db, "2026-08", { name: "Renovation", direction: "expense", scope: "project", amount: 100, recurring: false });
    const proposal = await propose();
    const review = reviewClassification(db, proposal.id, { requestKey: "project-review", action: "correct", decision: { ...corrected, category: "Housing", projectId: project.id }, futurePattern: true });
    assert.equal(transaction().classification, "expense");
    assert.equal(transaction().excludeFromSpending, 0);
    assert.equal(transaction().category, "Housing");
    const plan = getPlan(db, "2026-08", { asOf: "2026-08-20" });
    assert.equal(plan.summary.projectActual, 25);
    assert.equal(plan.summary.actualExpenses, 0);
    undoClassificationReview(db, review.id);
    assert.equal(count("plan_project_assignments"), 0);
    assert.equal(transaction().category, "Shopping");
    assert.equal(getPlan(db, "2026-08", { asOf: "2026-08-20" }).summary.actualExpenses, 25);
  });

  it("honors explicit household attribution against project rules in current actuals and later forecasts", async () => {
    createPlanLine(db, "2026-08", { name: "Renovation", direction: "expense", scope: "project", amount: 100,
      matchRules: [{ category: "Housing" }], recurring: true });
    createPlanLine(db, "2026-09", { name: "Housing budget", direction: "expense", mode: "variable", amount: 1,
      budgetCategory: "Housing", recurring: false });
    db.prepare("UPDATE transactions SET category_name='Housing' WHERE id='one'").run();
    assert.equal(getPlan(db, "2026-08", { asOf: "2026-08-20" }).summary.projectActual, 25);
    const proposal = await propose();
    const review = reviewClassification(db, proposal.id, { requestKey: "household-over-project", action: "correct",
      decision: { ...corrected, category: "Housing", projectId: null } });
    const actual = getPlan(db, "2026-08", { asOf: "2026-08-20" });
    assert.equal(actual.summary.projectActual, 0);
    assert.equal(actual.summary.actualExpenses, 25);
    const following = getPlan(db, "2026-09", { asOf: "2026-09-10" });
    assert.equal(following.modelVersion, 2);
    assert.equal(following.expenseCategories.find((item) => item.category === "Housing")?.forecast, 25,
      "A reviewed household expense must remain in the historical forecast despite a matching project rule");
    undoClassificationReview(db, review.id);
    assert.equal(getPlan(db, "2026-08", { asOf: "2026-08-20" }).summary.projectActual, 25);
  });

  it("does not stale a proposal or its undo when an unrelated planning month is opened", async () => {
    const proposal = await propose();
    getPlan(db, "2027-01", { asOf: "2027-01-10" });
    assert.equal(view().proposals.find((item) => item.id === proposal.id)?.stale, false);
    const review = reviewClassification(db, proposal.id, { requestKey: "unrelated-month", action: "correct", decision: corrected });
    getPlan(db, "2027-02", { asOf: "2027-02-10" });
    assert.equal(undoClassificationReview(db, review.id).status, "undone");
    assert.equal(transaction().category, "Shopping");
  });

  it("detects changed project definitions before approving attribution", async () => {
    const project = createPlanLine(db, "2026-08", { name: "Renovation", direction: "expense", scope: "project", amount: 100, recurring: false });
    const proposal = await propose();
    db.prepare("UPDATE plan_month_lines SET name='Different project' WHERE id=?").run(project.id);
    assert.throws(() => reviewClassification(db, proposal.id, { requestKey: "stale-project", action: "correct", decision: { ...corrected, projectId: project.id } }), conflict);
    assert.equal(count("plan_project_assignments"), 0);
  });

  it("rejects undo if a project assignment changed after review", async () => {
    const project = createPlanLine(db, "2026-08", { name: "Renovation", direction: "expense", scope: "project", amount: 100, recurring: false });
    const proposal = await propose();
    const review = reviewClassification(db, proposal.id, { requestKey: "project-undo-conflict", action: "correct", decision: { ...corrected, projectId: project.id } });
    db.prepare("DELETE FROM plan_project_assignments WHERE transaction_id='one'").run();
    assert.throws(() => undoClassificationReview(db, review.id), conflict);
    assert.equal(transaction().category, "Groceries", "A conflicting undo must not partially restore the override");
  });

  it("preserves proposal, review and knowledge receipts when imported rows disappear", async () => {
    const proposal = await propose();
    reviewClassification(db, proposal.id, { requestKey: "survive-deletion", action: "correct", decision: corrected, futurePattern: true });
    db.prepare("DELETE FROM transactions WHERE id='one'").run();
    assert.equal(count("classification_proposals"), 1);
    assert.equal(count("classification_reviews"), 1);
    assert.equal(count("classification_knowledge"), 1);
    assert.equal((db.prepare("PRAGMA foreign_key_check").all() as unknown[]).length, 0);
  });

  it("discards a job if source evidence changes while a provider is running", async () => {
    enqueueClassification(db, range);
    const provider: ClassificationProvider = { ...localProvider, async classify(input, signal) {
      const result = await localProvider.classify(input, signal);
      db.prepare("UPDATE transactions SET description='Changed merchant' WHERE id='one'").run();
      return result;
    } };
    assert.equal(await processNextClassification(db, provider), true);
    assert.equal(count("classification_proposals"), 0);
    assert.equal((db.prepare("SELECT status FROM classification_jobs").get() as { status: string }).status, "obsolete");
    assert.equal(count("transaction_overrides"), 0);
  });

  it("contains provider failures and validates categories at the provider boundary", async () => {
    enqueueClassification(db, range);
    const provider: ClassificationProvider = { ...localProvider, async classify(input, signal) {
      return { ...await localProvider.classify(input, signal), category: "Invented category" };
    } };
    assert.equal(await processNextClassification(db, provider), true);
    assert.equal((db.prepare("SELECT status FROM classification_jobs").get() as { status: string }).status, "failed");
    assert.equal(count("classification_proposals"), 0);
    assert.equal(count("transaction_overrides"), 0);
  });

  it("rejects a provider trying to attach another transaction ID", async () => {
    enqueueClassification(db, range);
    const provider: ClassificationProvider = { ...localProvider, async classify(input, signal) {
      return { ...await localProvider.classify(input, signal), transactionId: "outside-supplied-scope" };
    } };
    assert.equal(await processNextClassification(db, provider), true);
    assert.equal((db.prepare("SELECT status FROM classification_jobs").get() as { status: string }).status, "failed");
    assert.equal(count("classification_proposals"), 0);
  });

  it("does not silently represent a refund as additional spending", async () => {
    db.prepare("DELETE FROM transactions WHERE id='one'").run();
    add("refund", { account: "card", direction: "CREDIT", amount: 25, description: "Refund Corner Market", category: "Shopping" });
    const proposal = await propose("refund");
    assert.equal(proposal.decision.requiresCorrection, true);
    assert.ok(proposal.decision.warnings.length);
    assert.throws(() => reviewClassification(db, proposal.id, { requestKey: "unsafe-refund-approve", action: "approve" }));
    assert.equal(transaction("refund").classification, "income", "The release must preserve current accounting until a reviewed correction");
    assert.equal(count("transaction_overrides"), 0);
  });

  it("keeps a canonical card settlement outside spending after a reviewed approval", async () => {
    db.prepare("DELETE FROM transactions WHERE id='one'").run();
    add("settlement", { account: "card", direction: "CREDIT", amount: 250, description: "Credit card payment", category: "Credit card payment" });
    const proposal = await propose("settlement");
    assert.equal(proposal.decision.classification, "debt_payment");
    assert.equal(proposal.decision.excludeFromSpending, true);
    reviewClassification(db, proposal.id, { requestKey: "approve-settlement", action: "approve" });
    assert.equal(transaction("settlement").classification, "debt_payment");
    assert.equal(transaction("settlement").excludeFromSpending, 1);
  });

  it("holds generic outgoing PIX for explicit purpose review without applying an expense category", async () => {
    db.prepare("DELETE FROM transactions WHERE id='one'").run();
    add("external-pix", { rail: "PIX", description: "Pix enviado OTHER PERSON", category: "Transfers" });
    const proposal = await propose("external-pix");
    assert.equal(proposal.decision.requiresCorrection, true);
    assert.equal(count("transaction_overrides"), 0);
    assert.equal(transaction("external-pix").category, "Uncategorized");
    assert.throws(() => reviewClassification(db, proposal.id, { requestKey: "ambiguous-pix-approve", action: "approve" }));
    reviewClassification(db, proposal.id, { requestKey: "explained-pix", action: "correct", decision: { ...corrected, note: "User explained this was groceries" } });
    assert.equal(transaction("external-pix").classification, "expense");
    assert.equal(transaction("external-pix").category, "Groceries");
  });
});
