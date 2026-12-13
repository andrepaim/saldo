import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getActivity, getCardDetail, getCardSpending, getFlows, getOverview, getPayments, getSpendingAudit } from "@saldo/core/analytics";
import { getCategorySummary, getMerchantSummary } from "@saldo/core/categories";
import type { SqliteDatabase } from "@saldo/core/database";
import { openEngineDatabase } from "../src/database.js";
import { assignPlanProject, assignPlanTransaction, createPlanLine, ensurePlanMonth, getPlan, ignorePlanTransaction, updatePlanLine } from "../src/plan.js";

const august = "2026-08";
const later = ["2026-09", "2026-10", "2026-11", "2026-12"];
const editOrders = ["AON", "ANO", "OAN", "ONA", "NAO", "NOA"];

describe("recurring rent is independent of preview and edit order", () => {
  for (let mask = 0; mask < 16; mask++) {
    const preview = later.filter((_, index) => mask & (1 << index));
    for (const order of editOrders) {
      it(`previews ${preview.join(", ") || "none"}, then edits ${order}`, () => {
        const db = openEngineDatabase(":memory:");
        try {
          for (const month of preview) ensurePlanMonth(db, month);
          const rent = createPlanLine(db, august, { name: "Rent", direction: "expense", amount: 500 });
          function occurrence(month: string) {
            const plan = getPlan(db, month, { asOf: "2027-01-01" });
            assert.equal(plan.lines.length, 1, month);
            assert.equal(plan.lines[0].seriesId, rent.seriesId, month);
            assert.equal(plan.summary.plannedExpenses, plan.lines[0].currentAmount, month);
            return plan.lines[0];
          }
          for (const edit of order) {
            if (edit === "A") updatePlanLine(db, rent.id, { amount: 650 }, "future");
            if (edit === "O") updatePlanLine(db, occurrence("2026-10").id, { amount: 750 }, "future");
            if (edit === "N") updatePlanLine(db, occurrence("2026-11").id, { name: "Temporary", dueDay: 9 }, "month");
          }
          // A fixed oracle catches both order dependence and systematically wrong propagation.
          assert.deepEqual([august, ...later].map((month) => {
            const { name, currentAmount, dueDay } = occurrence(month);
            return [name, currentAmount, dueDay];
          }), [
            ["Rent", 650, null], ["Rent", 650, null], ["Rent", 750, null],
            ["Temporary", 750, 9], ["Rent", 750, null],
          ]);
        } finally { db.close(); }
      });
    }
  }
});

function unsignedSetting(name: string, fallback: number, min: number) {
  const value = process.env[name] ?? String(fallback);
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > 0xffff_ffff) {
    throw new Error(`${name} must be an integer between ${min} and 4294967295.`);
  }
  return Number(value);
}

const seed = unsignedSetting("SALDO_TEST_SEED", 20261213, 0);
const cases = unsignedSetting("SALDO_PROPERTY_CASES", 12, 1);

// Numerical Recipes LCG. Use the high bits, and keep seed zero valid.
function generator(state: number) {
  return (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state * limit / 0x1_0000_0000);
  };
}

type Movement = {
  id: string;
  day: number;
  cents: number;
  currency: string;
  account: "bank" | "card" | "wallet";
  kind: "expense" | "income" | "excluded" | "investment" | "payment";
  rail: string | null;
};

