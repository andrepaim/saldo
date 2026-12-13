import { randomUUID } from "node:crypto";
import { transactionCurrencySql } from "@saldo/core/currency";
import type { SqliteDatabase } from "@saldo/core/database";
import { localDay } from "@saldo/core/dates";
import { SaldoError } from "@saldo/core/errors";
import { jsonTextSql } from "@saldo/core/provider-json";

export type PlanDirection = "income" | "expense";
export type PlanScope = "household" | "project";
export type PlanMode = "fixed" | "variable" | "reserve";
export type PlanCadence = "monthly" | "quarterly" | "annual";
export type MatchRule = { category?: string; description?: string; accountType?: "BANK" | "CREDIT"; rail?: string };

export type PlanLineInput = {
  name: string;
  direction: PlanDirection;
  scope?: PlanScope;
  mode?: PlanMode;
  amount: number;
  dueDay?: number | null;
  cadence?: PlanCadence;
  cadenceMonths?: number[];
  matchRules?: MatchRule[];
  budgetCategory?: string | null;
  sortOrder?: number;
  recurring?: boolean;
};

type StoredLine = {
  id: string; month: string; seriesId: string | null; name: string; direction: PlanDirection; scope: PlanScope;
  mode: PlanMode; baselineAmount: number; currentAmount: number; dueDay: number | null; cadence: PlanCadence;
  cadenceMonthsJson: string; matchRulesJson: string; budgetCategory: string | null; sortOrder: number;
};

type PlanTransaction = {
  id: string; date: string; postedDate: string; purchaseDate: string | null; description: string; amount: number; category: string; classification: string;
  accountId: string; account: string; accountType: string; rail: string | null; status: string | null; currency: string;
  excludedFromSpending: number; isForecast: number;
};
type MatchedTransaction = PlanTransaction & { planMatch: "manual" | "rule" };

const money = (value: number) => Number(value.toFixed(2));
const nowIso = () => new Date().toISOString();
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;

export function assertMonth(month: string) {
  if (!monthPattern.test(month)) throw new SaldoError("VALIDATION_ERROR", "Month must use YYYY-MM format.");
}

function daysInMonth(month: string) {
  const [year, value] = month.split("-").map(Number);
  return new Date(Date.UTC(year, value, 0)).getUTCDate();
}

function previousMonth(month: string, count = 1) {
  const [year, value] = month.split("-").map(Number);
  return new Date(Date.UTC(year, value - 1 - count, 1)).toISOString().slice(0, 7);
}

function appliesInMonth(cadence: PlanCadence, months: number[], month: string) {
  if (cadence === "monthly" || months.length === 0) return true;
  return months.includes(Number(month.slice(5, 7)));
}

function parseJson<T>(value: string, fallback: T): T {
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function rowToLine(row: Record<string, unknown>): StoredLine {
  return {
    id: String(row.id), month: String(row.month), seriesId: row.seriesId == null ? null : String(row.seriesId),
    name: String(row.name), direction: row.direction as PlanDirection, scope: row.scope as PlanScope,
    mode: row.mode as PlanMode, baselineAmount: Number(row.baselineAmount), currentAmount: Number(row.currentAmount),
    dueDay: row.dueDay == null ? null : Number(row.dueDay), cadence: row.cadence as PlanCadence,
    cadenceMonthsJson: String(row.cadenceMonthsJson), matchRulesJson: String(row.matchRulesJson), sortOrder: Number(row.sortOrder),
    budgetCategory: row.budgetCategory == null ? null : String(row.budgetCategory),
  };
}

type StoredSeries = Omit<StoredLine, "month" | "baselineAmount" | "seriesId"> & { activeTo: string | null };
type LineValues = ReturnType<typeof normalizedInput>;
type SeriesChange = { month: string; future: Partial<LineValues>; overrides: Partial<LineValues>; skipped: boolean };

function lineValues(line: StoredLine | StoredSeries): LineValues {
  return normalizedInput({
    ...line, amount: line.currentAmount, cadenceMonths: parseJson(line.cadenceMonthsJson, []),
    matchRules: parseJson(line.matchRulesJson, []),
  });
}

const seriesSelect = `SELECT id, name, direction, scope, mode, amount AS currentAmount, due_day AS dueDay, cadence,
  cadence_months_json AS cadenceMonthsJson, match_rules_json AS matchRulesJson, budget_category AS budgetCategory,
  sort_order AS sortOrder, active_to AS activeTo FROM plan_series`;

function seriesChanges(db: SqliteDatabase, id: string): SeriesChange[] {
  const rows = db.prepare(`SELECT month, future_json, overrides_json, skipped FROM plan_series_changes
    WHERE series_id=? ORDER BY month`).all(id) as Array<{ month: string; future_json: string; overrides_json: string; skipped: number }>;
  return rows.map((row) => ({ month: row.month, future: JSON.parse(row.future_json), overrides: JSON.parse(row.overrides_json), skipped: !!row.skipped }));
}

function valuesAt(template: LineValues, changes: SeriesChange[], month: string): LineValues {
  const values = { ...template };
  for (const change of changes) {
    if (change.month > month) break;
    Object.assign(values, change.future);
  }
  return normalizedInput(values);
}

function occurs(values: LineValues, month: string) {
  return values.mode === "reserve" || appliesInMonth(values.cadence, values.cadenceMonths, month);
}

function insertOccurrence(db: SqliteDatabase, month: string, seriesId: string | null, values: LineValues, stamp: string) {
  const id = randomUUID();
  db.prepare(`INSERT INTO plan_month_lines
    (id, month, series_id, name, direction, scope, mode, baseline_amount, current_amount, due_day, cadence,
     cadence_months_json, match_rules_json, budget_category, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, month, seriesId, values.name, values.direction, values.scope, values.mode, values.amount, values.amount,
      values.dueDay, values.cadence, JSON.stringify(values.cadenceMonths), JSON.stringify(values.matchRules), values.budgetCategory, values.sortOrder, stamp, stamp);
  return id;
}

export function ensurePlanMonth(db: SqliteDatabase, month: string) {
  assertMonth(month);
  if (db.prepare("SELECT month FROM plan_months WHERE month=?").get(month)) return;
  const createdAt = nowIso();
  db.transaction(() => {
    db.prepare("INSERT INTO plan_months (month, model_version, created_at) VALUES (?, 2, ?)").run(month, createdAt);
    const series = db.prepare(`${seriesSelect} WHERE active_from <= ? AND (active_to IS NULL OR active_to >= ?) ORDER BY sort_order, name`)
      .all(month, month) as StoredSeries[];
    for (const item of series) {
      const changes = seriesChanges(db, item.id);
      const values = valuesAt(lineValues(item), changes, month);
      if (occurs(values, month)) insertOccurrence(db, month, item.id, values, createdAt);
    }
  })();
}

function normalizedInput(input: PlanLineInput) {
  const name = input.name.trim();
  if (!name) throw new SaldoError("VALIDATION_ERROR", "Plan item name is required.");
  if (!Number.isFinite(input.amount) || input.amount < 0) throw new SaldoError("VALIDATION_ERROR", "Plan amount must be zero or greater.");
  const cadenceMonths = [...new Set(input.cadenceMonths ?? [])].filter((value) => Number.isInteger(value) && value >= 1 && value <= 12).sort((a, b) => a - b);
  const budgetCategory = input.scope === "project" ? null : (input.budgetCategory?.trim() || null);
  return {
    name, direction: input.direction, scope: input.scope ?? "household", mode: input.mode ?? "fixed",
    amount: money(input.amount), dueDay: input.dueDay ?? null, cadence: input.cadence ?? "monthly",
    cadenceMonths, matchRules: input.matchRules ?? [], budgetCategory, sortOrder: input.sortOrder ?? 0, recurring: input.recurring !== false,
  };
}

export function createPlanLine(db: SqliteDatabase, month: string, raw: PlanLineInput) {
  assertMonth(month);
  const input = normalizedInput(raw);
  const seriesId = input.recurring ? randomUUID() : null, createdAt = nowIso();
  return db.transaction(() => {
    ensurePlanMonth(db, month);
    if (seriesId) {
      db.prepare(`INSERT INTO plan_series
        (id, name, direction, scope, mode, amount, due_day, cadence, cadence_months_json, match_rules_json, budget_category, active_from, sort_order, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(seriesId, input.name, input.direction, input.scope, input.mode, input.amount, input.dueDay, input.cadence,
          JSON.stringify(input.cadenceMonths), JSON.stringify(input.matchRules), input.budgetCategory, month, input.sortOrder, createdAt, createdAt);
      const laterMonths = db.prepare("SELECT month FROM plan_months WHERE month>?").pluck().all(month) as string[];
      for (const later of laterMonths) if (occurs(input, later)) insertOccurrence(db, later, seriesId, input, createdAt);
    }
    return { id: insertOccurrence(db, month, seriesId, input, createdAt), seriesId };
  })();
}

