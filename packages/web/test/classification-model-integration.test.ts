import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/app.js";
import { openEngineDatabase } from "@saldo/engine/database";
import { createCategory } from "@saldo/core/categories";
import { getTransaction } from "@saldo/core/analytics";
import { SaldoError } from "@saldo/core/errors";
import { trainLocalClassifier, type ValidatedExample } from "@saldo/engine/classification-model";
import { createLearnedClassificationProvider } from "@saldo/engine/classification-orchestration";
import type { ClassificationFeatures, ClassificationProvider } from "@saldo/engine/classification-provider";
import { enqueueClassification, processNextClassification, getClassificationReview, reviewClassification, undoClassificationReview } from "@saldo/engine/classification";

const range = { from: "2026-08-01", to: "2026-08-31" };

function features(id: string, description: string, direction = "DEBIT"): ClassificationFeatures {
  return { id, description, amount: direction === "CREDIT" ? 1500 : 25, currency: "BRL", date: "2026-01-10",
    accountId: "invented-training-account", accountType: "BANK", transactionType: direction, rail: null,
    category: "Uncategorized", classification: direction === "CREDIT" ? "income" : "expense", excludeFromSpending: direction === "CREDIT",
    hasOverride: false, status: "POSTED", isForecast: false, purchaseDate: null, totalInstallments: null,
    installmentNumber: null, planningMonth: "2026-01", projectId: null };
}

// Entirely invented examples. Explicit provenance is supplied per field; no
// Saldo database rows are used for model training by this integration test.
function trainingExamples(): ValidatedExample[] {
  return [
    ["grocer-a", "Verdant grocery fresh produce", "Groceries", "DEBIT"],
    ["grocer-b", "Garden grocery fresh produce", "Groceries", "DEBIT"],
    ["grocer-c", "Meadow grocery vegetables produce", "Groceries", "DEBIT"],
    ["pharmacy-a", "Harbor pharmacy medicine health", "Pharmacy", "DEBIT"],
    ["pharmacy-b", "Beacon pharmacy medicine health", "Pharmacy", "DEBIT"],
    ["pharmacy-c", "Willow pharmacy medical health", "Pharmacy", "DEBIT"],
    ["salary-a", "Payroll salary monthly employer", "Salary", "CREDIT"],
    ["salary-b", "Employer salary payroll monthly", "Salary", "CREDIT"],
  ].map<ValidatedExample>(([id, description, category, direction]) => ({ id, merchantGroup: id, occurredAt: "2026-01-10",
    features: features(id, description, direction), synthetic: true,
    decision: { classification: direction === "CREDIT" ? "income" : "expense", category,
      excludeFromSpending: direction === "CREDIT", projectId: null },
    provenance: { kind: "human_review", reviewId: `invented-review-${id}`, reviewedAt: "2026-01-11", approvedFields: ["classification", "category"] },
  }));
}