function generateLedger(db: SqliteDatabase, random: (limit: number) => number) {
  const year = 2023 + random(4), calendarMonth = 1 + random(12);
  const days = new Date(Date.UTC(year, calendarMonth, 0)).getUTCDate();
  const month = `${year}-${String(calendarMonth).padStart(2, "0")}`;
  const period = { from: `${month}-01`, to: `${month}-${days}` };
  db.exec(`
    INSERT INTO items (id,raw_json,synced_at) VALUES ('fixture','{}','2027-01-01');
    INSERT INTO accounts (id,item_id,type,name,currency_code,raw_json,synced_at) VALUES
      ('bank','fixture','BANK','Checking',NULL,'{}','2027-01-01'),
      ('card','fixture','CREDIT','Card','BRL','{}','2027-01-01'),
      ('wallet','fixture','BANK','Wallet',' eur ','{}','2027-01-01');`);
  const insert = db.prepare(`INSERT INTO transactions
    (id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,operation_type,status,raw_json,synced_at)
    VALUES (?,?,?,?,?,?,?,?,?,'POSTED','{}','2027-01-01')`);
  const rows: Movement[] = [];
  function add(id: string, account: Movement["account"], kind: Movement["kind"], code: string | null) {
    const day = 1 + random(days);
    const cents = 1 + random(100_000);
    const currency = code?.trim().toUpperCase() || (account === "wallet" ? "EUR" : "BRL");
    const rail = account === "card" ? null : ["pix", "PIX", "ted", "BOLETO", "DOC"][random(5)];
    const category = kind === "investment" ? "Investments" : kind === "payment" ? "Credit card payment"
      : kind === "income" ? "Salary" : ["Groceries", "Services", "Pharmacy"][random(3)];
    const direction = kind === "income" ? "CREDIT" : "DEBIT";
    const sign = (direction === "DEBIT") === (account === "card") ? 1 : -1;
    // A fractional cent is deliberately below half, so the independent integer oracle is exact.
    const amount = sign * (cents / 100 + random(5) / 1000);
    insert.run(id, account, `${month}-${String(day).padStart(2, "0")}`, category, amount, code, category, direction, rail);
    if (kind === "excluded") db.prepare(`INSERT INTO transaction_overrides (transaction_id,exclude_from_spending,updated_at)
      VALUES (?,1,'2027-01-01')`).run(id);
    rows.push({ id, day, cents, currency, account, kind, rail: rail?.toUpperCase() ?? null });
  }
  add("salary", "bank", "income", null);
  add("named", "bank", "expense", " ");
  add("project", "card", "expense", null);
  add("ignored", "bank", "expense", "BRL");
  add("excluded", "bank", "excluded", null);
  add("foreign", "wallet", "expense", "\t");
  add("abroad", "card", "expense", " usd ");
  const count = 5 + random(16);
  for (let i = 0; i < count; i++) {
    const account = (["bank", "card", "wallet"] as const)[random(3)];
    const kind = (["expense", "expense", "income", "investment", "excluded", "payment"] as const)[random(6)];
    add(`extra-${i}`, account, kind, [null, " ", "brl", "EUR", "USD"][random(5)]);
  }
  return { month, period, rows };
}

const sum = (rows: Movement[]) => rows.reduce((total, row) => total + row.cents, 0);
const cents = (amount: number) => Math.round(100 * amount);

function verifyReports(db: SqliteDatabase, { period, rows, month }: ReturnType<typeof generateLedger>) {
  const overview = getOverview(db, period);
  const audit = getSpendingAudit(db, period).summary.totalsByCurrency as Array<{ currency: string; spendingAmount: number; excludedAmount: number }>;
  const spending = getFlows(db, { ...period, direction: "spending" });
  const income = getFlows(db, { ...period, direction: "income" });
  const payments = getPayments(db, period);
  const categories = getCategorySummary(db, period.from, period.to);
  const merchants = getMerchantSummary(db, period);
  const cards = getCardSpending(db, period);
  const card = getCardDetail(db, "card", period)!;
  assert.equal(overview.currency, "BRL");
  assert.deepEqual(card.foreign, cards.foreign);
  const pix = getActivity(db, { ...period, rail: "pIx" }).rows as Array<{ id: string }>;
  assert.deepEqual(pix.map((row) => row.id).sort(), rows.filter((row) => row.rail === "PIX").map((row) => row.id).sort());
  for (const currency of ["BRL", "EUR", "USD"]) {
    const local = rows.filter((row) => row.currency === currency);
    const expenses = sum(local.filter((row) => row.kind === "expense"));
    const earnings = sum(local.filter((row) => row.kind === "income"));
    const excluded = sum(local.filter((row) => row.kind === "excluded"));
    const report = [overview, ...overview.otherCurrencies].find((row) => row.currency === currency)!;
    assert.deepEqual(report.monthly.map((row) => row.month), [month]);
    assert.deepEqual([report.totals.spending, report.totals.income, report.totals.netCashFlow].map(cents),
      [expenses, earnings, earnings - expenses], currency);
    const audited = audit.find((row) => row.currency === currency)!;
    assert.deepEqual([cents(audited.spendingAmount), cents(audited.excludedAmount)], [expenses, excluded]);
    for (const groups of [categories, merchants] as Array<Array<{ currency: string; spendingAmount: number }>>) {
      assert.equal(groups.filter((row) => row.currency === currency).reduce((total, row) => total + cents(row.spendingAmount), 0), expenses);
    }
    for (const [flow, expected] of [[spending, expenses], [income, earnings]] as const) {
      const amount = flow.currency === currency ? flow.total.amount : flow.otherCurrencies.find((row) => row.currency === currency)?.amount ?? 0;
      assert.equal(cents(amount), expected, `${currency} ${flow.direction}`);
    }
    const purchases = sum(local.filter((row) => row.account === "card" && row.kind === "expense"));
    const billed = cards.currency === currency ? cards.totals.spending : cards.foreign.find((row) => row.currency === currency)?.amount ?? 0;
    assert.equal(cents(billed), purchases);
    const sent = sum(local.filter((row) => row.rail === "PIX" && row.kind !== "income"));
    assert.equal(cents([payments, ...payments.otherCurrencies].find((row) => row.currency === currency)?.totals.sent ?? 0), sent);
  }
}

