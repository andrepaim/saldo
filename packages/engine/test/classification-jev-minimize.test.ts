import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildJevRequest, createJevClassificationProvider, JEV_MODEL } from "../src/classification-jev.js";
import { containsPersonName, looksLikePersonName, maskPersonNames, narrowJevEvidence, parseJevPayloadScope } from "../src/classification-jev-minimize.js";
import { localProvider, type ClassificationFeatures, type ClassificationInput } from "../src/classification-provider.js";
import { loadClassificationProvider } from "../src/classification-config.js";
import { merchantGroupKey, type ValidatedExample } from "../src/classification-model.js";
import type { JevSourceContext } from "../src/classification-jev-context.js";

// Every name below is invented.
const secret = "invented-api-key-never-real";
const features = (id: string, description: string): ClassificationFeatures => ({ id, description, amount: 25, currency: "BRL", date: "2026-08-12",
  accountId: "acct", accountType: "BANK", transactionType: "DEBIT", rail: "PIX", category: "Shopping", classification: "expense",
  excludeFromSpending: false, projectId: null, hasOverride: false, status: "POSTED", isForecast: false, purchaseDate: null,
  totalInstallments: null, installmentNumber: null, planningMonth: "2026-08" });
const input = (description: string): ClassificationInput => ({ features: features("target", description), categories: ["Shopping", "Groceries", "Restaurants", "Uncategorized"], knowledge: [] });

function context(): JevSourceContext {
  const examples = Array.from({ length: 3 }, (_, index) => {
    const f = features(`example-${index}`, `Merchant ${String.fromCharCode(65 + index)}`);
    const example: ValidatedExample = { id: f.id, merchantGroup: merchantGroupKey(f), occurredAt: f.date, features: f,
      decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null },
      provenance: { kind: "human_review", reviewId: `review-${index}`, reviewedAt: "2026-08-13", approvedFields: ["classification", "category"] } };
    return { example, source: { importedDescription: "Merchant plain", counterparty: "Zorbina Quuxwell Plimth", enrichedCounterparty: "Carlos Quuxwell Zorbian" },
      receipt: { reviewId: `review-${index}`, transactionId: f.id, afterFingerprint: "a".repeat(64), reviewFingerprint: "b".repeat(64) } };
  });
  return { ownerNames: ["Ownerella Invented Surname"], examples,
    target: { importedDescription: "Transferencia enviada pelo Pix Zorbina Quuxwell Plimth", counterparty: "Zorbina Quuxwell Plimth",
      enrichedCounterparty: "Carlos Quuxwell Zorbian", enrichedInstitution: "Plausible Bank", originalBankCategory: "Transfers" } };
}

