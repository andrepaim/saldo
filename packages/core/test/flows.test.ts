import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { getActivity, getCardSpending, getFlows, getFlowTransactions, getOverview, getSpendingAudit, transactionMerchant } from "../src/analytics.js";
import { openDatabase } from "../src/database.js";

const period = { from: "2026-05-01", to: "2026-07-31" };

// One invented ledger: two cards and a checking account, spending on every rail, income, a transfer, an excluded
// expense, uncategorized rows (the category blank and the category named so) and a purchase before the period.
function ledger() {
  const db = openDatabase(":memory:");
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-05T00:00:00Z')").run();
  const account = db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES (?, 'item', ?, ?, ?, 0, 'BRL', '{}', '2026-08-05T00:00:00Z')`);
  account.run("card-a", "CREDIT", "CREDIT_CARD", "Card A ");
  account.run("card-b", "CREDIT", "CREDIT_CARD", "Card B");
  account.run("bank", "BANK", "CHECKING_ACCOUNT", "Checking");
  const insert = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, operation_type, status, payment_data_json, raw_json, synced_at)
    VALUES (@id, @account, @date, @description, @amount, @currency, @category, @type, @rail, @status, @payment, '{}', '2026-08-05T00:00:00Z')`);
  const add = (row: Record<string, unknown>) => insert.run({ currency: "BRL", rail: null, status: "POSTED", payment: null, ...row });
  add({ id: "grocer-1", account: "card-a", date: "2026-05-10", description: "Green Grocer 01/02", amount: 100, category: "Groceries", type: "DEBIT" });
  add({ id: "grocer-2", account: "card-a", date: "2026-07-10", description: "Green Grocer 02/02", amount: 100, category: "Groceries", type: "DEBIT" });
  add({ id: "diner", account: "card-b", date: "2026-07-12", description: "Night Diner", amount: 60, category: "Restaurants", type: "DEBIT" });
  add({ id: "pix-meal", account: "bank", date: "2026-07-14", description: "Pix enviado", amount: -80, category: "Restaurants", type: "DEBIT", rail: "PIX", payment: JSON.stringify({ receiver: { name: "Ana  Example" } }) });
  add({ id: "power", account: "bank", date: "2026-05-18", description: "Power Utility", amount: -150, category: "Utilities", type: "DEBIT", rail: "BOLETO" });
  add({ id: "builder", account: "bank", date: "2026-07-01", description: "TED enviada", amount: -200, category: "Uncategorized", type: "DEBIT", rail: "TED", payment: JSON.stringify({ receiver: { name: "Builder Example" } }) });
  add({ id: "corner", account: "bank", date: "2026-07-03", description: "Corner Shop", amount: -40, category: "", type: "DEBIT" });
  add({ id: "water", account: "bank", date: "2026-07-04", description: "Water Utility", amount: -25, category: "Utilities", type: "DEBIT", rail: "DOC" });
  add({ id: "gift", account: "bank", date: "2026-07-05", description: "Gift", amount: -500, category: "Gifts", type: "DEBIT" });
  db.prepare("INSERT INTO transaction_overrides (transaction_id, exclude_from_spending, updated_at) VALUES ('gift', 1, '2026-08-05T00:00:00Z')").run();
  add({ id: "grocer-before", account: "card-a", date: "2026-04-10", description: "Green Grocer", amount: 50, category: "Groceries", type: "DEBIT" });
  add({ id: "salary", account: "bank", date: "2026-05-05", description: "Salary", amount: 5000, category: "Salary", type: "CREDIT" });
  add({ id: "pix-in", account: "bank", date: "2026-07-06", description: "Pix recebido", amount: 300, category: "Income", type: "CREDIT", rail: "PIX", payment: JSON.stringify({ payer: { name: "Carla Example" } }) });
  add({ id: "refund", account: "card-a", date: "2026-07-20", description: "Night Diner refund", amount: -20, category: "Restaurants", type: "CREDIT" });
  add({ id: "move", account: "bank", date: "2026-07-08", description: "Move between accounts", amount: 1000, category: "Same person transfer", type: "CREDIT" });
  return { db, add };
}

