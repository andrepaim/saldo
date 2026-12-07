import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import Database from "better-sqlite3";
import { checkOutputDirectory, DemoSeedError, seedDemoLedger } from "../scripts/demo/seed.js";
import { NEW_GROCERY_MERCHANT } from "../scripts/demo/ledger.js";

// The demo ledger for the README video: seeded twice, it must come out the
// same, pass `doctor --local`, and keep the facts the video's scenes rely on.

const CLI = path.resolve("dist/src/cli/index.js");
// Bookkeeping Saldo stamps with the wall clock, or at random as an identity (migrations 0009 and 0010), not part of the demo data.
const WALL_CLOCK_COLUMNS: Record<string, string[]> = { schema_migrations: ["applied_at"], categories: ["created_at", "uid"], local_rules: ["uid"] };

let scratch: string, first: string, second: string;

function dump(home: string) {
  const db = new Database(path.join(home, "finance.db"), { readonly: true, fileMustExist: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
    return Object.fromEntries(tables.map((table) => {
      const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((row) => row.name)
        .filter((column) => !WALL_CLOCK_COLUMNS[table]?.includes(column));
      const rows = (db.prepare(`SELECT ${columns.map((column) => `quote("${column}")`).join(" || '|' || ")} AS row FROM "${table}"`).all() as Array<{ row: string }>).map((row) => row.row).sort();
      return [table, rows];
    }));
  } finally { db.close(); }
}

function query<T>(home: string, sql: string, ...params: unknown[]): T {
  const db = new Database(path.join(home, "finance.db"), { readonly: true, fileMustExist: true });
  try { return db.prepare(sql).get(...params) as T; } finally { db.close(); }
}

before(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-demo-ledger-test-"));
  first = path.join(scratch, "first");
  second = path.join(scratch, "second");
  await seedDemoLedger({ out: first });
  await seedDemoLedger({ out: second });
});
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe("demo ledger", () => {
  it("is the same ledger on every run", () => {
    const a = dump(first), b = dump(second);
    assert.deepEqual(Object.keys(a), Object.keys(b));
    for (const table of Object.keys(a)) assert.deepEqual(a[table], b[table], `table ${table} differs between two seeds`);
  });

  it("passes saldo doctor --local", () => {
    const environment: NodeJS.ProcessEnv = { ...process.env, SALDO_HOME: first };
    for (const key of ["FINANCE_DB_PATH", "PLUGGY_CONFIG_FILE", "PLUGGY_ITEM_IDS", "PLUGGY_API_KEY", "PLUGGY_CLIENT_ID", "PLUGGY_CLIENT_SECRET", "SALDO_REDACT"]) delete environment[key];
    const run = spawnSync(process.execPath, [CLI, "--json", "doctor", "--local"], { encoding: "utf8", env: environment });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout) as { healthy: boolean; summary: { failed: number }; checks: Array<{ id: string; status: string }> };
    assert.equal(report.healthy, true);
    assert.equal(report.summary.failed, 0, JSON.stringify(report.checks.filter((check) => check.status === "fail")));
  });

  it("went through the importer: one completed sync of three Items", () => {
    assert.deepEqual(query(first, "SELECT COUNT(*) AS runs, MIN(status) AS status FROM sync_runs"), { runs: 1, status: "completed" });
    assert.deepEqual(query(first, "SELECT (SELECT COUNT(*) FROM items) AS items, (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM investments) AS investments, (SELECT COUNT(*) FROM bills) AS bills"),
      { items: 3, accounts: 3, investments: 2, bills: 6 });
    const { count } = query<{ count: number }>(first, "SELECT COUNT(*) AS count FROM transactions");
    assert.ok(count >= 500 && count <= 700, `${count} transactions`);
  });

  it("gives every transaction a real date and time", () => {
    // SQLite's date() yields NULL for a time such as 24:03, and such a row silently drops out of every dated query.
    assert.equal(query<{ count: number }>(first, "SELECT COUNT(*) AS count FROM transactions WHERE date(transaction_date) IS NULL OR time(transaction_date) IS NULL").count, 0);
    assert.equal(query<{ count: number }>(first, "SELECT COUNT(*) AS count FROM transactions WHERE CAST(substr(transaction_date, 12, 2) AS INTEGER) > 23").count, 0);
  });

  it("keeps transfers, card payments and investments out of spending", () => {
    const wrong = query<{ count: number }>(first, `SELECT COUNT(*) AS count FROM classified_transactions WHERE
      (category_name = 'Credit card payment' AND classification <> 'debt_payment')
      OR (category_name = 'Same person transfer' AND classification <> 'internal_transfer')
      OR (category_name = 'Fixed income' AND classification <> 'investment')`);
    assert.equal(wrong.count, 0);
    assert.ok(query<{ count: number }>(first, "SELECT COUNT(*) AS count FROM classified_transactions WHERE classification = 'debt_payment'").count >= 12);
    assert.ok(query<{ count: number }>(first, "SELECT COUNT(*) AS count FROM classified_transactions WHERE classification = 'internal_transfer'").count >= 12);
  });

  it("has the October facts the video's scenes use", () => {
    // Scene 3: thirteen Uncategorized expenses, three of them PIX to people.
    const uncategorized = query<{ count: number; pix: number }>(first, `SELECT COUNT(*) AS count, COUNT(CASE WHEN operation_type = 'PIX' THEN 1 END) AS pix
      FROM classified_transactions WHERE effective_category = 'Uncategorized' AND classification = 'expense' AND excluded_from_spending = 0
        AND is_forecast = 0 AND date(transaction_date) BETWEEN '2026-10-01' AND '2026-10-31'`);
    assert.deepEqual(uncategorized, { count: 13, pix: 3 });
    // Scene 2: groceries up by a third, most of it at a shop first seen in October.
    const groceries = (from: string, to: string, extra = "") => query<{ amount: number }>(first, `SELECT ROUND(COALESCE(SUM(ABS(amount)), 0), 2) AS amount FROM classified_transactions
      WHERE effective_category = 'Groceries' AND classification = 'expense' AND is_forecast = 0 AND date(transaction_date) BETWEEN ? AND ? ${extra}`, from, to).amount;
    const october = groceries("2026-10-01", "2026-10-31"), september = groceries("2026-09-01", "2026-09-30");
    const average = groceries("2026-05-01", "2026-09-30") / 5;
    assert.ok(october / september >= 1.3 && october / september <= 1.4, `October/September ${october}/${september}`);
    assert.ok(october / average >= 1.3 && october / average <= 1.4, `October/average ${october}/${average}`);
    const newShop = groceries("2026-10-01", "2026-10-31", `AND description = '${NEW_GROCERY_MERCHANT}'`);
    assert.ok(newShop > 0.8 * (october - september), `${NEW_GROCERY_MERCHANT} ${newShop}`);
    assert.equal(groceries("2026-05-01", "2026-09-30", `AND description = '${NEW_GROCERY_MERCHANT}'`), 0);
    // Scene 4: six electricity boletos, none yet in November.
    assert.deepEqual(query(first, `SELECT COUNT(*) AS count, MAX(date(transaction_date)) AS last FROM classified_transactions
      WHERE effective_category = 'Electricity' AND operation_type = 'BOLETO'`), { count: 6, last: "2026-10-15" });
  });

  it("refuses a non-empty directory and any path under ~/.saldo", () => {
    assert.throws(() => checkOutputDirectory(first), DemoSeedError);
    const home = path.join(scratch, "home");
    assert.throws(() => checkOutputDirectory(path.join(home, ".saldo"), home), DemoSeedError);
    assert.throws(() => checkOutputDirectory(path.join(home, ".saldo", "demo"), home), DemoSeedError);
    assert.throws(() => checkOutputDirectory(path.join(home, ".saldo-sandbox"), home), DemoSeedError);
    assert.equal(checkOutputDirectory(path.join(home, ".saldo-demo"), home), path.join(fs.realpathSync(scratch), "home", ".saldo-demo"));
  });
});
