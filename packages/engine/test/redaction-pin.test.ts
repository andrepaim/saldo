import assert from "node:assert/strict";
import { hash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { openEngineDatabase } from "../src/database.js";
import { buildJevRequest, JevRedactor, serializeJevRequest } from "../src/classification-jev.js";
import { maskPersonNames } from "../src/classification-jev-minimize.js";
import { classificationFeatures } from "../src/classification.js";
import { createValidatedLocalEvidenceProvider } from "../src/classification-orchestration.js";
import { knowledgeScope, type ClassificationFeatures, type ClassificationInput } from "../src/classification-provider.js";
import { merchantGroupKey, type ValidatedExample } from "../src/classification-model.js";
import type { JevSourceContext } from "../src/classification-jev-context.js";

// Pins the exact bytes every existing redaction path produces, so moving the
// policy into core's single redactor cannot change the Jev wire payload
// (provider version hashes and stored proposals depend on it), the
// classification features (input fingerprints) or the evidence summaries.
// All names and numbers are invented.

const secret = "invented-api-key-never-real";
const ownerNames = ["Álvaro Invented Surname", "Quillon Zebedee de Vantorp"];
const corpus = [
  "PIX ENVIADO ÁLVARO SURNAME 123.456.789-01",
  "Transferência enviada pelo Pix - Zorbina Quuxwell Plimth - Plausible Bank",
  "Pagamento 12.345.678/0001-90 Invented Supplies Ltda",
  "12345678901 e 12345678000190 sem formatação",
  "Card 4111 1111 1111 1111 final 1234 VISA 9876",
  "+55 (11) 99999-8888 e (21) 3333-4444 e 11987654321",
  "mail someone@example.test or https://example.test/path?x=1",
  "ref 00112233-4455-6677-8899-aabbccddeeff and 0123456789abcdef01234567",
  `key sk_live_abcdefghijklmnop and ${secret}`,
  "Agência 1234 conta 98765-4 cartao 1234.5678",
  "é12345678901 boundary and 2026-10-12 12:30 and 123.45",
  "control\u0001chars\u0007here\ttab",
  "ﬁnal ligature ΣΑΣ Greek Quillon",
  "maria joana da silva pagou joão",
  "Invented Market Ltda",
  "1/12 installment 07/11",
  "a".repeat(30) + " " + "9".repeat(20) + " " + "word ".repeat(120),
  "",
];
// Checksums of the serialized fixtures, including the redacted provider payloads.
const sha = (value: unknown) => hash("sha256", typeof value === "string" ? value : JSON.stringify(value));

const features = (id: string, description: string): ClassificationFeatures => ({ id, description, amount: 25, currency: "BRL", date: "2026-08-12",
  accountId: "invented-account", accountType: "CREDIT", transactionType: "DEBIT", rail: "PIX", category: "Shopping", classification: "expense",
  excludeFromSpending: false, projectId: null, hasOverride: false, status: "POSTED", isForecast: false, purchaseDate: null,
  totalInstallments: null, installmentNumber: null, planningMonth: "2026-08" });

function jevContext(): JevSourceContext {
  return { ownerNames, target: { importedDescription: corpus[0], originalBankCategory: "Shopping", counterparty: "Zorbina Quuxwell", enrichedCounterparty: "Quillon Vantorp",
      accountProduct: "Invented Visa", temporal: { weekday: "monday" } },
    examples: corpus.slice(1, 10).map((description, index) => {
      const f = features(`example-${index}`, `${description} merchant ${String.fromCharCode(65 + index)}`);
      const example: ValidatedExample = { id: f.id, merchantGroup: merchantGroupKey(f), occurredAt: f.date, features: f,
        decision: { classification: "expense", category: index % 2 ? "Groceries" : "Restaurants", excludeFromSpending: false, projectId: null, note: null },
        provenance: { kind: "human_review", reviewId: `review-${index}`, reviewedAt: "2026-08-13", approvedFields: ["classification", "category"] } };
      return { example, source: { originalBankCategory: "Shopping", counterparty: corpus[(index + 3) % corpus.length], importedDescription: description },
        receipt: { reviewId: `review-${index}`, transactionId: f.id, afterFingerprint: "a".repeat(64), reviewFingerprint: "b".repeat(64) } };
    }) };
}

describe("existing redaction outputs stay byte-identical", () => {
  it("JevRedactor text and clean", () => {
    const redactor = new JevRedactor(ownerNames, secret);
    pin("jevText", sha(corpus.map((text) => redactor.text(text))));
    pin("jevClean", sha(redactor.clean({ [corpus[0]]: corpus, nested: [{ value: corpus[5] }], amount: 12.5, flag: true, none: null })));
  });

  it("Jev request payload, full and narrow scopes", () => {
    const input: ClassificationInput = { features: features("target", corpus[1]), categories: ["Shopping", "Groceries", "Restaurants", "Uncategorized", "Álvaro's Projects"], knowledge: [] };
    for (const scope of [undefined, "narrow"] as const) {
      const body = serializeJevRequest(buildJevRequest(input, jevContext(), secret, scope).payload);
      assert.ok(!body.includes(secret), "Jev payload must exclude the API key");
      pin(scope === "narrow" ? "jevNarrow" : "jevFull", sha(body));
    }
  });

  it("person-name masking", () => {
    pin("personNames", sha(corpus.map(maskPersonNames)));
  });

  it("classification feature descriptions", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-redaction-pin-"));
    const db = openEngineDatabase(path.join(directory, "ledger.db"));
    try {
      db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-01-01')").run();
      db.prepare("INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES ('invented-account','item','BANK','Fixture','{}','2026-01-01')").run();
      const insert = db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
        VALUES (?,'invented-account','2026-01-10',?,-25,'BRL','Shopping','DEBIT','POSTED','{}','2026-01-11')`);
      corpus.forEach((text, index) => insert.run(`t${index}`, text));
      pin("features", sha(corpus.map((_, index) => classificationFeatures(db, `t${index}`).description)));
    } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it("validated local evidence summaries", async () => {
    const provider = createValidatedLocalEvidenceProvider();
    const summaries: string[] = [];
    for (const note of corpus.filter((text) => text && !/key/i.test(text))) {
      const target = features("target", "Invented market");
      const facts = await provider.retrieve({ features: target, knowledge: [{ id: "prior", scope: knowledgeScope(target),
        decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null, note } }] }, new AbortController().signal);
      summaries.push(...facts.map((fact) => fact.summary));
    }
    assert.equal(summaries.length, corpus.filter((text) => text && !/key/i.test(text)).length);
    pin("evidence", sha(summaries));
  });
});

const PINS = {
  jevText: "fdc7de871244eaf08873f2f410a342b88981b4adba579bd024ad177724781d2c",
  jevClean: "53ba5d238381a2e10e46e0121815cb6df97555c9c91c39bbce963b4545cc0e1a",
  jevFull: "05d05644fceb8e7c1a00c066827c696c5a3512b59b31d4e729c7ed1204061c8e",
  jevNarrow: "ab1ad8ddc45ae8f8d346465b82f1d3ab74d180515cd9a1bba667e39bdb70fb1d",
  personNames: "89377ede0843d2abf9592ab09f6885c8b79ec82a59ad6379f54949949b4a90bc",
  features: "416b992a8a2c0c8577963f9145375f3382f637ab73deebc5583cb048066eaf5f",
  evidence: "53c60891f1f70005722bb36fb5287a40cdec9075818bbda6423cc2fbcfc1c4df",
};

function pin(name: keyof typeof PINS, actual: string) {
  assert.equal(actual, PINS[name], `${name} output changed`);
}
