import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { Command } from "commander";
import ExcelJS from "exceljs";
import { createCategory } from "@saldo/core/categories";
import { openEngineDatabase } from "@saldo/engine/database";
import { createPlanLine } from "@saldo/engine/plan";
import { createSaldoProgram } from "../src/cli/program.js";
import { callEveryTool, connectMcp } from "./mcp-client.js";

// Redacted mode (D9): the owner's names, other parties' names and
// identifier-like values planted in descriptions, notes, counterparty fields,
// rules, plan items and batches must appear in NO output of ANY command run
// with --redact. Every command the full `saldo` program registers must be
// listed below as run or exempt, so a command added later fails this suite
// until someone decides how it is covered. All names and numbers are invented.

const PLANTED = [
  // owner (identity record and an owner alias)
  "quillon", "zebedee", "vantorp", "quillonia",
  // other parties (PIX payer/receiver, an enrichment workbook, free text)
  "zorbina", "quuxwell", "plimth", "oswaldine", "sorrel", "brindlewood", "fennimore", "joana", "carvalhosa",
  // identifiers: CPF, CNPJ, e-mail and phone and random PIX keys, long digit runs
  "123.456.789-01", "456.789", "12345678901", "12.345.678/0001-90", "345.678",
  "name@host", "host.com", "99999-8888", "999998888", "7d9f3c2a", "987654321098", "5432109",
];
const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
const leaks = (text: string) => PLANTED.filter((token) => fold(text).includes(token));

/** Leaf commands (as "a b c") the full program registers. */
function leafCommands(command: Command, prefix: string[] = []): string[] {
  return command.commands.length ? command.commands.flatMap((child) => leafCommands(child, [...prefix, child.name()])) : [prefix.join(" ")];
}

const EXEMPT: Record<string, string> = {
  sync: "needs the network (Pluggy); prints only counts, Item IDs and the database path",
  serve: "long-running HTTP server for the owner's dashboard; --redact covers CLI and MCP output, not the HTTP API",
};

async function workbook(file: string) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Extrato Consolidado");
  sheet.getRow(9).values = ["Data da Transação", "Valor (R$)", "Descrição", "Banco", "Cartão", "Pago pela Magie?"];
  sheet.getRow(11).values = ["2026-07-22T19:14:27.000Z", "-150,00", "Pix enviado para Brindlewood Fennimore", "Conta Invented", "", "✓"];
  sheet.getRow(12).values = ["2026-07-30T10:00:00.000Z", "-77,00", "Pix enviado para Zorbina Quuxwell Plimth", "Conta Invented", "", "✓"];
  fs.writeFileSync(file, Buffer.from(await book.xlsx.writeBuffer()));
}