describe("spending and income flows", () => {
  let db: Database.Database;
  before(() => { db = ledger().db; });
  after(() => db.close());

  it("adds up the same spending and income as the overview", () => {
    const overview = getOverview(db, period);
    const spending = getFlows(db, { ...period, direction: "spending" });
    const income = getFlows(db, { ...period, direction: "income" });
    assert.equal(spending.total.amount, overview.totals.spending);
    assert.equal(income.total.amount, overview.totals.income);
    assert.equal(spending.total.amount, 755);
    assert.equal(spending.total.count, 8);
    assert.equal(income.total.amount, 5320);
    assert.equal(spending.currency, "BRL");
    assert.deepEqual(spending.otherCurrencies, []);
  });

  it("compares the total with the equal-length period before", () => {
    const { total } = getFlows(db, { ...period, direction: "spending" });
    assert.equal(total.previousAmount, 50);
    assert.equal(total.deltaPct, 1410);
  });

  it("fills every month the period touches, empty ones with zero", () => {
    assert.deepEqual(getFlows(db, { ...period, direction: "spending" }).monthly, [
      { month: "2026-05", amount: 250, count: 2 }, { month: "2026-06", amount: 0, count: 0 }, { month: "2026-07", amount: 505, count: 6 },
    ]);
  });

  it("splits the total into cards and payment methods that add back up to it", () => {
    const spending = getFlows(db, { ...period, direction: "spending" });
    assert.deepEqual(spending.sources.map((source) => [source.key, source.label, source.kind, source.amount, source.count]), [
      ["account:card-a", "Card A", "card", 200, 2], ["account:card-b", "Card B", "card", 60, 1],
      ["method:pix", "PIX", "method", 80, 1], ["method:boleto", "Boleto", "method", 150, 1],
      ["method:transfer", "Transfer", "method", 225, 2], ["method:other", "Other", "method", 40, 1],
    ]);
    assert.equal(spending.sources.reduce((sum, source) => sum + source.amount, 0), spending.total.amount);
    const income = getFlows(db, { ...period, direction: "income" });
    assert.deepEqual(income.sources.map((source) => [source.key, source.amount]), [["account:card-a", 20], ["method:pix", 300], ["method:other", 5000]]);
  });

  it("treats several sources as a union and keeps every source chip", () => {
    const both = getFlows(db, { ...period, direction: "spending", source: ["account:card-a", "method:pix"] });
    assert.equal(both.total.amount, 280);
    assert.equal(both.total.count, 3);
    assert.equal(both.total.previousAmount, 50);
    assert.equal(both.sources.length, 6, "the chips ignore the source filter");
    assert.deepEqual(both.breakdown?.rows.map((row) => [row.label, row.amount]), [["Groceries", 200], ["Restaurants", 80]]);
  });

  it("lists a selected source that has nothing in the period, so it can be cleared", () => {
    const july = getFlows(db, { from: "2026-07-01", to: "2026-07-31", direction: "spending", source: ["method:boleto"] });
    assert.equal(july.total.amount, 0);
    assert.deepEqual(july.sources.find((source) => source.key === "method:boleto"), { key: "method:boleto", label: "Boleto", kind: "method", amount: 0, count: 0 });
  });

  it("refuses a source that is not a card or a payment method", () => {
    for (const source of ["account:bank", "account:missing", "method:cash", "card-a"]) {
      assert.throws(() => getFlows(db, { ...period, direction: "spending", source: [source] }), { code: "VALIDATION_ERROR" }, source);
      assert.throws(() => getFlowTransactions(db, { ...period, direction: "spending", source: [source] }), { code: "VALIDATION_ERROR" }, source);
    }
  });

  it("ranks categories with their share and counts uncategorized rows apart", () => {
    const spending = getFlows(db, { ...period, direction: "spending" });
    assert.equal(spending.breakdown?.by, "category");
    assert.deepEqual(spending.breakdown?.rows.map((row) => [row.key, row.amount, row.count, row.share]), [
      ["Groceries", 200, 2, 26.5], ["Utilities", 175, 2, 23.2], ["Restaurants", 140, 2, 18.5],
    ]);
    // A blank category and the category named "Uncategorized" are the same class.
    assert.deepEqual(spending.uncategorized, { amount: 240, count: 2 });
    assert.deepEqual(getFlows(db, { ...period, direction: "spending", source: ["account:card-a"] }).uncategorized, { amount: 0, count: 0 });
  });

  it("drills into a category by merchant, naming the counterparty of a PIX or transfer", () => {
    const restaurants = getFlows(db, { ...period, direction: "spending", category: "Restaurants" });
    assert.equal(restaurants.total.amount, 140);
    assert.equal(restaurants.breakdown?.by, "merchant");
    assert.deepEqual(restaurants.breakdown?.rows.map((row) => [row.label, row.amount, row.share]), [["Ana Example", 80, 57.1], ["Night Diner", 60, 42.9]]);
    assert.deepEqual(restaurants.uncategorized, { amount: 0, count: 0 });
    const uncategorized = getFlows(db, { ...period, direction: "spending", category: "Uncategorized" });
    assert.deepEqual(uncategorized.breakdown?.rows.map((row) => [row.label, row.amount]), [["Builder Example", 200], ["Corner Shop", 40]]);
    assert.deepEqual(uncategorized.uncategorized, { amount: 240, count: 2 });
    // Installments of one purchase are one merchant.
    const groceries = getFlows(db, { ...period, direction: "spending", category: "Groceries" });
    assert.deepEqual(groceries.breakdown?.rows.map((row) => [row.label, row.count]), [["Green Grocer", 2]]);
  });

  it("names one transaction's merchant as its breakdown does, and nothing for an unknown one", () => {
    assert.equal(transactionMerchant(db, "grocer-1"), "Green Grocer", "without the installment marker");
    assert.equal(transactionMerchant(db, "pix-meal"), "Ana Example", "the counterparty, spaces collapsed");
    assert.equal(transactionMerchant(db, "pix-in"), "Carla Example", "the payer of money coming in");
    assert.equal(transactionMerchant(db, "diner"), "Night Diner");
    assert.equal(transactionMerchant(db, "nowhere"), null);
  });

  it("stops the breakdown at a merchant and lists its transactions", () => {
    const merchant = getFlows(db, { ...period, direction: "spending", category: "Groceries", merchant: "green grocer" });
    assert.equal(merchant.total.amount, 200);
    assert.equal(merchant.breakdown, undefined);
    const list = getFlowTransactions(db, { ...period, direction: "spending", category: "Groceries", merchant: "Green Grocer" });
    assert.equal(list.total, 2);
    assert.deepEqual(list.rows.map((row) => row.id), ["grocer-2", "grocer-1"]);
    const row = list.rows[0] as Record<string, unknown>;
    assert.equal(row.account, "Card A ");
    assert.equal(row.category, "Groceries");
    assert.equal(row.amount, 100);
    const income = getFlowTransactions(db, { ...period, direction: "income", merchant: "Carla Example" });
    assert.deepEqual(income.rows.map((item) => item.id), ["pix-in"]);
  });

  it("sorts and pages the transactions of a scope", () => {
    const filters = { ...period, direction: "spending" as const };
    assert.deepEqual(getFlowTransactions(db, { ...filters, sort: "amount", dir: "desc", limit: 3 }).rows.map((row) => row.id), ["builder", "power", "grocer-2"]);
    assert.deepEqual(getFlowTransactions(db, { ...filters, sort: "amount", dir: "asc", limit: 2 }).rows.map((row) => row.id), ["water", "corner"]);
    assert.deepEqual(getFlowTransactions(db, { ...filters, sort: "date", dir: "asc", limit: 2 }).rows.map((row) => row.id), ["grocer-1", "power"]);
    const second = getFlowTransactions(db, { ...filters, limit: 5, offset: 5 });
    assert.equal(second.total, 8);
    assert.deepEqual(second.rows.map((row) => row.id), ["builder", "power", "grocer-1"]);
    assert.equal(getFlowTransactions(db, { ...filters, category: "Uncategorized" }).total, 2);
    assert.equal(getFlowTransactions(db, { ...filters, source: ["method:transfer", "method:other"] }).total, 3);
  });

  it("finds in a search for the category Uncategorized every row the flows count as uncategorized", () => {
    const flows = getFlowTransactions(db, { ...period, direction: "spending", category: "Uncategorized" }).rows.map((row) => row.id).sort();
    assert.deepEqual(flows, ["builder", "corner"]);
    const search = (category: string[]) => (getActivity(db, { ...period, category }).rows as Array<{ id: string }>).map((row) => row.id).sort();
    assert.deepEqual(search(["Uncategorized"]), flows, "the blank category is found too");
    assert.deepEqual(search([" uncategorized "]), flows, "in any case");
    assert.deepEqual(search(["Uncategorized", "Utilities"]), ["builder", "corner", "power", "water"]);
    assert.deepEqual(search(["Utilities"]), ["power", "water"], "other categories still match exactly");
    assert.equal(getSpendingAudit(db, period).issues.uncategorized.count, 2, "the spending audit counts the same rows");
  });

  it("reads a filter value as data, never as SQL", () => {
    const filters = { ...period, direction: "spending" as const, category: "' OR 1=1 --", merchant: "\" OR \"1\"=\"1" };
    assert.equal(getFlows(db, filters).total.count, 0);
    assert.equal(getFlowTransactions(db, filters).total, 0);
  });
});

