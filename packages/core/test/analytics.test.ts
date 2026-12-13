import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { cleanMerchant, detachInstalment, getActivity, getCardDetail, getCards, getCardSpending, getFlows, getOverview, getPayments, getPortfolio, getSpendingAudit } from "../src/analytics.js";
import { openDatabase } from "../src/database.js";
import { addLocalRule, addOwnerAlias } from "../src/local-rules.js";

describe("classification-aware financial analytics", () => {
  let db: Database.Database;

  before(() => {
    db = openDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-05T00:00:00Z')").run();
    const account = db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES (?, 'item', ?, ?, ?, ?, 'BRL', '{}', '2026-08-05T00:00:00Z')`);
    account.run("bank", "BANK", "CHECKING_ACCOUNT", "Checking", 1000);
    account.run("card", "CREDIT", "CREDIT_CARD", "Card", 100);
    const transaction = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, raw_json, synced_at) VALUES (?, ?, ?, ?, ?, 'BRL', ?, ?, 'POSTED', '{}', '2026-08-05T00:00:00Z')`);
    transaction.run("bank-expense", "bank", "2026-07-02", "Electric bill", -40, "Electricity", "DEBIT");
    transaction.run("bank-income", "bank", "2026-07-03", "Client deposit", 500, "Transfer - TED", "CREDIT");
    transaction.run("bank-transfer", "bank", "2026-07-04", "Move between accounts", -1000, "Same person transfer", "DEBIT");
    transaction.run("bank-transfer-in", "bank", "2026-07-04", "Transfer from my account", 2500, "Same person transfer", "CREDIT");
    transaction.run("ted-income", "bank", "2026-07-04", "TED recebida JOSE CARVALHO NETO", 500, "Same person transfer", "CREDIT");
    // A personal local rule says this exact received TED is income, not a transfer.
    addLocalRule(db, { description: "TED recebida JOSE CARVALHO NETO", accountType: "BANK", direction: "credit", classification: "income" });
    transaction.run("card-expense", "card", "2026-07-05", "Restaurant", 100, "Eating out", "DEBIT");
    transaction.run("card-refund", "card", "2026-07-06", "Restaurant refund", -10, "Eating out", "CREDIT");
    db.prepare(`INSERT INTO investments (id, item_id, type, subtype, name, balance, amount, amount_original, currency_code, raw_json, synced_at) VALUES ('investment', 'item', 'FIXED_INCOME', 'CDB', 'CDB', 200, 200, 180, 'BRL', '{}', '2026-08-05T00:00:00Z')`).run();
  });

  after(() => db.close());

  it("normalizes bank and credit-card direction without counting transfers", () => {
    const result = getOverview(db, { from: "2026-07-01", to: "2026-07-31" });
    assert.equal(result.totals.spending, 140);
    assert.equal(result.totals.income, 1010);
    assert.equal(result.totals.netCashFlow, 870);
    assert.equal(result.totals.expenseCount, 2);
    assert.equal(result.monthly[0].transfersIn, 2500);
    assert.equal(result.monthly[0].transfersOut, 1000);
  });

  it("keeps four-digit years when the comparison window crosses year 0100", () => {
    const result = getOverview(db, { to: "0100-01-01" });
    assert.deepEqual(result.comparison.period, { from: "0099-12-31", to: "0099-12-31" });
    assert.throws(() => getOverview(db, { to: "0000-01-01" }), { code: "VALIDATION_ERROR" });
  });

  it("calculates net worth from assets minus card and loan balances", () => {
    const result = getPortfolio(db);
    assert.deepEqual(result.summary, {
      cash: 1000,
      investments: 200,
      cardDebt: 100,
      loanDebt: 0,
      assets: 1200,
      liabilities: 100,
      netWorth: 1100,
    });
  });

  it("filters activity by multiple accounts, classifications, and categories", () => {
    const scope = { from: "2026-07-01", to: "2026-07-31" };
    // 2 expense + 3 income across both accounts (2 internal transfers excluded).
    assert.equal(getActivity(db, { ...scope, classification: ["expense", "income"] }).total, 5);
    // Both card rows (an expense and a refund), no bank rows.
    assert.equal(getActivity(db, { ...scope, accountId: ["card"] }).total, 2);
    assert.equal(getActivity(db, { ...scope, accountId: ["bank", "card"] }).total, 7);
    // "Eating out" appears only on the two card rows.
    assert.equal(getActivity(db, { ...scope, category: ["Eating out"] }).total, 2);
    // A single string still works (drill-down links pass one value).
    assert.equal(getActivity(db, { ...scope, classification: "expense" }).total, 2);
    const cardRow = getActivity(db, { ...scope, accountId: "card" }).rows[0] as Record<string, unknown>;
    assert.equal(cardRow.accountType, "CREDIT");
    assert.equal(cardRow.excludeFromSpending, 1, "the card refund is income and excluded from spending");
    assert.equal(cardRow.importedCategory, "Eating out");
  });

  it("paginates activity rows without changing the filtered total", () => {
    const first = getActivity(db, { from: "2026-07-01", to: "2026-07-31", limit: 2, offset: 0 });
    const second = getActivity(db, { from: "2026-07-01", to: "2026-07-31", limit: 2, offset: 2 });
    assert.equal(first.total, 7);
    assert.equal(second.total, 7);
    assert.equal(first.rows.length, 2);
    assert.equal(second.rows.length, 2);
    assert.notEqual((first.rows[0] as { id: string }).id, (second.rows[0] as { id: string }).id);
  });

});

