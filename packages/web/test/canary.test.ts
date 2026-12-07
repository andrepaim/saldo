import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/app.js";
import { createCategory, deleteCategory } from "@saldo/core/categories";
import { createChangeBatch } from "@saldo/core/changes";
import { addLocalRule } from "@saldo/core/local-rules";
import { openEngineDatabase } from "@saldo/engine/database";
import type { ClassificationProvider } from "@saldo/engine/classification-provider";
import { createPlanLine, deletePlanLine } from "@saldo/engine/plan";
import { classificationFeatures } from "@saldo/engine/classification";
import { CARD_INSTALLMENT_COLUMNS } from "@saldo/core/reattachment";
import { getSafeQuerySchema, runSafeQuery } from "@saldo/core/query";
import { SaldoError } from "@saldo/core/errors";
import { createToolBridge } from "@saldo/assistant/tools";
import { coreCapabilities } from "@saldo/core/mcp/registry";
import { openForReadTool, openForWriteTool } from "@saldo/core/mcp/server";
import { engineMigrations } from "@saldo/engine/database";
import { engineCapabilities } from "@saldo/engine/mcp";
import { callEveryTool, connectMcp, type ToolFixture, toolChecks } from "./mcp-client.js";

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

const ROUTE_HEADER = "x-canary-route";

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
  let seededBatchId: string;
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
    addLocalRule(db, { description: "Mercado Teste", classification: "expense" });
    seededBatchId = createChangeBatch(db, { title: "Seeded recategorize", source: "cli", changes: [{ transactionId: "txn-card", category: "Groceries" }] }).id;
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES (datetime('now','-1 minute'), datetime('now'), 'completed', '[\"item-1\"]')").run();
    db.close();

    appDb = openEngineDatabase(databasePath);
    app = await createApp({ db: appDb, frontend: false, classificationProvider: stubProvider });
    // Tag each response with the method and route pattern Fastify matched, so the
    // cases can record which routes a successful, canary-free request reached.
    app.addHook("onSend", async (request, reply, payload) => { reply.header(ROUTE_HEADER, `${request.method} ${request.routeOptions.url ?? "unmatched"}`); return payload; });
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
      // The snapshot builds and the query then fails as SQLite's "no such table"; a failure to build the snapshot or start the worker is a different error.
      await assert.rejects(runSafeQuery({ databasePath, sql: `SELECT * FROM ${table}` }), (error: unknown) => {
        assert.ok(error instanceof SaldoError, table);
        assert.equal(error.code, "VALIDATION_ERROR", table);
        assert.equal(error.message, "Query could not be executed in the safe snapshot.", table);
        assert.deepEqual(error.details, { sqliteCode: "SQLITE_ERROR" }, table);
        assert.deepEqual(findCanaries(String(error.message)), []);
        return true;
      });
    }
    // The sanitized loans view exists but must not expose the contract number.
    const loans = await runSafeQuery({ databasePath, sql: "SELECT * FROM loans" });
    assert.ok(!loans.columns.includes("contract_number"));
  });

  /** Routes ("METHOD /pattern") that answered a request with 200 and no canary,
   * recorded only after both checks pass. The guard at the end compares them
   * with the app's routes, so a case that names a route without sending it
   * leaves that route uncovered. */
  const reached = new Set<string>();
  const covered = (response: { headers: Record<string, unknown> }) => { reached.add(String(response.headers[ROUTE_HEADER])); };
  /** The HTTP cases the guard needs; it judges coverage only when all of them ran. */
  const declared = new Set<string>(), ran = new Set<string>();
  const covering = (title: string, test: () => Promise<void>) => {
    declared.add(title);
    it(title, async () => { ran.add(title); await test(); });
  };

  // Each route must answer 200 with seeded, non-sensitive values, so the leak
  // check below reads a real payload and not an error or an empty set.
  type Body = ReturnType<typeof JSON.parse>;
  const txnIds = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort().join();
  const sum = (rows: Array<Record<string, number>>, key: string) => rows.reduce((total, row) => total + row[key], 0);
  const getRoutes: Array<[string, (body: Body) => boolean]> = [
    // Health carries no ledger data: the database file name is all it reports.
    ["/api/health", (body) => body.ok === true && body.database === "finance.db"],
    ["/api/meta", (body) => body.itemCount === 1 && body.lastSyncedAt === "2026-08-20"],
    [`/api/activity?from=${range.from}&to=${range.to}`, (body) => body.total === 3 && txnIds(body.rows) === "txn-card,txn-income,txn-pix"],
    [`/api/activity?from=${range.from}&to=${range.to}&includeForecast=true&limit=500`, (body) => body.total === 3 && txnIds(body.rows) === "txn-card,txn-income,txn-pix"],
    ["/api/transactions/txn-pix", (body) => body.id === "txn-pix" && body.amount === 100 && body.rail === "PIX"],
    ["/api/transactions/txn-card", (body) => body.id === "txn-card" && body.amount === 60 && body.purchaseDate === "2026-08-04T12:00:00Z"],
    ["/api/transactions/txn-income", (body) => body.id === "txn-income" && body.amount === 1000],
    ["/api/categories", (body) => body.length === 5 && body.some((row: { name: string }) => row.name === "Groceries") && sum(body, "transactionCount") === 3 && sum(body, "spending") === 160],
    // No classification job runs before this, so the review has no proposals; its scope still counts the seeded month.
    // The classification mutation case below reads it again with proposals.
    [`/api/classification/review?from=${range.from}&to=${range.to}&month=2026-08`, (body) => body.scope.totalTransactions === 3 && body.categories.length === 5],
    ["/api/change-batches", (body) => body.some((row: { id: string }) => row.id === seededBatchId)],
    ["/api/plan?month=2026-08", (body) => body.month === "2026-08" && body.summary.plannedExpenses === 500 && body.summary.actualIncome === 1000],
    ["/api/flexible-spending?month=2026-08", (body) => body.month === "2026-08" && body.summary.transactionCount === 1 && body.summary.actual === 100 && body.groups.length > 0],
    [`/api/flows?direction=spending&from=${range.from}&to=${range.to}`, (body) => body.total.amount === 160 && body.uncategorized.count === 1 && body.sources.length === 2],
    [`/api/flows/transactions?direction=spending&from=${range.from}&to=${range.to}`, (body) => body.total === 2 && txnIds(body.rows) === "txn-card,txn-pix"],
    ["/api/cards", (body) => body.cards.length === 1 && body.cards[0].id === "card" && body.cards[0].creditLimit === 5000],
    [`/api/cards/spending?from=${range.from}&to=${range.to}`, (body) => body.totals.spending === 60 && body.cards[0]?.id === "card"],
    [`/api/cards/card?from=${range.from}&to=${range.to}`, (body) => body.card.id === "card" && body.totals.spending === 60 && body.statements.length === 1],
  ];
  for (const [url, carriesSeed] of getRoutes) {
    covering(`HTTP GET ${url.replace(/\?.*/, "")}`, async () => {
      const response = await app.inject({ method: "GET", url });
      assert.equal(response.statusCode, 200, `${url} returned ${response.statusCode}: ${response.body.replace(/CANARY_\w+/g, "[canary]")}`);
      assert.ok(carriesSeed(response.json()), `${url} did not return the seeded data`);
      assert.deepEqual(findCanaries(response.body), []);
      covered(response);
    });
  }

  covering("HTTP GET change-batches/:id", async () => {
    const response = await app.inject({ method: "GET", url: `/api/change-batches/${seededBatchId}` });
    assert.equal(response.statusCode, 200);
    const batch = response.json();
    assert.equal(batch.id, seededBatchId);
    assert.equal(batch.items.length, 1);
    assert.deepEqual(findCanaries(response.body), []);
    covered(response);
  });

  const toolFixture: ToolFixture = { transactionId: "txn-card", cardId: "card", month: "2026-08", ...range, change: { category: "Groceries" },
    expected: { transactions: 3, balances: { bank: 1000, card: -60 }, spending: 160, uncategorized: 1, netWorth: 540,
      portfolio: { cash: 1000, investments: 500, loanDebt: 900 }, transaction: { date: "2026-08-05", amount: 60 },
      card: { creditLimit: 5000, spending: 60, statements: 1 }, pix: { sent: 100, count: 1 }, rules: { count: 1, matched: 1 }, plan: { plannedExpenses: 500, actualExpenses: 160 } } };
  for (const mode of [[], ["--unredacted"]]) {
    it(`MCP${mode.length ? " (owner-disabled redaction)" : ""}: every tool`, async () => {
      const client = await connectMcp(path.resolve("dist/src/cli/index.js"), databasePath, path.join(tempDir, "home"), ...mode);
      try {
        const results = await callEveryTool(client, toolFixture);
        assert.ok(results.length >= 20);
        for (const { name, text } of results) {
          assert.deepEqual(findCanaries(text), [], `MCP ${name}`);
          assert.ok(!text.includes(tempDir), `MCP ${name} returned a file-system path`);
          assert.doesNotMatch(text, /raw_json|\n\s+at /, `MCP ${name}`);
        }
      } finally { await client.close(); }
    });
  }

  // Chat sends tool results to the model unredacted, so only the sanitizing keeps these fields out of them.
  it("Chat: every tool the model is offered, the drafting tool included", async () => {
    const capabilities = [...coreCapabilities, ...engineCapabilities.filter((capability) => !coreCapabilities.includes(capability))];
    const context = (open: typeof openForReadTool) => () => ({ databasePath, redact: true, readOnly: null, db: () => open(databasePath, [engineMigrations]) });
    const db = openEngineDatabase(databasePath);
    let second: string;
    try { second = createChangeBatch(db, { title: "Chat canary batch", source: "cli", changes: [{ transactionId: "txn-card", category: "Groceries" }] }).id; } finally { db.close(); }
    const bridge = createToolBridge(capabilities, context(openForReadTool), { proposals: context(openForWriteTool), maxResultChars: Number.POSITIVE_INFINITY });
    const checks = toolChecks(toolFixture, { draft: () => seededBatchId, second: () => second });
    const sent: Array<[string, string]> = [["tools", JSON.stringify(bridge.tools)]];
    for (const { name } of bridge.tools) {
      const args = name === "propose_corrections"
        ? { title: "Chat canary proposal", changes: ["txn-pix", "txn-card", "txn-income"].map((transactionId) => ({ transactionId, category: "Groceries" })),
          rules: [{ description: "Monthly income", classification: "income" }] }
        : typeof checks[name]?.[0] === "function" ? (checks[name][0] as () => Record<string, unknown>)() : checks[name]?.[0];
      assert.ok(args, `${name} has no canary arguments`);
      const result = await bridge.run({ callId: `call-${name}`, name, namespace: "saldo", arguments: JSON.stringify(args) });
      assert.equal(result.ok, true, `Chat ${name} failed`);
      if (name !== "propose_corrections") assert.ok(checks[name][1](JSON.parse(result.output)), `Chat ${name} returned an unexpected shape`);
      sent.push([name, result.output]);
    }
    assert.ok(sent.some(([name]) => name === "propose_corrections"), "the drafting tool was not offered");
    for (const [name, text] of sent) {
      assert.deepEqual(findCanaries(text), [], `Chat ${name}`);
      assert.ok(!text.includes(tempDir), `Chat ${name} returned a file-system path`);
      assert.doesNotMatch(text, /raw_json|payment_data_json|\n\s+at /, `Chat ${name}`);
    }
  });

  it("HTTP: not-found responses do not echo the request or canaries", async () => {
    // The probe is not a registered canary (the seed check expects each of those in the database), so it is matched directly.
    const probe = "CANARY_PROBE";
    for (const [url, error] of [[`/api/transactions/${probe}`, "Transaction not found"], [`/api/cards/${probe}`, "Card not found"], [`/api/change-batches/${probe}`, "Change batch not found"]]) {
      const response = await app.inject({ method: "GET", url });
      assert.equal(response.statusCode, 404, url);
      assert.equal(response.json().error, error, url);
      assert.ok(!response.body.includes(probe), `${url} echoed the request`);
      assert.deepEqual(findCanaries(response.body), []);
    }
  });

  // Mutations run after every read above, and each case undoes what it changed,
  // so the reads see the seeded ledger whether they run alone or after these.
  /** A state-changing request that must succeed; its response must hold no canary. */
  const send = async (method: "POST" | "PATCH" | "DELETE", url: string, payload?: Record<string, unknown>) => {
    const response = await app.inject({ method, url, headers: { "x-saldo-request": "1" }, ...(payload ? { payload } : {}) });
    assert.equal(response.statusCode, 200, `${method} ${url} returned ${response.statusCode}: ${response.body.replace(/CANARY_\w+/g, "[canary]")}`);
    assert.deepEqual(findCanaries(response.body), [], `${method} ${url}`);
    covered(response);
    return response.json();
  };
  /** A read that shows a mutation's effect, checked for canaries as well. */
  const read = async (url: string) => {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 200, url);
    assert.deepEqual(findCanaries(response.body), [], url);
    covered(response);
    return response.json();
  };
  const category = async (id: string) => (await read(`/api/transactions/${id}`)).category as string;
  const month = "2026-08";
  const plan = () => read(`/api/plan?month=${month}`);

  covering("HTTP mutations: transaction correction and reset", async () => {
    const before = await category("txn-pix");
    const patched = await send("PATCH", "/api/transactions/txn-pix", { category: "Groceries", note: "Invented note" });
    assert.equal(patched.ok, true);
    const batch = await read(`/api/change-batches/${patched.batchId}`);
    assert.ok(batch.status === "applied" && batch.items.length === 1 && batch.items[0].transactionId === "txn-pix");
    assert.equal(await category("txn-pix"), "Groceries");
    const reset = await send("DELETE", "/api/transactions/txn-pix/override");
    assert.ok(reset.ok === true && typeof reset.batchId === "string" && reset.batchId !== patched.batchId);
    assert.equal(await category("txn-pix"), before);
  });

  covering("HTTP mutations: change-batch lifecycle", async () => {
    const before = await category("txn-pix");
    const manifest = { title: "Invented recategorize", changes: [{ transactionId: "txn-pix", category: "Groceries" }] };
    const draft = await send("POST", "/api/change-batches", manifest);
    assert.ok(draft.status === "draft" && draft.items.length === 1 && draft.items[0].transactionId === "txn-pix" && draft.items[0].after.category === "Groceries");
    assert.equal(draft.items[0].preview.id, "txn-pix");
    const applied = await send("POST", `/api/change-batches/${draft.id}/apply`);
    assert.ok(applied.id === draft.id && applied.status === "applied" && applied.items[0].transactionId === "txn-pix");
    assert.equal(await category("txn-pix"), "Groceries");
    const undone = await send("POST", `/api/change-batches/${draft.id}/undo`);
    assert.ok(undone.id === draft.id && undone.status === "undone" && undone.items[0].transactionId === "txn-pix");
    assert.equal(await category("txn-pix"), before);
    const second = await send("POST", "/api/change-batches", manifest);
    const discarded = await send("POST", `/api/change-batches/${second.id}/discard`);
    assert.ok(discarded.id === second.id && discarded.status === "discarded" && discarded.items[0].transactionId === "txn-pix");
  });

  // The response only echoes the new name, but it is a success case like any other.
  covering("HTTP mutations: category create", async () => {
    const created = await send("POST", "/api/categories", { name: "Invented Hobbies" });
    assert.ok(created.name === "Invented Hobbies" && created.source === "user");
    assert.ok((await read("/api/categories")).some((row: { name: string }) => row.name === "Invented Hobbies"));
    deleteCategory(appDb, "Invented Hobbies", [engineMigrations]);
  });

  covering("HTTP mutations: classification job, review and undo", async () => {
    const before = await category("txn-pix");
    assert.equal((await send("POST", "/api/classification/jobs", { ...range })).queued, 3);
    // The app's worker turns the queued jobs into proposals in the background.
    const reviewUrl = `/api/classification/review?from=${range.from}&to=${range.to}`;
    let review = await read(reviewUrl);
    for (let attempt = 0; attempt < 200 && review.proposals.length < 3; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      review = await read(reviewUrl);
    }
    assert.equal(review.proposals.length, 3);
    const proposal = review.proposals.find((item: { transactionId: string }) => item.transactionId === "txn-pix");
    assert.equal(proposal.features.amount, 100);
    const reviewed = await send("POST", `/api/classification/proposals/${proposal.id}/review`, { requestKey: "canary-review", action: "correct",
      decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null } });
    assert.ok(reviewed.proposalId === proposal.id && reviewed.status === "applied" && reviewed.description === "Pix enviado" && typeof reviewed.batchId === "string");
    assert.equal(await category("txn-pix"), "Groceries");
    const undone = await send("POST", `/api/classification/reviews/${reviewed.id}/undo`);
    assert.ok(undone.id === reviewed.id && undone.status === "undone" && undone.description === "Pix enviado");
    assert.equal(await category("txn-pix"), before);
  });

  covering("HTTP mutations: plan items", async () => {
    const planned = (await plan()).summary.plannedExpenses;
    const created = await send("POST", "/api/plan/lines", { month, name: "Invented gym", direction: "expense", amount: 80, recurring: false });
    assert.ok(typeof created.id === "string" && created.seriesId === null);
    const line = (await plan()).lines.find((row: { id: string }) => row.id === created.id);
    assert.ok(line?.currentAmount === 80);
    assert.deepEqual(await send("PATCH", `/api/plan/lines/${created.id}`, { amount: 90, propagation: "month" }), { ok: true });
    assert.equal((await plan()).summary.plannedExpenses, planned + 90);
    assert.deepEqual(await send("DELETE", `/api/plan/lines/${created.id}?propagation=month`), { ok: true });
    assert.equal((await plan()).summary.plannedExpenses, planned);
  });

  covering("HTTP mutations: plan assignments and ignores", async () => {
    const rent = (await plan()).lines.find((row: { name: string }) => row.name === "Invented rent");
    const actual = () => plan().then((body) => body.lines.find((row: { id: string }) => row.id === rent.id).actual as number);
    assert.equal(await actual(), 60);
    assert.deepEqual(await send("POST", "/api/plan/assignments", { month, transactionId: "txn-pix", lineId: rent.id }), { ok: true });
    assert.equal(await actual(), 160);
    assert.deepEqual(await send("DELETE", "/api/plan/assignments/txn-pix"), { ok: true });
    assert.equal(await actual(), 60);

    const project = createPlanLine(appDb, month, { name: "Invented trip", direction: "expense", scope: "project", amount: 300, recurring: false });
    const projectActual = () => plan().then((body) => body.projects.find((row: { id: string }) => row.id === project.id).actual as number);
    assert.deepEqual(await send("POST", "/api/plan/project-assignments", { month, transactionId: "txn-pix", lineId: project.id }), { ok: true });
    assert.equal(await projectActual(), 100);
    assert.deepEqual(await send("DELETE", "/api/plan/project-assignments/txn-pix"), { ok: true });
    assert.equal(await projectActual(), 0);
    deletePlanLine(appDb, project.id, "month");

    const ignored = () => plan().then((body) => body.reconciliation.ignoredAmount as number);
    assert.deepEqual(await send("POST", "/api/plan/ignored", { month, transactionId: "txn-pix" }), { ok: true });
    assert.equal(await ignored(), 100);
    assert.deepEqual(await send("DELETE", "/api/plan/ignored/txn-pix"), { ok: true });
    assert.equal(await ignored(), 0);
  });

  it("HTTP: every route the app registers answered a canary-checked request", (t) => {
    // Run alone or with a name pattern, the cases that would reach some routes
    // did not run, so missing routes would prove nothing.
    if ([...declared].some((title) => !ran.has(title))) { t.skip(`${declared.size - ran.size} of ${declared.size} HTTP cases did not run`); return; }
    // Fastify prints its routes as a tree whose children continue their parent's path.
    const registered: string[] = [], parents: string[] = [];
    for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
      const match = /^([│ ]*)[├└]── (\S+)(?: \(([^)]+)\))?$/.exec(line);
      if (!match) continue;
      const depth = match[1].length / 4, route = (depth ? parents[depth - 1] : "") + match[2];
      parents[depth] = route;
      // Fastify adds a HEAD route for every GET; it runs the GET handler and sends no body.
      for (const method of match[3]?.split(", ") ?? []) if (method !== "HEAD") registered.push(`${method} ${route}`);
    }
    assert.ok(registered.includes("GET /api/health") && registered.includes("POST /api/classification/reviews/:id/undo"), "the route tree could not be read");
    assert.deepEqual(registered.filter((route) => !reached.has(route)).sort(), [], "every route needs a case whose request succeeds and passes the canary check");
    assert.deepEqual([...reached].filter((route) => !registered.includes(route)).sort(), [], "a canary case reached a route the app does not register");
  });
});