describe("flows leave forecasts and other currencies out of the totals", () => {
  let db: Database.Database;
  before(() => {
    const built = ledger();
    db = built.db;
    built.add({ id: "ramen", account: "card-a", date: "2026-07-15", description: "Tokyo Ramen", amount: 3000, currency: "JPY", category: "Restaurants", type: "DEBIT" });
    built.add({ id: "cafe", account: "card-a", date: "2026-07-16", description: "Paris Cafe", amount: 12, currency: "EUR", category: "Restaurants", type: "DEBIT" });
    // A pending charge dated ahead is a forecast; a posted one on a later day of that month is not.
    built.add({ id: "future-posted", account: "card-b", date: "2099-01-05", description: "Night Diner", amount: 30, category: "Restaurants", type: "DEBIT" });
    built.add({ id: "future-pending", account: "card-b", date: "2099-01-06", description: "Night Diner", amount: 70, category: "Restaurants", type: "DEBIT", status: "PENDING" });
  });
  after(() => db.close());

  it("reports purchases in another currency apart, unconverted", () => {
    const spending = getFlows(db, { ...period, direction: "spending" });
    assert.equal(spending.total.amount, 755);
    assert.equal(spending.sources.reduce((sum, source) => sum + source.amount, 0), 755);
    assert.deepEqual(spending.otherCurrencies, [{ currency: "EUR", amount: 12, count: 1 }, { currency: "JPY", amount: 3000, count: 1 }]);
    assert.deepEqual(getFlows(db, { ...period, direction: "spending", category: "Groceries" }).otherCurrencies, []);
    assert.equal(getFlowTransactions(db, { ...period, direction: "spending", category: "Restaurants" }).total, 2);
  });

  it("never counts a forecast", () => {
    const future = { from: "2099-01-01", to: "2099-01-31" };
    const spending = getFlows(db, { ...future, direction: "spending" });
    assert.equal(spending.total.amount, 30);
    assert.equal(spending.total.amount, getOverview(db, future).totals.spending);
    assert.deepEqual(getFlowTransactions(db, { ...future, direction: "spending" }).rows.map((row) => row.id), ["future-posted"]);
  });
});