describe("a card merchant's name without its instalment marker", () => {
  it("drops a trailing instalment marker after a space or a letter, never digits from inside a longer number", () => {
    for (const [text, merchant] of [["LOJA CANARIO 03/10", "LOJA CANARIO"], ["LOJA CANARIO 3/9", "LOJA CANARIO"], ["LOJA CANARIO\t01/12  ", "LOJA CANARIO"], ["LOJA CANARIO", "LOJA CANARIO"],
      ["Invented Shop 529.982.247/25", "Invented Shop 529.982.247/25"], ["Invented Shop 12345/67", "Invented Shop 12345/67"], ["Invented Shop A01/03", "Invented Shop A"],
      ["SOFA4/6", "SOFA"], ["SOFA 5/6", "SOFA"], ["Loja Ção12/12", "Loja Ção"], ["Invented Shop 529-982-247/25", "Invented Shop 529-982-247/25"], ["Invented Shop 12 34/56", "Invented Shop 12"],
      ["Invented Shop 2026/01/03", "Invented Shop 2026/01/03"], ["03/10", "03/10"], ["CAFE\u03012/6", "CAF\u00c9"], ["CAF\u00c92/6", "CAF\u00c9"]]) assert.equal(cleanMerchant(text), merchant, text);
  });

  it("round 7: sets a glued instalment marker apart, and after a digit only when the row's own instalment number and total state it", () => {
    // A number grouped like a CPF, built here so no line of the file holds one.
    const third = { number: 3, total: 10 }, grouped = `LOJA ${["111", "222", "333"].join(".")}-44`;
    for (const [text, instalment, detached, merchant] of [
      ["SILVA03/10", undefined, "SILVA 03/10", "SILVA"], ["LOJA 03/10", undefined, "LOJA 03/10", "LOJA"], ["LOJA", third, "LOJA", "LOJA"], ["03/10", third, "03/10", "03/10"],
      [`${grouped}03/10`, third, `${grouped} 03/10`, grouped], [`${grouped}3/10`, third, `${grouped} 3/10`, grouped],
      [`${grouped}03/10`, undefined, `${grouped}03/10`, `${grouped}03/10`], [`${grouped}03/10`, { number: 4, total: 10 }, `${grouped}03/10`, `${grouped}03/10`],
      [`${grouped}03/10`, { number: 3, total: 12 }, `${grouped}03/10`, `${grouped}03/10`], ["LOJA 13/10", third, "LOJA 13/10", "LOJA"],
      // A marker after a hyphen or a dot is taken, with that sign, only when the row's metadata states it.
      ["LOJA-03/10", third, "LOJA -03/10", "LOJA"], ["LOJA.3/10", third, "LOJA .3/10", "LOJA"], ["LOJA - 03/10", third, "LOJA - 03/10", "LOJA"], ["LOJA S.A. 03/10", third, "LOJA S.A. 03/10", "LOJA S.A."],
      ["LOJA-03/10", undefined, "LOJA-03/10", "LOJA-03/10"], ["LOJA-03/10", { number: 4, total: 10 }, "LOJA-03/10", "LOJA-03/10"], ["LOJA - 03/10", undefined, "LOJA - 03/10", "LOJA -"],
    ] as const) {
      assert.equal(detachInstalment(text, instalment), detached, text);
      assert.equal(cleanMerchant(text, instalment), merchant, text);
    }
  });

  it("round 8: sets a stated instalment marker apart in linear time, whatever whitespace or signs stand before it", () => {
    const third = { number: 3, total: 10 }, timed = (label: string, read: () => unknown) => {
      const started = performance.now();
      read();
      assert.ok(performance.now() - started < 1_000, `${label}: ${performance.now() - started} ms`);
    };
    const spaces = " ".repeat(100_000);
    for (const text of [`PADARIA${spaces}03/10`, `PADARIA${spaces}-${spaces}03/10`, `PADARIA${" -".repeat(50_000)}03/10`, `PADARIA${spaces}.03/10`, `${spaces}03/10`]) {
      timed(`clean ${text.slice(0, 12)}`, () => cleanMerchant(text, third));
      timed(`detach ${text.slice(0, 12)}`, () => detachInstalment(text, third));
    }
    // The reviewer's read: Spending's merchant breakdown, the marker confirmed by the row's own metadata.
    const db = openDatabase(":memory:");
    try {
      db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-05T00:00:00Z')").run();
      db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES ('visa', 'item', 'CREDIT', 'CREDIT_CARD', 'Visa', 0, 'BRL', ?, '2026-08-05T00:00:00Z')`)
        .run(JSON.stringify({ creditData: { creditLimit: 1000 } }));
      db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, raw_json, synced_at)
        VALUES ('long', 'visa', '2026-07-10', ?, 20, 'BRL', 'Bakery', 'DEBIT', 'POSTED', ?, '2026-08-05T00:00:00Z')`)
        .run(`PADARIA${" ".repeat(32_000)}03/10`, JSON.stringify({ creditCardMetadata: { installmentNumber: 3, totalInstallments: 10 } }));
      let rows: Array<[string, number]> = [];
      timed("Spending", () => { rows = getFlows(db, { from: "2026-07-01", to: "2026-07-31", direction: "spending", category: "Bakery" }).breakdown?.rows.map((row) => [row.label, row.count]) ?? []; });
      assert.deepEqual(rows, [["PADARIA", 1]]);
    } finally {
      db.close();
    }
  });

  it("round 8: keeps two merchants apart on Card Detail when only their raw descriptions name them, with the same instalment", () => {
    const db = openDatabase(":memory:");
    try {
      db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-05T00:00:00Z')").run();
      db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES ('visa', 'item', 'CREDIT', 'CREDIT_CARD', 'Visa', 0, 'BRL', ?, '2026-08-05T00:00:00Z')`)
        .run(JSON.stringify({ creditData: { creditLimit: 1000 } }));
      const insert = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, description_raw, amount, currency_code, category_name, transaction_type, status, raw_json, synced_at)
        VALUES (?, 'visa', '2026-07-10', NULL, ?, 20, 'BRL', 'Shopping', 'DEBIT', 'POSTED', ?, '2026-08-05T00:00:00Z')`);
      const metadata = JSON.stringify({ creditCardMetadata: { installmentNumber: 2, totalInstallments: 6 } });
      insert.run("bread", "Padaria-2/6", metadata);
      insert.run("pharmacy", "Farmacia-2/6", metadata);
      const detail = getCardDetail(db, "visa", { from: "2026-07-01", to: "2026-07-31" });
      assert.ok(detail);
      assert.deepEqual(detail.merchants.map((row) => [row.merchant, row.amount, row.count]).sort(), [["Farmacia", 20, 1], ["Padaria", 20, 1]]);
    } finally {
      db.close();
    }
  });

  // Round 6: the same name with its accented letter decomposed (E and U+0301) in some instalments and precomposed (É) in
  // the others groups as one too.
  // Round 7: a marker after a hyphen, a spaced hyphen or a dot, which the rows' own instalment number and total state.
  for (const [label, name, merchant] of [["SOFA", () => "SOFA", "SOFA"], ["CAFÉ, its accent decomposed or not", (n: number) => n % 2 ? "CAFE\u0301" : "CAF\u00c9", "CAF\u00c9"],
    ["LOJA-", () => "LOJA-", "LOJA"], ["LOJA - ", () => "LOJA - ", "LOJA"], ["LOJA.", () => "LOJA.", "LOJA"]] as const) {
    it(`round 5: groups instalments whose marker is glued to the name as one merchant on Spending and Cards, and one plan on Card Detail: ${label}`, () => {
      const db = openDatabase(":memory:");
      try {
        db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-05T00:00:00Z')").run();
        db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES ('visa', 'item', 'CREDIT', 'CREDIT_CARD', 'Visa', 0, 'BRL', ?, '2026-08-05T00:00:00Z')`)
          .run(JSON.stringify({ creditData: { creditLimit: 1000 } }));
        const insert = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, raw_json, synced_at)
          VALUES (?, 'visa', ?, ?, 200, 'BRL', 'Furniture', 'DEBIT', ?, ?, '2026-08-05T00:00:00Z')`);
        const part = (n: number, date: string, status: string) =>
          insert.run(`sofa-${n}`, date, `${name(n)}${n}/6`, status, JSON.stringify({ creditCardMetadata: { purchaseDate: "2026-05-02T00:00:00Z", totalInstallments: 6, installmentNumber: n } }));
        part(2, "2026-06-10", "POSTED");
        part(3, "2026-07-10", "POSTED");
        part(4, "2999-01-10", "PENDING");
        part(5, "2999-02-10", "PENDING");
        const period = { from: "2026-06-01", to: "2026-07-31" };
        const flows = getFlows(db, { ...period, direction: "spending", category: "Furniture" });
        assert.deepEqual(flows.breakdown?.rows.map((row) => [row.label, row.count]), [[merchant, 2]]);
        assert.deepEqual(getCardSpending(db, period).merchants.map((row) => [row.merchant, row.count]), [[merchant, 2]]);
        const detail = getCardDetail(db, "visa", period);
        assert.ok(detail);
        assert.deepEqual(detail.merchants.map((row) => [row.merchant, row.count]), [[merchant, 2]]);
        assert.equal(detail.installments.committedTotal, 400);
        assert.deepEqual(detail.installments.plans.map(({ description, totalInstallments, paid, remaining, remainingAmount }) => ({ description, totalInstallments, paid, remaining, remainingAmount })),
          [{ description: merchant, totalInstallments: 6, paid: 4, remaining: 2, remainingAmount: 400 }]);
      } finally {
        db.close();
      }
    });
  }
});

