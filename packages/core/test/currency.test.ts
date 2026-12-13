import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { getActivity, getCardDetail, getCardSpending, getFlows, getOverview, getPayments, getPortfolio, getSpendingAudit, getTransaction } from "../src/analytics.js";
import { createCategory, getCategorySummary, getMerchantSummary, listCategories } from "../src/categories.js";
import { openDatabase } from "../src/database.js";
import { runSafeQuery } from "../src/query.js";

describe("currency and posting day across reports", () => {
  let db: Database.Database;
  let tempDir: string;
  const period = { from: "2026-11-01", to: "2026-11-30" };
  const postedAt = "2026-10-31T23:30:00-03:00";

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-currency-"));
    db = openDatabase(path.join(tempDir, "test.db"));
    db.exec(`
      INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-12-01');
      INSERT INTO accounts (id, item_id, name, type, balance, currency_code, raw_json, synced_at) VALUES
        ('bank', 'item', 'Bank', 'BANK', 100, '', '{}', '2026-12-01'),
        ('wallet', 'item', 'Wallet', 'BANK', 20, ' eur ', '{}', '2026-12-01'),
        ('card', 'item', 'Card', 'CREDIT', 30, 'BRL', '{}', '2026-12-01');
    `);
    createCategory(db, "Shopping");
    createCategory(db, "Services");
    // Two sub-cent remainders would become a spurious cent if aggregated before rounding.
    db.exec(`INSERT INTO transactions
      (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, operation_type, status, raw_json, synced_at)
      VALUES ('small-bank-a', 'bank', '2026-04-05', 'Service', -1.004, 'BRL', 'Services', 'DEBIT', 'pix', 'POSTED', '{}', '2026-12-01'),
             ('small-bank-b', 'bank', '2026-05-05', 'Service', -1.004, 'BRL', 'Services', 'DEBIT', 'PiX', 'POSTED', '{}', '2026-12-01'),
             ('small-card-a', 'card', '2026-04-05', 'Service', 1.004, 'USD', 'Services', 'DEBIT', NULL, 'POSTED', '{}', '2026-12-01'),
             ('small-card-b', 'card', '2026-05-05', 'Service', 1.004, 'USD', 'Services', 'DEBIT', NULL, 'POSTED', '{}', '2026-12-01')`);
    const add = db.prepare(`INSERT INTO transactions
      (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, operation_type, status, raw_json, synced_at)
      VALUES (?, ?, ?, 'Market', ?, ?, 'Shopping', 'DEBIT', ?, 'POSTED', '{}', '2026-12-01')`);
    add.run("domestic", "bank", postedAt, -31.75, " ", "PIX");
    add.run("missing", "wallet", "2026-11-03", -28.5, null, "PIX");
    add.run("blank", "wallet", "2026-11-04", -1.5, "\t", "PIX");
    add.run("explicit", "wallet", "2026-11-05", -23.4, "usd", "PIX");
    add.run("card-late", "card", postedAt, 12, null, null);
    add.run("card-abroad", "card", "2026-11-11", 5, "USD", null);
    add.run("earlier", "bank", "2026-10-06", -35, null, "PIX");
    add.run("earlier-eur", "wallet", "2026-10-09", -10, null, "PIX");
    add.run("earlier-gbp", "card", "2026-10-10", 40, "GBP", null);
    add.run("installment", "card", "2999-02-01", 70, "EUR", null);
    db.exec(`UPDATE transactions SET raw_json='{"creditCardMetadata":{"totalInstallments":3,"installmentNumber":3}}' WHERE id='installment'`);
  });

  after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("matches mixed-case stored payment rails and sums the displayed amounts for each currency", async () => {
    const span = { from: "2026-04-01", to: "2026-05-31" };
    const activity = getActivity(db, { ...span, rail: "pix" });
    assert.equal(activity.total, 2);
    for (const row of activity.rows as Array<{ amount: number; rail: string }>) assert.deepEqual([row.amount, row.rail], [1, "PIX"]);
    const payments = getPayments(db, span);
    assert.deepEqual([payments.totals.sent, payments.totals.count, payments.rails[0].rail], [2, 2, "PIX"]);
    assert.equal(getFlows(db, { ...span, direction: "spending", source: ["method:pix"] }).total.amount, 2);
    const overview = getOverview(db, span);
    assert.equal(overview.totals.spending, 2);
    assert.equal(overview.categories[0].amount, 2);
    const detail = getCardDetail(db, "card", span)!;
    assert.equal(detail.foreign[0].amount, 2);
    assert.deepEqual(getCardSpending(db, span).foreign, detail.foreign);
    for (const rows of [getCategorySummary(db, span.from, span.to), getMerchantSummary(db, span), getSpendingAudit(db, span).summary.totalsByCurrency]) {
      assert.deepEqual((rows as Array<{ spendingAmount: number }>).map((row) => row.spendingAmount), [2, 2]);
    }
    const result = await runSafeQuery({ databasePath: db.name, sql: `
      SELECT t.rail, SUM(t.spending_amount) AS payments, c.spending_amount AS category_total
      FROM transactions t JOIN categories c ON t.category=c.name AND t.currency=c.currency
      WHERE t.category='Services' AND t.rail='PIX' GROUP BY t.rail,c.spending_amount` });
    assert.deepEqual(result.rows, [{ rail: "PIX", payments: 2, category_total: 2 }]);
  });

  it("uses the explicit currency, then the account, then BRL for list, detail and audit", () => {
    const rows = getActivity(db, period).rows as Array<{ id: string; currency: string }>;
    for (const [id, currency] of [["domestic", "BRL"], ["blank", "EUR"], ["missing", "EUR"], ["explicit", "USD"]]) {
      assert.equal(rows.find((row) => row.id === id)?.currency, currency);
      assert.equal((getTransaction(db, id) as { currency: string }).currency, currency);
    }
    const audit = getSpendingAudit(db, period).summary.totalsByCurrency as Array<{ currency: string; spendingAmount: number }>;
    assert.deepEqual(audit.map((row) => [row.currency, row.spendingAmount]), [["BRL", 43.75], ["EUR", 30], ["USD", 28.4]]);
  });

  it("keeps the original timestamp while grouping, filtering and displaying the same day", () => {
    const rows = getActivity(db, { from: period.from, to: period.from }).rows as Array<{ date: string; postedAt: string }>;
    assert.equal(rows.length, 2);
    for (const row of rows) assert.deepEqual([row.date, row.postedAt], [period.from, postedAt]);
    assert.equal((getTransaction(db, "domestic") as { date: string }).date, period.from);
    assert.deepEqual(getPayments(db, period).monthly, [{ month: "2026-11", sent: 31.75, received: 0 }]);
    assert.deepEqual(getCardDetail(db, "card", period)?.monthly, [{ month: "2026-11", amount: 12 }]);
  });

  it("keeps spending, category trends, historical exclusions and net worth separate", () => {
    const result = getOverview(db, period);
    assert.equal(result.currency, "BRL");
    assert.equal(result.totals.spending, 43.75);
    assert.equal(result.totals.netWorth, 70);
    assert.equal(result.comparison.spending, 35);
    assert.equal(result.comparison.spendingDeltaPct, 25);
    assert.equal(result.categories[0].previousAmount, 35);
    assert.ok(result.warnings.length);
    assert.deepEqual(result.otherCurrencies.map((row) => [row.currency, row.count, row.totals.spending, row.comparison.spending]),
      [["EUR", 2, 30, 10], ["GBP", 0, 0, 40], ["USD", 2, 28.4, 0]]);
    assert.equal(result.otherCurrencies[0].categories[0].deltaPct, 200);
    for (const report of [result, ...result.otherCurrencies]) {
      assert.equal(report.monthly.reduce((sum, row) => sum + row.spending, 0), report.totals.spending);
      assert.ok(report.monthly.every((row) => row.month === "2026-11"));
    }
    assert.equal(getPortfolio(db).otherCurrencies[0].summary.netWorth, 20);
    const flows = getFlows(db, { ...period, direction: "spending" });
    assert.equal(flows.total.amount, result.totals.spending);
    assert.deepEqual(flows.previousOtherCurrencies.map((row) => [row.currency, row.amount]), [["EUR", 10], ["GBP", 40]]);
    assert.deepEqual(getPayments(db, period).otherCurrencies.map((row) => [row.currency, row.totals.sent]), [["EUR", 30], ["USD", 23.4]]);
  });

  it("separates the same merchant and category by currency while listing each category once", () => {
    const amounts = (rows: unknown[]) => (rows as Array<{ currency: string; amount: number }>).map((row) => [row.currency, row.amount]);
    const expected = [["BRL", 43.75], ["EUR", 30], ["USD", 28.4]];
    assert.deepEqual(amounts(getCategorySummary(db, period.from, period.to)), expected);
    assert.deepEqual(amounts(getMerchantSummary(db, period)), expected);
    const categories = listCategories(db).filter((row) => row.name === "Shopping");
    assert.equal(categories.length, 1);
    assert.equal(categories[0].spending, 78.75);
    assert.equal(categories[0].otherCurrencies.find((row) => row.currency === "EUR")?.spending, 110);
  });

  it("ends the chart at the final valid calendar month", () => {
    const last = { from: "9999-12-01", to: "9999-12-31" };
    assert.deepEqual(getCardSpending(db, last).monthly.map((row) => row.month), ["9999-12"]);
  });

  it("separates a card's own exclusions from other accounts, prior purchases and future installments", () => {
    const detail = getCardDetail(db, "card", period);
    assert.ok(detail);
    assert.deepEqual(detail.foreign, [{ currency: "USD", amount: 5, count: 1, firstDate: "2026-11-11", lastDate: "2026-11-11" }]);
    assert.deepEqual(detail.installments.foreign, [{ currency: "EUR", amount: 70, count: 1 }]);
    assert.equal(detail.installments.committedTotal, 0);
    assert.equal(getCardSpending(db, period).previousForeign[0].currency, "GBP");
  });

  it("exposes the same posting day and currencies in SQL transactions and category totals", async () => {
    const result = await runSafeQuery({ databasePath: db.name, sql: `
      SELECT t.id, t.currency, t.posting_day, t.transaction_date, c.spending_amount
      FROM transactions t JOIN categories c ON t.category=c.name AND t.currency=c.currency
      WHERE t.id IN ('domestic', 'missing') ORDER BY t.id` });
    assert.deepEqual(result.rows, [
      { id: "domestic", currency: "BRL", posting_day: "2026-11-01", transaction_date: postedAt, spending_amount: 78.75 },
      { id: "missing", currency: "EUR", posting_day: "2026-11-03", transaction_date: "2026-11-03", spending_amount: 110 },
    ]);
  });
});
