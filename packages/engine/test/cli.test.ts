import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import ExcelJS from "exceljs";
import { createCategory } from "@saldo/core/categories";
import { openEngineDatabase } from "../src/database.js";

describe("compiled saldo CLI", () => {
  let tempDir: string;
  let databasePath: string;
  let workbookPath: string;
  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-cli-test-"));
    databasePath = path.join(tempDir, "finance.db");
    const db = openEngineDatabase(databasePath);
    db.prepare("INSERT INTO items (id, status, execution_status, raw_json, synced_at) VALUES ('item', 'UPDATED', 'SUCCESS', '{}', '2026-08-01')").run();
    db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', '{}', '2026-08-01')").run();
    db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES ('txn', 'bank', '2026-08-02', 'Market', -30, 'Uncategorized', 'DEBIT', 'POSTED', '{}', '2026-08-01')").run();
    createCategory(db, "Uncategorized", "imported");
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES (datetime('now','-1 minute'), datetime('now'), 'completed', '[\"item\"]')").run();
    db.close();
    workbookPath = path.join(tempDir, "magie.xlsx");
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Extrato Consolidado");
    sheet.getRow(9).values = ["Data da Transação", "Valor (R$)", "Descrição", "Banco", "Cartão", "Pago pela Magie?"];
    sheet.getRow(11).values = ["2026-08-02T00:00:00.000Z", "-30,00", "Pix enviado para Mercado Teste", "Conta Checking", "", "✓"];
    await workbook.xlsx.writeFile(workbookPath);
  });
  after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  it("audit regressions: a historical end date defaults to that month", () => {
    const result = JSON.parse(run(["--redact", "--read-only", "transaction", "list", "--to", "2026-08-31"]));
    assert.deepEqual(result.period, { from: "2026-08-01", to: "2026-08-31" });
    assert.equal(result.total, 1);
  });

  for (const [key, value] of [["--rail", "PIXX"], ["--from", ""], ["--offset", "1e30"]]) {
    it(`audit regressions: reject invalid ${key} without returning rows`, () => {
      const result = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "--json", "--redact",
        "--read-only", "transaction", "list", "--to", "2026-08-31", key, value], { encoding: "utf8" });
      assert.equal(result.status, 2);
      assert.equal(JSON.parse(result.stderr).error.code, "VALIDATION_ERROR");
      assert.equal(result.stdout, "");
    });
  }

  it("validates each filter before opening a missing ledger", () => {
    const absent = path.join(tempDir, "absent.db");
    const reports = [["overview"], ["pix", "summary"], ["card", "spending"], ["card", "show", "example"], ["spending", "audit"]];
    const filters = [["--rail", "card"], ["--classification", "unknown"], ["--search", "", "--search", "market"]];
    for (const args of [
      ...reports.map((report) => [...report, "--from", "2026-10-31", "--to", "2026-10-01"]),
      ...filters.map((filter) => ["transaction", "list", ...filter]),
    ]) {
      const result = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", absent, "--json", "--read-only",
        ...args], { encoding: "utf8" });
      assert.equal(result.status, 2);
      assert.equal(JSON.parse(result.stderr).error.code, "VALIDATION_ERROR");
      assert.equal(result.stdout, "");
    }
    assert.equal(fs.existsSync(absent), false);
  });

  const run = (args: string[], input?: string) => execFileSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "--json", ...args], { cwd: path.resolve("."), encoding: "utf8", input });

  it("supports stable JSON reads", () => {
    assert.equal(JSON.parse(run(["status"])).transactions, 1);
    const activity = JSON.parse(run(["transaction", "list", "--from", "2026-08-01", "--to", "2026-08-31", "--category", "Uncategorized"]));
    assert.equal(activity.rows[0].id, "txn");
    assert.equal(activity.rows[0].accountType, "BANK");
    assert.equal(activity.rows[0].excludeFromSpending, 0);
    const audit = JSON.parse(run(["spending", "audit", "--from", "2026-08-01", "--to", "2026-08-31"]));
    assert.equal(audit.issues.uncategorized.count, 1);
    assert.equal(audit.uniqueTransactionsToReview, 1);
    const cards = JSON.parse(run(["card", "spending", "--from", "2026-08-01", "--to", "2026-08-31"]));
    assert.deepEqual([cards.currency, cards.totals.spending, cards.monthly.length], ["BRL", 0, 1]);
  });

  it("reports user decisions archived by sync in status", () => {
    assert.equal(JSON.parse(run(["status"])).detachedOverlays, 0);
    const db = openEngineDatabase(databasePath);
    db.prepare(`INSERT INTO detached_overlays (transaction_id, kind, payload_json, detached_at, restored_at)
      VALUES ('gone', 'transaction_overrides', '{}', '2026-08-03', NULL), ('back', 'transaction_overrides', '{}', '2026-08-03', '2026-08-04')`).run();
    db.close();
    try {
      assert.equal(JSON.parse(run(["status"])).detachedOverlays, 1);
    } finally {
      const cleanup = openEngineDatabase(databasePath);
      cleanup.prepare("DELETE FROM detached_overlays").run();
      cleanup.close();
    }
  });

  it("runs read-only local diagnostics through the native doctor subcommand", () => {
    const result = JSON.parse(run(["doctor", "--local"]));
    assert.equal(result.mode, "local");
    assert.equal(result.healthy, true);
    assert.equal(result.checks.find((entry: { id: string }) => entry.id === "database.integrity").status, "pass");
    assert.equal(result.checks.find((entry: { id: string }) => entry.id === "overrides.integrity").status, "pass");
  });

  it("creates, applies, and undoes an explicit-ID batch", () => {
    const draft = JSON.parse(run(["batch", "create"], JSON.stringify({
      title: "Categorize market", createCategories: ["Groceries"], changes: [{ transactionId: "txn", category: "Groceries" }],
    })));
    assert.equal(draft.status, "draft");
    assert.equal(JSON.parse(run(["batch", "apply", draft.id, "--yes"])).status, "applied");
    assert.equal(JSON.parse(run(["transaction", "show", "txn"])).category, "Groceries");
    assert.equal(JSON.parse(run(["batch", "undo", draft.id, "--yes"])).status, "undone");
    assert.equal(JSON.parse(run(["transaction", "show", "txn"])).category, "Uncategorized");
  });

  it("returns structured errors and stable exit codes", () => {
    const result = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "--json", "transaction", "show", "missing"], { cwd: path.resolve("."), encoding: "utf8" });
    assert.equal(result.status, 3);
    assert.equal(JSON.parse(result.stderr).error.code, "NOT_FOUND");
  });

  it("runs safe SQL from stdin and publishes its schema", () => {
    const schema = JSON.parse(run(["query", "schema"]));
    assert.equal(schema.version, 1);
    assert.ok(schema.tables.some((table: { name: string }) => table.name === "transactions"));
    const result = JSON.parse(run(["query", "run"], "SELECT id, spending_amount FROM transactions"));
    assert.deepEqual(result.rows, [{ id: "txn", spending_amount: 30 }]);
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.truncated, false);
  });

  it("rejects unsafe SQL through the structured error contract", () => {
    for (const sql of ["DELETE FROM transactions", "PRAGMA database_list", "SELECT 1; SELECT 2"]) {
      const result = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "--json", "query", "run"], {
        cwd: path.resolve("."), encoding: "utf8", input: sql,
      });
      assert.equal(result.status, 2);
      assert.equal(JSON.parse(result.stderr).error.code, "VALIDATION_ERROR");
    }
  });

  const fails = (args: string[]) => {
    const result = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "--json", ...args], { cwd: path.resolve("."), encoding: "utf8" });
    return { status: result.status, ...JSON.parse(result.stderr) as { error: { code: string; message: string } } };
  };

  it("normalizes activity filters without dropping a filter or broadening a mixed list", () => {
    const list = ["--read-only", "transaction", "list", "--to", "2026-08-31"];
    const selected = JSON.parse(run([...list, "--classification", "EXPENSE"]));
    assert.equal(selected.total, 1);
    assert.deepEqual(selected.filters.classification, ["expense"]);
    const pix = JSON.parse(run([...list, "--rail", "pix"]));
    assert.equal(pix.total, 0);
    assert.deepEqual(pix.filters.rail, ["PIX"]);
    for (const args of [
      ["--rail", "PIX", "--rail", "PIXX"], ["--rail", "CARD"], ["--rail", ""],
      ["--classification", "expense", "--classification", "expenses"], ["--search", " "],
      ["--category", ""], ["--account", ""], ["--to", ""], ["--limit", "501"],
      ["--offset", String(Number.MAX_SAFE_INTEGER + 1)], ["--offset", ""],
    ]) {
      const failure = fails([...list, ...args]);
      assert.equal(failure.status, 2, args.join(" "));
      assert.equal(failure.error.code, "VALIDATION_ERROR");
      if (args[0] === "--rail") assert.match(failure.error.message, /PIX, TED, BOLETO, DOC.*--account/);
    }
  });

  it("checks plan months before requesting write access", () => {
    const read = (month: string) => fails(["--read-only", "plan", "summary", "--month", month]);
    for (const month of ["2026-00", "2026-13", "2026-1", ""]) {
      const failure = read(month);
      assert.equal(failure.status, 2);
      assert.equal(failure.error.code, "VALIDATION_ERROR");
    }
    assert.equal(read("2099-12").error.code, "READ_ONLY");
  });

  it("rejects malformed dates instead of reporting an empty period", () => {
    for (const args of [
      ["category", "summary", "--from", "01/08/2026", "--to", "31/08/2026"],
      ["category", "summary", "--from", "2026-13-45", "--to", "2026-12-01"],
      ["overview", "--from", "2026-08-31", "--to", "2026-08-01"],
    ]) {
      const failure = fails(args);
      assert.equal(failure.status, 2, `expected validation exit for ${args.join(" ")}`);
      assert.equal(failure.error.code, "VALIDATION_ERROR");
    }
  });

  it("reports argument-parsing failures through the JSON error contract", () => {
    for (const args of [["bogus-command"], ["transaction", "show"], ["transaction", "list", "--sort", "nope"], ["transaction", "list", "--limit", "abc"], ["transaction", "list", "--offset", "-5"], ["query", "run", "--max-rows", "0"], ["query", "run", "--timeout-ms", "99"], ["plan", "show", "--month", "2026-13"]]) {
      const failure = fails(args);
      assert.equal(failure.status, 2, `expected validation exit for ${args.join(" ")}`);
      assert.equal(failure.error.code, "VALIDATION_ERROR");
    }
  });

  it("removes the SQL-like convenience commands", () => {
    for (const args of [["transaction", "summarize"], ["account", "list"], ["pix", "list"]]) {
      const failure = fails(args);
      assert.equal(failure.status, 2, `expected removed command to fail: ${args.join(" ")}`);
      assert.equal(failure.error.code, "VALIDATION_ERROR");
    }
  });

  it("still prints help and version after taking over commander's exits", () => {
    for (const args of [["--help"], ["--version"], ["batch", "--help"]]) {
      const result = spawnSync(process.execPath, ["dist/src/cli/index.js", ...args], { cwd: path.resolve("."), encoding: "utf8" });
      assert.equal(result.status, 0, `expected success for ${args.join(" ")}`);
      assert.ok(result.stdout.trim().length > 0);
    }
  });

  it("requires confirmation before an immediate single-transaction write", () => {
    const blocked = fails(["transaction", "edit", "txn", "--note", "unapproved"]);
    assert.equal(blocked.status, 2);
    assert.equal(blocked.error.code, "CONFIRMATION_REQUIRED");
    assert.equal(JSON.parse(run(["transaction", "show", "txn"])).note, null);
    assert.equal(JSON.parse(run(["transaction", "edit", "txn", "--note", "approved", "--yes"])).status, "applied");
    assert.equal(JSON.parse(run(["transaction", "show", "txn"])).note, "approved");
    assert.equal(JSON.parse(run(["transaction", "reset", "txn", "--yes"])).status, "applied");
    assert.equal(JSON.parse(run(["transaction", "show", "txn"])).note, null);
  });

  it("deletes an unused user category only with confirmation", () => {
    assert.equal(JSON.parse(run(["category", "create", "Temporary category"])).name, "Temporary category");
    const blocked = fails(["category", "delete", "Temporary category"]);
    assert.equal(blocked.status, 2);
    assert.equal(blocked.error.code, "CONFIRMATION_REQUIRED");
    assert.equal(JSON.parse(run(["category", "delete", "Temporary category", "--yes"])).deleted, true);
  });

  it("reads and performs every monthly plan workflow", () => {
    assert.deepEqual(JSON.parse(run(["plan", "unplanned", "--month", "2026-08"])).map((row: { name: string }) => row.name), ["Other services & review"]);

    const created = JSON.parse(run(["plan", "item", "add", "--month", "2026-08", "--name", "Food budget", "--direction", "expense", "--amount", "300", "--mode", "variable", "--budget-category", "Uncategorized"]));
    const lineId = created.id as string;
    assert.ok(lineId);
    assert.equal(JSON.parse(run(["plan", "item", "show", lineId])).actual, 30);
    assert.ok(JSON.parse(run(["plan", "item", "list", "--month", "2026-08"])).some((line: { id: string }) => line.id === lineId));
    assert.equal(JSON.parse(run(["plan", "show", "--month", "2026-08"])).month, "2026-08");
    assert.equal(JSON.parse(run(["plan", "summary", "--month", "2026-08"])).month, "2026-08");
    assert.equal(JSON.parse(run(["plan", "income", "--month", "2026-08"])).namedItems.length, 0);
    const expenses = JSON.parse(run(["plan", "expenses", "--month", "2026-08"]));
    assert.equal(expenses.flexibleGroups.length, 1);
    assert.equal(expenses.categoryDetails.length, 1);
    assert.equal(JSON.parse(run(["plan", "chart", "--month", "2026-08"])).length, 31);

    const blockedEdit = fails(["plan", "item", "edit", lineId, "--amount", "350"]);
    assert.equal(blockedEdit.error.code, "CONFIRMATION_REQUIRED");
    assert.equal(JSON.parse(run(["plan", "item", "edit", lineId, "--amount", "350", "--apply-to", "future", "--yes"])).ok, true);
    assert.equal(JSON.parse(run(["plan", "item", "show", lineId])).currentAmount, 350);
    assert.equal(JSON.parse(run(["plan", "revisions", "--month", "2026-08"])).length, 1);

    assert.equal(JSON.parse(run(["plan", "assign", "txn", "--line", lineId, "--yes"])).ok, true);
    assert.equal(JSON.parse(run(["plan", "item", "show", lineId])).matchedTransactions[0].planMatch, "manual");
    // An explicit month that is not the transaction's planning month is refused, and the assignment stays.
    const wrongMonth = fails(["plan", "ignore", "txn", "--month", "2026-09", "--yes"]);
    assert.notEqual(wrongMonth.status, 0);
    assert.deepEqual([wrongMonth.error.code, wrongMonth.error.message], ["NOT_FOUND", "Transaction not found in this month."]);
    assert.equal(JSON.parse(run(["plan", "item", "show", lineId])).matchedTransactions[0].planMatch, "manual");
    assert.deepEqual([JSON.parse(run(["plan", "ignored", "--month", "2026-08"])), JSON.parse(run(["plan", "ignored", "--month", "2026-09"]))], [[], []]);
    assert.equal(JSON.parse(run(["plan", "unassign", "txn", "--yes"])).ok, true);
    assert.equal(JSON.parse(run(["plan", "item", "show", lineId])).matchedTransactions[0].planMatch, "rule");
    assert.equal(JSON.parse(run(["plan", "ignore", "txn", "--yes"])).ok, true);
    assert.equal(JSON.parse(run(["plan", "show", "--month", "2026-08"])).ignoredTransactions[0].id, "txn");
    assert.equal(JSON.parse(run(["plan", "ignored", "--month", "2026-08"]))[0].id, "txn");
    assert.equal(JSON.parse(run(["plan", "restore", "txn", "--yes"])).ok, true);
    assert.equal(JSON.parse(run(["plan", "item", "show", lineId])).actual, 30);

    const reserveId = JSON.parse(run(["plan", "item", "add", "--month", "2026-08", "--name", "Annual reserve", "--direction", "expense", "--amount", "50", "--mode", "reserve", "--budget-category", "Annual reserve"])).id as string;
    const projectId = JSON.parse(run(["plan", "item", "add", "--month", "2026-08", "--name", "House project", "--direction", "expense", "--amount", "0", "--scope", "project"])).id as string;
    assert.equal(JSON.parse(run(["plan", "reserves", "--month", "2026-08"])).length, 1);
    assert.equal(JSON.parse(run(["plan", "projects", "--month", "2026-08"])).length, 1);
    assert.deepEqual(JSON.parse(run(["plan", "conflicts", "--month", "2026-08"])), []);

    const blockedDelete = fails(["plan", "item", "delete", lineId]);
    assert.equal(blockedDelete.error.code, "CONFIRMATION_REQUIRED");
    for (const id of [lineId, reserveId, projectId]) assert.equal(JSON.parse(run(["plan", "item", "delete", id, "--apply-to", "future", "--yes"])).ok, true);
  });

  it("reads plan matching rules from a file and rejects malformed ones", () => {
    const rulesFile = (name: string, contents: string) => { const file = path.join(tempDir, name); fs.writeFileSync(file, contents); return file; };
    const storedRules = (id: string) => {
      const db = openEngineDatabase(databasePath);
      try { return JSON.parse((db.prepare("SELECT match_rules_json AS rules FROM plan_month_lines WHERE id=?").get(id) as { rules: string }).rules); } finally { db.close(); }
    };
    const add = ["plan", "item", "add", "--month", "2026-10", "--one-off", "--name", "Invented gym", "--direction", "expense", "--amount", "90"];
    const rules = [{ description: "Invented Gym Club" }, { category: "Fitness", description: "Invented Pool" }];
    const lineId = JSON.parse(run([...add, "--rules-file", rulesFile("valid.json", JSON.stringify(rules))])).id as string;
    assert.deepEqual(storedRules(lineId), rules);

    for (const [name, contents, message] of [
      ["broken.json", "[{\"description\": ", "Matching rules file must contain valid JSON."],
      ["object.json", "{\"description\":\"Invented Gym Club\"}", "Matching rules JSON must be an array."],
      ["entry.json", "[{\"description\":\"Invented Gym Club\"}, \"Invented Pool\"]", "Matching rule 2 must be an object."],
      ["nested.json", "[[\"Invented Pool\"]]", "Matching rule 1 must be an object."],
      ["unknown.json", "[{\"description\":\"Invented Pool\",\"amount\":90}]", "Matching rule 1 contains an unknown field."],
      ["empty.json", "[{}]", "Matching rule 1 cannot be empty."],
      ["number.json", "[{\"category\":7}]", "Matching rule 1 field category must be a non-empty string."],
      ["blank.json", "[{\"category\":\"Fitness\",\"description\":\"   \"}]", "Matching rule 1 field description must be a non-empty string."],
    ] as const) {
      const failure = fails([...add, "--rules-file", rulesFile(name, contents)]);
      assert.equal(failure.status, 2, name);
      assert.deepEqual([failure.error.code, failure.error.message], ["VALIDATION_ERROR", message], name);
    }
    const valid = path.join(tempDir, "valid.json");
    for (const [args, message] of [
      [["--clear-rules", "--match-category", "Fitness"], "Use --clear-rules by itself, without matching flags or --rules-file."],
      [["--clear-rules", "--rules-file", valid], "Use --clear-rules by itself, without matching flags or --rules-file."],
      [["--match-description", "Invented Gym Club", "--rules-file", valid], "Use inline matching flags or --rules-file, not both."],
      [["--scope", "project", "--budget-category", "Fitness"], "Project items do not use --budget-category."],
    ] as const) {
      const failure = fails([...add, ...args]);
      assert.deepEqual([failure.status, failure.error.code, failure.error.message], [2, "VALIDATION_ERROR", message], args.join(" "));
    }
    const lines = () => JSON.parse(run(["plan", "item", "list", "--month", "2026-10"])).map((line: { id: string }) => line.id);
    assert.deepEqual(lines(), [lineId], "a rejected add stores nothing");

    assert.equal(JSON.parse(run(["plan", "item", "edit", lineId, "--clear-rules", "--yes"])).ok, true);
    assert.deepEqual(storedRules(lineId), []);
    const projectId = JSON.parse(run(["plan", "item", "add", "--month", "2026-10", "--one-off", "--name", "Invented shed", "--direction", "expense", "--amount", "0", "--scope", "project"])).id as string;
    const projectEdit = fails(["plan", "item", "edit", projectId, "--budget-category", "Fitness", "--yes"]);
    assert.deepEqual([projectEdit.error.code, projectEdit.error.message], ["VALIDATION_ERROR", "Project items do not use --budget-category."]);
    for (const id of [lineId, projectId]) assert.equal(JSON.parse(run(["plan", "item", "delete", id, "--yes"])).ok, true);
  });

  it("keeps the database path out of status output", () => {
    assert.equal(JSON.parse(run(["status"])).database, "finance.db");
  });

  it("previews, imports, lists, and removes Magie enrichments", () => {
    assert.equal(JSON.parse(run(["enrichment", "magie", "preview", workbookPath])).matchedCount, 1);
    assert.equal(fails(["enrichment", "magie", "import", workbookPath]).error.code, "CONFIRMATION_REQUIRED");
    const imported = JSON.parse(run(["enrichment", "magie", "import", workbookPath, "--yes"]));
    assert.equal(imported.matchedCount, 1);
    assert.equal(JSON.parse(run(["transaction", "show", "txn"])).description, "Pix enviado para Mercado Teste");
    assert.equal(JSON.parse(run(["enrichment", "imports"])).length, 1);
    assert.equal(JSON.parse(run(["enrichment", "rows", "--status", "matched"])).length, 1);
    assert.equal(fails(["enrichment", "remove", imported.id]).error.code, "CONFIRMATION_REQUIRED");
    assert.equal(JSON.parse(run(["enrichment", "remove", imported.id, "--yes"])).deleted, true);
    assert.equal(JSON.parse(run(["transaction", "show", "txn"])).description, "Market");
  });
});