describe("credit-card deep-dive", () => {
  let db: Database.Database;

  before(() => {
    db = openDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-05T00:00:00Z')").run();
    const account = db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES (?, 'item', 'CREDIT', 'CREDIT_CARD', ?, ?, 'BRL', ?, '2026-08-05T00:00:00Z')`);
    account.run("visa", "Visa", 500, JSON.stringify({ creditData: { creditLimit: 1000, availableCreditLimit: 500, brand: "VISA", level: "GOLD", balanceDueDate: "2026-08-20T00:00:00Z", minimumPayment: 50 } }));
    // Dead card: zero limit and no activity, must be excluded from the picker.
    account.run("dead", "Dead card", 0, JSON.stringify({ creditData: { creditLimit: 0.01, availableCreditLimit: 0.01 } }));

    const txn = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, raw_json, synced_at) VALUES (?, 'visa', ?, ?, ?, 'BRL', ?, 'DEBIT', ?, ?, '2026-08-05T00:00:00Z')`);
    txn.run("visa-food", "2026-07-10", "Restaurant", 100, "Eating out", "POSTED", "{}");
    txn.run("visa-shop", "2026-07-12", "Store", 60, "Shopping", "POSTED", "{}");
    txn.run("visa-late", "2026-08-02", "Fuel station", 50, "Fuel", "POSTED", JSON.stringify({ creditCardMetadata: { purchaseDate: "2026-07-29T12:00:00Z" } }));
    // Two remaining installments of one plan, dated far in the future so they always count as committed.
    const inst = (n: number, monthTag: string) => JSON.stringify({ creditCardMetadata: { purchaseDate: "2026-06-01T00:00:00Z", totalInstallments: 6, installmentNumber: n, billForecastDate: monthTag } });
    txn.run("visa-inst-4", "2999-01-15", "Sofa Store 4/6", 200, "Shopping", "PENDING", inst(4, "2999-01"));
    txn.run("visa-inst-5", "2999-02-15", "Sofa Store 5/6", 200, "Shopping", "PENDING", inst(5, "2999-02"));
    // Charges ahead whose count is 1, as a number and as text: neither is an installment plan.
    txn.run("visa-once-number", "2999-03-15", "Single Charge", 70, "Shopping", "PENDING", JSON.stringify({ creditCardMetadata: { totalInstallments: 1 } }));
    txn.run("visa-once-text", "2999-03-16", "Single Charge", 80, "Shopping", "PENDING", JSON.stringify({ creditCardMetadata: { totalInstallments: "1" } }));
    txn.run("visa-odd", "2999-03-17", "Odd Charge", 90, "Shopping", "PENDING", JSON.stringify({ creditCardMetadata: { totalInstallments: "abc" } }));

    db.prepare(`INSERT INTO bills (id, account_id, due_date, total_amount, currency_code, raw_json, synced_at) VALUES ('bill1', 'visa', '2026-07-05T00:00:00Z', 160, 'BRL', '{}', '2026-08-05T00:00:00Z')`).run();
  });

  after(() => db.close());

  it("lists active cards with utilization and hides dead cards", () => {
    const { cards } = getCards(db);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].id, "visa");
    assert.equal(cards[0].used, 500);
    assert.equal(cards[0].utilization, 50);
    assert.equal(cards[0].brand, "VISA");
  });

  it("scopes spending, categories, and statements to the card", () => {
    const detail = getCardDetail(db, "visa", { from: "2026-07-01", to: "2026-07-31" });
    assert.ok(detail);
    assert.equal(detail.totals.spending, 160);
    assert.equal(detail.totals.txnCount, 2);
    assert.equal(detail.totals.avgTxn, 80);
    assert.deepEqual(detail.categories.map((c) => c.category), ["Eating out", "Shopping"]);
    assert.equal(detail.statements.length, 1);
    assert.equal(detail.statements[0].amount, 160);
  });

  it("summarizes installment plans by remaining count, not by forecast month", () => {
    const detail = getCardDetail(db, "visa", { from: "2026-07-01", to: "2026-07-31" });
    assert.ok(detail);
    assert.equal(detail.installments.committedTotal, 400);
    assert.equal(detail.installments.plans.length, 1);
    const plan = detail.installments.plans[0];
    assert.equal(plan.description, "Sofa Store");
    assert.equal(plan.totalInstallments, 6);
    assert.equal(plan.paid, 4);
    assert.equal(plan.remaining, 2);
    assert.equal(plan.perInstallment, 200);
    assert.equal(plan.remainingAmount, 400);
  });

  it("returns null for an unknown card id", () => {
    assert.equal(getCardDetail(db, "nope", {}), null);
  });

});

