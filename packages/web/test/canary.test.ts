import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/app.js";
import { createCategory } from "@saldo/core/categories";
import { openEngineDatabase } from "@saldo/engine/database";
import type { ClassificationProvider } from "@saldo/engine/classification-provider";
import { createPlanLine } from "@saldo/engine/plan";
import { getSafeQuerySchema, runSafeQuery } from "@saldo/core/query";
import { callEveryTool, connectMcp } from "./mcp-client.js";

// Every sensitive field of a Pluggy import holds a unique canary. No read
// surface (CLI JSON, safe SQL snapshot, HTTP GET) may ever return one. All data
// here is synthetic. Names are covered by a separate task, so full_name is not
// a canary.
const canaries = new Map<string, string>();
const canary = (field: string) => {
  const value = `CANARY_${field.replace(/[^A-Za-z0-9]/g, "").toUpperCase()}_7f3a`;
  assert.ok(!canaries.has(value), `duplicate canary ${value}`);
  canaries.set(value, field);
  return value;
};
const BIRTH_DATE_CANARY = "1931-07-09";
canaries.set(BIRTH_DATE_CANARY, "identities.birth_date");

/** Names of the canary fields found in a serialized response. */
function findCanaries(text: string) {
  return [...canaries].filter(([value]) => text.includes(value)).map(([, field]) => field);
}

const stubProvider: ClassificationProvider = {
  id: "canary-stub", version: "0",
  async classify() {
    return { classification: null, category: null, excludeFromSpending: null, projectId: null, reason: "stub", evidence: [], warnings: [],
      confidence: { kind: "abstain", score: null }, knowledgeIds: [], requiresCorrection: true };
  },
};

