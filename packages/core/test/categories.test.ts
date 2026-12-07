import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { createCategory, deleteCategory, getCategorySummary, getMerchantSummary, listCategories } from "../src/categories.js";
import { openDatabase } from "../src/database.js";
import { addLocalRule } from "../src/local-rules.js";

// These three read models back `saldo category list`, `saldo category summary`,
// and `saldo merchant list` — agent-facing JSON that gets quoted back to the
// user as fact, so the aggregation rules are worth pinning explicitly.

type CategoryRow = { name: string; source: string; transactionCount: number; spending: number; excludedSpending: number };
type SummaryRow = { category: string; classification: string; count: number; amount: number; spendingCount: number; spendingAmount: number; excludedCount: number; excludedAmount: number };
type MerchantRow = { merchant: string; category: string; classification: string; count: number; amount: number; averageAmount: number; spendingCount: number; spendingAmount: number; excludedCount: number; excludedAmount: number };

describe("category and merchant read models", () => {
  let db: Database.Database;

  before(() => {
    db = openDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-05T00:00:00Z')").run();
    const account = db.prepare("INSERT INTO accounts (id, item_id, type, subtype, name, raw_json, synced_at) VALUES (?, 'item', ?, ?, ?, '{}', '2026-08-05T00:00:00Z')");
    account.run("bank", "BANK", "CHECKING_ACCOUNT", "Checking");
    account.run("card", "CREDIT", "CREDIT_CARD", "Card");

    const transaction = db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', '2026-08-05T00:00:00Z')");
    // Same merchant written two ways: the summary has to fold them together.
    transaction.run("groceries-1", "bank", "2026-07-02", "Corner Market", -50, "Groceries", "DEBIT", "POSTED");
    transaction.run("groceries-2", "bank", "2026-07-05", "  CORNER MARKET  ", -30, "Groceries", "DEBIT", "POSTED");
    // A refund keeps the category but flips classification, so Groceries splits.
    transaction.run("groceries-refund", "bank", "2026-07-12", "Corner Market refund", 25, "Groceries", "CREDIT", "POSTED");
    transaction.run("dining", "card", "2026-07-06", "Bistro", 40, "Eating out", "DEBIT", "POSTED");
    transaction.run("salary", "bank", "2026-07-10", "Client deposit", 500, "Salary", "CREDIT", "POSTED");
    transaction.run("one-off", "bank", "2026-07-15", "One Off Shop", -12, "Shopping", "DEBIT", "POSTED");
    // Corrected row: the summaries must read the override, not the import.
    transaction.run("corrected", "bank", "2026-07-18", "Mystery charge", -60, "Uncategorized", "DEBIT", "POSTED");
    db.prepare("INSERT INTO transaction_overrides (transaction_id, classification, category_name, updated_at) VALUES ('corrected', 'expense', 'Groceries', '2026-08-05T00:00:00Z')").run();
    // Outside every window under test.
    transaction.run("earlier", "bank", "2026-06-20", "Corner Market", -999, "Groceries", "DEBIT", "POSTED");
    // A pending future charge is a forecast; a posted future charge is not.
    transaction.run("forecast", "bank", "2030-03-05", "Future subscription", -15, "Subscriptions", "DEBIT", "PENDING");
    transaction.run("posted-ahead", "bank", "2030-03-06", "Scheduled transfer out", -5, "Subscriptions", "DEBIT", "POSTED");

    for (const name of ["Groceries", "Eating out", "Salary", "Shopping", "Uncategorized", "Subscriptions"]) createCategory(db, name, "imported");
    createCategory(db, "Sabbatical fund");
  });

  after(() => db.close());

  const july = { from: "2026-07-01", to: "2026-07-31" };

  it("counts transactions and expense-only spending per canonical category", () => {
    const rows = listCategories(db) as CategoryRow[];
    const byName = new Map(rows.map((row) => [row.name, row]));

    // 2 purchases + 1 refund + the corrected row, matched COLLATE NOCASE.
    assert.equal(byName.get("Groceries")!.transactionCount, 5);
    // Spending counts expenses only, so the refund and the June row stay out.
    assert.equal(byName.get("Groceries")!.spending, 1139);
    assert.equal(byName.get("Salary")!.transactionCount, 1);
    assert.equal(byName.get("Salary")!.spending, 0, "income must not register as spending");
    // The override moved this row's category away from its imported one.
    assert.equal(byName.get("Uncategorized")!.transactionCount, 0);

    const unused = byName.get("Sabbatical fund")!;
    assert.equal(unused.source, "user");
    assert.equal(unused.transactionCount, 0, "an unused category must still be listed");
    assert.equal(unused.spending, 0);
    assert.deepEqual(rows.map((row) => row.name), [...rows.map((row) => row.name)].sort((a, b) => a.localeCompare(b)));
  });

  it("splits a category by classification and ranks by amount", () => {
    const rows = getCategorySummary(db, july.from, july.to) as SummaryRow[];

    assert.deepEqual(rows.map((row) => [row.category, row.classification, row.count, row.amount]), [
      ["Salary", "income", 1, 500],
      ["Groceries", "expense", 3, 140],
      ["Eating out", "expense", 1, 40],
      ["Groceries", "income", 1, 25],
      ["Shopping", "expense", 1, 12],
    ]);
  });

  it("keeps neighbouring months out of the window", () => {
    const rows = getCategorySummary(db, july.from, july.to) as SummaryRow[];
    const groceries = rows.find((row) => row.category === "Groceries" && row.classification === "expense")!;
    assert.equal(groceries.amount, 140, "the June charge leaked into July");

    const june = getCategorySummary(db, "2026-06-01", "2026-06-30") as SummaryRow[];
    assert.deepEqual(june.map((row) => [row.category, row.classification, row.count, row.amount, row.spendingAmount]), [["Groceries", "expense", 1, 999, 999]]);
  });

  it("excludes pending forecasts but keeps posted future rows", () => {
    const rows = getCategorySummary(db, "2030-03-01", "2030-03-31") as SummaryRow[];
    assert.deepEqual(rows.map((row) => [row.category, row.classification, row.count, row.amount, row.spendingAmount]), [["Subscriptions", "expense", 1, 5, 5]]);
  });

  it("folds merchant spellings together and averages them", () => {
    const rows = getMerchantSummary(db, july) as MerchantRow[];
    const market = rows.find((row) => row.merchant === "corner market")!;

    assert.equal(market.count, 2, "case and padding must not split one merchant in two");
    assert.equal(market.amount, 80);
    assert.equal(market.averageAmount, 40);
    assert.equal(market.category, "Groceries");
    assert.deepEqual(rows.map((row) => row.amount), [...rows.map((row) => row.amount)].sort((a, b) => b - a));
  });

  it("filters merchants by category regardless of case", () => {
    const rows = getMerchantSummary(db, { ...july, category: "gRoCeRiEs" }) as MerchantRow[];

    assert.deepEqual(rows.map((row) => row.merchant).sort(), ["corner market", "corner market refund", "mystery charge"]);
    assert.ok(rows.every((row) => row.category === "Groceries"));
  });

  it("drops one-off merchants below the requested minimum count", () => {
    const repeated = getMerchantSummary(db, { ...july, minCount: 2 }) as MerchantRow[];
    assert.deepEqual(repeated.map((row) => row.merchant), ["corner market"]);

    const everything = getMerchantSummary(db, { ...july, minCount: 0 }) as MerchantRow[];
    assert.ok(everything.some((row) => row.merchant === "one off shop"), "minCount below 1 must not hide singletons");
  });

  it("clamps the row limit into a usable range", () => {
    assert.equal((getMerchantSummary(db, { ...july, limit: 2 }) as MerchantRow[]).length, 2);
    // A zero or negative limit would otherwise return nothing at all.
    assert.equal((getMerchantSummary(db, { ...july, limit: 0 }) as MerchantRow[]).length, 1);
    assert.equal((getMerchantSummary(db, { ...july, limit: -5 }) as MerchantRow[]).length, 1);
    assert.ok((getMerchantSummary(db, { ...july, limit: 10_000 }) as MerchantRow[]).length > 1);
  });

  it("separates excluded expenses from included spending totals", () => {
    db.prepare("INSERT INTO transaction_overrides (transaction_id, exclude_from_spending, updated_at) VALUES ('one-off', 1, '2026-08-05')").run();
    const shopping = (getCategorySummary(db, july.from, july.to) as SummaryRow[]).find((row) => row.category === "Shopping")!;
    assert.equal(shopping.amount, 12);
    assert.equal(shopping.spendingAmount, 0);
    assert.equal(shopping.excludedAmount, 12);
    const merchant = (getMerchantSummary(db, { ...july, category: "Shopping" }) as MerchantRow[])[0];
    assert.equal(merchant.spendingAmount, 0);
    assert.equal(merchant.excludedAmount, 12);
    const canonical = (listCategories(db) as CategoryRow[]).find((row) => row.name === "Shopping")!;
    assert.equal(canonical.spending, 0);
    assert.equal(canonical.excludedSpending, 12);
  });
});