describe("PIX deep-dive", () => {
  let db: Database.Database;

  before(() => {
    db = openDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-05T00:00:00Z')").run();
    // The owner's name, as it appears on self-transfers, lives in identities.
    db.prepare("INSERT INTO identities (id, item_id, full_name, raw_json, synced_at) VALUES ('me', 'item', 'JOSE CARVALHO NETO', '{}', '2026-08-05T00:00:00Z')").run();
    db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'CHECKING_ACCOUNT', 'Checking', 1000, 'BRL', '{}', '2026-08-05T00:00:00Z')`).run();

    const txn = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, operation_type, payment_data_json, raw_json, synced_at) VALUES (?, 'bank', ?, ?, ?, 'BRL', ?, ?, 'POSTED', ?, ?, '{}', '2026-08-05T00:00:00Z')`);
    const receiver = (name: string) => JSON.stringify({ receiver: { name } });
    const payer = (name: string) => JSON.stringify({ payer: { name } });
    // Outgoing PIX: two external purchases (expense) and one self-transfer.
    txn.run("pix-shop", "2026-07-10", "Loja Central", -200, "Shopping", "DEBIT", "PIX", receiver("LOJA CENTRAL"));
    txn.run("pix-bakery", "2026-07-11", "Padaria", -50, "Shopping", "DEBIT", "PIX", receiver("PADARIA"));
    txn.run("pix-self-out", "2026-07-12", "Move to savings", -1000, "Transfer - PIX", "DEBIT", "PIX", receiver("JOSE CARVALHO NETO"));
    // Incoming PIX: one external, one from myself.
    txn.run("pix-client-in", "2026-07-13", "Client payment", 300, "Transfer - PIX", "CREDIT", "PIX", payer("CLIENTE Y"));
    txn.run("pix-self-in", "2026-07-14", "Move from savings", 800, "Transfer - PIX", "CREDIT", "PIX", payer("JOSE CARVALHO NETO"));
    // A TED row that must never leak into PIX figures or the rail-filtered activity.
    txn.run("ted-out", "2026-07-15", "TED payment", -400, "Shopping", "DEBIT", "TED", receiver("SUPPLIER"));
  });

  after(() => db.close());

  it("totals PIX flow and isolates external outgoing money", () => {
    const p = getPayments(db, { from: "2026-07-01", to: "2026-07-31" });
    assert.equal(p.totals.sent, 1250);
    assert.equal(p.totals.received, 1100);
    assert.equal(p.totals.net, -150);
    assert.equal(p.totals.count, 5);
    assert.equal(p.totals.externalSent, 250);
  });

  it("excludes self-transfers from the counterparty leaderboards", () => {
    const p = getPayments(db, { from: "2026-07-01", to: "2026-07-31" });
    assert.deepEqual(p.topPayees.map((r) => r.party), ["LOJA CENTRAL", "PADARIA"]);
    assert.equal(p.topPayees[0].amount, 200);
    assert.deepEqual(p.topSenders.map((r) => r.party), ["CLIENTE Y"]);
    assert.equal(p.topSenders[0].amount, 300);
  });

  it("splits outflow by intent and reports PIX spending by category", () => {
    const p = getPayments(db, { from: "2026-07-01", to: "2026-07-31" });
    const split = Object.fromEntries(p.outflowSplit.map((s) => [s.name, s.value]));
    assert.equal(split["Spending"], 250);
    assert.equal(split["To myself"], 1000);
    assert.equal(p.spendingByCategory.length, 1);
    assert.equal(p.spendingByCategory[0].category, "Shopping");
    assert.equal(p.spendingByCategory[0].amount, 250);
    assert.equal(p.spendingByCategory[0].count, 2);
  });

  it("filters activity to a single rail without leaking other rails", () => {
    const pix = getActivity(db, { from: "2026-07-01", to: "2026-07-31", rail: "PIX" });
    assert.equal(pix.total, 5);
    assert.ok(pix.rows.every((r) => (r as { id: string }).id.startsWith("pix-")));
    const unfiltered = getActivity(db, { from: "2026-07-01", to: "2026-07-31" });
    assert.equal(unfiltered.total, 6);
  });

});

