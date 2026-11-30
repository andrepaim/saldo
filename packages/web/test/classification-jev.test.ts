import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { openEngineDatabase } from "@saldo/engine/database";
import { createCategory } from "@saldo/core/categories";
import { CLASSIFICATIONS } from "@saldo/core/changes";
import { getTransaction } from "@saldo/core/analytics";
import { localProvider, type ClassificationFeatures, type ClassificationInput, type ClassificationProvider } from "@saldo/engine/classification-provider";
import { merchantGroupKey, type ValidatedExample } from "@saldo/engine/classification-model";
import { buildJevRequest, createJevClassificationProvider, JEV_ENDPOINT, JEV_MODEL, JevRedactor, readJevCredential, serializeJevRequest } from "@saldo/engine/classification-jev";
import { createJevContextSource, type JevSourceContext } from "@saldo/engine/classification-jev-context";
import { loadClassificationProvider } from "@saldo/engine/classification-config";
import { enqueueClassification, getClassificationReview, processNextClassification, reviewClassification, undoClassificationReview } from "@saldo/engine/classification";
import { createApp } from "../src/app.js";

const secret = "invented-api-key-never-real";
const features = (id = "target", description = "Invented market"): ClassificationFeatures => ({ id, description, amount: 25, currency: "BRL", date: "2026-08-12",
  accountId: "private-account-id", accountType: "CREDIT", transactionType: "DEBIT", rail: null, category: "Shopping", classification: "expense",
  excludeFromSpending: false, projectId: null, hasOverride: false, status: "POSTED", isForecast: false, purchaseDate: null,
  totalInstallments: null, installmentNumber: null, planningMonth: "2026-08" });
const input = (): ClassificationInput => ({ features: features(), categories: ["Shopping", "Groceries", "Restaurants", "Uncategorized"], knowledge: [] });

function context(): JevSourceContext {
  return { ownerNames: ["Álvaro Invented Surname"], target: { importedDescription: "Market Álvaro 123.456.789-01", originalBankCategory: "Shopping", note: "NEVER_SEND_REVIEW_NOTE" },
    examples: Array.from({ length: 8 }, (_, index) => {
      const f = features(`example-${index}`, `Merchant ${String.fromCharCode(65+index)}`);
      const example: ValidatedExample = { id: f.id, merchantGroup: merchantGroupKey(f), occurredAt: f.date, features: f,
        decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null, note: "NEVER_SEND_EXAMPLE_NOTE" },
        provenance: { kind: "human_review", reviewId: `review-${index}`, reviewedAt: "2026-08-13", approvedFields: ["classification", "category"] } };
      return { example, source: { originalBankCategory: "Shopping" }, receipt: { reviewId: `review-${index}`, transactionId: f.id,
        afterFingerprint: "a".repeat(64), reviewFingerprint: "b".repeat(64) } };
    }) };
}

function answer(body: string, choice = "groceries", kind = "investment", review = .7) {
  const payload = JSON.parse(body);
  const labels = Object.keys(payload.questions.category.criteria);
  const distribution = Object.fromEntries(labels.map((label) => [label, label === choice ? .9 : .1/(labels.length-1)]));
  return { model: JEV_MODEL, answers: { category: { type: "choice", choice, confidence: .8, probabilities: distribution },
    classification: { type: "choice", choice: kind, confidence: 1, probabilities: Object.fromEntries(CLASSIFICATIONS.map((label) => [label, label === kind ? 1 : 0])) },
    needs_review: { type: "noul", noul: review } }, usage: { input_tokens: 2000, output_tokens: 100 } };
}