describe("deleting a category and adding a rule from two connections", () => {
  let directory: string;
  let first: Database.Database, second: Database.Database;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-categories-"));
    first = openDatabase(path.join(directory, "finance.db"));
    second = openDatabase(path.join(directory, "finance.db"));
    // The other connection gives up at once rather than wait for a lock this test holds in the same thread.
    second.pragma("busy_timeout = 0");
    createCategory(first, "Invented Desk");
  });
  afterEach(() => { first.close(); second.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  // Every category a rule names is a canonical one.
  const consistent = () => assert.deepEqual(first.prepare("SELECT category FROM local_rules r WHERE category IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categories c WHERE c.name = r.category COLLATE NOCASE)").all(), []);
  // Runs `race` once, as `first` prepares a statement matching `pattern`.
  const raceAt = (pattern: RegExp, race: () => void) => {
    const prepare = first.prepare.bind(first);
    let raced = false;
    first.prepare = ((source: string) => { if (!raced && pattern.test(source)) { raced = true; race(); } return prepare(source); }) as typeof first.prepare;
    return () => { first.prepare = prepare; return raced; };
  };

  it("checks that a category is unused and deletes it in one write transaction, so a rule cannot take it in between", () => {
    let refused: unknown;
    const done = raceAt(/^DELETE FROM categories/, () => { try { addLocalRule(second, { description: "Invented desk shop", category: "Invented Desk" }); } catch (error) { refused = error; } });
    try { assert.deepEqual(deleteCategory(first, "Invented Desk"), { name: "Invented Desk", deleted: true }); } finally { assert.equal(done(), true); }
    assert.match(String((refused as { code?: string })?.code), /^SQLITE_BUSY/);
    consistent();
  });

  it("finds a rule's category in the write transaction that adds the rule, so a deletion cannot come in between", () => {
    const transaction = first.transaction.bind(first);
    let raced = false;
    const race = () => { if (!raced) { raced = true; deleteCategory(second, "Invented Desk"); } };
    first.transaction = ((fn: (...args: never[]) => unknown) => {
      const run = transaction(fn);
      return Object.assign((...args: never[]) => { race(); return run(...args); }, { ...run, immediate: (...args: never[]) => { race(); return run.immediate(...args); } });
    }) as unknown as typeof first.transaction;
    try {
      assert.throws(() => addLocalRule(first, { description: "Invented desk shop", category: "Invented Desk" }), /Category not found: Invented Desk/);
    } finally { first.transaction = transaction; }
    assert.equal(raced, true);
    consistent();
  });
});