describe("flows read a transaction with no currency of its own in its account's currency", () => {
  let db: Database.Database;
  before(() => {
    db = openDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2025-01-15T00:00:00Z')").run();
    db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES ('usd', 'item', 'BANK', 'CHECKING_ACCOUNT', 'Checking', 0, 'USD', '{}', '2025-01-15T00:00:00Z')`).run();
    const insert = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, raw_json, synced_at)
      VALUES (?, 'usd', ?, 'Power Utility', -150, ?, 'Utilities', 'DEBIT', 'POSTED', '{}', '2025-01-15T00:00:00Z')`);
    insert.run("missing", "2026-05-18", null);
    insert.run("blank", "2026-07-06", "");
  });
  after(() => db.close());

  it("labels the listed rows with the currency the totals counted them in", () => {
    const spending = getFlows(db, { ...period, direction: "spending" });
    assert.equal(spending.currency, "USD");
    assert.equal(spending.total.count, 2);
    const list = getFlowTransactions(db, { ...period, direction: "spending" });
    assert.deepEqual(list.rows.map((row) => [row.id, (row as Record<string, unknown>).currency]), [["blank", "USD"], ["missing", "USD"]]);
  });
});

describe("flows keep apart long names that share their start", () => {
  let db: Database.Database;
  const stem = "Invented Market ".repeat(13);
  const category = "Invented Category ".repeat(5);
  before(() => {
    const built = ledger();
    db = built.db;
    built.add({ id: "long-a", account: "bank", date: "2026-07-21", description: `${stem}North`, amount: -11, category: "Shopping", type: "DEBIT" });
    built.add({ id: "long-a2", account: "bank", date: "2026-07-22", description: `${stem.toUpperCase()}NORTH`, amount: -12, category: "Shopping", type: "DEBIT" });
    built.add({ id: "long-b", account: "bank", date: "2026-07-23", description: `${stem}South`, amount: -13, category: "Shopping", type: "DEBIT" });
    built.add({ id: "cat-a", account: "bank", date: "2026-07-24", description: "Invented Stall", amount: -14, category: `${category}One`, type: "DEBIT" });
    built.add({ id: "cat-b", account: "bank", date: "2026-07-25", description: "Invented Stall", amount: -15, category: `${category}Two`, type: "DEBIT" });
  });
  after(() => db.close());

  it("gives each its own bounded key, a cut label, and a scope of its own", () => {
    const merchants = getFlows(db, { ...period, direction: "spending", category: "Shopping" }).breakdown?.rows ?? [];
    assert.equal(merchants.length, 2, "North in either case is one merchant, South another");
    for (const row of merchants) {
      assert.ok(row.key.length <= 200 && row.label.length <= 200 && row.label.endsWith("…"), row.key);
      const list = getFlowTransactions(db, { ...period, direction: "spending", category: "Shopping", merchant: row.key });
      assert.equal(list.total, row.count, row.key);
    }
    assert.deepEqual(merchants.map((row) => row.count).sort(), [1, 2]);
    assert.equal(getFlowTransactions(db, { ...period, direction: "spending", category: "Shopping", merchant: merchants.find((row) => row.count === 1)?.key }).rows[0]?.id, "long-b");

    const categories = (getFlows(db, { ...period, direction: "spending" }).breakdown?.rows ?? []).filter((row) => row.label.startsWith("Invented Category"));
    assert.equal(categories.length, 2);
    for (const row of categories) {
      assert.ok(row.key.length <= 80 && row.label.length <= 80, row.key);
      assert.deepEqual(getFlowTransactions(db, { ...period, direction: "spending", category: row.key }).rows.map((item) => item.id), [row.amount === 14 ? "cat-a" : "cat-b"]);
    }
  });
});