describe("spending precision audit", () => {
  let db: Database.Database;

  before(() => {
    db = openDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-20')").run();
    db.prepare("INSERT INTO identities (id, item_id, full_name, raw_json, synced_at) VALUES ('me', 'item', 'OWNER NAME', '{}', '2026-08-20')").run();
    db.prepare("INSERT INTO accounts (id, item_id, type, name, currency_code, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', 'BRL', '{}', '2026-08-20')").run();
    db.prepare("INSERT INTO accounts (id, item_id, type, name, currency_code, raw_json, synced_at) VALUES ('usd', 'item', 'BANK', 'USD wallet', 'USD', '{}', '2026-08-20')").run();
    const insert = db.prepare(`INSERT INTO transactions
      (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, operation_type, payment_data_json, raw_json, synced_at)
      VALUES (?, ?, '2026-08-10', ?, ?, ?, ?, 'DEBIT', 'POSTED', ?, ?, '{}', '2026-08-20')`);
    insert.run("unknown", "bank", "Mystery posto", -100, "BRL", "Uncategorized", null, "{}");
    insert.run("excluded", "bank", "Reimbursable meal", -50, "BRL", "Eating out", null, "{}");
    insert.run("external-transfer", "bank", "Pix enviado", -80, "BRL", "Transfer - PIX", "PIX", JSON.stringify({ receiver: { name: "POSTO XYZ" } }));
    insert.run("self-expense", "bank", "Pix to me", -40, "BRL", "Shopping", "PIX", JSON.stringify({ receiver: { name: "OWNER NAME" } }));
    insert.run("card-payment", "bank", "Pagamento fatura Visa", -300, "BRL", "Uncategorized", null, "{}");
    insert.run("foreign", "usd", "Fuel abroad", -10, "USD", "Fuel", null, "{}");
    db.prepare("INSERT INTO transaction_overrides (transaction_id, exclude_from_spending, updated_at) VALUES ('excluded', 1, '2026-08-20')").run();
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES ('2026-08-20', '2026-08-20', 'completed', '[]')").run();
  });

  after(() => db.close());

  it("audit regressions: the spending audit inherits a missing currency from the account", () => {
    const savepoint = db.transaction(() => {
      db.prepare("UPDATE transactions SET currency_code=NULL WHERE id='foreign'").run();
      const audit = getSpendingAudit(db, { from: "2026-08-01", to: "2026-08-31" });
      db.prepare("UPDATE transactions SET currency_code='USD' WHERE id='foreign'").run();
      return audit.summary.totalsByCurrency;
    });
    assert.deepEqual(savepoint().map((row) => (row as { currency: string }).currency), ["BRL", "USD"]);
  });

  it("separates spending-audit totals by currency", () => {
    const audit = getSpendingAudit(db, { from: "2026-08-01", to: "2026-08-31" });
    assert.deepEqual(audit.summary.totalsByCurrency.map((row) => [
      (row as { currency: string }).currency,
      (row as { spendingAmount: number }).spendingAmount,
    ]), [["BRL", 520], ["USD", 10]]);
  });

  it("returns exact issue totals and bounded evidence samples", () => {
    const audit = getSpendingAudit(db, { from: "2026-08-01", to: "2026-08-31" });
    assert.equal(audit.issues.uncategorized.count, 3);
    assert.equal(audit.issues.excludedExpenses.count, 1);
    assert.equal(audit.issues.externalPixOutsideSpending.count, 0);
    assert.equal(audit.issues.selfPixAsSpending.count, 1);
    assert.equal(audit.issues.possibleCardPayments.count, 1);
    assert.equal(audit.dataThrough, "2026-08-10");
    assert.ok(audit.warnings.length >= 3);
    assert.deepEqual(audit.issues.uncategorized.sample.map((row) => (row as { id: string }).id).sort(), ["card-payment", "external-transfer", "unknown"]);
    // The sample stops at 20 rows while the count stays exact.
    db.exec("SAVEPOINT many");
    try {
      const insert = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, raw_json, synced_at)
        VALUES (?, 'bank', '2026-08-11', 'Unknown shop', -5, 'BRL', 'Uncategorized', 'DEBIT', 'POSTED', '{}', '2026-08-20')`);
      for (let index = 0; index < 25; index++) insert.run(`extra-${index}`);
      const many = getSpendingAudit(db, { from: "2026-08-01", to: "2026-08-31" }).issues.uncategorized;
      assert.equal(many.count, 28);
      assert.equal(many.sample.length, 20);
    } finally { db.exec("ROLLBACK TO many; RELEASE many"); }
  });
});

describe("self detection in PIX and audit analytics matches the classification view", () => {
  let db: Database.Database;

  before(() => {
    db = openDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-20')").run();
    // Invented owner: unaccented full name, a social name, and one ledger alias.
    db.prepare("INSERT INTO identities (id, item_id, full_name, social_name, raw_json, synced_at) VALUES ('me', 'item', 'JOSE CARVALHO NETO', 'Zeca Carvalho', '{}', '2026-08-20')").run();
    addOwnerAlias(db, "J C Neto Pagamentos");
    db.prepare("INSERT INTO accounts (id, item_id, type, name, currency_code, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', 'BRL', '{}', '2026-08-20')").run();
    const insert = db.prepare(`INSERT INTO transactions
      (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, operation_type, payment_data_json, raw_json, synced_at)
      VALUES (?, 'bank', '2026-08-10', ?, ?, 'BRL', ?, ?, 'POSTED', 'PIX', ?, '{}', '2026-08-20')`);
    const receiver = (name: string) => JSON.stringify({ receiver: { name } });
    const payer = (name: string) => JSON.stringify({ payer: { name } });
    insert.run("accent-out", "Move money", -100, "Transfer - PIX", "DEBIT", receiver("José Carvalho Neto"));
    insert.run("alias-out", "Move money", -200, "Transfer - PIX", "DEBIT", receiver("j c neto pagamentos"));
    insert.run("social-out", "Pix to me", -300, "Shopping", "DEBIT", receiver(" ZECA CARVALHO "));
    insert.run("external-out", "Pix enviado", -50, "Shopping", "DEBIT", receiver("OTHER PERSON"));
    insert.run("accent-in", "Move money back", 400, "Transfer - PIX", "CREDIT", payer("JOSÉ CARVALHO NETO"));
    insert.run("client-in", "Client payment", 70, "Transfer - PIX", "CREDIT", payer("CLIENT"));
  });

  after(() => db.close());

  it("treats accented names, social names and aliases as the owner in the PIX summary", () => {
    const view = db.prepare("SELECT id, classification FROM classified_transactions WHERE id IN ('accent-out', 'alias-out')").all();
    assert.deepEqual(view, [{ id: "accent-out", classification: "internal_transfer" }, { id: "alias-out", classification: "internal_transfer" }]);
    const p = getPayments(db, { from: "2026-08-01", to: "2026-08-31" });
    assert.equal(p.totals.externalSent, 50);
    assert.deepEqual(p.topPayees.map((r) => r.party), ["OTHER PERSON"]);
    assert.deepEqual(p.topSenders.map((r) => r.party), ["CLIENT"]);
    const split = Object.fromEntries(p.outflowSplit.map((s) => [s.name, s.value]));
    assert.deepEqual(split, { Spending: 350, "To myself": 300 });
  });

  it("does not flag the view's self-transfers as external PIX and catches self PIX counted as spending", () => {
    const audit = getSpendingAudit(db, { from: "2026-08-01", to: "2026-08-31" });
    assert.equal(audit.issues.externalPixOutsideSpending.count, 0);
    assert.equal(audit.issues.selfPixAsSpending.count, 1);
    assert.deepEqual(audit.issues.selfPixAsSpending.sample.map((row) => (row as { id: string }).id), ["social-out"]);
  });
});

describe("card spending across every card", () => {
  let db: Database.Database;
  const period = { from: "2026-05-01", to: "2026-07-31" };

  before(() => {
    db = openDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-05T00:00:00Z')").run();
    const account = db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES (?, 'item', ?, ?, ?, 0, 'BRL', '{}', '2026-08-05T00:00:00Z')`);
    account.run("visa", "CREDIT", "CREDIT_CARD", "Visa");
    account.run("master", "CREDIT", "CREDIT_CARD", "Master");
    account.run("amex", "CREDIT", "CREDIT_CARD", "Amex");
    account.run("checking", "BANK", "CHECKING_ACCOUNT", "Checking");
    const txn = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, raw_json, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', '{}', '2026-08-05T00:00:00Z')`);
    const buy = (id: string, card: string, date: string, description: string, amount: number, category: string, currency = "BRL") =>
      txn.run(id, card, date, description, amount, currency, category, "DEBIT");
    buy("stream-5", "visa", "2026-05-03", "Streaming Co", 50, "Digital services");
    buy("stream-6", "visa", "2026-06-03", "Streaming Co", 50, "Digital services");
    buy("stream-7", "visa", "2026-07-03", "Streaming Co", 50, "Digital services");
    buy("dinner", "visa", "2026-06-12", "Restaurant", 100, "Eating out");
    buy("market-5", "master", "2026-05-20", "Market", 200, "Groceries");
    buy("market-7", "master", "2026-07-20", "Market", 150, "Groceries");
    buy("interest", "master", "2026-06-08", "ENCARGOS DE ROTATIVO", 40, "Bank fees");
    buy("iof", "master", "2026-07-21", "CUSTO TRANS. EXTERIOR-IOF", 10, "Tax on financial operations");
    buy("ramen", "master", "2026-07-15", "Tokyo Ramen", 3000, "Eating out", "JPY");
    buy("sofa", "visa", "2026-07-25", "LOJA MOVEIS PARCELADO SEM JUROS", 0, "Shopping");
    buy("fine", "visa", "2026-07-26", "DETRAN MULTA", 0, "Services");
    // Late on July 31st in Brasília is already August in UTC, where the period filter puts it.
    buy("late-night", "master", "2026-07-31T22:00:00-03:00", "Market", 0, "Groceries");
    // Two plastics on the Master account; Pluggy lists 9999 as an additional card.
    db.prepare(`UPDATE accounts SET raw_json = '{"creditData":{"additionalCards":[{"number":"9999"}]}}' WHERE id = 'master'`).run();
    db.prepare(`UPDATE transactions SET raw_json = '{"creditCardMetadata":{"cardNumber":"1111"}}' WHERE id = 'market-5'`).run();
    db.prepare(`UPDATE transactions SET raw_json = '{"creditCardMetadata":{"cardNumber":"9999"}}' WHERE id = 'market-7'`).run();
    const bill = db.prepare(`INSERT INTO bills (id, account_id, due_date, total_amount, currency_code, raw_json, synced_at) VALUES (?, ?, ?, ?, 'BRL', '{}', '2026-08-05T00:00:00Z')`);
    bill.run("master-jun", "master", "2026-06-10T00:00:00Z", 300);
    bill.run("visa-jun", "visa", "2026-06-10T00:00:00Z", 200);
    bill.run("visa-jul", "visa", "2026-07-10T00:00:00Z", 100);
    bill.run("master-aug", "master", "2026-08-10T00:00:00Z", 999);
    // Billed for an earlier month's purchase, with nothing bought in the period.
    bill.run("amex-jul", "amex", "2026-07-05T00:00:00Z", 80);
    buy("before", "visa", "2026-04-10", "Restaurant", 300, "Eating out");
    txn.run("payment", "visa", "2026-06-20", "Credit card payment", 500, "BRL", "Credit card payment", "CREDIT");
    txn.run("bank-buy", "checking", "2026-06-01", "Market", 999, "BRL", "Groceries", "DEBIT");
  });

  after(() => db.close());

  it("adds purchases of every card in the cards' currency only", () => {
    const result = getCardSpending(db, period);
    assert.equal(result.currency, "BRL");
    assert.equal(result.totals.spending, 650);
    assert.equal(result.totals.count, 10);
    // 650 over the 92 days of May to July, in average-length months.
    assert.equal(result.totals.monthlyAverage, 215.05);
    assert.equal(result.totals.previousSpending, 300);
    assert.equal(result.totals.deltaPct, 117);
    assert.deepEqual(result.cards.map((card) => [card.id, card.spending]), [["master", 400], ["visa", 250], ["amex", 0]]);
    assert.deepEqual(result.monthly.map((month) => [month.month, month.total]), [["2026-05", 250], ["2026-06", 190], ["2026-07", 210]]);
    assert.deepEqual(result.monthly[1].byCard, { visa: 150, master: 40 });
    assert.deepEqual(result.foreign, [{ currency: "JPY", amount: 3000, count: 1, firstDate: "2026-07-15", lastDate: "2026-07-15" }]);
  });

  it("separates issuer fees and revolving interest from merchants", () => {
    const result = getCardSpending(db, period);
    assert.equal(result.totals.fees, 50);
    assert.equal(result.totals.interest, 40);
    assert.deepEqual(result.fees.map((fee) => [fee.description, fee.interest]), [["ENCARGOS DE ROTATIVO", true], ["CUSTO TRANS. EXTERIOR-IOF", false]]);
    assert.deepEqual(result.merchants.slice(0, 3).map((merchant) => merchant.merchant), ["Market", "Streaming Co", "Restaurant"]);
    assert.ok(result.merchants.some((merchant) => merchant.merchant === "LOJA MOVEIS PARCELADO SEM JUROS"));
    assert.ok(result.merchants.some((merchant) => merchant.merchant === "DETRAN MULTA"));
    assert.deepEqual(result.categories.slice(0, 5).map((category) => category.category), ["Groceries", "Digital services", "Eating out", "Bank fees", "Tax on financial operations"]);
  });

  it("calls a merchant recurring only when it is charged across enough months", () => {
    const result = getCardSpending(db, period);
    assert.equal(result.recurringMonths, 2);
    assert.deepEqual(result.recurring.map((charge) => [charge.merchant, charge.months]), [["Market", 2], ["Streaming Co", 3]]);
    assert.deepEqual(result.recurring[1], { merchant: "Streaming Co", months: 3, count: 3, amount: 150, monthlyAverage: 50, lastDate: "2026-07-03" });
  });

  it("reports the statements falling due in the period, by card", () => {
    const result = getCardSpending(db, period);
    assert.equal(result.totals.statements, 680);
    assert.deepEqual(result.statements, [
      { month: "2026-06", total: 500, byCard: { master: 300, visa: 200 } },
      { month: "2026-07", total: 180, byCard: { amex: 80, visa: 100 } },
    ]);
  });

  it("splits each card account into its plastics and marks additional cards", () => {
    const master = getCardSpending(db, period).plastics.filter((plastic) => plastic.accountId === "master");
    assert.deepEqual(master.map((plastic) => [plastic.number, plastic.additional, plastic.spending]), [["1111", false, 200], ["9999", true, 150], [null, false, 50]]);
  });

  it("reads a card tail sent as a JSON number like the same tail sent as text", () => {
    const plastics = () => getCardSpending(db, period).plastics.filter((plastic) => plastic.accountId === "master").map((plastic) => [plastic.number, plastic.additional, plastic.spending]);
    const asText = plastics();
    const set = (sql: string) => db.prepare(sql).run();
    try {
      set(`UPDATE accounts SET raw_json = '{"creditData":{"additionalCards":[{"number":9999}]}}' WHERE id = 'master'`);
      set(`UPDATE transactions SET raw_json = '{"creditCardMetadata":{"cardNumber":1111}}' WHERE id = 'market-5'`);
      set(`UPDATE transactions SET raw_json = '{"creditCardMetadata":{"cardNumber":9999}}' WHERE id = 'market-7'`);
      assert.deepEqual(plastics(), asText);
    } finally {
      set(`UPDATE accounts SET raw_json = '{"creditData":{"additionalCards":[{"number":"9999"}]}}' WHERE id = 'master'`);
      set(`UPDATE transactions SET raw_json = '{"creditCardMetadata":{"cardNumber":"1111"}}' WHERE id = 'market-5'`);
      set(`UPDATE transactions SET raw_json = '{"creditCardMetadata":{"cardNumber":"9999"}}' WHERE id = 'market-7'`);
    }
  });

  it("keeps a card's detail totals in the card's own currency", () => {
    const detail = getCardDetail(db, "master", period);
    assert.ok(detail);
    assert.equal(detail.totals.spending, 400);
    assert.equal(detail.totals.txnCount, 4);
  });

  it("audit regressions: a single card reports the foreign purchases it excluded", () => {
    const detail = getCardDetail(db, "master", period);
    assert.ok(detail);
    assert.ok("foreign" in detail);
    assert.deepEqual(detail.foreign, getCardSpending(db, period).foreign);
  });

  it("audit regressions: monthly buckets in overview stay within the selected month", () => {
    const august = getOverview(db, { from: "2026-08-01", to: "2026-08-31" });
    assert.deepEqual(august.monthly.map((row) => row.month), ["2026-08"]);
  });

  it("buckets a purchase in the month the period filter puts it in", () => {
    const august = getCardSpending(db, { from: "2026-08-01", to: "2026-08-31" });
    assert.equal(august.totals.count, 1);
    assert.deepEqual(august.monthly.map((month) => [month.month, month.byCard]), [["2026-08", { master: 0 }]]);
  });
});