describe("Jev payload scope (L3)", () => {
  it("detects invented person names after transfer markers and by leading given name", () => {
    assert.equal(containsPersonName("Transferência enviada pelo Pix - Zorbina Quuxwell Plimth - Plausible Bank"), true);
    assert.equal(containsPersonName("PIX RECEBIDO ZORBINA DE QUUXWELL"), true);
    assert.equal(containsPersonName("Compra Maria Quuxwell Padaria"), true);
    assert.equal(containsPersonName("Mercado Invented Ltda"), false);
    assert.equal(containsPersonName("Pix enviado Invented Market Ltda"), false);
    assert.equal(containsPersonName("Netflix subscription 12/12"), false);
    assert.equal(looksLikePersonName("Zorbina Quuxwell Plimth"), true);
    assert.equal(looksLikePersonName("Carlos"), true);
    assert.equal(looksLikePersonName("Invented Market Ltda"), false);
    assert.equal(looksLikePersonName("Plimth"), false);
  });

  it("masks the name and keeps the rest of the text", () => {
    const masked = maskPersonNames("Transferência enviada pelo Pix - Zorbina Quuxwell Plimth - Plausible Bank");
    assert.doesNotMatch(masked.toLowerCase(), /zorbina|quuxwell|plimth/);
    assert.match(masked, /\[person\]/);
    assert.match(masked, /Plausible Bank/);
    assert.equal(maskPersonNames("Invented Market Ltda"), "Invented Market Ltda");
  });

  it("parses the scope strictly and defaults to full", () => {
    assert.equal(parseJevPayloadScope(undefined), "full");
    assert.equal(parseJevPayloadScope(""), "full");
    assert.equal(parseJevPayloadScope("narrow"), "narrow");
    assert.throws(() => parseJevPayloadScope("everything"));
  });

  it("drops counterparty fields from evidence only in the narrow scope", () => {
    const evidence = { counterparty: "x y", enrichedCounterparty: "x y", enrichedInstitution: "Plausible Bank" };
    assert.equal(narrowJevEvidence("full", evidence), evidence);
    assert.deepEqual(narrowJevEvidence("narrow", evidence), { enrichedInstitution: "Plausible Bank" });
  });

  it("keeps today's payload byte for byte when the scope is full or omitted", () => {
    const target = input("Transferencia enviada pelo Pix Zorbina Quuxwell Plimth");
    const omitted = buildJevRequest(target, context(), secret).payload, full = buildJevRequest(target, context(), secret, "full").payload;
    assert.deepEqual(omitted, full);
    const body = JSON.stringify(full);
    assert.match(body, /zorbina/);
    assert.match(body, /counterparty/);
    assert.match(body, /enrichedcounterparty|enrichedCounterparty/i);
  });

  it("sends no counterparty field and no name-like text in the narrow scope, for the target and every example", () => {
    const target = input("Transferencia enviada pelo Pix Zorbina Quuxwell Plimth");
    const { payload } = buildJevRequest(target, context(), secret, "narrow");
    const body = JSON.stringify(payload).toLowerCase();
    assert.doesNotMatch(body, /zorbina|quuxwell|plimth|zorbian|carlos|counterparty/);
    assert.match(body, /plausible bank/);
    assert.match(body, /\[person\]/);
    // Everything else the model needs is still there.
    assert.match(body, /target_transaction/);
    assert.match(body, /reviewed_examples/);
  });

  it("changes the provider version only for the narrow scope, so stored proposals stay current by default", () => {
    const options = { local: localProvider, apiKey: secret, source: { read: context, isCurrent: () => true } };
    assert.equal(createJevClassificationProvider(options).version, createJevClassificationProvider({ ...options, payloadScope: "full" }).version);
    assert.notEqual(createJevClassificationProvider(options).version, createJevClassificationProvider({ ...options, payloadScope: "narrow" }).version);
  });

  it("sends the narrowed body through the provider and never calls the fetcher with a name", async () => {
    const bodies: string[] = [];
    const provider = createJevClassificationProvider({ local: localProvider, apiKey: secret, payloadScope: "narrow", source: { read: context, isCurrent: () => true },
      fetcher: async (_url, init) => { bodies.push(String(init?.body)); return new Response("{}", { status: 500 }); } });
    await provider.classify(input("Transferencia enviada pelo Pix Zorbina Quuxwell Plimth"), new AbortController().signal);
    assert.equal(bodies.length, 1);
    assert.doesNotMatch(bodies[0].toLowerCase(), /zorbina|quuxwell|plimth|zorbian|counterparty/);
    assert.match(bodies[0], new RegExp(JEV_MODEL));
  });

  it("reads the scope from settings and rejects an unknown value without leaking it", () => {
    const base = { mode: "jev", jevSource: { read: context, isCurrent: () => true } };
    assert.throws(() => loadClassificationProvider({ ...base, jevConfigFile: "/nonexistent", jevPayloadScope: "narrow" }), /Jev configuration is invalid/);
    assert.throws(() => loadClassificationProvider({ ...base, jevConfigFile: "/nonexistent", jevPayloadScope: "bogus" }), /SALDO_JEV_PAYLOAD_SCOPE/);
  });
});
