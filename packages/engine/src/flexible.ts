import type { SqliteDatabase } from "@saldo/core/database";
import { SaldoError } from "@saldo/core/errors";
import { getPlan } from "./plan.js";

const money = (value: number) => Number(value.toFixed(2));

function daysInMonth(month: string) {
  const [year, value] = month.split("-").map(Number);
  return new Date(Date.UTC(year, value, 0)).getUTCDate();
}

function merchantName(description: string) {
  return description.trim().replace(/\s+/g, " ");
}

export function getFlexibleSpending(db: SqliteDatabase, month: string, options: { asOf?: string } = {}) {
  const plan = getPlan(db, month, { asOf: options.asOf });

  const groups = plan.flexibleExpenseGroups;
  const transactions = groups.flatMap((group) => group.transactions);
  const transactionIds = new Set(transactions.map((transaction) => transaction.id));
  if (transactionIds.size !== transactions.length) throw new SaldoError("CONFLICT", "A flexible transaction appears in more than one budget group.");

  const planned = money(groups.reduce((total, group) => total + group.planned, 0));
  const actual = money(groups.reduce((total, group) => total + group.recurringActual, 0));
  const forecast = money(groups.reduce((total, group) => total + group.forecast, 0));
  const categoryAmount = money(groups.reduce((total, group) => total + group.categories.reduce((subtotal, category) => subtotal + category.recurringActual, 0), 0));
  const transactionAmount = money(transactions.reduce((total, transaction) => total + transaction.amount, 0));

  const paymentMap = new Map<string, { count: number; amount: number }>();
  for (const group of groups) for (const payment of group.paymentBreakdown) {
    const value = paymentMap.get(payment.method) ?? { count: 0, amount: 0 };
    value.count += payment.count;
    value.amount += payment.amount;
    paymentMap.set(payment.method, value);
  }
  const paymentMethods = [...paymentMap.entries()].map(([name, value]) => ({
    name, count: value.count, amount: money(value.amount), share: actual > 0 ? Number((value.amount / actual * 100).toFixed(1)) : 0,
  })).sort((left, right) => right.amount - left.amount || left.name.localeCompare(right.name));
  const paymentAmount = money(paymentMethods.reduce((total, source) => total + source.amount, 0));

  const accountMap = new Map<string, { name: string; type: string; count: number; amount: number }>();
  for (const transaction of transactions) {
    const value = accountMap.get(transaction.accountId) ?? { name: transaction.account, type: transaction.accountType, count: 0, amount: 0 };
    value.count += 1;
    value.amount += transaction.amount;
    accountMap.set(transaction.accountId, value);
  }
  const accounts = [...accountMap.entries()].map(([id, value]) => ({
    id, name: value.name, type: value.type, count: value.count, amount: money(value.amount), share: actual > 0 ? Number((value.amount / actual * 100).toFixed(1)) : 0,
  })).sort((left, right) => right.amount - left.amount || left.name.localeCompare(right.name));
  const accountAmount = money(accounts.reduce((total, source) => total + source.amount, 0));

  const merchantMap = new Map<string, { merchant: string; count: number; amount: number }>();
  for (const transaction of transactions) {
    const merchant = merchantName(transaction.description), key = merchant.toLocaleLowerCase();
    const value = merchantMap.get(key) ?? { merchant, count: 0, amount: 0 };
    value.count += 1;
    value.amount += transaction.amount;
    merchantMap.set(key, value);
  }
  const merchants = [...merchantMap.values()].map((merchant) => ({ ...merchant, amount: money(merchant.amount) }))
    .sort((left, right) => right.amount - left.amount || left.merchant.localeCompare(right.merchant)).slice(0, 12);

  const totalDays = daysInMonth(month), currentMonth = plan.asOf.slice(0, 7);
  const elapsedDays = month < currentMonth ? totalDays : month > currentMonth ? 0 : Math.min(Number(plan.asOf.slice(8, 10)), totalDays);
  const daily = new Map<number, number>();
  for (const transaction of transactions) {
    const day = Number(transaction.date.slice(8, 10));
    daily.set(day, (daily.get(day) ?? 0) + transaction.amount);
  }
  let cumulative = 0;
  const trajectory = Array.from({ length: totalDays }, (_, index) => {
    const day = index + 1;
    cumulative += daily.get(day) ?? 0;
    const projected = day <= elapsedDays ? cumulative : cumulative + (Math.max(forecast, cumulative) - cumulative) * ((day - elapsedDays) / Math.max(1, totalDays - elapsedDays));
    return { day, planned: money(planned * day / totalDays), actual: day <= elapsedDays ? money(cumulative) : null, projected: money(projected) };
  });

  const reconciliation = {
    planAmount: plan.reconciliation.flexibleGroupAmount,
    groupAmount: actual,
    categoryAmount,
    transactionAmount,
    paymentAmount,
    accountAmount,
    planDifference: money(plan.reconciliation.flexibleGroupAmount - actual),
    categoryDifference: money(actual - categoryAmount),
    transactionDifference: money(actual - transactionAmount),
    paymentDifference: money(actual - paymentAmount),
    accountDifference: money(actual - accountAmount),
  };
  if ([reconciliation.planDifference, reconciliation.categoryDifference, reconciliation.transactionDifference, reconciliation.paymentDifference, reconciliation.accountDifference].some((value) => value !== 0)) {
    throw new SaldoError("CONFLICT", "Flexible spending does not reconcile to the plan.", 4, 409, reconciliation);
  }

  return {
    month, asOf: plan.asOf, currency: plan.currency, foreign: plan.foreign, warnings: plan.warnings,
    summary: {
      planned, actual, forecast, remaining: money(planned - actual), projectedRemaining: money(planned - forecast),
      variance: money(forecast - planned), transactionCount: transactions.length,
    },
    groups, merchants, trajectory,
    sources: { paymentMethods, accounts },
    reconciliation,
  };
}