describe("Jev runtime provider", () => {
  it("redacts nested owner-name variants, CPF/CNPJ, cards, phones, keys and identifiers while preserving dates and amounts", () => {
    const redactor = new JevRedactor(["Álvaro Invented Surname"], secret);
    const value = redactor.clean({ date: "2026-10-12", amount: 1840.25,
      description: `ÁLVARO SURNAME 123.456.789-01 12.345.678/0001-90 4111 1111 1111 1111 +55 (11) 99999-8888 a@host.com ${secret} VISA 1234`,
      nested: [{ reference: "00112233-4455-6677-8899-aabbccddeeff" }] });
    redactor.check(value);
    const wire = JSON.stringify(value).toLowerCase();
    for (const token of ["alvaro", "surname", "123.456", "12.345", "4111", "99999", "host.com", secret, "visa 1234", "00112233"]) assert.ok(!wire.includes(token));
    assert.match(wire, /2026-10-12/); assert.match(wire, /1840.25/);
    assert.throws(() => redactor.check({ description: "Álvaro" }));
  });

  it("sends source-only context and six other merchant groups, preserving stable category order", () => {
    const target = input(), source = context();
    source.examples.unshift({ ...source.examples[0], example: { ...source.examples[0].example, merchantGroup: merchantGroupKey(target.features), features: target.features } });
    const first = buildJevRequest(target, source, secret);
    const second = buildJevRequest({ ...target, categories: [...target.categories].reverse() }, source, secret);
    assert.equal(first.examples.length, 6);
    assert.ok(first.examples.every((row) => row.example.features.id !== "target"));
    assert.deepEqual(Object.keys(first.payload.questions.category.criteria), Object.keys(second.payload.questions.category.criteria));
    assert.equal(serializeJevRequest(first.payload), serializeJevRequest(second.payload));
    const body = JSON.stringify(first.payload);
    assert.doesNotMatch(body, /NEVER_SEND|private-account-id|review-\d|example-\d|123\.456|alvaro|surname/);
    assert.equal("classification" in (first.payload.state.target_transaction as object), false);
  });

  it("suggests a canonical category without changing the local economic, spending or project interpretation", async () => {
    const target = input(); target.features.projectId = "keep-this-project";
    let calls = 0;
    const provider = createJevClassificationProvider({ local: localProvider, apiKey: secret, source: { read: context, isCurrent: () => true },
      fetcher: async (url, init) => {
        calls++; assert.equal(url, JEV_ENDPOINT); assert.equal(init?.redirect, "error");
        assert.equal((init?.headers as Record<string, string> | undefined)?.Authorization, `Bearer ${secret}`);
        assert.ok(!String(init?.body).includes(secret));
        return Response.json(answer(String(init?.body)));
      } });
    const result = await provider.classify(target, new AbortController().signal);
    assert.equal(calls, 1); assert.equal(result.category, "Groceries"); assert.equal(result.classification, "expense");
    assert.equal(result.excludeFromSpending, false); assert.equal(result.projectId, "keep-this-project");
    assert.equal(result.requiresCorrection, true); assert.equal(result.confidence.score, null);
    assert.equal(result.jev?.economicTypeDisagrees, true); assert.equal(result.jev?.needsReview, true);
    assert.equal(result.jev?.examplesUsed, 6); assert.equal(result.jev?.alternatives[0].category, "Groceries");
    assert.equal(result.routing?.externalCalls, 1);
  });

  it("does not call Jev for existing overrides, pending/forecast records or validated patterns", async () => {
    const provider = createJevClassificationProvider({ local: localProvider, apiKey: secret, source: { read() { throw new Error("must not read"); }, isCurrent: () => true },
      fetcher: async () => { throw new Error("must not call"); } });
    for (const patch of [{ hasOverride: true }, { status: "PENDING" }, { isForecast: true }, { amount: 0 }]) {
      const target = input(); Object.assign(target.features, patch);
      const result = await provider.classify(target, new AbortController().signal); assert.equal(result.jev, undefined);
    }
    const chosen: ClassificationProvider = { ...localProvider, async classify(target, signal) { return { ...await localProvider.classify(target, signal), confidence: { kind: "validated_pattern", score: null } }; } };
    const scoped = createJevClassificationProvider({ local: chosen, apiKey: secret, source: { read() { throw new Error("must not read"); }, isCurrent: () => true } });
    assert.equal((await scoped.classify(input(), new AbortController().signal)).jev, undefined);
  });

  it("falls back safely on authentication, transport, malformed replies or wrong resolved models, without leaking errors", async () => {
    const cases: Array<typeof fetch> = [async () => new Response(secret, { status: 401 }), async () => { throw new Error(secret); },
      async () => Response.json({ model: "wrong" }), async (_url, init) => { const result = answer(String(init?.body)); result.answers.category.probabilities.groceries = 2; return Response.json(result); }];
    for (const fetcher of cases) {
      const provider = createJevClassificationProvider({ local: localProvider, apiKey: secret, source: { read: context, isCurrent: () => true }, fetcher });
      const result = await provider.classify(input(), new AbortController().signal);
      assert.equal(result.category, "Shopping"); assert.equal(result.jev?.status, "unavailable");
      assert.equal(result.requiresCorrection, true); assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
    }
  });

  it("fails closed before sending when owner-name inputs are absent or category aliases collide", async () => {
    let calls = 0;
    for (const mode of ["names", "collision"]) {
      const target = input(), source = context();
      if (mode === "names") source.ownerNames = []; else target.categories = ["Álvaro", "Surname"];
      const provider = createJevClassificationProvider({ local: localProvider, apiKey: secret, source: { read: () => source, isCurrent: () => true },
        fetcher: async () => { calls++; throw new Error(); } });
      assert.equal((await provider.classify(target, new AbortController().signal)).jev?.status, "unavailable");
    }
    assert.equal(calls, 0);
  });

  it("propagates cancellation and rejects stale reviewed evidence", async () => {
    const controller = new AbortController();
    const provider = createJevClassificationProvider({ local: localProvider, apiKey: secret, source: { read: context, isCurrent: () => true },
      fetcher: async (_url, init) => { controller.abort(); assert.equal(init?.signal?.aborted, true); throw new Error("cancelled"); } });
    await assert.rejects(provider.classify(input(), controller.signal));
    const stale = createJevClassificationProvider({ local: localProvider, apiKey: secret, source: { read: context, isCurrent: (receipts) => receipts.length === 0 },
      fetcher: async (_url, init) => Response.json(answer(String(init?.body))) });
    const result = await stale.classify(input(), new AbortController().signal);
    assert.equal(result.jev?.status, "unavailable"); assert.equal(result.category, "Shopping");
  });

  it("bounds a stalled request and retains refund/economic guards even when Jev disagrees", async () => {
    const stalled = createJevClassificationProvider({ local: localProvider, apiKey: secret, source: { read: context, isCurrent: () => true },
      fetcher: async (_url, init) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true })) });
    const started = Date.now();
    const result = await stalled.classify(input(), new AbortController().signal);
    assert.ok(Date.now()-started < 7000); assert.equal(result.jev?.status, "unavailable");
    const target = input(); target.features.transactionType = "CREDIT"; target.features.description = "Card refund";
    const guarded = createJevClassificationProvider({ local: localProvider, apiKey: secret, source: { read: context, isCurrent: () => true },
      fetcher: async (_url, init) => Response.json(answer(String(init?.body), "groceries", "expense")) });
    const suggestion = await guarded.classify(target, new AbortController().signal);
    assert.equal(suggestion.classification, null); assert.equal(suggestion.excludeFromSpending, null); assert.equal(suggestion.requiresCorrection, true);
  });

  it("reads credentials as data and requires explicit Jev configuration", (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-jev-key-")), file = path.join(folder, "key");
    try {
      fs.writeFileSync(file, `API_KEY=${secret}\n`, { mode: 0o600 });
      assert.equal(readJevCredential(file), secret);
      assert.equal(loadClassificationProvider().readiness?.mode, "local_evidence");
      const provider = loadClassificationProvider({ mode: "jev", jevConfigFile: file, jevSource: { read: context, isCurrent: () => true } });
      assert.equal(provider.readiness?.mode, "jev_review"); assert.equal(provider.readiness?.modelVersion, JEV_MODEL);
      fs.chmodSync(file, 0o644); assert.throws(() => readJevCredential(file, "linux"));
      if (process.platform === "win32") t.diagnostic("Windows has no POSIX file modes, so a loose credential file is not refused there");
      else assert.throws(() => loadClassificationProvider({ mode: "jev", jevConfigFile: file, jevSource: { read: context, isCurrent: () => true } }));
      assert.throws(() => loadClassificationProvider({ mode: "jev", jevConfigFile: path.join(folder, "absent"), jevSource: { read: context, isCurrent: () => true } }));
      assert.throws(() => loadClassificationProvider({ mode: "unknown" }));
    } finally { fs.rmSync(folder, { recursive: true }); }
  });

  it("skips the credential file's owner and mode checks on Windows, and keeps the rest", () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-jev-key-"));
    const write = (name: string, text: string) => { const file = path.join(folder, name); fs.writeFileSync(file, text); fs.chmodSync(file, 0o644); return file; };
    try {
      const loose = write("loose", `API_KEY=${secret}\n`);
      assert.throws(() => readJevCredential(loose, "linux"), /owner-only credential file/);
      assert.equal(readJevCredential(loose, "win32"), secret);
      for (const file of [folder, path.join(folder, "absent"), write("two", `API_KEY=${secret}\nAPI_KEY=${secret}\n`), write("short", "API_KEY=short\n"), write("large", `API_KEY=${secret}\n${"#".repeat(5000)}\n`)]) {
        assert.throws(() => readJevCredential(file, "win32"), /owner-only credential file/, file);
      }
    } finally { fs.rmSync(folder, { recursive: true }); }
  });
});