// A provider field meant for a name or a date can hold an object or an array. json_extract returns that as JSON text,
// which a read would then pass on as a string, provider fields and all. No read may return what such a value holds.
describe("canary: an object or array in a provider name field reaches no read", () => {
  const PLANTED = ["NESTED_RECEIVER_7f3a", "NESTED_PAYER_7f3a", "NESTED_BRAND_7f3a", "NESTED_LEVEL_7f3a", "NESTED_DUE_7f3a",
    "NESTED_EXTRA_7f3a", "NESTED_PURCHASE_7f3a", "NESTED_INSTALLMENTS_7f3a", "NESTED_CARDNUMBER_7f3a",
    // Short, so even a read that keeps only the first ten characters of the JSON text, as the plan's dates do, would show
    // them: ["QZ9x"] is eight.
    "QZ9x", "QZ8y"];
  const found = (text: string) => PLANTED.filter((value) => text.includes(value));
  const range = { from: "2026-08-01", to: "2026-08-31" };
  let tempDir: string, databasePath: string, batchId: string;
  let app: FastifyInstance;
  let appDb: ReturnType<typeof openEngineDatabase>;
  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-canary-nested-"));
    databasePath = path.join(tempDir, "finance.db");
    const db = openEngineDatabase(databasePath);
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-20')").run();
    const account = db.prepare("INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES (?, 'item', ?, ?, ?, 0, 'BRL', ?, '2026-08-20')");
    account.run("bank", "BANK", "CHECKING_ACCOUNT", "Checking", "{}");
    account.run("card", "CREDIT", "CREDIT_CARD", "Invented Visa", JSON.stringify({ creditData: { creditLimit: 5000, availableCreditLimit: 4000,
      brand: { code: PLANTED[2] }, level: [PLANTED[3]], balanceDueDate: { date: PLANTED[4] }, additionalCards: [{ number: { value: PLANTED[5] } }] } }));
    const add = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, operation_type, status, payment_data_json, raw_json, synced_at)
      VALUES (?, ?, ?, ?, ?, 'BRL', ?, ?, ?, 'POSTED', ?, ?, '2026-08-20')`);
    add.run("nested-out", "bank", "2026-08-03", "Pix enviado", -100, "Uncategorized", "DEBIT", "PIX",
      JSON.stringify({ receiver: { name: { value: "Invented Shop", taxId: PLANTED[0] } }, payer: { name: "Invented Person" } }),
      JSON.stringify({ creditCardMetadata: { purchase_date: [PLANTED[9]] } }));
    add.run("nested-in", "bank", "2026-08-07", "Pix recebido", 310, "Income", "CREDIT", "PIX", JSON.stringify({ payer: { name: ["Invented Payer", PLANTED[1]] } }), "{}");
    add.run("nested-card", "card", "2026-08-05", "Invented Store 01/03", 60, "Shopping", "DEBIT", null, "{}",
      JSON.stringify({ creditCardMetadata: { purchaseDate: { value: PLANTED[6] }, totalInstallments: { value: PLANTED[7] }, cardNumber: { value: PLANTED[8] } } }));
    add.run("nested-card-short", "card", "2026-08-06", "Invented Store", 20, "Shopping", "DEBIT", null, "{}", JSON.stringify({ creditCardMetadata: { purchaseDate: [PLANTED[10]] } }));
    // Something for the plan and batch reads to show, so each of them answers.
    createPlanLine(db, "2026-08", { name: "Invented rent", direction: "expense", amount: 500, matchRules: [{ description: "Pix enviado" }] });
    createCategory(db, "Groceries");
    batchId = createChangeBatch(db, { title: "Invented recategorize", source: "cli", changes: [{ transactionId: "nested-out", category: "Groceries" }] }).id;
    db.close();
    appDb = openEngineDatabase(databasePath);
    app = await createApp({ db: appDb, frontend: false, classificationProvider: stubProvider });
  });
  after(async () => {
    await app.close();
    appDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("the ledger holds every planted value (the suite can fail)", () => {
    const raw = openEngineDatabase(databasePath);
    try {
      const stored = JSON.stringify([...raw.prepare("SELECT payment_data_json, raw_json FROM transactions").all(), ...raw.prepare("SELECT raw_json FROM accounts").all()]);
      assert.deepEqual(found(stored), PLANTED);
    } finally { raw.close(); }
  });

  it("HTTP reads", async () => {
    const query = `from=${range.from}&to=${range.to}`;
    for (const url of [`/api/activity?${query}`, "/api/transactions/nested-out", "/api/transactions/nested-in", "/api/transactions/nested-card",
      `/api/flows?direction=spending&${query}`, `/api/flows?direction=income&${query}`, `/api/flows/transactions?direction=spending&${query}`,
      `/api/flows/transactions?direction=income&${query}`, "/api/cards", `/api/cards/spending?${query}`, `/api/cards/card?${query}`,
      "/api/plan?month=2026-08", "/api/flexible-spending?month=2026-08"]) {
      const response = await app.inject({ method: "GET", url });
      assert.equal(response.statusCode, 200, url);
      assert.deepEqual(found(response.body), [], url);
    }
  });

  it("classification features and reattachment details", () => {
    for (const id of ["nested-out", "nested-in", "nested-card"]) assert.deepEqual(found(JSON.stringify(classificationFeatures(appDb, id))), [], id);
    assert.deepEqual(found(JSON.stringify(appDb.prepare(`SELECT ${CARD_INSTALLMENT_COLUMNS} FROM transactions`).all())), []);
  });

  it("safe SQL: every snapshot table", async () => {
    for (const { name } of getSafeQuerySchema().tables) {
      assert.deepEqual(found(JSON.stringify(await runSafeQuery({ databasePath, sql: `SELECT * FROM ${name}` }))), [], name);
    }
  });

  it("Chat: every read tool", async () => {
    const capabilities = [...coreCapabilities, ...engineCapabilities.filter((capability) => !coreCapabilities.includes(capability))];
    const bridge = createToolBridge(capabilities, () => ({ databasePath, redact: false, readOnly: null, db: () => openForReadTool(databasePath, [engineMigrations]) }),
      { maxResultChars: Number.POSITIVE_INFINITY });
    let plan: unknown;
    const special: Record<string, Record<string, unknown>> = {
      transaction_show: { id: "nested-out" }, card_show: { id: "card", ...range }, query_run: { sql: "SELECT * FROM transactions" },
      batch_show: { id: batchId }, plan_summary: { month: "2026-08" }, plan_show: { month: "2026-08" },
    };
    assert.ok(bridge.tools.some((tool) => tool.name === "plan_show"), "plan_show is offered");
    // Every tool must answer: one that refuses the call reads nothing, so its silence would prove nothing.
    for (const { name, parameters } of bridge.tools) {
      const takesRange = Object.hasOwn((parameters as { properties?: object }).properties ?? {}, "from");
      const args = special[name] ?? (takesRange ? range : {});
      const result = await bridge.run({ callId: `call-${name}`, name, namespace: "saldo", arguments: JSON.stringify(args) });
      assert.equal(result.ok, true, `${name} answered with an error`);
      assert.deepEqual(found(result.output), [], name);
      if (name === "plan_show") plan = JSON.parse(result.output);
    }
    // The plan still holds each transaction whose purchase date was a structure, by its posting date, with no purchase date.
    const rows: Array<{ id: string; purchaseDate?: unknown }> = [];
    const collect = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (value && typeof value === "object") {
        if (typeof (value as { id?: unknown }).id === "string" && "purchaseDate" in value) rows.push(value as { id: string; purchaseDate?: unknown });
        Object.values(value).forEach(collect);
      }
    };
    collect(plan);
    for (const id of ["nested-out", "nested-card", "nested-card-short"]) {
      const seen = rows.filter((row) => row.id === id);
      assert.ok(seen.length > 0, `plan_show lists ${id}`);
      assert.ok(seen.every((row) => row.purchaseDate === null), `${id} has no purchase date in plan_show`);
    }
  });
});