describe("canary: redacted mode masks planted personal data in every command", () => {
  let tempDir: string, databasePath: string, workbookPath: string;
  const covered = new Set<string>();

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-canary-redacted-"));
    databasePath = path.join(tempDir, "finance.db");
    workbookPath = path.join(tempDir, "statement.xlsx");
    await workbook(workbookPath);
    const db = openEngineDatabase(databasePath);
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item-1', '{}', '2026-08-20')").run();
    db.prepare("INSERT INTO identities (id, item_id, full_name, raw_json, synced_at) VALUES ('identity-1', 'item-1', 'Quillon Zebedee Vantorp', '{}', '2026-08-20')").run();
    db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES
      ('bank', 'item-1', 'BANK', 'CHECKING_ACCOUNT', 'Everyday Checking', 1000, 'BRL', '{}', '2026-08-20'),
      ('card', 'item-1', 'CREDIT', 'CREDIT_CARD', 'Invented Visa', -60, 'BRL', '{"creditData":{"creditLimit":5000}}', '2026-08-20')`).run();
    db.prepare("INSERT INTO bills (id, account_id, due_date, close_date, state, total_amount, currency_code, raw_json, synced_at) VALUES ('bill-1', 'card', '2026-09-10', '2026-09-03', 'OPEN', 60, 'BRL', '{}', '2026-08-20')").run();
    const insert = db.prepare(`INSERT INTO transactions (id, account_id, bill_id, transaction_date, description, amount, currency_code, category_name,
      transaction_type, operation_type, status, payment_data_json, raw_json, synced_at) VALUES (?, ?, ?, ?, ?, ?, 'BRL', ?, ?, ?, 'POSTED', ?, '{}', '2026-08-20')`);
    const party = (payer: string, receiver: string) => JSON.stringify({ payer: { name: payer }, receiver: { name: receiver } });
    insert.run("t-pix-out", "bank", null, "2026-08-03T12:00:00.000Z", "PIX ENVIADO ZORBINA QUUXWELL PLIMTH", -150, "Transfer - PIX", "DEBIT", "PIX", party("Quillon Zebedee Vantorp", "Zorbina Quuxwell Plimth"));
    insert.run("t-pix-in", "bank", null, "2026-08-04T12:00:00.000Z", "Pix recebido Oswaldine Sorrel 123.456.789-01", 200, "Transfer - PIX", "CREDIT", "PIX", party("Oswaldine Sorrel", "Quillon Zebedee Vantorp"));
    insert.run("t-card", "card", "bill-1", "2026-08-05T12:00:00.000Z", "Invented Bistro 12.345.678/0001-90", 60, "Restaurants", "DEBIT", null, "{}");
    insert.run("t-ted", "bank", null, "2026-08-06T12:00:00.000Z", "TED maria joana carvalhosa", -80, "Transfer", "DEBIT", "TED", "{}");
    insert.run("t-email", "bank", null, "2026-08-07T12:00:00.000Z", "Pix chave name@host.com", -10, "Transfer - PIX", "DEBIT", "PIX", "{}");
    insert.run("t-phone", "bank", null, "2026-08-08T12:00:00.000Z", "Pix chave +55 (11) 99999-8888", -11, "Transfer - PIX", "DEBIT", "PIX", "{}");
    insert.run("t-evp", "bank", null, "2026-08-09T12:00:00.000Z", "Pix chave 7d9f3c2a-1b4e-4c6d-8e2f-0a1b2c3d4e5f", -12, "Transfer - PIX", "DEBIT", "PIX", "{}");
    insert.run("t-boleto", "bank", null, "2026-08-10T12:00:00.000Z", "Boleto ref 987654321098 and REF12345678901", -13, "Bills", "DEBIT", "BOLETO", "{}");
    insert.run("t-self", "bank", null, "2026-08-11T12:00:00.000Z", "Pix enviado Quillonia Vantorp", -14, "Transfer - PIX", "DEBIT", "PIX", "{}");
    insert.run("t-magie", "bank", null, "2026-07-22T22:14:27.000Z", "Pix enviado", -150, "Transfer - PIX", "DEBIT", "PIX", "{}");
    for (const name of ["Uncategorized", "Transfer - PIX", "Transfer", "Restaurants", "Bills"]) createCategory(db, name, "imported");
    // An investment and a loan, so the portfolio tool has rows to return.
    db.prepare(`INSERT INTO investments (id, item_id, type, subtype, name, issuer, balance, amount, amount_original, currency_code, raw_json, synced_at)
      VALUES ('inv-1', 'item-1', 'FIXED_INCOME', 'CDB', 'Invented Treasury Fund', 'Invented Bank', 250, 250, 200, 'BRL', '{}', '2026-08-20')`).run();
    db.prepare(`INSERT INTO loans (id, item_id, type, product_name, balance_due, amount, currency_code, raw_json, synced_at)
      VALUES ('loan-1', 'item-1', 'PERSONAL', 'Invented Car Loan', 430, 600, 'BRL', '{}', '2026-08-20')`).run();
    // A re-attachment candidate: a removed transaction's archived correction, offered for the re-issued row.
    const removed = { id: "t-gone", account_id: "bank", transaction_date: "2026-08-06T09:00:00.000Z", description: "TED maria joana carvalhosa", amount: -80, transaction_type: "DEBIT", status: "PENDING" };
    db.prepare("INSERT INTO detached_overlays (transaction_id, kind, payload_json, detached_at) VALUES ('t-gone', 'transaction_overrides', ?, '2026-08-07')")
      .run(JSON.stringify({ transaction_id: "t-gone", classification: "expense", category_name: "Bills", exclude_from_spending: 0, note: "Paid to Zorbina Quuxwell Plimth, CPF 123.456.789-01", updated_at: "2026-08-06" }));
    db.prepare("INSERT INTO removed_transactions (transaction_id, account_id, transaction_date, description, amount, transaction_type, status, removed_at) VALUES ('t-gone', 'bank', ?, ?, -80, 'DEBIT', 'PENDING', '2026-08-07')")
      .run(removed.transaction_date, removed.description);
    db.prepare("INSERT INTO reattachment_candidates (removed_transaction_id, new_transaction_id, account_id, removed_json, detected_at) VALUES ('t-gone', 't-ted', 'bank', ?, '2026-08-07')").run(JSON.stringify(removed));
    // The MCP plan tools read only a month that already has a plan, so one is seeded here rather than left to a CLI case.
    createPlanLine(db, "2026-08", { name: "Invented storage unit", direction: "expense", amount: 300, matchRules: [{ description: "Invented Bistro" }] });
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES (datetime('now','-1 minute'), datetime('now'), 'completed', '[\"item-1\"]')").run();
    db.close();
  });

  after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const run = (args: string[], options: { input?: string; redact?: boolean; ok?: boolean } = {}) => {
    const result = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "--json", ...(options.redact === false ? [] : ["--redact"]), ...args], {
      cwd: path.resolve("."), encoding: "utf8", input: options.input ?? "",
      env: { ...process.env, SALDO_HOME: path.join(tempDir, "home"), FINANCE_DB_PATH: "", SALDO_REDACT: "" },
    });
    const output = result.stdout + result.stderr;
    if (options.ok !== false) assert.equal(result.status, 0, `saldo ${args.slice(0, 3).join(" ")} exited ${result.status}: ${leaks(output).length ? "[output withheld: it leaks]" : result.stderr}`);
    else assert.ok(result.stdout || /"error":\{"code":"[A-Z_]+"/.test(result.stderr), `saldo ${args.slice(0, 3).join(" ")} crashed without a structured error`);
    return output;
  };
  /** Run a command in redacted mode, record its leaf as covered, and check for leaks. */
  const redacted = (leaf: string, args: string[], options: { input?: string; ok?: boolean } = {}) => {
    covered.add(leaf);
    const output = run(args, options);
    assert.deepEqual(leaks(output), [], `saldo --redact ${leaf} leaked planted data`);
    return output;
  };
  const json = (output: string) => JSON.parse(output);
  const range = ["--from", "2026-07-01", "--to", "2026-08-31"];

  it("the detector finds the planted data without --redact (the suite can fail)", () => {
    const plain = run(["transaction", "list", ...range], { redact: false });
    for (const token of ["zorbina", "quuxwell", "123.456.789-01", "12.345.678/0001-90", "name@host", "99999-8888", "7d9f3c2a", "987654321098", "joana", "quillonia"]) {
      assert.ok(fold(plain).includes(token), `fixture does not plant ${token}`);
    }
    assert.ok(leaks(run(["owner-alias", "add", "Quillonia Vantorp"], { redact: false })).includes("quillonia"));
  });

  it("SALDO_REDACT=1 turns the mode on without the flag", () => {
    const result = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "--json", "transaction", "show", "t-pix-out"], {
      cwd: path.resolve("."), encoding: "utf8", env: { ...process.env, SALDO_HOME: path.join(tempDir, "home"), SALDO_REDACT: "1" } });
    assert.equal(result.status, 0);
    assert.deepEqual(leaks(result.stdout), []);
    assert.match(result.stdout, /\[COUNTERPARTY\]/);
  });

  it("corrections, rules and owner aliases", () => {
    redacted("owner-alias add", ["owner-alias", "add", "Quillonia Vantorp"]);
    redacted("owner-alias list", ["owner-alias", "list"]);
    redacted("category create", ["category", "create", "Invented Projects"]);
    redacted("category list", ["category", "list"]);
    redacted("category summary", ["category", "summary", ...range]);
    const rule = json(redacted("rule add", ["rule", "add", "--description", "PIX ENVIADO ZORBINA QUUXWELL PLIMTH", "--category", "Invented Projects"]));
    redacted("rule list", ["rule", "list"]);
    redacted("transaction edit", ["transaction", "edit", "t-ted", "--note", "Paid Zorbina for Quillon, CPF 123.456.789-01", "--yes"]);
    redacted("transaction list", ["transaction", "list", ...range, "--include-forecast"]);
    redacted("transaction list", ["transaction", "list", ...range, "--search", "Zorbina"]);
    for (const id of ["t-pix-out", "t-pix-in", "t-card", "t-ted", "t-email", "t-phone", "t-evp", "t-boleto", "t-self", "t-magie"]) redacted("transaction show", ["transaction", "show", id]);
    redacted("transaction show", ["transaction", "show", "missing-Zorbina-12345678901"], { ok: false });
    redacted("transaction reset", ["transaction", "reset", "t-ted", "--yes"]);
    redacted("rule delete", ["rule", "delete", String(rule.id), "--yes"]);
  });

  it("enrichment", () => {
    redacted("enrichment magie preview", ["enrichment", "magie", "preview", workbookPath]);
    const imported = json(redacted("enrichment magie import", ["enrichment", "magie", "import", workbookPath, "--yes"]));
    redacted("enrichment imports", ["enrichment", "imports"]);
    const rows = json(redacted("enrichment rows", ["enrichment", "rows"])) as Array<{ id: string; status: string }>;
    assert.ok(rows.length >= 1);
    redacted("transaction show", ["transaction", "show", "t-magie"]);
    const open = rows.find((row) => row.status !== "matched") ?? rows[0];
    redacted("enrichment resolve", ["enrichment", "resolve", open.id, "--transaction", "t-pix-out", "--yes"], { ok: false });
    redacted("enrichment dismiss", ["enrichment", "dismiss", open.id, "--yes"], { ok: false });
    redacted("enrichment remove", ["enrichment", "remove", imported.id, "--yes"]);
  });

  it("batches", () => {
    const manifest = JSON.stringify({ title: "Recategorize Zorbina Quuxwell", summary: "for Quillon 12345678901", createCategories: ["Invented Projects"],
      changes: [{ transactionId: "t-pix-out", category: "Invented Projects", note: "Zorbina Quuxwell Plimth, CPF 123.456.789-01" }] });
    const created = json(redacted("batch create", ["batch", "create"], { input: manifest }));
    redacted("batch list", ["batch", "list"]);
    redacted("batch show", ["batch", "show", created.id]);
    redacted("batch apply", ["batch", "apply", created.id, "--yes"]);
    redacted("transaction show", ["transaction", "show", "t-pix-out"]);
    redacted("batch undo", ["batch", "undo", created.id, "--yes"]);
    const second = json(redacted("batch create", ["batch", "create"], { input: manifest }));
    redacted("batch discard", ["batch", "discard", second.id, "--yes"]);
  });

  it("reads, safe SQL and diagnostics", () => {
    for (const [leaf, args] of [
      ["overview", ["overview", ...range]], ["merchant list", ["merchant", "list", ...range]], ["portfolio", ["portfolio"]],
      ["card list", ["card", "list"]], ["card spending", ["card", "spending", ...range]], ["card show", ["card", "show", "card", ...range]],
      ["pix summary", ["pix", "summary", ...range]], ["spending audit", ["spending", "audit", ...range, "--include-forecast"]],
      ["status", ["status"]], ["doctor", ["doctor", "--local"]], ["migrate", ["migrate"]],
      ["query schema", ["query", "schema"]], ["query provenance", ["query", "provenance"]],
    ] as Array<[string, string[]]>) redacted(leaf, args, { ok: leaf === "doctor" ? false : undefined });
    for (const sql of ["SELECT * FROM transactions", "SELECT substr(description, 1, 40) AS a, substr(counterparty, 2) AS b, lower(note) AS c FROM transactions",
      "SELECT * FROM accounts", "SELECT * FROM categories", "SELECT group_concat(description, '|') FROM transactions"]) {
      redacted("query run", ["query", "run"], { input: sql });
    }
    // Text mode (console.table) passes through the same boundary.
    covered.add("transaction list");
    const table = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "--redact", "transaction", "list", ...range], {
      cwd: path.resolve("."), encoding: "utf8", env: { ...process.env, SALDO_HOME: path.join(tempDir, "home") } });
    assert.equal(table.status, 0);
    assert.deepEqual(leaks(table.stdout + table.stderr), []);
  });

  it("planning and classification", () => {
    const month = ["--month", "2026-08"];
    const line = json(redacted("plan item add", ["plan", "item", "add", "--name", "Rent to Oswaldine Sorrel", "--direction", "expense", "--amount", "500", ...month, "--match-description", "Zorbina"]));
    const project = json(redacted("plan item add", ["plan", "item", "add", "--name", "Project for Zorbina Quuxwell", "--direction", "expense", "--amount", "900", "--scope", "project", ...month]));
    for (const name of ["show", "summary", "income", "expenses", "unplanned", "conflicts", "projects", "reserves", "ignored", "chart", "revisions"]) {
      redacted(`plan ${name}`, ["plan", name, ...month]);
    }
    redacted("plan item list", ["plan", "item", "list", ...month]);
    redacted("plan item show", ["plan", "item", "show", line.id]);
    redacted("plan item edit", ["plan", "item", "edit", line.id, "--name", "Rent for Quillon and Zorbina", "--yes"]);
    redacted("plan set-month", ["plan", "set-month", "t-pix-in", "--month", "2026-08", "--note", "Oswaldine 987654321098", "--yes"]);
    redacted("plan assign", ["plan", "assign", "t-pix-out", "--line", line.id, "--yes"]);
    redacted("plan unassign", ["plan", "unassign", "t-pix-out", "--yes"]);
    redacted("plan assign-project", ["plan", "assign-project", "t-card", "--line", project.id, "--yes"]);
    redacted("plan unassign-project", ["plan", "unassign-project", "t-card", "--yes"]);
    redacted("plan ignore", ["plan", "ignore", "t-ted", "--yes"]);
    redacted("plan restore", ["plan", "restore", "t-ted", "--yes"]);
    redacted("plan show", ["plan", "show", ...month]);
    redacted("plan item delete", ["plan", "item", "delete", line.id, "--yes"]);
    redacted("classifier export-reviewed", ["classifier", "export-reviewed", "--out", path.join(tempDir, "export")], { ok: false });
  });

  it("re-attachment commands", () => {
    const plain = run(["reattach", "list"], { redact: false });
    assert.ok(leaks(plain).includes("carvalhosa"), "the planted candidate should be listed unredacted");
    const [candidate] = json(redacted("reattach list", ["reattach", "list"]));
    const drafted = json(redacted("reattach draft", ["reattach", "draft", String(candidate.id)]));
    redacted("batch show", ["batch", "show", drafted.id]);
    redacted("batch discard", ["batch", "discard", drafted.id, "--yes"], { ok: false });
    redacted("reattach dismiss", ["reattach", "dismiss", String(candidate.id), "--yes"], { ok: false });
  });

  it("cleanup commands", () => {
    redacted("category delete", ["category", "delete", "Invented Projects", "--yes"], { ok: false });
    redacted("owner-alias add", ["owner-alias", "add", "Quillonia Vantorp"]);
    redacted("owner-alias delete", ["owner-alias", "delete", "Quillonia Vantorp", "--yes"]);
  });

  it("MCP (redacted by default): no tool returns planted data", async () => {
    covered.add("mcp");
    const client = await connectMcp(path.resolve("dist/src/cli/index.js"), databasePath, path.join(tempDir, "home"));
    try {
      const fixture = { transactionId: "t-pix-out", cardId: "card", month: "2026-08", from: "2026-07-01", to: "2026-08-31",
        change: { note: "Zorbina Quuxwell Plimth, CPF 123.456.789-01" },
        expected: { transactions: 10, balances: { bank: 1000, card: -60 }, spending: 500, uncategorized: 6, netWorth: 760,
          portfolio: { cash: 1000, investments: 250, loanDebt: 430 }, transaction: { date: "2026-08-03", amount: 150 },
          card: { creditLimit: 5000, spending: 60, statements: 1 }, pix: { sent: 347, count: 7 }, plan: { plannedExpenses: 300, actualExpenses: 350 } } };
      for (const { name, text } of await callEveryTool(client, fixture)) assert.deepEqual(leaks(text), [], `MCP ${name} leaked planted data`);
      const sql = await client.callTool({ name: "query_run", arguments: { sql: "SELECT group_concat(description || counterparty || coalesce(note, ''), '|') AS all_text FROM transactions" } });
      assert.ok(!sql.isError, "MCP query_run failed");
      const [row] = JSON.parse((sql.content as Array<{ text: string }>)[0].text).rows as Array<{ all_text: string | null }>;
      assert.ok(row?.all_text, "MCP query_run returned no text to check");
      assert.deepEqual(leaks(JSON.stringify(sql.content)), []);
    } finally { await client.close(); }
  });

  it("MCP with --unredacted (the owner's start-up choice) returns the real text", async () => {
    const client = await connectMcp(path.resolve("dist/src/cli/index.js"), databasePath, path.join(tempDir, "home"), "--unredacted");
    try {
      const shown = await client.callTool({ name: "transaction_show", arguments: { id: "t-pix-out" } });
      const text = JSON.stringify(shown.content);
      assert.ok(leaks(text).includes("zorbina"), "redaction should be off");
    } finally { await client.close(); }
  });

  it("every registered command was run in redacted mode or is exempt with a reason", () => {
    const leaves = leafCommands(createSaldoProgram().program);
    const missing = leaves.filter((leaf) => !covered.has(leaf) && !EXEMPT[leaf]);
    assert.deepEqual(missing, [], "new commands need a redacted-mode canary case or an exemption");
  });
});