describe("Jev review workflow and evidence lifecycle", () => {
  let db: Database.Database;
  const range = { from: "2026-08-01", to: "2026-08-31" };
  beforeEach(() => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-08-20')").run();
    db.prepare("INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES ('card','item','CREDIT','Invented card','{}','2026-08-20')").run();
    db.prepare("INSERT INTO identities(id,item_id,full_name,raw_json,synced_at) VALUES ('identity','item','Alvaro Invented Surname','{}','2026-08-20')").run();
    for (const category of ["Groceries", "Shopping", "Restaurants", "Uncategorized"]) createCategory(db, category);
    for (const [id, month, merchant] of [["training", "07", "Historical grocery merchant"], ["target", "08", "New market merchant"]])
      db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
        VALUES (?,'card',?,?,-25,'BRL','Shopping','DEBIT','POSTED','{}','2026-08-20')`).run(id, `2026-${month}-12`, merchant);
  });
  afterEach(() => db.close());
  async function reviewedExample() {
    const dates = { from: "2026-07-01", to: "2026-07-31" };
    enqueueClassification(db, dates, localProvider); await processNextClassification(db, localProvider);
    const proposal = getClassificationReview(db, dates, localProvider).proposals[0];
    return reviewClassification(db, proposal.id, { requestKey: "training-review", action: "correct", decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null } }, localProvider);
  }
  const makeProvider = (fetcher: typeof fetch) => createJevClassificationProvider({ local: localProvider, apiKey: secret, source: createJevContextSource(() => db), fetcher });
  const successful: typeof fetch = async (_url, init) => Response.json(answer(String(init?.body)));

  it("publishes ranked suggestions, preserves the ledger until explicit save, then supports complete undo", async () => {
    await reviewedExample(); const provider = makeProvider(successful);
    enqueueClassification(db, range, provider); await processNextClassification(db, provider);
    const proposal = getClassificationReview(db, range, provider).proposals[0];
    assert.ok(proposal); assert.equal(proposal.decision.category, "Groceries"); assert.equal(proposal.decision.jev?.examplesUsed, 1);
    assert.equal((getTransaction(db, "target") as { category: string }).category, "Shopping");
    assert.throws(() => reviewClassification(db, proposal.id, { requestKey: "no-approval", action: "approve" }, provider));
    const saved = reviewClassification(db, proposal.id, { requestKey: "explicit-save", action: "correct", decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null } }, provider);
    assert.equal((getTransaction(db, "target") as { category: string }).category, "Groceries");
    undoClassificationReview(db, saved.id);
    assert.equal((getTransaction(db, "target") as { category: string }).category, "Shopping");
  });

  it("invalidates suggestions when a supporting review is undone and refreshes without changing audit history", async () => {
    const reviewed = await reviewedExample(), provider = makeProvider(successful);
    enqueueClassification(db, range, provider); await processNextClassification(db, provider);
    const proposal = getClassificationReview(db, range, provider).proposals[0]; assert.ok(proposal);
    undoClassificationReview(db, reviewed.id);
    const stale = getClassificationReview(db, range, provider);
    assert.equal(stale.proposals.length, 0); assert.equal(stale.scope.needsPreparation, 1);
    assert.throws(() => reviewClassification(db, proposal.id, { requestKey: "stale-save", action: "correct", decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null } }, provider));
    assert.equal(enqueueClassification(db, range, provider).queued, 1); await processNextClassification(db, provider);
    const refreshed = getClassificationReview(db, range, provider).proposals[0]; assert.equal(refreshed.version, 2); assert.equal(refreshed.decision.jev?.examplesUsed, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM classification_reviews").get() as { count: number }).count, 1);
  });

  it("allows bounded explicit retry after failure and never changes reviewed rows", async () => {
    let calls = 0, failing = true;
    const provider = makeProvider(async (_url, init) => { calls++; return failing ? new Response(secret, { status: 503 }) : Response.json(answer(String(init?.body))); });
    enqueueClassification(db, range, provider); await processNextClassification(db, provider);
    let proposal = getClassificationReview(db, range, provider).proposals[0]; assert.equal(proposal.decision.jev?.status, "unavailable");
    failing = false; assert.equal(enqueueClassification(db, range, provider).queued, 1); await processNextClassification(db, provider);
    proposal = getClassificationReview(db, range, provider).proposals[0]; assert.equal(proposal.version, 2); assert.equal(proposal.decision.jev?.status, "suggested"); assert.equal(calls, 2);
    reviewClassification(db, proposal.id, { requestKey: "skip", action: "skip" }, provider);
    assert.equal(enqueueClassification(db, range, provider).queued, 0); assert.equal(calls, 2);
  });

  it("stops unavailable-suggestion retries after three explicit attempts", async () => {
    let calls = 0;
    const provider = makeProvider(async () => { calls++; return new Response("unavailable", { status: 503 }); });
    for (let index = 0; index < 3; index++) {
      assert.equal(enqueueClassification(db, range, provider).queued, 1);
      await processNextClassification(db, provider);
    }
    assert.equal(enqueueClassification(db, range, provider).queued, 0); assert.equal(calls, 3);
    assert.equal(getClassificationReview(db, range, provider).proposals[0].decision.jev?.status, "unavailable");
    assert.equal((getTransaction(db, "target") as { category: string }).category, "Shopping");
  });

  it("drops a suggestion if target source evidence changes during the API call", async () => {
    const provider = makeProvider(async (_url, init) => { db.prepare("UPDATE transactions SET description='Changed source' WHERE id='target'").run(); return Response.json(answer(String(init?.body))); });
    enqueueClassification(db, range, provider); await processNextClassification(db, provider);
    assert.equal(getClassificationReview(db, range, provider).proposals.length, 0);
    assert.equal((db.prepare("SELECT status FROM classification_jobs WHERE transaction_id='target'").get() as { status: string }).status, "obsolete");
  });

  it("exposes the official provider through the asynchronous Review API", async () => {
    await reviewedExample();
    const provider = makeProvider(successful), app = await createApp({ db, frontend: false, classificationProvider: provider });
    try {
      const url = `/api/classification/review?from=${range.from}&to=${range.to}`;
      const before = (await app.inject({ method: "GET", url })).json();
      assert.equal(before.provider.readiness.mode, "jev_review");
      assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/classification/jobs", payload: range })).json().queued, 1);
      let response = await app.inject({ method: "GET", url });
      for (let attempt = 0; attempt < 100 && response.json().proposals.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10)); response = await app.inject({ method: "GET", url });
      }
      assert.equal(response.json().proposals[0].decision.jev.status, "suggested");
      assert.doesNotMatch(response.body, new RegExp(secret));
      assert.equal((getTransaction(db, "target") as { category: string }).category, "Shopping");
    } finally { await app.close(); }
  });
});