describe("trained local classifier integration", () => {
  let db: Database.Database;
  let app: FastifyInstance | undefined;
  beforeEach(() => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-08-20')").run();
    db.prepare("INSERT INTO accounts(id,item_id,type,name,number,raw_json,synced_at) VALUES ('bank','item','BANK','Invented checking','not-for-classifier','{}','2026-08-20')").run();
    db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
      VALUES ('target','bank','2026-08-12','Verdant grocery fresh produce',-25,'BRL','Uncategorized','DEBIT','POSTED','{"privateFixture":"not-for-provider"}','2026-08-20')`).run();
    for (const category of ["Uncategorized", "Groceries", "Pharmacy", "Salary"]) createCategory(db, category);
  });
  afterEach(async () => { if (app) await app.close(); app = undefined; db.close(); });
  const model = () => trainLocalClassifier(trainingExamples(), { trainedAt: "2026-02-01T00:00:00Z" });
  const ledger = () => getTransaction(db, "target") as { category: string; hasOverride: number };
  const overrides = () => (db.prepare("SELECT COUNT(*) AS count FROM transaction_overrides").get() as { count: number }).count;

  it("persists a learned category candidate and raw model diagnostics without treating scores as calibrated confidence", async () => {
    const trained = model();
    const provider = createLearnedClassificationProvider({ model: trained });
    assert.equal(enqueueClassification(db, range, provider).queued, 1);
    assert.equal(await processNextClassification(db, provider), true);
    const proposal = getClassificationReview(db, range, provider).proposals[0];
    assert.ok(proposal, "The actual learned provider must publish a validated proposal");
    assert.equal(proposal.features.category, "Uncategorized");
    assert.equal(proposal.decision.category, "Groceries", "Candidate must come from the trained model, not the imported label");
    assert.equal(proposal.decision.requiresCorrection, true);
    assert.equal(proposal.decision.confidence.score, null);
    assert.equal(proposal.decision.model?.modelVersion, trained.version);
    assert.equal(proposal.decision.model?.algorithm, "hybrid-exact-naive-bayes");
    assert.equal(proposal.decision.model?.dataKind, "synthetic");
    assert.equal(proposal.decision.model?.category.label, "Groceries");
    assert.equal(proposal.decision.model?.category.state, "uncalibrated");
    assert.equal(typeof proposal.decision.model?.category.rawScore, "number");
    assert.ok(proposal.decision.model!.category.rawScore! > 0 && proposal.decision.model!.category.rawScore! <= 1);
    assert.equal(proposal.decision.model?.category.calibratedLowerBound, null);
    assert.equal(proposal.decision.model?.category.threshold, null);
    assert.ok((proposal.decision.routing?.passes ?? 0) >= 1);
    assert.equal(proposal.decision.routing?.externalCalls, 0);
    assert.equal(overrides(), 0);
    assert.equal(ledger().category, "Uncategorized");
    const persisted = JSON.parse((db.prepare("SELECT decision_json AS decision FROM classification_proposals WHERE id=?").get(proposal.id) as { decision: string }).decision);
    assert.equal(persisted.model.modelVersion, trained.version);
    assert.equal(persisted.routing.externalCalls, 0);
  });

  it("blocks uncalibrated approval but supports explicit correction and complete undo", async () => {
    const provider = createLearnedClassificationProvider({ model: model() });
    enqueueClassification(db, range, provider);
    await processNextClassification(db, provider);
    const proposal = getClassificationReview(db, range, provider).proposals[0];
    assert.ok(proposal);
    assert.throws(() => reviewClassification(db, proposal.id, { requestKey: "uncalibrated-approval", action: "approve" }, provider),
      (error: unknown) => error instanceof SaldoError && error.code === "VALIDATION_ERROR");
    assert.equal(overrides(), 0);
    const review = reviewClassification(db, proposal.id, { requestKey: "review-model-candidate", action: "correct", futurePattern: false,
      decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null, note: "User reviewed the model candidate" } }, provider);
    assert.equal(ledger().category, "Groceries");
    assert.equal(overrides(), 1);
    assert.equal(undoClassificationReview(db, review.id).status, "undone");
    assert.equal(ledger().category, "Uncategorized");
    assert.equal(overrides(), 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM classification_knowledge").get() as { count: number }).count, 0);
  });

  it("runs an injected learned provider through the asynchronous API and reports its readiness", async () => {
    const trained = model();
    const provider = createLearnedClassificationProvider({ model: trained });
    app = await createApp({ db, frontend: false, classificationProvider: provider });
    const endpoint = `/api/classification/review?from=${range.from}&to=${range.to}`;
    const initial = await app.inject({ method: "GET", url: endpoint });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().provider.id, provider.id);
    assert.equal(initial.json().provider.version, provider.version);
    assert.equal(initial.json().provider.readiness.mode, "learned_local");
    assert.equal(initial.json().provider.readiness.modelVersion, trained.version);
    assert.equal(initial.json().provider.readiness.calibrationState, "uncalibrated");
    assert.equal(initial.json().provider.readiness.dataKind, "synthetic");
    assert.equal(initial.json().provider.readiness.externalEnrichment, false);
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/classification/jobs", payload: range })).json().queued, 1);
    let response = await app.inject({ method: "GET", url: endpoint });
    for (let attempt = 0; attempt < 200 && response.json().proposals.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      response = await app.inject({ method: "GET", url: endpoint });
    }
    assert.equal(response.json().proposals.length, 1);
    const proposal = response.json().proposals[0];
    assert.equal(proposal.providerVersion, `${provider.id}:${provider.version}`);
    assert.equal(proposal.decision.model.modelVersion, trained.version);
    assert.equal(proposal.decision.category, "Groceries");
    assert.ok(proposal.decision.routing.passes >= 1);
    assert.equal(proposal.decision.routing.externalCalls, 0);
    assert.doesNotMatch(response.body, /not-for-classifier|not-for-provider|privateFixture/);
    assert.equal(overrides(), 0);
  });

  it("discards a learned result when the source changed during the provider call", async () => {
    const actual = createLearnedClassificationProvider({ model: model() });
    const provider: ClassificationProvider = { ...actual, async classify(input, signal) {
      const decision = await actual.classify(input, signal);
      db.prepare("UPDATE transactions SET description='Different source description' WHERE id='target'").run();
      return decision;
    } };
    enqueueClassification(db, range, provider);
    assert.equal(await processNextClassification(db, provider), true);
    assert.equal((db.prepare("SELECT status FROM classification_jobs").get() as { status: string }).status, "obsolete");
    assert.equal(getClassificationReview(db, range, provider).proposals.length, 0);
    assert.equal(overrides(), 0);
  });
});