export function initializePlan(db: SqliteDatabase, month: string, lines: PlanLineInput[]) {
  assertMonth(month);
  const count = (db.prepare("SELECT COUNT(*) count FROM plan_month_lines WHERE month=?").get(month) as { count: number }).count;
  if (count > 0) return { initialized: false, count };
  ensurePlanMonth(db, month);
  db.transaction(() => { for (const line of lines) createPlanLine(db, month, line); })();
  return { initialized: true, count: lines.length };
}

const lineSelect = `SELECT id, month, series_id AS seriesId, name, direction, scope, mode,
  baseline_amount AS baselineAmount, current_amount AS currentAmount, due_day AS dueDay, cadence,
  cadence_months_json AS cadenceMonthsJson, match_rules_json AS matchRulesJson, budget_category AS budgetCategory, sort_order AS sortOrder
  FROM plan_month_lines`;

function writeOccurrence(db: SqliteDatabase, id: string, values: LineValues, baseline: number, stamp: string) {
  db.prepare(`UPDATE plan_month_lines SET name=?, direction=?, scope=?, mode=?, baseline_amount=?, current_amount=?, due_day=?, cadence=?,
    cadence_months_json=?, match_rules_json=?, budget_category=?, sort_order=?, updated_at=? WHERE id=?`)
    .run(values.name, values.direction, values.scope, values.mode, baseline, values.amount, values.dueDay, values.cadence,
      JSON.stringify(values.cadenceMonths), JSON.stringify(values.matchRules), values.budgetCategory, values.sortOrder, stamp, id);
}

function saveChange(db: SqliteDatabase, seriesId: string, change: SeriesChange) {
  db.prepare(`INSERT INTO plan_series_changes (series_id,month,future_json,overrides_json,skipped) VALUES (?,?,?,?,?)
    ON CONFLICT(series_id,month) DO UPDATE SET future_json=excluded.future_json, overrides_json=excluded.overrides_json, skipped=excluded.skipped`)
    .run(seriesId, change.month, JSON.stringify(change.future), JSON.stringify(change.overrides), Number(change.skipped));
}

function applySeriesEdit(db: SqliteDatabase, id: string, month: string, edits: Partial<LineValues>, propagation: "month" | "future", stamp: string) {
  const oldChanges = seriesChanges(db, id);
  const existing = oldChanges.find((change) => change.month === month);
  const change: SeriesChange = { month, future: { ...existing?.future }, overrides: { ...existing?.overrides }, skipped: false };
  if (propagation === "month") Object.assign(change.overrides, edits);
  else {
    Object.assign(change.future, edits);
    for (const key of Object.keys(edits) as Array<keyof LineValues>) delete change.overrides[key];
  }
  saveChange(db, id, change);
  if (propagation === "month") return;

  const series = db.prepare(`${seriesSelect} WHERE id=?`).get(id) as StoredSeries;
  const template = lineValues(series);
  const changes = seriesChanges(db, id);
  const later = db.prepare("SELECT month FROM plan_months WHERE month>? AND (? IS NULL OR month<=?) ORDER BY month")
    .pluck().all(month, series.activeTo, series.activeTo) as string[];
  const find = db.prepare(`${lineSelect} WHERE series_id=? AND month=?`);
  for (const target of later) {
    const local = changes.find((row) => row.month === target);
    if (local?.skipped) continue;
    const prior = valuesAt(template, oldChanges, target);
    const next = valuesAt(template, changes, target);
    const line = find.get(id, target) as StoredLine | undefined;
    if (!line) {
      // A missing eligible occurrence on an older ledger may have been explicitly deleted.
      if (occurs(prior, target)) saveChange(db, id, { month: target, future: local?.future ?? {}, overrides: {}, skipped: true });
      else if (occurs(next, target)) insertOccurrence(db, target, id, next, stamp);
      continue;
    }
    // Older ledgers have no field masks. Preserve divergent values as exceptions, even
    // if this edit temporarily makes the series equal to the user's customization.
    const current = lineValues(line);
    const overrides = { ...local?.overrides };
    for (const key of Object.keys(current) as Array<keyof LineValues>) {
      if (JSON.stringify(current[key]) !== JSON.stringify(prior[key])) Object.assign(overrides, { [key]: current[key] });
    }
    if (JSON.stringify(overrides) !== JSON.stringify(local?.overrides ?? {})) {
      saveChange(db, id, { month: target, future: local?.future ?? {}, overrides, skipped: false });
    }
    const result = normalizedInput({ ...next, ...overrides });
    if (!occurs(result, target) && !local && !Object.keys(overrides).length) {
      // Never cascade-delete a manual assignment or a past revision on a cadence change.
      const referenced = db.prepare(`SELECT 1 FROM plan_transaction_assignments WHERE line_id=?
        UNION ALL SELECT 1 FROM plan_project_assignments WHERE line_id=? UNION ALL SELECT 1 FROM plan_revisions WHERE line_id=?`).get(line.id, line.id, line.id);
      if (!referenced) {
        db.prepare("DELETE FROM plan_month_lines WHERE id=?").run(line.id);
        continue;
      }
    }
    const baseline = overrides.amount !== undefined || local?.future.amount !== undefined ? line.baselineAmount : next.amount;
    if (baseline !== line.baselineAmount || JSON.stringify(result) !== JSON.stringify(current)) writeOccurrence(db, line.id, result, baseline, stamp);
  }
}