describe("canary: no sensitive field reaches any read surface", () => {
  let tempDir: string;
  let databasePath: string;
  let app: FastifyInstance;
  let appDb: ReturnType<typeof openEngineDatabase>;
  const range = { from: "2026-08-01", to: "2026-08-31" };
  const doc = (field: string) => ({ type: "CPF", value: canary(field) });

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-canary-test-"));
    databasePath = path.join(tempDir, "finance.db");
    const db = openEngineDatabase(databasePath);

    db.prepare(`INSERT INTO items (id, connector_id, connector_name, client_user_id, status, execution_status, raw_json, synced_at)
      VALUES ('item-1', ?, 'Test Bank', ?, 'UPDATED', 'SUCCESS', ?, '2026-08-20')`).run(
      canary("items.connector_id"), canary("items.client_user_id"),
      JSON.stringify({ clientUserId: canary("items.raw.clientUserId"), parameter: { user: canary("items.raw.loginUser") },
        connector: { institutionUrl: canary("items.raw.institutionUrl") }, webhookUrl: canary("items.raw.webhookUrl") }));
    db.prepare(`INSERT INTO consents (id, item_id, products_json, permissions_json, raw_json, synced_at)
      VALUES ('consent-1', 'item-1', ?, ?, ?, '2026-08-20')`).run(
      JSON.stringify([canary("consents.products_json")]), JSON.stringify([canary("consents.permissions_json")]),
      JSON.stringify({ consentId: canary("consents.raw.consentId"), cpf: canary("consents.raw.cpf") }));
    db.prepare(`INSERT INTO identities (id, item_id, full_name, social_name, tax_number, document, document_type, birth_date, company_name, job_title, raw_json, synced_at)
      VALUES ('identity-1', 'item-1', 'Invented Person', ?, ?, ?, 'CPF', ?, ?, ?, ?, '2026-08-20')`).run(
      canary("identities.social_name"), canary("identities.tax_number"), canary("identities.document"), BIRTH_DATE_CANARY,
      canary("identities.company_name"), canary("identities.job_title"),
      JSON.stringify({ documents: [{ type: "CPF", value: canary("identities.raw.documents") }], emails: [{ value: canary("identities.raw.email") }],
        phoneNumbers: [{ value: canary("identities.raw.phone") }], addresses: [{ fullAddress: canary("identities.raw.address") }],
        motherName: canary("identities.raw.motherName") }));

    const account = db.prepare(`INSERT INTO accounts
      (id, item_id, type, subtype, name, marketing_name, number, tax_number, balance, currency_code, raw_json, synced_at)
      VALUES (?, 'item-1', ?, ?, ?, ?, ?, ?, ?, 'BRL', ?, '2026-08-20')`);
    account.run("bank", "BANK", "CHECKING_ACCOUNT", "Checking", "Everyday Checking", canary("accounts.bank.number"), canary("accounts.bank.tax_number"), 1000,
      JSON.stringify({ number: canary("accounts.bank.raw.number"), owner: canary("accounts.bank.raw.owner"),
        bankData: { transferNumber: canary("accounts.bank.raw.transferNumber"), closingBalance: 1000 } }));
    account.run("card", "CREDIT", "CREDIT_CARD", "Visa", "Invented Visa", canary("accounts.card.number"), canary("accounts.card.tax_number"), -60,
      JSON.stringify({ number: canary("accounts.card.raw.number"), owner: canary("accounts.card.raw.owner"),
        creditData: { creditLimit: 5000, brand: "VISA", level: "GOLD", availableCreditLimit: 4000, cardNumber: canary("accounts.card.raw.cardNumber") } }));

    db.prepare(`INSERT INTO bills (id, account_id, due_date, close_date, state, total_amount, minimum_payment, currency_code, raw_json, synced_at)
      VALUES ('bill-1', 'card', '2026-09-10', '2026-09-03', 'OPEN', 60, 10, 'BRL', ?, '2026-08-20')`).run(
      JSON.stringify({ barcode: canary("bills.raw.barcode"), paymentLine: canary("bills.raw.paymentLine") }));

    const transaction = db.prepare(`INSERT INTO transactions
      (id, account_id, bill_id, transaction_date, description, description_raw, amount, currency_code, category_name,
       transaction_type, operation_type, status, payment_data_json, raw_json, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'BRL', ?, ?, ?, 'POSTED', ?, ?, '2026-08-20')`);
    const party = (name: string, field: string) => ({ name, documentNumber: doc(field), accountNumber: canary(`${field}.account`) });
    transaction.run("txn-pix", "bank", null, "2026-08-03", "Pix enviado", "Pix enviado Mercado Teste", -100, "Transfer - PIX", "DEBIT", "PIX",
      JSON.stringify({ payer: party("Invented Person", "payment_data.payer"), receiver: party("Mercado Teste", "payment_data.receiver"),
        referenceNumber: canary("payment_data.referenceNumber"), paymentMethod: "PIX" }),
      JSON.stringify({ merchant: { cnpj: canary("transactions.pix.raw.merchantCnpj") }, accountNumber: canary("transactions.pix.raw.accountNumber"),
        paymentData: { payer: { documentNumber: doc("transactions.pix.raw.payer.documentNumber") },
          receiver: { documentNumber: doc("transactions.pix.raw.receiver.documentNumber") } } }));
    transaction.run("txn-card", "card", "bill-1", "2026-08-05", "Mercado Teste", "MERCADO TESTE 1/1", 60, "Shopping", "DEBIT", null, "{}",
      JSON.stringify({ creditCardMetadata: { cardNumber: canary("transactions.card.raw.cardNumber"), purchaseDate: "2026-08-04T12:00:00Z" },
        merchant: { cnpj: canary("transactions.card.raw.merchantCnpj") } }));
    transaction.run("txn-income", "bank", null, "2026-08-04", "Monthly income", "Monthly income", 1000, "Income", "CREDIT", null, "{}",
      JSON.stringify({ payer: { documentNumber: canary("transactions.income.raw.payerDocument") } }));

    db.prepare(`INSERT INTO investments (id, item_id, type, subtype, name, issuer, balance, amount, amount_original, currency_code, raw_json, synced_at)
      VALUES ('inv-1', 'item-1', 'FIXED_INCOME', 'CDB', 'Invented CDB', 'Test Bank', 500, 500, 450, 'BRL', ?, '2026-08-20')`).run(
      JSON.stringify({ number: canary("investments.raw.number"), owner: canary("investments.raw.owner"), code: canary("investments.raw.code") }));
    db.prepare(`INSERT INTO investment_transactions (id, investment_id, transaction_date, transaction_type, amount, raw_json, synced_at)
      VALUES ('invtxn-1', 'inv-1', '2026-08-02', 'BUY', 50, ?, '2026-08-20')`).run(
      JSON.stringify({ brokerageNumber: canary("investment_transactions.raw.brokerageNumber") }));
    db.prepare(`INSERT INTO loans (id, item_id, type, product_name, contract_number, balance_due, amount, currency_code, raw_json, synced_at)
      VALUES ('loan-1', 'item-1', 'PERSONAL', 'Invented Loan', ?, 900, 1000, 'BRL', ?, '2026-08-20')`).run(
      canary("loans.contract_number"),
      JSON.stringify({ contractNumber: canary("loans.raw.contractNumber"), ipocCode: canary("loans.raw.ipocCode") }));

    for (const [name, source] of [["Uncategorized", "imported"], ["Transfer - PIX", "imported"], ["Shopping", "imported"], ["Income", "imported"], ["Groceries", "user"]] as const) {
      createCategory(db, name, source);
    }
    createPlanLine(db, "2026-08", { name: "Invented rent", direction: "expense", amount: 500, matchRules: [{ description: "Mercado" }] });
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES (datetime('now','-1 minute'), datetime('now'), 'completed', '[\"item-1\"]')").run();
    db.close();

    appDb = openEngineDatabase(databasePath);
    app = await createApp({ db: appDb, frontend: false, classificationProvider: stubProvider });
  });

  after(async () => {
    await app.close();
    appDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const cli = (args: string[], input?: string) => {
    const result = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "--json", ...args], {
      cwd: path.resolve("."), encoding: "utf8", input,
      env: { ...process.env, SALDO_HOME: path.join(tempDir, "home"), FINANCE_DB_PATH: "" },
    });
    assert.equal(result.status, 0, `saldo ${args.join(" ")} exited ${result.status}: ${result.stderr.replace(/CANARY_\w+/g, "[canary]")}`);
    return result.stdout + result.stderr;
  };
  const dateArgs = ["--from", range.from, "--to", range.to];

  it("seeds a unique canary in every sensitive field", () => {
    assert.ok(canaries.size >= 50, `only ${canaries.size} canaries`);
    const dump = new Set<string>();
    const raw = openEngineDatabase(databasePath);
    for (const { name } of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>) {
      for (const row of raw.prepare(`SELECT * FROM "${name}"`).all()) JSON.stringify(row).match(/CANARY_\w+?_7f3a/g)?.forEach((value) => dump.add(value));
    }
    raw.close();
    for (const [value, field] of canaries) if (value !== BIRTH_DATE_CANARY) assert.ok(dump.has(value), `${field} was not stored`);
  });

  it("detector flags a canary column that is selected directly (the suite can fail)", () => {
    const raw = openEngineDatabase(databasePath);
    const rows = raw.prepare("SELECT tax_number, document FROM identities").all();
    const rawPayload = raw.prepare("SELECT raw_json FROM accounts WHERE id = 'bank'").all();
    raw.close();
    assert.deepEqual(findCanaries(JSON.stringify(rows)).sort(), ["identities.document", "identities.tax_number"]);
    assert.ok(findCanaries(JSON.stringify(rawPayload)).includes("accounts.bank.raw.number"));
    assert.deepEqual(findCanaries(JSON.stringify({ id: "txn-pix", amount: -100 })), []);
  });

  const cliCommands: Array<[string, string[]]> = [
    ["status", ["status"]],
    ["overview", ["overview", ...dateArgs]],
    ["transaction list", ["transaction", "list", ...dateArgs]],
    ["transaction list --include-forecast", ["transaction", "list", ...dateArgs, "--include-forecast"]],
    ["transaction show (pix)", ["transaction", "show", "txn-pix"]],
    ["transaction show (card)", ["transaction", "show", "txn-card"]],
    ["transaction show (income)", ["transaction", "show", "txn-income"]],
    ["category list", ["category", "list"]],
    ["category summary", ["category", "summary", ...dateArgs]],
    ["merchant list", ["merchant", "list", ...dateArgs]],
    ["portfolio", ["portfolio"]],
    ["card list", ["card", "list"]],
    ["card spending", ["card", "spending", ...dateArgs]],
    ["card show", ["card", "show", "card", ...dateArgs]],
    ["pix summary", ["pix", "summary", ...dateArgs]],
    ["spending audit", ["spending", "audit", ...dateArgs]],
    ["plan show", ["plan", "show", "--month", "2026-08"]],
    ["plan item list", ["plan", "item", "list", "--month", "2026-08"]],
    ["doctor --local", ["doctor", "--local"]],
    ["query schema", ["query", "schema"]],
    ["query run (transactions)", ["query", "run"]],
    ["batch list", ["batch", "list"]],
  ];
  for (const [label, args] of cliCommands) {
    it(`CLI: ${label}`, () => {
      const output = args[0] === "query" && args[1] === "run" ? cli(args, "SELECT * FROM transactions") : cli(args);
      assert.deepEqual(findCanaries(output), []);
    });
  }

  it("CLI: batch create and batch show", () => {
    const created = cli(["batch", "create"], JSON.stringify({ title: "Recategorize", changes: [{ transactionId: "txn-card", category: "Groceries" }] }));
    assert.deepEqual(findCanaries(created), []);
    const id = JSON.parse(created).id as string;
    assert.deepEqual(findCanaries(cli(["batch", "show", id])), []);
    assert.deepEqual(findCanaries(cli(["batch", "list"])), []);
  });

  it("safe SQL: SELECT * from every snapshot table", async () => {
    const tables = getSafeQuerySchema().tables.map((table) => table.name);
    assert.ok(tables.length >= 7);
    for (const table of tables) {
      const result = await runSafeQuery({ databasePath, sql: `SELECT * FROM ${table}` });
      assert.deepEqual(findCanaries(JSON.stringify(result)), [], `snapshot table ${table}`);
    }
  });

  it("safe SQL: raw tables are not reachable", async () => {
    for (const table of ["items", "identities", "consents", "investment_transactions", "sync_runs"]) {
      await assert.rejects(runSafeQuery({ databasePath, sql: `SELECT * FROM ${table}` }), (error: unknown) => {
        assert.deepEqual(findCanaries(String((error as Error).message)), []);
        return true;
      });
    }
    // The sanitized loans view exists but must not expose the contract number.
    const loans = await runSafeQuery({ databasePath, sql: "SELECT * FROM loans" });
    assert.ok(!loans.columns.includes("contract_number"));
  });

  const getRoutes = [
    "/api/health", "/api/meta",
    `/api/activity?from=${range.from}&to=${range.to}`, `/api/activity?from=${range.from}&to=${range.to}&includeForecast=true&limit=500`,
    "/api/transactions/txn-pix", "/api/transactions/txn-card", "/api/transactions/txn-income",
    "/api/categories",
    `/api/classification/review?from=${range.from}&to=${range.to}&month=2026-08`,
    "/api/change-batches", "/api/plan?month=2026-08", `/api/flexible-spending?from=${range.from}&to=${range.to}`,
    "/api/cards", `/api/cards/spending?from=${range.from}&to=${range.to}`,
    `/api/cards/card?from=${range.from}&to=${range.to}`,
  ];
  for (const url of getRoutes) {
    it(`HTTP GET ${url.replace(/\?.*/, "")}`, async () => {
      const response = await app.inject({ method: "GET", url });
      assert.ok(response.statusCode < 500, `${url} returned ${response.statusCode}: ${response.body.replace(/CANARY_\w+/g, "[canary]")}`);
      assert.deepEqual(findCanaries(response.body), []);
    });
  }

  it("HTTP GET change-batches/:id", async () => {
    const created = await app.inject({ method: "GET", url: "/api/change-batches" });
    const batches = created.json() as { rows?: Array<{ id: string }> } | Array<{ id: string }>;
    const list = Array.isArray(batches) ? batches : batches.rows ?? [];
    assert.ok(list.length > 0, "batch fixtures from the CLI test should exist");
    const response = await app.inject({ method: "GET", url: `/api/change-batches/${list[0].id}` });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(findCanaries(response.body), []);
  });

  for (const mode of [[], ["--unredacted"]]) {
    it(`MCP${mode.length ? " (owner-disabled redaction)" : ""}: every tool`, async () => {
      const client = await connectMcp(path.resolve("dist/src/cli/index.js"), databasePath, path.join(tempDir, "home"), ...mode);
      try {
        const results = await callEveryTool(client, { transactionId: "txn-card", cardId: "card", month: "2026-08", ...range, change: { category: "Groceries" } });
        assert.ok(results.length >= 20);
        for (const { name, text } of results) {
          assert.deepEqual(findCanaries(text), [], `MCP ${name}`);
          assert.ok(!text.includes(tempDir), `MCP ${name} returned a file-system path`);
          assert.doesNotMatch(text, /raw_json|\n\s+at /, `MCP ${name}`);
        }
      } finally { await client.close(); }
    });
  }

  it("HTTP: error responses do not echo canaries", async () => {
    for (const url of ["/api/transactions/CANARY_PROBE", "/api/cards/CANARY_PROBE", "/api/change-batches/CANARY_PROBE"]) {
      const response = await app.inject({ method: "GET", url });
      assert.deepEqual(findCanaries(response.body), []);
    }
  });
});