function verifyPlan(db: SqliteDatabase, { rows, month }: ReturnType<typeof generateLedger>) {
  const create = (name: string, direction: "expense" | "income", scope: "household" | "project" = "household") =>
    createPlanLine(db, month, { name, direction, scope, amount: 500 }).id;
  const named = create("Rent", "expense"), income = create("Salary", "income"), project = create("Repairs", "expense", "project");
  assignPlanTransaction(db, month, "named", named);
  assignPlanProject(db, month, "project", project);
  ignorePlanTransaction(db, month, "ignored");
  const changes = () => db.prepare("SELECT total_changes()").pluck().get();
  const before = changes();
  for (const id of ["named", "ignored"]) assert.throws(() => assignPlanTransaction(db, month, id, income), { code: "VALIDATION_ERROR" });
  for (const id of ["salary", "excluded", "foreign"]) {
    assert.throws(() => assignPlanTransaction(db, month, id, named), { code: "VALIDATION_ERROR" });
    assert.throws(() => assignPlanProject(db, month, id, project), { code: "VALIDATION_ERROR" });
  }
  assert.equal(changes(), before);
  const eligible = rows.filter((row) => row.currency === "BRL" && row.kind === "expense");
  const household = eligible.filter((row) => row.id !== "project" && row.id !== "ignored");
  const earnings = sum(rows.filter((row) => row.currency === "BRL" && row.kind === "income"));
  const { summary, reconciliation, chart } = getPlan(db, month, { asOf: "2027-01-01" });
  assert.equal(summary.conflictCount, 0);
  assert.equal(cents(summary.actualNet), earnings - sum(household));
  assert.equal(cents(summary.actualExpenses), sum(household));
  assert.equal(cents(reconciliation.namedAmount), sum(household.filter((row) => row.id === "named")));
  assert.equal(cents(reconciliation.flexibleGroupAmount), sum(household.filter((row) => row.id !== "named")));
  assert.equal(cents(summary.projectActual) + cents(summary.actualExpenses) + cents(reconciliation.ignoredAmount), sum(eligible));
  // Subtracting independently rounded totals can produce negative zero.
  assert.ok(reconciliation.difference === 0);
  assert.ok(reconciliation.flexibleGroupDifference === 0);
  for (const point of chart) {
    assert.ok(point.actual !== null);
    assert.equal(cents(point.actual), sum(household.filter((row) => row.day <= point.day)), `day ${point.day}`);
  }
}

it(`reconciles ${cases} generated ledgers and rejects incompatible links (seed ${seed})`, (t) => {
  for (let index = 0; index < cases; index++) {
    // Each case has an independent seed, so a failure can be replayed without the preceding cases.
    const caseSeed = (seed + Math.imul(index, 0x9e3779b9)) >>> 0;
    const db = openEngineDatabase(":memory:");
    try {
      const ledger = generateLedger(db, generator(caseSeed));
      verifyReports(db, ledger);
      verifyPlan(db, ledger);
    } catch (error) {
      t.diagnostic(`Case ${index + 1}: SALDO_TEST_SEED=${caseSeed} SALDO_PROPERTY_CASES=1 node --import tsx --conditions=@saldo/source --test packages/engine/test/financial-properties.test.ts`);
      throw error;
    } finally { db.close(); }
  }
});