export function updatePlanLine(db: SqliteDatabase, id: string, patch: Partial<PlanLineInput>, propagation: "month" | "future") {
  db.transaction(() => {
    const found = db.prepare(`${lineSelect} WHERE id=?`).get(id) as Record<string, unknown> | undefined;
    if (!found) throw new SaldoError("NOT_FOUND", "Plan item not found.");
    const before = rowToLine(found);
    const current = lineValues(before);
    const merged = normalizedInput({ ...current, ...patch });
    const edits: Partial<LineValues> = {};
    for (const key of Object.keys(current) as Array<keyof LineValues>) {
      // A CLI caller may explicitly promote this month's existing override to the series.
      if (key !== "recurring" && (patch[key] !== undefined || (key === "budgetCategory" && current[key] !== merged[key]))) {
        Object.assign(edits, { [key]: merged[key] });
      }
    }
    if (!Object.keys(edits).length) return;
    const updatedAt = nowIso();
    writeOccurrence(db, id, merged, before.baselineAmount, updatedAt);
    if (before.seriesId) applySeriesEdit(db, before.seriesId, before.month, edits, propagation, updatedAt);
    const after = db.prepare(`${lineSelect} WHERE id=?`).get(id);
    db.prepare("INSERT INTO plan_revisions (line_id, before_json, after_json, propagation, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, JSON.stringify(before), JSON.stringify(after), propagation, updatedAt);
  })();
  return { ok: true };
}

export function deletePlanLine(db: SqliteDatabase, id: string, propagation: "month" | "future") {
  const found = db.prepare(`${lineSelect} WHERE id=?`).get(id) as Record<string, unknown> | undefined;
  if (!found) throw new SaldoError("NOT_FOUND", "Plan item not found.");
  const line = rowToLine(found);
  db.transaction(() => {
    if (propagation === "future" && line.seriesId) {
      db.prepare("UPDATE plan_series SET active_to=?, updated_at=? WHERE id=?").run(previousMonth(line.month, 1), nowIso(), line.seriesId);
      db.prepare("DELETE FROM plan_month_lines WHERE series_id=? AND month>=?").run(line.seriesId, line.month);
    } else {
      if (line.seriesId) db.prepare(`INSERT INTO plan_series_changes (series_id,month,skipped) VALUES (?,?,1)
        ON CONFLICT(series_id,month) DO UPDATE SET skipped=1`).run(line.seriesId, line.month);
      db.prepare("DELETE FROM plan_month_lines WHERE id=?").run(id);
    }
  })();
  return { ok: true };
}

// A plan line is denominated in reais, regardless of which accounts are connected.
const planCurrency = "BRL";

function assignmentProblem(transaction: PlanTransaction, line: StoredLine | undefined, scope: PlanScope) {
  if (!line || line.scope !== scope) return "The plan item no longer belongs to this section.";
  if (transaction.currency !== planCurrency) return "Only BRL movements can be assigned to this plan.";
  if (transaction.isForecast || !isPlanningCashFlow(transaction)) return "Only eligible observed income or expenses can be assigned.";
  if (scope === "project" && transaction.classification !== "expense") return "Only expenses can be assigned to a project.";
  if (transaction.classification !== line.direction) return "The transaction and plan item must have the same direction.";
  if (line.budgetCategory && !sameCategory(line.budgetCategory, transaction.category)) {
    return `Transaction category ${transaction.category} does not match budget category ${line.budgetCategory}. Correct the transaction category instead.`;
  }
  return null;
}

function assignMovement(db: SqliteDatabase, month: string, transactionId: string, lineId: string, scope: PlanScope) {
  assertMonth(month);
  return db.transaction(() => {
    const line = db.prepare(`${lineSelect} WHERE id=? AND month=?`).get(lineId, month) as StoredLine | undefined;
    const transaction = transactionsFor(db, month, month, transactionId)[0];
    if (!line || !transaction || (scope === "project" && line.scope !== scope)) {
      throw new SaldoError("NOT_FOUND", "Plan item or transaction not found in this month.");
    }
    const issue = assignmentProblem(transaction, line, scope);
    if (issue) throw new SaldoError("VALIDATION_ERROR", issue);
    const table = scope === "project" ? "plan_project_assignments" : "plan_transaction_assignments";
    db.prepare(`INSERT INTO ${table} (transaction_id, month, line_id, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(transaction_id) DO UPDATE SET month=excluded.month, line_id=excluded.line_id, created_at=excluded.created_at`)
      .run(transactionId, month, lineId, nowIso());
    db.prepare("DELETE FROM plan_ignored_transactions WHERE transaction_id=?").run(transactionId);
    if (scope === "project") db.prepare("DELETE FROM plan_project_exclusions WHERE transaction_id=?").run(transactionId);
    return { ok: true };
  })();
}

export function assignPlanTransaction(db: SqliteDatabase, month: string, transactionId: string, lineId: string) {
  return assignMovement(db, month, transactionId, lineId, "household");
}

export function removePlanAssignment(db: SqliteDatabase, transactionId: string) {
  db.prepare("DELETE FROM plan_transaction_assignments WHERE transaction_id=?").run(transactionId);
  return { ok: true };
}

export function assignPlanProject(db: SqliteDatabase, month: string, transactionId: string, lineId: string) {
  return assignMovement(db, month, transactionId, lineId, "project");
}

export function removePlanProjectAssignment(db: SqliteDatabase, transactionId: string) {
  db.prepare("DELETE FROM plan_project_assignments WHERE transaction_id=?").run(transactionId);
  db.prepare("DELETE FROM plan_project_exclusions WHERE transaction_id=?").run(transactionId);
  return { ok: true };
}

export function ignorePlanTransaction(db: SqliteDatabase, month: string, transactionId: string) {
  assertMonth(month);
  db.transaction(() => {
    // Without this the foreign key refuses the insert as a server error, and an
    // ignore for another month would drop the assignment and hide it nowhere.
    const transaction = transactionPlanIdentity(db, transactionId);
    if (!transaction || transaction.month !== month) throw new SaldoError("NOT_FOUND", "Transaction not found in this month.");
    db.prepare(`INSERT INTO plan_ignored_transactions (transaction_id, month, created_at) VALUES (?, ?, ?)
      ON CONFLICT(transaction_id) DO UPDATE SET month=excluded.month, created_at=excluded.created_at`).run(transactionId, month, nowIso());
    db.prepare("DELETE FROM plan_transaction_assignments WHERE transaction_id=?").run(transactionId);
    db.prepare("DELETE FROM plan_project_assignments WHERE transaction_id=?").run(transactionId);
  })();
  return { ok: true };
}

export function restorePlanTransaction(db: SqliteDatabase, transactionId: string) {
  db.prepare("DELETE FROM plan_ignored_transactions WHERE transaction_id=?").run(transactionId);
  return { ok: true };
}

function purchaseDateSql() {
  const day = `substr(COALESCE(
    ${jsonTextSql("raw_json", "$.creditCardMetadata.purchaseDate")},
    ${jsonTextSql("raw_json", "$.creditCardMetadata.purchase_date")}
  ),1,10)`;
  return `CASE WHEN date(${day})=${day} THEN ${day} END`;
}

export function setPlanTransactionMonth(db: SqliteDatabase, transactionId: string, month: string | null, note?: string) {
  if (month !== null) assertMonth(month);
  if (!db.prepare("SELECT id FROM transactions WHERE id=?").get(transactionId)) throw new SaldoError("NOT_FOUND", "Transaction not found.");
  const before = db.prepare("SELECT * FROM plan_transaction_months WHERE transaction_id=?").get(transactionId) ?? null;
  // Changing a month invalidates manual references to rows in the old month.
  for (const table of ["plan_transaction_assignments", "plan_project_assignments", "plan_ignored_transactions"]) {
    if (db.prepare(`SELECT transaction_id FROM ${table} WHERE transaction_id=?`).get(transactionId)) {
      throw new SaldoError("CONFLICT", "Remove existing plan assignments or restore the transaction before changing its planning month.");
    }
  }
  db.transaction(() => {
    if (month === null) db.prepare("DELETE FROM plan_transaction_months WHERE transaction_id=?").run(transactionId);
    else db.prepare(`INSERT INTO plan_transaction_months (transaction_id,month,note,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(transaction_id) DO UPDATE SET month=excluded.month,note=excluded.note,updated_at=excluded.updated_at`)
      .run(transactionId, month, note ?? null, nowIso());
    const after = db.prepare("SELECT * FROM plan_transaction_months WHERE transaction_id=?").get(transactionId) ?? null;
    db.prepare("INSERT INTO plan_transaction_month_revisions (transaction_id,before_json,after_json,created_at) VALUES (?,?,?,?)")
      .run(transactionId, JSON.stringify(before), JSON.stringify(after), nowIso());
  })();
  return { transactionId, month };
}

/** SQL for a transaction's planning date, evaluated against a row of
 * `classified_transactions`: an explicit month move wins, then the purchase
 * date of a card transaction, then the posting date. */
export function planningDateSql() {
  const original = `CASE WHEN account_type='CREDIT' THEN COALESCE(${purchaseDateSql()}, date(transaction_date)) ELSE date(transaction_date) END`;
  return `COALESCE((SELECT month || '-01' FROM plan_transaction_months WHERE transaction_id=classified_transactions.id), ${original})`;
}

function transactionPlanIdentity(db: SqliteDatabase, id: string) {
  return db.prepare(`SELECT effective_category AS category,
    substr(${planningDateSql()},1,7) AS month
    FROM classified_transactions WHERE id=?`).get(id) as { category: string; month: string } | undefined;
}

function transactionsFor(db: SqliteDatabase, fromMonth: string, toMonth = fromMonth, transactionId?: string) {
  return db.prepare(`SELECT * FROM (SELECT id, ${planningDateSql()} AS date, date(transaction_date) AS postedDate,
    ${purchaseDateSql()} AS purchaseDate,
    effective_description AS description, ROUND(ABS(amount),2) AS amount,
    effective_category AS category, classification, account_id AS accountId, account_name AS account,
    account_type AS accountType, operation_type AS rail, status, excluded_from_spending AS excludedFromSpending,
    is_forecast AS isForecast, ${transactionCurrencySql("classified_transactions")} AS currency
    FROM classified_transactions) WHERE substr(date,1,7) BETWEEN ? AND ?${transactionId !== undefined ? ' AND id=?' : ''} ORDER BY date, id`)
    .all(fromMonth, toMonth, ...(transactionId !== undefined ? [transactionId] : [])) as PlanTransaction[];
}

/** Whether a plan's budget or match rule category names a transaction's category, as every plan matcher compares them:
 * lower-cased by the locale, so "água" names "Água", which SQLite's NOCASE keeps apart. */
export const sameCategory = (left: string, right: string) => left.toLocaleLowerCase() === right.toLocaleLowerCase();

function ruleScore(transaction: PlanTransaction, rule: MatchRule) {
  let score = 0;
  if (rule.category) { if (!sameCategory(transaction.category, rule.category)) return -1; score += 3; }
  if (rule.description) { if (!transaction.description.toLocaleLowerCase().includes(rule.description.toLocaleLowerCase())) return -1; score += 4; }
  if (rule.accountType) { if (transaction.accountType !== rule.accountType) return -1; score += 1; }
  if (rule.rail) { if ((transaction.rail ?? "").toLocaleUpperCase() !== rule.rail.toLocaleUpperCase()) return -1; score += 1; }
  return score > 0 ? score : -1;
}

function bestRuleScore(transaction: PlanTransaction, line: StoredLine) {
  const rules = parseJson<MatchRule[]>(line.matchRulesJson, []);
  return rules.reduce((best, rule) => Math.max(best, ruleScore(transaction, rule)), -1);
}

function eligibleFor(transaction: PlanTransaction, line: StoredLine) {
  return transaction.classification === line.direction && (line.direction !== "expense" || transaction.excludedFromSpending === 0);
}

const investmentMovementCategories = new Set(["automatic investment", "fixed income", "investments"]);

function isPlanningCashFlow(transaction: PlanTransaction) {
  // Old reviewed decisions can retain an income/expense override after the
  // imported category is recognized as an investment movement. Do not let
  // those stale overrides turn principal movements into household cash flow.
  if (transaction.classification === "investment" || investmentMovementCategories.has(transaction.category.trim().toLocaleLowerCase())) return false;
  return (transaction.classification === "expense" && transaction.excludedFromSpending === 0)
    || transaction.classification === "income";
}

function statusFor(line: StoredLine, actual: number, forecast: number, today: string) {
  if (line.currentAmount === 0 && forecast > 0) return "unexpected";
  if (line.mode === "fixed" && line.currentAmount > 0 && actual === 0 && line.dueDay && today.slice(0, 7) === line.month && Number(today.slice(8, 10)) > line.dueDay) return "missing";
  const variance = line.direction === "expense" ? forecast - line.currentAmount : line.currentAmount - forecast;
  const ratio = line.currentAmount > 0 ? variance / line.currentAmount : 0;
  if (ratio > .1) return "at_risk";
  if (ratio > .05) return "watch";
  if (line.direction === "expense" && forecast < line.currentAmount * .95) return "under";
  return "on_track";
}

function median(values: number[]) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

type CategoryGroup = {
  category: string;
  direction: PlanDirection;
  baselineAmount: number;
  planned: number;
  recurringActual: number;
  projectActual: number;
  totalActual: number;
  forecast: number;
  variance: number;
  status: string;
  zeroBudget: boolean;
  items: Array<Record<string, unknown>>;
  transactions: Array<PlanTransaction & { projectId: string | null }>;
  paymentBreakdown: Array<{ method: string; count: number; amount: number }>;
};

type FlexibleExpenseGroup = {
  name: string;
  section: "everyday" | "seasonal" | "review";
  baselineAmount: number;
  planned: number;
  recurringActual: number;
  forecast: number;
  variance: number;
  status: string;
  zeroBudget: boolean;
  categories: CategoryGroup[];
  transactions: CategoryGroup["transactions"];
  paymentBreakdown: CategoryGroup["paymentBreakdown"];
};

const flexibleExpenseGroupDefinitions: Array<Pick<FlexibleExpenseGroup, "name" | "section"> & { categoryNames: string[] }> = [
  { name: "Groceries", section: "everyday", categoryNames: ["Groceries"] },
  { name: "Dining & delivery", section: "everyday", categoryNames: ["Eating out", "Food delivery", "Food and drinks"] },
  { name: "Local transportation", section: "everyday", categoryNames: ["Taxi and ride-hailing", "Public transportation", "Parking", "Gas stations", "Vehicle maintenance"] },
  { name: "Health & wellness", section: "everyday", categoryNames: ["Pharmacy", "Healthcare", "Optometry", "Wellness and fitness"] },
  { name: "Digital & communications", section: "everyday", categoryNames: ["Digital services", "Video streaming", "Telecommunications"] },
  { name: "Personal care & pets", section: "everyday", categoryNames: ["Personal care", "Pet supplies and vet"] },
  { name: "Travel", section: "seasonal", categoryNames: ["Car rental", "Airport and airlines", "Accomodation", "Accommodation", "Travel"] },
  { name: "Shopping & household", section: "seasonal", categoryNames: ["Shopping", "Clothing", "Electronics", "Houseware", "Housing", "Online shopping"] },
  { name: "Leisure, family & education", section: "seasonal", categoryNames: ["Tickets", "Cinema, theater and concerts", "Leisure", "Sports goods", "Kids and toys", "Bookstore", "Office supplies", "School"] },
  { name: "Insurance & financial fees", section: "seasonal", categoryNames: ["Insurance", "Tax on financial operations", "Credit card fees"] },
  { name: "Other services & review", section: "review", categoryNames: ["Services", "Uncategorized"] },
];

function aggregateFlexibleExpenseGroups(categories: CategoryGroup[], month: string, today: string): FlexibleExpenseGroup[] {
  const definitionByCategory = new Map(flexibleExpenseGroupDefinitions.flatMap((definition) =>
    definition.categoryNames.map((category) => [category.toLocaleLowerCase(), definition] as const)));
  const fallback = flexibleExpenseGroupDefinitions.at(-1)!;
  const assigned = new Map(flexibleExpenseGroupDefinitions.map((definition) => [definition.name, [] as CategoryGroup[]]));
  for (const category of categories) assigned.get(definitionByCategory.get(category.category.toLocaleLowerCase())?.name ?? fallback.name)!.push(category);

  return flexibleExpenseGroupDefinitions.flatMap((definition) => {
    const members = assigned.get(definition.name)!;
    if (!members.length) return [];
    const baselineAmount = money(members.reduce((total, category) => total + category.baselineAmount, 0));
    const planned = money(members.reduce((total, category) => total + category.planned, 0));
    const recurringActual = money(members.reduce((total, category) => total + category.recurringActual, 0));
    const forecast = money(members.reduce((total, category) => total + category.forecast, 0));
    const variance = money(forecast - planned);
    const transactions = members.flatMap((category) => category.transactions).sort((left, right) => left.date.localeCompare(right.date) || left.id.localeCompare(right.id));
    const methods = new Map<string, { count: number; amount: number }>();
    for (const member of members) for (const method of member.paymentBreakdown) {
      const value = methods.get(method.method) ?? { count: 0, amount: 0 };
      value.count += method.count;
      value.amount += method.amount;
      methods.set(method.method, value);
    }
    const pseudo: StoredLine = {
      id: definition.name, month, seriesId: null, name: definition.name, direction: "expense", scope: "household",
      mode: members.some((category) => category.items.some((item) => item.mode === "variable")) ? "variable" : "fixed",
      baselineAmount, currentAmount: planned, dueDay: null, cadence: "monthly", cadenceMonthsJson: "[]",
      matchRulesJson: "[]", budgetCategory: null, sortOrder: 0,
    };
    return [{
      name: definition.name, section: definition.section, baselineAmount, planned, recurringActual, forecast, variance,
      status: statusFor(pseudo, recurringActual, forecast, today), zeroBudget: planned === 0 && recurringActual > 0,
      categories: members.sort((left, right) => right.totalActual - left.totalActual || left.category.localeCompare(right.category)),
      transactions,
      paymentBreakdown: [...methods.entries()].map(([method, value]) => ({ method, count: value.count, amount: money(value.amount) })).sort((left, right) => right.amount - left.amount || left.method.localeCompare(right.method)),
    }];
  });
}

function projectRuleScore(transaction: PlanTransaction, line: StoredLine) {
  if (line.direction !== "expense") return -1;
  const rules = parseJson<MatchRule[]>(line.matchRulesJson, []);
  return rules.reduce((best, rule) => {
    let score = 0;
    if (rule.category) {
      if (!sameCategory(transaction.category, rule.category)) return best;
      score += 3;
    }
    if (rule.description) {
      if (!transaction.description.toLocaleLowerCase().includes(rule.description.toLocaleLowerCase())) return best;
      score += 4 + Math.min(rule.description.length / 100, .99);
    }
    return Math.max(best, score || -1);
  }, -1);
}

// Side-effect-free project context for classification review. Uses the exact
// matcher and competence date of the plan, without creating plan months.
export function getTransactionProjectContext(db: SqliteDatabase, id: string) {
  const identity = transactionPlanIdentity(db, id);
  if (!identity) throw new SaldoError("NOT_FOUND", "Transaction not found.");
  const month = identity.month;
  const lines = (db.prepare(`${lineSelect} WHERE month=? AND scope='project' AND direction='expense' ORDER BY sort_order,name`).all(month) as Array<Record<string, unknown>>).map(rowToLine);
  const projects = lines.map((line) => ({ id: line.id, name: line.name }));
  const exclusion = db.prepare("SELECT 1 FROM plan_project_exclusions WHERE transaction_id=?").get(id);
  const manual = db.prepare("SELECT line_id AS id FROM plan_project_assignments WHERE transaction_id=?").get(id) as { id: string } | undefined;
  const transaction = transactionsFor(db, month, month, id)[0];
  if (exclusion || !transaction || transaction.currency !== planCurrency || transaction.isForecast
    || transaction.classification !== "expense" || !isPlanningCashFlow(transaction)) return { month, projects, projectId: null, ambiguous: false };
  if (manual && !assignmentProblem(transaction, lines.find((line) => line.id === manual.id), "project")) {
    return { month, projects, projectId: manual.id, ambiguous: false };
  }
  const candidates = lines.map((line) => ({ id: line.id, score: projectRuleScore(transaction, line) })).filter((line) => line.score >= 0);
  const top = Math.max(-1, ...candidates.map((line) => line.score));
  const winners = candidates.filter((line) => line.score === top);
  return { month, projects, projectId: winners.length === 1 ? winners[0].id : null, ambiguous: winners.length > 1 };
}

function paymentMethod(row: PlanTransaction) {
  if (row.accountType === "CREDIT") return "Credit card";
  const rail = (row.rail ?? "").toLocaleUpperCase();
  if (rail === "PIX") return "PIX";
  if (rail === "BOLETO") return "Boleto";
  if (rail.includes("DEBIT") || rail.includes("CONVENIO")) return "Debit";
  return "Other";
}

function foreignAmounts(rows: PlanTransaction[]) {
  const totals = new Map<string, { currency: string; classification: string; isForecast: number; count: number; amount: number }>();
  for (const { currency, classification, isForecast, amount } of rows) {
    if (currency === planCurrency) continue;
    const key = `${currency}:${classification}:${isForecast}`;
    const total = totals.get(key) ?? { currency, classification, isForecast, count: 0, amount: 0 };
    total.amount = money(total.amount + amount);
    total.count++;
    totals.set(key, total);
  }
  return [...totals.values()];
}

function getCategoryPlan(db: SqliteDatabase, month: string, asOf?: string) {
  assertMonth(month); ensurePlanMonth(db, month);
  const lines = (db.prepare(`${lineSelect} WHERE month=? ORDER BY direction DESC, scope, sort_order, name`).all(month) as Array<Record<string, unknown>>).map(rowToLine);
  const householdLines = lines.filter((line) => line.scope === "household");
  const projectLines = lines.filter((line) => line.scope === "project");
  const isCategoryBucket = (line: StoredLine) => Boolean(line.budgetCategory) && parseJson<MatchRule[]>(line.matchRulesJson, []).length === 0;
  const namedLines = householdLines.filter((line) => !isCategoryBucket(line));
  const bucketLines = householdLines.filter(isCategoryBucket);
  const ignored = new Set((db.prepare("SELECT transaction_id id FROM plan_ignored_transactions WHERE month=?").all(month) as Array<{ id: string }>).map((row) => row.id));
  const allTransactions = transactionsFor(db, month);
  const transactions = allTransactions.filter((row) => row.currency === planCurrency);
  const foreign = foreignAmounts(allTransactions.filter((row) => !ignored.has(row.id) && isPlanningCashFlow(row)));
  const actualTransactions = transactions.filter((row) => row.isForecast === 0 && !ignored.has(row.id));
  const eligible = actualTransactions.filter(isPlanningCashFlow);
  const manualItems = new Map<string, string>();
  const manualProjects = new Map<string, string>();
  const namedMatches = new Map(namedLines.map((line) => [line.id, [] as MatchedTransaction[]]));
  const projectMatches = new Map(projectLines.map((line) => [line.id, [] as MatchedTransaction[]]));
  const conflicts: Array<PlanTransaction & { reason: string; candidateLineIds: string[]; assignmentScope?: PlanScope }> = [];
  const targets = new Map(lines.map((line) => [line.id, line]));
  // Manual links survive corrections. Recheck their meaning every time without
  // modifying the stored evidence or preventing normal matching of the row.
  const byId = new Map(allTransactions.map((row) => [row.id, row]));
  const links = db.prepare(`SELECT * FROM (
    SELECT transaction_id AS transactionId, month, line_id AS lineId, 'household' AS scope FROM plan_transaction_assignments
    UNION ALL
    SELECT transaction_id, month, line_id, 'project' FROM plan_project_assignments
  ) WHERE month=@month OR transactionId IN (SELECT value FROM json_each(@ids))`)
    .all({ month, ids: JSON.stringify([...byId.keys()]) }) as Array<{ transactionId: string; month: string; lineId: string; scope: PlanScope }>;
  for (const link of links) {
    // A corrected posting date can move a transaction. Show the stale link
    // in both months but only count the movement in its actual month.
    const row = byId.get(link.transactionId) ?? transactionsFor(db, "0000-01", "9999-12", link.transactionId)[0];
    if (!row) continue;
    const actualMonth = row.date.slice(0, 7);
    const problem = actualMonth !== link.month
      ? `Saved assignment belongs to ${link.month}, but this transaction now falls in ${actualMonth}.`
      : assignmentProblem(row, targets.get(link.lineId), link.scope);
    if (problem) {
      conflicts.push({ ...row, reason: problem, candidateLineIds: [link.lineId], assignmentScope: link.scope });
    } else {
      (link.scope === "household" ? manualItems : manualProjects).set(row.id, link.lineId);
    }
  }

  // Projects are an overlay and take precedence over recurring household matching.
  const projectExclusions = new Set((db.prepare("SELECT transaction_id AS id FROM plan_project_exclusions").all() as Array<{ id: string }>).map((row) => row.id));
  for (const transaction of eligible.filter((row) => row.classification === "expense")) {
    if (projectExclusions.has(transaction.id)) continue;
    const manualProject = manualProjects.get(transaction.id);
    if (manualProject && projectMatches.has(manualProject)) projectMatches.get(manualProject)!.push({ ...transaction, planMatch: "manual" });
    else {
      const candidates = projectLines.map((line) => ({ line, score: projectRuleScore(transaction, line) })).filter((candidate) => candidate.score >= 0);
      if (candidates.length) {
        const top = Math.max(...candidates.map((candidate) => candidate.score));
        const winners = candidates.filter((candidate) => candidate.score === top);
        if (winners.length === 1) projectMatches.get(winners[0].line.id)!.push({ ...transaction, planMatch: "rule" });
        else conflicts.push({ ...transaction, reason: "Multiple projects match", candidateLineIds: winners.map((winner) => winner.line.id) });
      }
    }
  }

  const projectTransactionIds = new Set([...projectMatches.values()].flat().map((row) => row.id));
  const householdEligible = eligible.filter((row) => !projectTransactionIds.has(row.id));

  // Named commitments match before flexible category buckets. A named item's
  // rules may also require an account type or payment rail (bestRuleScore).
  for (const transaction of householdEligible) {
    const manual = manualItems.get(transaction.id);
    if (manual) namedMatches.get(manual)?.push({ ...transaction, planMatch: "manual" });
    else {
      const candidates = namedLines.filter((line) => eligibleFor(transaction, line)).map((line) => ({ line, score: bestRuleScore(transaction, line) })).filter((candidate) => candidate.score >= 0);
      if (candidates.length) {
        const top = Math.max(...candidates.map((candidate) => candidate.score));
        const winners = candidates.filter((candidate) => candidate.score === top);
        if (winners.length === 1) namedMatches.get(winners[0].line.id)!.push({ ...transaction, planMatch: "rule" });
        else conflicts.push({ ...transaction, reason: "Multiple named plan items match", candidateLineIds: winners.map((winner) => winner.line.id) });
      }
    }
  }

  const namedTransactionIds = new Set([...namedMatches.values()].flat().map((row) => row.id));
  const residualRows = householdEligible.filter((row) => !namedTransactionIds.has(row.id));
  const today = asOf ?? localDay();
  const totalDays = daysInMonth(month), currentMonth = today.slice(0, 7);
  const isClosed = month < currentMonth;
  const elapsedDays = month < currentMonth ? totalDays : month > currentMonth ? 0 : Math.min(Number(today.slice(8, 10)), totalDays);
  const historyFrom = previousMonth(month, 3), historyTo = previousMonth(month, 1);
  const allManualProjects = new Map((db.prepare("SELECT a.transaction_id AS id, a.month FROM plan_project_assignments a JOIN plan_month_lines l ON a.line_id=l.id WHERE l.scope='project' AND l.direction='expense' AND l.month=a.month").all() as Array<{ id: string; month: string }>).map((row) => [row.id, row.month]));
  const claimedByNamedOrProject = (row: PlanTransaction) => namedLines.some((line) => eligibleFor(row, line) && bestRuleScore(row, line) >= 0)
    || (row.classification === "expense" && !projectExclusions.has(row.id) && (allManualProjects.get(row.id) === row.date.slice(0, 7) || projectLines.some((line) => projectRuleScore(row, line) >= 0)));
  const historyRows = transactionsFor(db, historyFrom, historyTo).filter((row) => row.isForecast === 0 && isPlanningCashFlow(row) && !claimedByNamedOrProject(row));
  const history = historyRows.filter((row) => row.currency === planCurrency);
  const foreignHistory = foreignAmounts(historyRows);
  const pending = transactions.filter((row) => row.isForecast === 1 && isPlanningCashFlow(row) && !claimedByNamedOrProject(row));

  const lineResult = (line: StoredLine, rows: MatchedTransaction[]) => {
    const actual = money(rows.reduce((total, row) => total + row.amount, 0));
    const forecast = isClosed ? actual : line.mode === "variable" ? actual : Math.max(line.currentAmount, actual);
    return {
      id: line.id, seriesId: line.seriesId, name: line.name, direction: line.direction, scope: line.scope, mode: line.mode,
      baselineAmount: money(line.baselineAmount), currentAmount: money(line.currentAmount), actual, forecast,
      variance: money(actual - line.currentAmount), dueDay: line.dueDay, cadence: line.cadence,
      cadenceMonths: parseJson<number[]>(line.cadenceMonthsJson, []),
      matchRules: parseJson<MatchRule[]>(line.matchRulesJson, []).map(({ category, description }) => ({ ...(category ? { category } : {}), ...(description ? { description } : {}) })),
      budgetCategory: line.budgetCategory, sortOrder: line.sortOrder, status: statusFor(line, actual, forecast, today), matchedTransactions: rows,
    };
  };
  const namedResults = namedLines.map((line) => lineResult(line, namedMatches.get(line.id)!));
  const bucketResults = bucketLines.map((line) => lineResult(line, residualRows.filter((row) => row.classification === line.direction && sameCategory(row.category, line.budgetCategory!)).map((row) => ({ ...row, planMatch: manualItems.get(row.id) === line.id ? "manual" as const : "rule" as const }))));
  const projectResults = projectLines.map((line) => {
    const result = lineResult(line, projectMatches.get(line.id)!);
    const byCategory = [...new Set(result.matchedTransactions.map((row) => row.category))].sort().map((category) => ({
      category, amount: money(result.matchedTransactions.filter((row) => row.category === category).reduce((total, row) => total + row.amount, 0)),
    }));
    return { ...result, budgetCategory: null, categoryBreakdown: byCategory };
  });

  const categoryKeys = new Map<string, { category: string; direction: PlanDirection }>();
  for (const line of bucketLines) categoryKeys.set(`${line.direction}\0${line.budgetCategory!.toLocaleLowerCase()}`, { category: line.budgetCategory!, direction: line.direction });
  for (const row of residualRows) categoryKeys.set(`${row.classification}\0${row.category.toLocaleLowerCase()}`, { category: row.category, direction: row.classification as PlanDirection });

  const groups: CategoryGroup[] = [...categoryKeys.values()].map(({ category, direction }) => {
    const groupItems = bucketResults.filter((line) => line.direction === direction && line.budgetCategory?.toLocaleLowerCase() === category.toLocaleLowerCase());
    const recurringRows = residualRows.filter((row) => row.classification === direction && row.category.toLocaleLowerCase() === category.toLocaleLowerCase());
    const rows = [...recurringRows].sort((left, right) => left.date.localeCompare(right.date) || left.id.localeCompare(right.id));
    const planned = money(groupItems.reduce((total, line) => total + line.currentAmount, 0));
    const baselineAmount = money(groupItems.reduce((total, line) => total + line.baselineAmount, 0));
    const recurringActual = money(recurringRows.reduce((total, row) => total + row.amount, 0));
    const projectActual = 0;
    const totalActual = recurringActual;
    const pendingAmount = money(pending.filter((row) => row.classification === direction && row.category.toLocaleLowerCase() === category.toLocaleLowerCase()).reduce((total, row) => total + row.amount, 0));
    const historical = [historyFrom, previousMonth(month, 2), historyTo].map((historicalMonth) => money(history.filter((row) => row.date.startsWith(historicalMonth) && row.classification === direction && row.category.toLocaleLowerCase() === category.toLocaleLowerCase() && (direction !== "expense" || row.excludedFromSpending === 0)).reduce((total, row) => total + row.amount, 0))).filter((value) => value > 0);
    const hasVariable = groupItems.some((line) => line.mode === "variable");
    const pace = elapsedDays > 0 ? recurringActual / elapsedDays * totalDays : 0;
    const behavioral = historical.length >= 2 ? pace * .6 + median(historical) * .4 : pace || median(historical) || planned;
    const forecast = money(isClosed ? recurringActual : hasVariable || planned === 0 ? Math.max(recurringActual + pendingAmount, behavioral) : Math.max(planned, recurringActual + pendingAmount));
    const variance = money(forecast - planned);
    const pseudo: StoredLine = { id: category, month, seriesId: null, name: category, direction, scope: "household", mode: hasVariable ? "variable" : "fixed", baselineAmount, currentAmount: planned, dueDay: null, cadence: "monthly", cadenceMonthsJson: "[]", matchRulesJson: "[]", budgetCategory: category, sortOrder: 0 };
    const methods = new Map<string, { count: number; amount: number }>();
    for (const row of rows) { const method = paymentMethod(row), value = methods.get(method) ?? { count: 0, amount: 0 }; value.count += 1; value.amount += row.amount; methods.set(method, value); }
    return {
      category, direction, baselineAmount, planned, recurringActual, projectActual, totalActual, forecast, variance,
      status: statusFor(pseudo, recurringActual, forecast, today), zeroBudget: planned === 0 && recurringActual > 0,
      items: groupItems, transactions: rows.map((row) => ({ ...row, projectId: null })),
      paymentBreakdown: [...methods.entries()].map(([method, value]) => ({ method, count: value.count, amount: money(value.amount) })).sort((left, right) => right.amount - left.amount || left.method.localeCompare(right.method)),
    };
  }).sort((left, right) => left.direction.localeCompare(right.direction) || right.totalActual - left.totalActual || left.category.localeCompare(right.category));

  const incomeCategories = groups.filter((group) => group.direction === "income");
  const expenseCategories = groups.filter((group) => group.direction === "expense");
  const flexibleExpenseGroups = aggregateFlexibleExpenseGroups(expenseCategories, month, today);
  const sumGroups = (rows: CategoryGroup[], field: "planned" | "recurringActual" | "projectActual" | "totalActual" | "forecast") => money(rows.reduce((total, row) => total + row[field], 0));
  const sumNamed = (direction: PlanDirection, field: "currentAmount" | "actual" | "forecast") => money(namedResults.filter((line) => line.direction === direction).reduce((total, line) => total + line[field], 0));
  const plannedIncome = money(sumNamed("income", "currentAmount") + sumGroups(incomeCategories, "planned"));
  const plannedExpenses = money(sumNamed("expense", "currentAmount") + sumGroups(expenseCategories, "planned"));
  const actualIncome = money(sumNamed("income", "actual") + sumGroups(incomeCategories, "recurringActual"));
  const namedActualExpenses = sumNamed("expense", "actual");
  const categoryRecurringExpenses = sumGroups(expenseCategories, "recurringActual");
  const recurringActualExpenses = money(namedActualExpenses + categoryRecurringExpenses);
  const projectActual = money(projectResults.reduce((total, project) => total + project.actual, 0));
  const totalActualExpenses = recurringActualExpenses;
  const forecastIncome = money(sumNamed("income", "forecast") + sumGroups(incomeCategories, "forecast"));
  const forecastExpenses = money(sumNamed("expense", "forecast") + sumGroups(expenseCategories, "forecast"));
  const projectedNet = money(forecastIncome - forecastExpenses), cashProjectedNet = projectedNet;
  const zeroBudgetCategories = groups.filter((group) => group.zeroBudget);
  const zeroBudgetFlexibleGroups = flexibleExpenseGroups.filter((group) => group.zeroBudget);
  const budgetedNamedActual = money(namedResults.filter((line) => line.direction === "expense" && line.currentAmount > 0).reduce((total, line) => total + line.actual, 0));
  const budgetedCategoryActual = money(flexibleExpenseGroups.filter((group) => group.planned > 0).reduce((total, group) => total + group.recurringActual, 0));
  const budgetedActual = money(budgetedNamedActual + budgetedCategoryActual);
  const totalRecurringEligible = recurringActualExpenses;
  const totalEligible = money(householdEligible.filter((row) => row.classification === "expense").reduce((total, row) => total + row.amount, 0));
  const categoryAmount = sumGroups(expenseCategories, "totalActual");
  const flexibleGroupAmount = money(flexibleExpenseGroups.reduce((total, group) => total + group.recurringActual, 0));
  const paymentTotal = money(expenseCategories.reduce((total, group) => total + group.paymentBreakdown.reduce((subtotal, method) => subtotal + method.amount, 0), 0));
  const ignoredAmount = money(transactions.filter((row) => ignored.has(row.id) && row.classification === "expense" && row.excludedFromSpending === 0).reduce((total, row) => total + row.amount, 0));
  const difference = money(totalEligible - namedActualExpenses - categoryAmount);
  const flexibleGroupDifference = money(categoryAmount - flexibleGroupAmount);

  const expenseOver = plannedExpenses > 0 ? Math.max(0, (forecastExpenses - plannedExpenses) / plannedExpenses) : forecastExpenses > 0 ? 1 : 0;
  const incomeUnder = plannedIncome > 0 ? Math.max(0, (plannedIncome - forecastIncome) / plannedIncome) : 0;
  const risk = Math.max(expenseOver, incomeUnder), status = projectedNet < 0 || risk > .1 ? "at_risk" : risk > .05 ? "watch" : "on_track";

  const actualByDay = new Map<number, number>();
  for (const row of eligible.filter((item) => item.classification === "expense" && !projectTransactionIds.has(item.id))) {
    const day = Number(row.date.slice(8, 10)); actualByDay.set(day, (actualByDay.get(day) ?? 0) + row.amount);
  }
  let cumulative = 0;
  const chart = Array.from({ length: totalDays }, (_, index) => {
    const day = index + 1; cumulative += actualByDay.get(day) ?? 0;
    const actual = day <= elapsedDays ? money(cumulative) : null;
    const target = Math.max(forecastExpenses, cumulative);
    return { day, planned: money(plannedExpenses * day / totalDays), actual, projected: day <= elapsedDays ? money(cumulative) : money(cumulative + (target - cumulative) * ((day - elapsedDays) / Math.max(1, totalDays - elapsedDays))) };
  });
  const revisions = db.prepare(`SELECT r.id, r.line_id AS lineId, l.name, r.before_json AS beforeJson,
    r.after_json AS afterJson, r.propagation, r.created_at AS createdAt FROM plan_revisions r
    JOIN plan_month_lines l ON l.id=r.line_id WHERE l.month=? ORDER BY r.id DESC LIMIT 20`).all(month);
  const unplanned = zeroBudgetFlexibleGroups.flatMap((group) => group.transactions.filter((row) => !row.projectId)).sort((left, right) => right.amount - left.amount || right.date.localeCompare(left.date));
  const lineById = new Map([...namedResults, ...bucketResults, ...projectResults].map((line) => [line.id, line]));

  const warnings: string[] = [];
  if (foreign.length) warnings.push(`BRL plan excludes ${foreign.map((row) => `${row.currency} ${row.amount.toFixed(2)} (${row.count} ${row.isForecast ? "forecast " : ""}${row.classification})`).join(", ")}.`);
  if (!isClosed && foreignHistory.length) warnings.push("The BRL forecast excludes prior movements in other currencies.");
  if (difference || flexibleGroupDifference) warnings.push("The spending totals do not reconcile. Review the plan before relying on its balance.");
  if (conflicts.some((row) => row.assignmentScope)) warnings.push("Incompatible manual assignments were skipped. Review the matching conflicts.");

  return {
    month, modelVersion: 2 as const, asOf: today, status, currency: planCurrency, foreign, foreignHistory, warnings,
    summary: {
      plannedIncome, plannedExpenses, plannedNet: money(plannedIncome - plannedExpenses), actualIncome,
      actualExpenses: totalActualExpenses, recurringActualExpenses,
      actualNet: money(actualIncome - totalActualExpenses), forecastIncome, forecastExpenses, projectedNet, cashProjectedNet,
      unplannedAmount: money(zeroBudgetFlexibleGroups.reduce((total, group) => total + group.recurringActual, 0)), projectActual,
      coverage: totalRecurringEligible > 0 ? Number((budgetedActual / totalRecurringEligible * 100).toFixed(1)) : 100,
      budgetedCoverage: totalRecurringEligible > 0 ? Number((budgetedActual / totalRecurringEligible * 100).toFixed(1)) : 100,
      conflictCount: conflicts.length,
    },
    reconciliation: { eligibleAmount: totalEligible, namedAmount: namedActualExpenses, categoryAmount, flexibleGroupAmount, flexibleGroupDifference, paymentAmount: paymentTotal, recurringAmount: recurringActualExpenses, projectAmount: projectActual, ignoredAmount, difference },
    lines: lines.map((line) => lineById.get(line.id)!), namedItems: namedResults, projects: projectResults, incomeCategories, expenseCategories, flexibleExpenseGroups, zeroBudgetCategories, zeroBudgetFlexibleGroups,
    unplanned, conflicts: conflicts.sort((left, right) => right.amount - left.amount || right.date.localeCompare(left.date)),
    ignoredTransactions: allTransactions.filter((row) => ignored.has(row.id)), chart, revisions,
  };
}

export function getPlan(db: SqliteDatabase, month: string, options: { asOf?: string } = {}) {
  assertMonth(month); ensurePlanMonth(db, month);
  return getCategoryPlan(db, month, options.asOf);
}

/** Read-only planning membership for classification review. No month/template
 * is materialized just to discover scope. A read snapshot keeps the existence
 * check and getPlan's early-returning ensure on the same database snapshot. */
export function getClassificationPlanningScope(db: SqliteDatabase, month: string): {
  transactionIds: string[]; unplannedIds: string[]; conflictIds: string[]; modelVersion: 2; planExists: boolean;
} {
  assertMonth(month);
  return db.transaction(() => {
    const stored = db.prepare("SELECT 1 FROM plan_months WHERE month=?").get(month);
    const transactionIds = transactionsFor(db, month).map((transaction) => transaction.id);
    if (!stored) return { transactionIds, unplannedIds: [], conflictIds: [], modelVersion: 2 as const, planExists: false };
    const plan = getPlan(db, month);
    return { transactionIds, unplannedIds: plan.unplanned.map((transaction) => transaction.id),
      conflictIds: plan.conflicts.map((transaction) => transaction.id), modelVersion: 2 as const, planExists: true };
  })();
}