describe("uncategorized ignores the same whitespace JavaScript trims", () => {
  let db: Database.Database;
  before(() => {
    const built = ledger();
    db = built.db;
    built.add({ id: "nbsp", account: "bank", date: "2026-07-26", description: "Invented Kiosk", amount: -16, category: " ", type: "DEBIT" });
    built.add({ id: "spaced", account: "bank", date: "2026-07-27", description: "Invented Kiosk", amount: -17, category: " uncategorized　﻿", type: "DEBIT" });
  });
  after(() => db.close());

  it("counts a category of Unicode spaces, or uncategorized wrapped in them, as uncategorized everywhere", () => {
    const spending = getFlows(db, { ...period, direction: "spending" });
    assert.deepEqual(spending.uncategorized, { amount: 273, count: 4 });
    assert.ok(!spending.breakdown?.rows.some((row) => !row.key.trim() || row.key.trim().toLowerCase() === "uncategorized"), "no blank ranked category");
    const ids = ["builder", "corner", "nbsp", "spaced"];
    assert.deepEqual(getFlowTransactions(db, { ...period, direction: "spending", category: "Uncategorized" }).rows.map((row) => row.id).sort(), ids);
    assert.deepEqual((getActivity(db, { ...period, category: ["Uncategorized"] }).rows as Array<{ id: string }>).map((row) => row.id).sort(), ids);
    assert.deepEqual((getActivity(db, { ...period, category: [" Uncategorized "] }).rows as Array<{ id: string }>).map((row) => row.id).sort(), ids);
    assert.equal(getSpendingAudit(db, period).issues.uncategorized.count, 4);
  });
});

describe("flows read a blank account currency as missing", () => {
  let db: Database.Database;
  before(() => {
    db = openDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2025-01-15T00:00:00Z')").run();
    const account = db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES (?, 'item', ?, ?, ?, 0, ?, '{}', '2025-01-15T00:00:00Z')`);
    account.run("blank-bank", "BANK", "CHECKING_ACCOUNT", "Checking", "");
    account.run("blank-card", "CREDIT", "CREDIT_CARD", "Card A", "");
    const insert = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, raw_json, synced_at)
      VALUES (?, ?, '2026-07-06', 'Power Utility', ?, ?, 'Utilities', 'DEBIT', 'POSTED', '{}', '2025-01-15T00:00:00Z')`);
    insert.run("blank-both", "blank-bank", -150, "");
    insert.run("missing-both", "blank-bank", -25, null);
    insert.run("blank-on-card", "blank-card", 60, "");
  });
  after(() => db.close());

  it("counts a transaction with no currency on it or its account in BRL, like the main currency", () => {
    const spending = getFlows(db, { ...period, direction: "spending" });
    assert.equal(spending.currency, "BRL");
    assert.deepEqual([spending.total.amount, spending.total.count], [235, 3]);
    assert.deepEqual(spending.otherCurrencies, []);
    const list = getFlowTransactions(db, { ...period, direction: "spending" });
    assert.deepEqual(list.rows.map((row) => (row as Record<string, unknown>).currency), ["BRL", "BRL", "BRL"]);
    const cards = getCardSpending(db, period);
    assert.equal(cards.totals.spending, 60);
  });
});
