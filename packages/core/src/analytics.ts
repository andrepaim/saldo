import { createHash } from "node:crypto";
import type { SqliteDatabase } from "./database.js";
import { validationError } from "./errors.js";
import { isOwnerNameSql } from "./local-rules.js";
import { jsonCountSql, jsonScalarSql, jsonTextSql } from "./provider-json.js";

export type Filters = {
  from?: string;
  to?: string;
  accountId?: string;
  category?: string;
  classification?: string;
  search?: string;
  includeForecast?: boolean;
};

export type ActivityFilters = Omit<Filters, "accountId" | "category" | "classification"> & {
  accountId?: string | string[];
  category?: string | string[];
  classification?: string | string[];
  rail?: string | string[];
  limit?: number;
  offset?: number;
  sort?: string;
  dir?: string;
};

const money = (value: unknown) => Number(Number(value ?? 0).toFixed(2));

function dates(filters: Pick<Filters, "from" | "to">) {
  const today = new Date().toISOString().slice(0, 10);
  const defaultFrom = `${today.slice(0, 7)}-01`;
  return { from: filters.from ?? defaultFrom, to: filters.to ?? today };
}

function periodWhere(filters: Pick<Filters, "from" | "to" | "includeForecast">, alias = "ct") {
  const { from, to } = dates(filters);
  const clauses = [`date(${alias}.transaction_date) BETWEEN date(@from) AND date(@to)`];
  if (!filters.includeForecast) clauses.push(`${alias}.is_forecast = 0`);
  return { sql: clauses.join(" AND "), params: { from, to } };
}

// The equal-length window immediately preceding [from, to], used for period-over-period deltas.
function previousPeriod(from: string, to: string) {
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  const dayMs = 86_400_000;
  const spanDays = Math.max(1, Math.round((end.getTime() - start.getTime()) / dayMs) + 1);
  const prevTo = new Date(start.getTime() - dayMs);
  const prevFrom = new Date(prevTo.getTime() - (spanDays - 1) * dayMs);
  return { from: prevFrom.toISOString().slice(0, 10), to: prevTo.toISOString().slice(0, 10) };
}

const pctChange = (current: number, previous: number) =>
  previous > 0 ? Number((((current - previous) / previous) * 100).toFixed(0)) : null;

/** SQL condition: a `classified_transactions` row counts as spending (an expense not left out of spending). The spending
 * totals use it, and so does a rule preview's `excludedFromSpending` (see changes.ts). `alias`: the row's table alias. */
export function countsAsSpendingSql(alias?: string) {
  const column = (name: string) => alias ? `${alias}.${name}` : name;
  return `${column("classification")} = 'expense' AND ${column("excluded_from_spending")} = 0`;
}

export function getOverview(db: SqliteDatabase, filters: Filters = {}) {
  const period = periodWhere(filters);
  const totals = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN ${countsAsSpendingSql()} THEN ABS(amount) END), 0) AS spending,
      COALESCE(SUM(CASE WHEN classification = 'income' THEN ABS(amount) END), 0) AS income,
      COUNT(CASE WHEN ${countsAsSpendingSql()} THEN 1 END) AS expense_count
    FROM classified_transactions ct WHERE ${period.sql}
  `).get(period.params) as Record<string, number>;

  const monthly = db.prepare(`
    SELECT substr(transaction_date, 1, 7) AS month,
      ROUND(COALESCE(SUM(CASE WHEN classification = 'expense' AND excluded_from_spending = 0 THEN ABS(amount) END), 0), 2) AS spending,
      ROUND(COALESCE(SUM(CASE WHEN classification = 'income' THEN ABS(amount) END), 0), 2) AS income,
      ROUND(COALESCE(SUM(CASE
        WHEN classification = 'internal_transfer' AND account_type <> 'CREDIT' AND transaction_type = 'CREDIT'
        THEN ABS(amount) END), 0), 2) AS transfersIn,
      ROUND(COALESCE(SUM(CASE
        WHEN classification = 'internal_transfer' AND account_type <> 'CREDIT' AND transaction_type = 'DEBIT'
        THEN ABS(amount) END), 0), 2) AS transfersOut
    FROM classified_transactions ct
    WHERE ${period.sql}
    GROUP BY month ORDER BY month
  `).all(period.params) as Array<Record<string, number | string>>;

  const categories = db.prepare(`
    SELECT effective_category AS category, ROUND(SUM(ABS(amount)), 2) AS amount, COUNT(*) AS count
    FROM classified_transactions ct
    WHERE ${period.sql} AND classification = 'expense' AND excluded_from_spending = 0
    GROUP BY effective_category ORDER BY amount DESC LIMIT 12
  `).all(period.params) as Array<{ category: string; amount: number; count: number }>;

  // Previous equal-length window, so each figure can be shown against its own trend.
  const prev = previousPeriod(dates(filters).from, dates(filters).to);
  const prevTotals = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN classification = 'expense' AND excluded_from_spending = 0 THEN ABS(amount) END), 0) AS spending,
      COALESCE(SUM(CASE WHEN classification = 'income' THEN ABS(amount) END), 0) AS income
    FROM classified_transactions ct
    WHERE date(ct.transaction_date) BETWEEN date(@from) AND date(@to) AND ct.is_forecast = 0
  `).get(prev) as Record<string, number>;
  const prevCategoryRows = db.prepare(`
    SELECT effective_category AS category, ROUND(SUM(ABS(amount)), 2) AS amount
    FROM classified_transactions ct
    WHERE date(ct.transaction_date) BETWEEN date(@from) AND date(@to)
      AND ct.is_forecast = 0 AND classification = 'expense' AND excluded_from_spending = 0
    GROUP BY effective_category
  `).all(prev) as Array<{ category: string; amount: number }>;
  const prevCategoryMap = new Map(prevCategoryRows.map((row) => [row.category, row.amount]));
  const categoriesWithTrend = categories.map((row) => {
    const previousAmount = money(prevCategoryMap.get(row.category) ?? 0);
    return { ...row, previousAmount, deltaPct: pctChange(row.amount, previousAmount) };
  });

  const accounts = db.prepare(`
    SELECT id, COALESCE(marketing_name, name, 'Account') AS name, type, subtype,
      ROUND(COALESCE(balance, 0), 2) AS balance, COALESCE(currency_code, 'BRL') AS currency
    FROM accounts ORDER BY type, balance DESC
  `).all();

  const portfolio = getPortfolio(db);
  const spending = money(totals.spending);
  const income = money(totals.income);
  const netCashFlow = money(income - spending);

  return {
    period: dates(filters),
    totals: {
      spending,
      income,
      netCashFlow,
      savingsRate: income > 0 ? Number(((netCashFlow / income) * 100).toFixed(1)) : null,
      expenseCount: totals.expense_count,
      netWorth: portfolio.summary.netWorth,
    },
    comparison: {
      period: prev,
      spending: money(prevTotals.spending),
      income: money(prevTotals.income),
      spendingDeltaPct: pctChange(spending, money(prevTotals.spending)),
      incomeDeltaPct: pctChange(income, money(prevTotals.income)),
    },
    monthly: monthly.map((row) => ({
      month: String(row.month),
      spending: money(row.spending),
      income: money(row.income),
      transfersIn: money(row.transfersIn),
      transfersOut: money(row.transfersOut),
      net: money(Number(row.income) - Number(row.spending)),
    })),
    categories: categoriesWithTrend,
    accounts,
    upcomingBills: db.prepare(`
      SELECT b.id, b.due_date AS dueDate, b.state, ROUND(COALESCE(b.total_amount, 0), 2) AS amount,
        COALESCE(a.marketing_name, a.name, 'Card') AS account
      FROM bills b JOIN accounts a ON a.id = b.account_id
      WHERE date(b.due_date) >= date('now') ORDER BY b.due_date LIMIT 8
    `).all(),
  };
}

// Whitelist of sortable columns → SQL expressions. Keys are the only accepted `sort` values,
// so the value never comes from user input and cannot be used for injection.
const ACTIVITY_SORT = {
  date: "transaction_date",
  description: "effective_description",
  category: "effective_category",
  account: "account_name",
  classification: "classification",
  amount: "ABS(amount)",
} as const;

export const ACTIVITY_SORT_FIELDS = Object.keys(ACTIVITY_SORT) as Array<keyof typeof ACTIVITY_SORT>;

/** A transaction's effective currency: its own, else its account's, else BRL, a blank code counting as none. The
 * proposal preview in changes.ts writes the same rule; keep the two identical. */
const effectiveCurrencySql = (transaction: string, account: string) => `COALESCE(NULLIF(${transaction}, ''), NULLIF(${account}, ''), 'BRL')`;
/** An account's currency, a blank code counting as none. */
const accountCurrencySql = (account: string) => `COALESCE(NULLIF(${account}, ''), 'BRL')`;

// A card number may come as text or as a JSON integer; only its final digits are ever read.
const cardTailSql = (column: string, path: string) => jsonScalarSql(column, path, ["text", "integer"]);

const counterpartyExpression = (alias = "ct") => `COALESCE(
  ${alias}.enriched_counterparty,
  CASE WHEN ${alias}.transaction_type = 'DEBIT'
    THEN ${jsonTextSql(`${alias}.payment_data_json`, "$.receiver.name")}
    ELSE ${jsonTextSql(`${alias}.payment_data_json`, "$.payer.name")} END
)`;

// One transaction as the activity table shows it (alias ct), shared by every list of transactions.
const ACTIVITY_COLUMNS = `id, transaction_date AS date, effective_description AS description,
      COALESCE(description, description_raw, 'Transaction') AS importedDescription,
      ROUND(amount, 2) AS rawAmount, ROUND(ABS(amount), 2) AS amount, COALESCE(currency_code, 'BRL') AS currency,
      effective_category AS category, category_name AS importedCategory,
      classification, inferred_classification AS inferredClassification, status,
      account_id AS accountId, account_name AS account, account_type AS accountType, account_subtype AS accountSubtype,
      operation_type AS rail, transaction_type AS transactionType, ${counterpartyExpression()} AS counterparty,
      ${jsonTextSql("raw_json", "$.creditCardMetadata.purchaseDate")} AS purchaseDate,
      is_forecast AS isForecast, has_override AS hasOverride, excluded_from_spending AS excludeFromSpending,
      (SELECT note FROM transaction_overrides WHERE transaction_id = ct.id) AS note,
      CASE WHEN enrichment_source IS NULL THEN 0 ELSE 1 END AS hasEnrichment,
      enrichment_source AS enrichmentSource, enriched_counterparty AS enrichedCounterparty,
      enriched_institution AS enrichedInstitution, enrichment_confidence AS enrichmentConfidence,
      suggested_category AS suggestedCategory`;

// Payment rails accepted by the `rail` filter; membership check keeps the value off the SQL string.
const ACTIVITY_RAILS = new Set(["PIX", "TED", "BOLETO", "DOC"]);

// Uncategorized is one class: no category, a blank one, or any spelling of "uncategorized". Spending and Income,
// the spending audit and a search for the category "Uncategorized" all use this one test, so they agree on the rows.
const UNCATEGORIZED = "Uncategorized";
// What JavaScript's trim() strips (ECMAScript WhiteSpace and LineTerminator), so the SQL and the filter input agree.
const TRIMMED = [9, 10, 11, 12, 13, 32, 160, 5760, ...Array.from({ length: 11 }, (_, i) => 8192 + i), 8232, 8233, 8239, 8287, 12288, 65279];
const BLANKS = `char(${TRIMMED.join(", ")})`;
const uncategorizedSql = (column: string) => `(${column} IS NULL OR trim(${column}, ${BLANKS}) = '' OR lower(trim(${column}, ${BLANKS})) = 'uncategorized')`;
const namesUncategorized = (category: string) => category.trim().toLowerCase() === "uncategorized";

export function getActivity(db: SqliteDatabase, filters: ActivityFilters = {}) {
  const period = periodWhere(filters);
  const clauses = [period.sql];
  const params: Record<string, unknown> = { ...period.params };
  const asList = (value?: string | string[]) => (value == null ? [] : Array.isArray(value) ? value : [value]).map(String).filter((v) => v !== "");
  // Build a safe `col IN (@p0, @p1, …)` clause: column names are compile-time constants, every value is a bound param.
  const inClause = (column: string, values: string[], prefix: string) => {
    if (!values.length) return;
    const keys = values.map((value, i) => { params[`${prefix}${i}`] = value; return `@${prefix}${i}`; });
    clauses.push(`${column} IN (${keys.join(", ")})`);
  };
  inClause("ct.account_id", asList(filters.accountId), "acct");
  // The category "Uncategorized", in any case, finds every uncategorized row, blank and missing categories included.
  const categoryFilter = asList(filters.category);
  if (categoryFilter.some(namesUncategorized)) {
    const named = categoryFilter.filter((category) => !namesUncategorized(category));
    named.forEach((category, i) => { params[`cat${i}`] = category; });
    clauses.push(`(${uncategorizedSql("ct.effective_category")}${named.length ? ` OR ct.effective_category IN (${named.map((_, i) => `@cat${i}`).join(", ")})` : ""})`);
  } else inClause("ct.effective_category", categoryFilter, "cat");
  inClause("ct.classification", asList(filters.classification), "cls");
  inClause("ct.operation_type", asList(filters.rail).filter((rail) => ACTIVITY_RAILS.has(rail)), "rail");
  if (filters.search) {
    clauses.push("(ct.effective_description LIKE @search OR ct.description LIKE @search OR ct.description_raw LIKE @search OR ct.effective_category LIKE @search)");
    params.search = `%${filters.search}%`;
  }
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
  const offset = Math.max(filters.offset ?? 0, 0);
  params.limit = limit;
  params.offset = offset;
  const where = clauses.join(" AND ");
  const sortColumn = filters.sort && Object.hasOwn(ACTIVITY_SORT, filters.sort) ? filters.sort as keyof typeof ACTIVITY_SORT : "date";
  const sortExpr = ACTIVITY_SORT[sortColumn];
  const sortDir = filters.dir === "asc" ? "ASC" : "DESC";
  // Stable tiebreak (recent first, then id) so paging is deterministic under any sort.
  const orderBy = `${sortExpr} ${sortDir}, transaction_date DESC, id DESC`;
  const rows = db.prepare(`
    SELECT ${ACTIVITY_COLUMNS}
    FROM classified_transactions ct WHERE ${where}
    ORDER BY ${orderBy} LIMIT @limit OFFSET @offset
  `).all(params);
  const total = (db.prepare(`SELECT COUNT(*) AS count FROM classified_transactions ct WHERE ${where}`).get(params) as { count: number }).count;
  const categories = db.prepare("SELECT DISTINCT effective_category AS category FROM classified_transactions ORDER BY category").all();
  const accounts = db.prepare("SELECT id, COALESCE(marketing_name, name, 'Account') AS name FROM accounts ORDER BY name").all();
  return { period: dates(filters), total, limit, offset, sort: sortColumn, dir: sortDir.toLowerCase(), rows, categories, accounts };
}

export function getTransaction(db: SqliteDatabase, id: string) {
  return db.prepare(`
    SELECT id, substr(transaction_date, 1, 10) AS date,
      effective_description AS description,
      COALESCE(description, description_raw, 'Transaction') AS importedDescription,
      ROUND(amount, 2) AS rawAmount, ROUND(ABS(amount), 2) AS amount,
      currency_code AS currency, effective_category AS category, category_name AS importedCategory,
      classification, inferred_classification AS inferredClassification, status,
      account_id AS accountId, account_name AS account, account_type AS accountType, account_subtype AS accountSubtype,
      operation_type AS rail, transaction_type AS transactionType,
      ${counterpartyExpression("classified_transactions")} AS counterparty,
      ${jsonTextSql("raw_json", "$.creditCardMetadata.purchaseDate")} AS purchaseDate,
      is_forecast AS isForecast, has_override AS hasOverride,
      excluded_from_spending AS excludeFromSpending,
      (SELECT note FROM transaction_overrides WHERE transaction_id = classified_transactions.id) AS note,
      enrichment_source AS enrichmentSource, enriched_counterparty AS enrichedCounterparty,
      enriched_institution AS enrichedInstitution, enrichment_confidence AS enrichmentConfidence,
      suggested_category AS suggestedCategory
    FROM classified_transactions WHERE id = ?
  `).get(id) ?? null;
}

export function getPortfolio(db: SqliteDatabase) {
  const accounts = db.prepare(`
    SELECT id, COALESCE(marketing_name, name, 'Account') AS name, type, subtype,
      ROUND(COALESCE(balance, 0), 2) AS balance, COALESCE(currency_code, 'BRL') AS currency
    FROM accounts ORDER BY balance DESC
  `).all() as Array<{ type: string; balance: number }>;
  const investments = db.prepare(`
    SELECT id, type, subtype, name, issuer, ROUND(COALESCE(amount, balance, 0), 2) AS value,
      ROUND(COALESCE(amount_original, 0), 2) AS principal,
      ROUND(COALESCE(amount, balance, 0) - COALESCE(amount_original, 0), 2) AS gain,
      currency_code AS currency, due_date AS dueDate
    FROM investments ORDER BY value DESC
  `).all() as Array<Record<string, unknown>>;
  const loans = db.prepare(`
    SELECT id, type, product_name AS name, ROUND(COALESCE(balance_due, 0), 2) AS balanceDue,
      currency_code AS currency, due_date AS dueDate FROM loans ORDER BY balance_due DESC
  `).all() as Array<{ balanceDue: number }>;
  const cash = accounts.filter((a) => a.type !== "CREDIT").reduce((sum, a) => sum + a.balance, 0);
  const cardDebt = accounts.filter((a) => a.type === "CREDIT").reduce((sum, a) => sum + Math.abs(a.balance), 0);
  const invested = investments.reduce((sum, row) => sum + Number(row.value), 0);
  const loanDebt = loans.reduce((sum, row) => sum + Number(row.balanceDue), 0);
  return {
    summary: {
      cash: money(cash),
      investments: money(invested),
      cardDebt: money(cardDebt),
      loanDebt: money(loanDebt),
      assets: money(cash + invested),
      liabilities: money(cardDebt + loanDebt),
      netWorth: money(cash + invested - cardDebt - loanDebt),
    },
    allocation: [
      { name: "Cash", value: money(cash) },
      { name: "Fixed income", value: money(invested) },
    ].filter((item) => item.value > 0),
    accounts,
    investments,
    loans,
  };
}

// --- Credit-card deep-dive -------------------------------------------------

// Per-card summary pulled straight from the stored Pluggy payload via SQLite JSON1.
const CARD_SUMMARY_SELECT = `
  SELECT id,
    COALESCE(marketing_name, name, 'Card') AS name,
    ${jsonTextSql("raw_json", "$.creditData.brand")} AS brand,
    ${jsonTextSql("raw_json", "$.creditData.level")} AS level,
    ROUND(COALESCE(balance, 0), 2) AS balance,
    ROUND(COALESCE(json_extract(raw_json, '$.creditData.creditLimit'), 0), 2) AS creditLimit,
    ROUND(COALESCE(json_extract(raw_json, '$.creditData.availableCreditLimit'), 0), 2) AS availableLimit,
    ${jsonTextSql("raw_json", "$.creditData.balanceDueDate")} AS dueDate,
    ROUND(COALESCE(json_extract(raw_json, '$.creditData.minimumPayment'), 0), 2) AS minimumPayment,
    ${accountCurrencySql("currency_code")} AS currency
  FROM accounts
`;

type CardSummaryRow = {
  id: string; name: string; brand: string | null; level: string | null;
  balance: number; creditLimit: number; availableLimit: number;
  dueDate: string | null; minimumPayment: number; currency: string;
};

function shapeCard(row: CardSummaryRow) {
  const used = money(Math.abs(row.balance));
  return {
    ...row,
    used,
    utilization: row.creditLimit > 0 ? Number(((used / row.creditLimit) * 100).toFixed(1)) : null,
  };
}

/** A row's own instalment number and plan size, as its card metadata gives them, when it does. */
export type Instalment = { number?: number | null; total?: number | null };
/** The SQL terms for a row's Instalment, read from `column` (a raw_json). */
const instalmentSql = (column: string) => `${jsonCountSql(column, "$.creditCardMetadata.installmentNumber")} AS instalmentNumber,
      ${jsonCountSql(column, "$.creditCardMetadata.totalInstallments")} AS instalmentTotal`;
type InstalmentColumns = { instalmentNumber: number | null; instalmentTotal: number | null };
const instalmentOf = (row: InstalmentColumns): Instalment => ({ number: row.instalmentNumber, total: row.instalmentTotal });

/** Where a trailing instalment marker ("03/10", "4/6") starts in `text`, or -1. The marker follows whitespace or a
 * letter (or its combining mark), never a digit or a separator, so digits inside a longer number ("529.982.247/25") are
 * never taken for one. Only when the row's own instalment number and total are those a trailing number pair states is
 * that pair the marker whatever stands before it: "…-2503/10" of the 3rd of 10 is "…-25" and "03/10", and so is
 * "…-253/10" ("53/10" states no 3rd, its last digit does). A marker the metadata states also takes the sign that sets
 * it apart, a hyphen (spaced or not) or a dot just before it: "LOJA-2/6", "LOJA - 2/6" and "LOJA.2/6" are "LOJA". */
function instalmentStart(text: string, instalment?: Instalment): number {
  const plain = /(?<![^\s\p{L}\p{M}])\d{1,2}\/\d{1,2}\s*$/u.exec(text)?.index ?? -1;
  const { number, total } = instalment ?? {}, stated = /(\d{1,2})\/(\d{1,2})\s*$/u.exec(text);
  if (!stated || !Number.isInteger(number) || Number(stated[2]) !== total) return plain;
  const start = Number(stated[1]) === number ? stated.index : stated[1]!.length === 2 && Number(stated[1]![1]) === number ? stated.index + 1 : -1;
  if (start < 0 || (plain >= 0 && plain !== start)) return plain;
  return separatorStart(text, start);
}

/** Where the sign setting apart a marker at `start` begins: a dash with any whitespace on either side ("LOJA - 2/6"
 * from the space after LOJA), else a dot just before it ("LOJA.2/6"), else `start`. One scan backwards from `start`, so a
 * long run of whitespace is read once. */
function separatorStart(text: string, start: number): number {
  const space = (at: number) => /\s/u.test(text.charAt(at));
  let at = start;
  while (at > 0 && space(at - 1)) at--;
  // A dash is one code point, which may take two code units.
  const isDash = (from: number) => from >= 0 && /^\p{Pd}$/u.test(text.slice(from, at));
  const dash = isDash(at - 1) ? 1 : isDash(at - 2) ? 2 : 0;
  if (dash) {
    at -= dash;
    while (at > 0 && space(at - 1)) at--;
    return at;
  }
  return start > 0 && text.charAt(start - 1) === "." ? start - 1 : start;
}

/** `description`, composed (NFC), with a trailing instalment marker set apart from what it is glued to by a space
 * ("SILVA03/10" is "SILVA 03/10"), so a word or a number before it reads whole; unchanged when it has none. Chat's web
 * lookup checks this form of every description for a person and for what is no purchase. */
export function detachInstalment(description: string, instalment?: Instalment): string {
  const text = description.normalize("NFC"), start = instalmentStart(text, instalment);
  return start < 0 ? text : `${text.slice(0, start).trim()} ${text.slice(start).trim()}`.trim();
}

/** A merchant string, composed (NFC), minus a trailing installment marker like " 03/10" or "SOFA4/6"'s (instalmentStart),
 * so installments group together, an accented letter written as one character or as a letter and a combining mark
 * alike. Chat's web lookup strips a card purchase's name with it too, after checking the whole name for a person. */
export const cleanMerchant = (description: string, instalment?: Instalment) => {
  const text = description.normalize("NFC"), start = instalmentStart(text, instalment);
  return (start < 0 ? text : text.slice(0, start)).trim() || text;
};

export function getCards(db: SqliteDatabase) {
  const rows = db.prepare(`
    ${CARD_SUMMARY_SELECT}
    WHERE type = 'CREDIT'
      AND COALESCE(json_extract(raw_json, '$.creditData.creditLimit'), 0) >= 1
      AND (ABS(COALESCE(balance, 0)) > 0 OR id IN (SELECT DISTINCT account_id FROM transactions))
    ORDER BY ABS(COALESCE(balance, 0)) DESC
  `).all() as CardSummaryRow[];
  return { cards: rows.map(shapeCard) };
}

export function getCardDetail(db: SqliteDatabase, id: string, filters: Filters = {}) {
  const summary = db.prepare(`${CARD_SUMMARY_SELECT} WHERE id = ? AND type = 'CREDIT'`).get(id) as CardSummaryRow | undefined;
  if (!summary) return null;
  const { from, to } = dates(filters);
  // Only purchases in the card's own currency add up; a trip abroad would otherwise sum yen into reais.
  const scope = { id, from, to, currency: summary.currency };
  const spendWhere = `account_id = @id AND classification = 'expense' AND excluded_from_spending = 0
    AND is_forecast = 0 AND date(transaction_date) BETWEEN date(@from) AND date(@to)
    AND COALESCE(NULLIF(currency_code, ''), @currency) = @currency`;

  const totals = db.prepare(`
    SELECT COALESCE(SUM(ABS(amount)), 0) AS spending, COUNT(*) AS txnCount
    FROM classified_transactions WHERE ${spendWhere}
  `).get(scope) as { spending: number; txnCount: number };
  const spending = money(totals.spending);

  const categories = db.prepare(`
    SELECT effective_category AS category, ROUND(SUM(ABS(amount)), 2) AS amount, COUNT(*) AS count
    FROM classified_transactions WHERE ${spendWhere}
    GROUP BY effective_category ORDER BY amount DESC LIMIT 12
  `).all(scope) as Array<{ category: string; amount: number; count: number }>;

  const monthly = db.prepare(`
    SELECT substr(transaction_date, 1, 7) AS month, ROUND(SUM(ABS(amount)), 2) AS amount
    FROM classified_transactions WHERE ${spendWhere}
    GROUP BY month ORDER BY month
  `).all(scope) as Array<{ month: string; amount: number }>;

  const statements = (db.prepare(`
    SELECT substr(due_date, 1, 7) AS month, due_date AS dueDate, ROUND(COALESCE(total_amount, 0), 2) AS amount
    FROM bills WHERE account_id = ? ORDER BY due_date DESC LIMIT 12
  `).all(id) as Array<{ month: string; dueDate: string; amount: number }>).reverse();

  // Grouped by the effective description itself: a GROUP BY on the alias would name the view's own description column,
  // which is null for every row whose bank gave only a raw description, and so join those merchants into one.
  const merchantRows = db.prepare(`
    SELECT effective_description AS description, ${instalmentSql("raw_json")},
      ROUND(SUM(ABS(amount)), 2) AS amount, COUNT(*) AS count
    FROM classified_transactions WHERE ${spendWhere}
    GROUP BY effective_description, instalmentNumber, instalmentTotal
  `).all(scope) as Array<{ description: string; amount: number; count: number } & InstalmentColumns>;
  const merchantMap = new Map<string, { merchant: string; amount: number; count: number }>();
  for (const row of merchantRows) {
    const key = cleanMerchant(row.description, instalmentOf(row));
    const entry = merchantMap.get(key) ?? { merchant: key, amount: 0, count: 0 };
    entry.amount = money(entry.amount + row.amount);
    entry.count += row.count;
    merchantMap.set(key, entry);
  }
  const merchants = [...merchantMap.values()].sort((a, b) => b.amount - a.amount).slice(0, 10);

  const installments = getCardInstallments(db, id);

  return {
    card: shapeCard(summary),
    period: { from, to },
    totals: { spending, txnCount: totals.txnCount, avgTxn: totals.txnCount ? money(spending / totals.txnCount) : 0 },
    categories,
    monthly: monthly.map((row) => ({ month: row.month, amount: money(row.amount) })),
    statements,
    merchants,
    installments,
  };
}

// Installment commitments grouped by purchase/plan. We rely on the trustworthy fields
// (installment number, total, amount) rather than Pluggy's billForecastDate, whose month tagging is
// unreliable. "remaining" counts installments still dated in the future; "paid" is derived from the
// plan size so it stays correct even when a purchase's early installments predate the synced history.
function getCardInstallments(db: SqliteDatabase, id: string) {
  const rows = db.prepare(`
    SELECT
      ${jsonTextSql("raw_json", "$.creditCardMetadata.purchaseDate")} AS purchaseDate,
      ${jsonCountSql("raw_json", "$.creditCardMetadata.totalInstallments")} AS total,
      ${jsonCountSql("raw_json", "$.creditCardMetadata.installmentNumber")} AS number,
      COALESCE(description, description_raw, 'Purchase') AS description,
      ROUND(ABS(amount), 2) AS amount,
      (datetime(transaction_date) > datetime('now')) AS isFuture
    FROM transactions
    WHERE account_id = ?
      AND ${jsonCountSql("raw_json", "$.creditCardMetadata.totalInstallments")} > 1
  `).all(id) as Array<{ purchaseDate: string | null; total: number; number: number | null; description: string; amount: number; isFuture: number }>;

  type Plan = { description: string; totalInstallments: number; paid: number; remaining: number; perInstallment: number; remainingAmount: number };
  const plans = new Map<string, Plan>();
  let committedTotal = 0;
  for (const row of rows) {
    const description = cleanMerchant(row.description, { number: row.number, total: row.total });
    const key = `${row.purchaseDate ?? "?"}|${row.total}|${description}`;
    const plan = plans.get(key) ?? {
      description, totalInstallments: row.total,
      paid: 0, remaining: 0, perInstallment: row.amount, remainingAmount: 0,
    };
    if (row.isFuture) {
      plan.remaining += 1;
      plan.remainingAmount = money(plan.remainingAmount + row.amount);
      committedTotal = money(committedTotal + row.amount);
    }
    plans.set(key, plan);
  }
  const active = [...plans.values()]
    .filter((plan) => plan.remaining > 0)
    .map((plan) => ({ ...plan, paid: plan.totalInstallments - plan.remaining, perInstallment: money(plan.remainingAmount / plan.remaining) }))
    .sort((a, b) => b.remainingAmount - a.remainingAmount)
    .slice(0, 12);
  return { committedTotal, plans: active };
}

// --- Card spending across every card ---------------------------------------

// Charges the card issuer adds on top of purchases: revolving interest, IOF, annual and late fees.
const CARD_FEE_CATEGORIES = new Set(["Bank fees", "Tax on financial operations", "Interests charged", "Credit card fees", "Late payment and overdraft costs"]);
// "SEM JUROS" is an interest-free installment purchase and a bare MULTA can be a traffic fine: neither is an issuer fee.
export const CARD_FEE_PATTERN = /\b(IOF|ENCARGOS?|ENC FINANC|ANUID\w*|TARIFA|MORA|ROTATIV\w*|ATRASO)\b|(?<!SEM )\bJUROS\b/i;
// The part of those fees owed for not paying the statement in full or on time (revolving, late, cash advance).
const CARD_INTEREST_PATTERN = /\b(ROTATIV\w*|ATRASO|MORA|ENCARGOS?|ENC FINANC)\b|(?<!SEM )\bJUROS\b/i;
/** Whether a card charge is one the issuer adds on top of purchases, by its category or its description: what Cards
 * lists as fees and interest. Chat's web lookup never searches one. */
export const isCardIssuerCharge = (category: string, description: string) => CARD_FEE_CATEGORIES.has(category) || CARD_FEE_PATTERN.test(description);

type CardSpendingRow = { accountId: string; accountName: string; cardNumber: string | null; currency: string; date: string; description: string; category: string; amount: number } & InstalmentColumns;

// Calendar months touched by [from, to]: the buckets of the monthly chart.
function monthsBetween(from: string, to: string) {
  const months: string[] = [];
  const cursor = new Date(`${from.slice(0, 7)}-01T00:00:00Z`);
  const last = to.slice(0, 7);
  while (cursor.toISOString().slice(0, 7) <= last) {
    months.push(cursor.toISOString().slice(0, 7));
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return months;
}

function cardPurchases(db: SqliteDatabase, from: string, to: string) {
  return db.prepare(`
    SELECT ct.account_id AS accountId, ct.account_name AS accountName,
      substr(${cardTailSql("ct.raw_json", "$.creditCardMetadata.cardNumber")}, -4) AS cardNumber, -- final digits only
      ${effectiveCurrencySql("ct.currency_code", "a.currency_code")} AS currency,
      date(ct.transaction_date) AS date, ct.effective_description AS description, ${instalmentSql("ct.raw_json")},
      COALESCE(ct.effective_category, 'Uncategorized') AS category, ABS(ct.amount) AS amount
    FROM classified_transactions ct JOIN accounts a ON a.id = ct.account_id
    WHERE ct.account_type = 'CREDIT' AND ct.classification = 'expense' AND ct.excluded_from_spending = 0
      AND ct.is_forecast = 0 AND date(ct.transaction_date) BETWEEN date(@from) AND date(@to)
    ORDER BY ct.transaction_date
  `).all({ from, to }) as CardSpendingRow[];
}

// Spending on every credit card together. Amounts are only added within one currency: the cards'
// own currency carries the analysis, and purchases billed in another currency are reported apart,
// in that currency. Pluggy sends a converted amount (`amountInAccountCurrency` in the stored
// payload), but nothing reads it yet.
export function getCardSpending(db: SqliteDatabase, filters: Pick<Filters, "from" | "to"> = {}) {
  const { from, to } = dates(filters);
  const currency = (db.prepare(`
    SELECT ${accountCurrencySql("currency_code")} AS currency FROM accounts WHERE type = 'CREDIT'
    GROUP BY currency ORDER BY COUNT(*) DESC, currency LIMIT 1
  `).get() as { currency: string } | undefined)?.currency ?? "BRL";
  const rows = cardPurchases(db, from, to);
  const local = rows.filter((row) => row.currency === currency);
  const months = monthsBetween(from, to);
  // The period's length in months; a rolling "last 6 months" touches 7 calendar months but lasts 6.
  const dayMs = 86_400_000;
  const periodMonths = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) + dayMs) / dayMs / (365.25 / 12);
  const isFee = (row: CardSpendingRow) => isCardIssuerCharge(row.category, row.description);

  const spending = money(local.reduce((sum, row) => sum + row.amount, 0));
  const previous = previousPeriod(from, to);
  const previousSpending = money(cardPurchases(db, previous.from, previous.to)
    .filter((row) => row.currency === currency).reduce((sum, row) => sum + row.amount, 0));

  const cardMap = new Map<string, { id: string; name: string; spending: number; count: number }>();
  // One card account can carry several plastics (an additional card for a spouse, a virtual card),
  // which Pluggy tells apart only by the final digits on each purchase.
  const additional = new Set((db.prepare(`
    SELECT a.id || '|' || substr(${cardTailSql("extra.value", "$.number")}, -4) AS key
    FROM accounts a, json_each(COALESCE(json_extract(a.raw_json, '$.creditData.additionalCards'), '[]')) extra
    WHERE a.type = 'CREDIT'
  `).all() as Array<{ key: string }>).map((row) => row.key));
  const plasticMap = new Map<string, { accountId: string; accountName: string; number: string | null; additional: boolean; spending: number; count: number; lastDate: string }>();
  const monthMap = new Map(months.map((key) => [key, { month: key, total: 0, byCard: {} as Record<string, number> }]));
  const categoryMap = new Map<string, { category: string; amount: number; count: number }>();
  const merchantMap = new Map<string, { merchant: string; amount: number; count: number; months: Set<string>; lastDate: string }>();
  const feeMap = new Map<string, { description: string; amount: number; count: number; interest: boolean }>();
  for (const row of local) {
    const card = cardMap.get(row.accountId) ?? { id: row.accountId, name: row.accountName.trim(), spending: 0, count: 0 };
    card.spending = money(card.spending + row.amount);
    card.count += 1;
    cardMap.set(row.accountId, card);

    const plasticKey = `${row.accountId}|${row.cardNumber ?? ""}`;
    const plastic = plasticMap.get(plasticKey) ?? {
      accountId: row.accountId, accountName: row.accountName.trim(), number: row.cardNumber,
      additional: additional.has(plasticKey), spending: 0, count: 0, lastDate: row.date,
    };
    plastic.spending = money(plastic.spending + row.amount);
    plastic.count += 1;
    if (row.date > plastic.lastDate) plastic.lastDate = row.date;
    plasticMap.set(plasticKey, plastic);

    const bucket = monthMap.get(row.date.slice(0, 7));
    if (bucket) {
      bucket.total = money(bucket.total + row.amount);
      bucket.byCard[row.accountId] = money((bucket.byCard[row.accountId] ?? 0) + row.amount);
    }

    const category = categoryMap.get(row.category) ?? { category: row.category, amount: 0, count: 0 };
    category.amount = money(category.amount + row.amount);
    category.count += 1;
    categoryMap.set(row.category, category);

    const key = cleanMerchant(row.description, instalmentOf(row));
    if (isFee(row)) {
      const fee = feeMap.get(key) ?? { description: key, amount: 0, count: 0, interest: CARD_INTEREST_PATTERN.test(key) };
      fee.amount = money(fee.amount + row.amount);
      fee.count += 1;
      feeMap.set(key, fee);
      continue;
    }
    const merchant = merchantMap.get(key) ?? { merchant: key, amount: 0, count: 0, months: new Set<string>(), lastDate: row.date };
    merchant.amount = money(merchant.amount + row.amount);
    merchant.count += 1;
    merchant.months.add(row.date.slice(0, 7));
    merchant.lastDate = row.date;
    merchantMap.set(key, merchant);
  }

  const merchants = [...merchantMap.values()].sort((a, b) => b.amount - a.amount);
  // A charge is recurring when it shows up in at least half the period's months, and in two at the very least.
  const recurringMonths = Math.max(2, Math.ceil(Math.round(periodMonths) / 2));
  const recurring = merchants
    .filter((merchant) => merchant.months.size >= recurringMonths)
    .slice(0, 12)
    .map((merchant) => ({
      merchant: merchant.merchant, months: merchant.months.size, count: merchant.count,
      amount: merchant.amount, monthlyAverage: money(merchant.amount / merchant.months.size), lastDate: merchant.lastDate,
    }));
  const fees = [...feeMap.values()].sort((a, b) => b.amount - a.amount);

  const foreignMap = new Map<string, { currency: string; amount: number; count: number; firstDate: string; lastDate: string }>();
  for (const row of rows) {
    if (row.currency === currency) continue;
    const entry = foreignMap.get(row.currency) ?? { currency: row.currency, amount: 0, count: 0, firstDate: row.date, lastDate: row.date };
    entry.amount = money(entry.amount + row.amount);
    entry.count += 1;
    if (row.date < entry.firstDate) entry.firstDate = row.date;
    if (row.date > entry.lastDate) entry.lastDate = row.date;
    foreignMap.set(row.currency, entry);
  }

  // What was actually billed: the card statements falling due in the period, in the cards' currency.
  const statementRows = db.prepare(`
    SELECT date(b.due_date) AS dueDate, b.account_id AS accountId, COALESCE(a.marketing_name, a.name, 'Card') AS accountName,
      ROUND(COALESCE(b.total_amount, 0), 2) AS amount
    FROM bills b JOIN accounts a ON a.id = b.account_id
    WHERE a.type = 'CREDIT' AND ${effectiveCurrencySql("b.currency_code", "a.currency_code")} = @currency
      AND date(b.due_date) BETWEEN date(@from) AND date(@to)
    ORDER BY b.due_date
  `).all({ currency, from, to }) as Array<{ dueDate: string; accountId: string; accountName: string; amount: number }>;
  const statementMap = new Map<string, { month: string; total: number; byCard: Record<string, number> }>();
  for (const row of statementRows) {
    const key = row.dueDate.slice(0, 7);
    const entry = statementMap.get(key) ?? { month: key, total: 0, byCard: {} };
    entry.total = money(entry.total + row.amount);
    entry.byCard[row.accountId] = money((entry.byCard[row.accountId] ?? 0) + row.amount);
    statementMap.set(key, entry);
    // A card can bill in the period without a purchase in it; it still belongs in the card list.
    if (!cardMap.has(row.accountId)) cardMap.set(row.accountId, { id: row.accountId, name: row.accountName.trim(), spending: 0, count: 0 });
  }
  const statements = [...statementMap.values()];

  return {
    period: { from, to },
    currency,
    totals: {
      spending,
      count: local.length,
      avgPurchase: local.length ? money(spending / local.length) : 0,
      monthlyAverage: money(spending / periodMonths),
      previousSpending,
      deltaPct: pctChange(spending, previousSpending),
      statements: money(statements.reduce((sum, statement) => sum + statement.total, 0)),
      fees: money(fees.reduce((sum, fee) => sum + fee.amount, 0)),
      interest: money(fees.filter((fee) => fee.interest).reduce((sum, fee) => sum + fee.amount, 0)),
    },
    cards: [...cardMap.values()].sort((a, b) => b.spending - a.spending),
    plastics: [...plasticMap.values()].sort((a, b) => b.spending - a.spending),
    statements,
    monthly: [...monthMap.values()],
    categories: [...categoryMap.values()].sort((a, b) => b.amount - a.amount).slice(0, 12),
    merchants: merchants.slice(0, 10).map(({ merchant, amount, count }) => ({ merchant, amount, count })),
    recurring,
    recurringMonths,
    fees,
    foreign: [...foreignMap.values()].sort((a, b) => b.count - a.count),
  };
}

// --- PIX / payment-rail deep-dive -----------------------------------------

export function getPayments(db: SqliteDatabase, filters: Filters = {}) {
  const { from, to } = dates(filters);
  const scope = { from, to };
  const period = "date(transaction_date) BETWEEN date(@from) AND date(@to) AND is_forecast = 0";
  // 1/0 flag for "counterparty is the account owner", using the classification view's owner-name
  // set and normalization. JSON paths are literal constants, never user input.
  const selfExpr = (path: string) =>
    `CASE WHEN ${isOwnerNameSql(`json_extract(payment_data_json, '${path}')`)} THEN 1 ELSE 0 END`;
  const pixWhere = `operation_type = 'PIX' AND ${period}`;

  const rails = db.prepare(`
    SELECT CASE WHEN operation_type IN ('PIX','TED','BOLETO','DOC') THEN operation_type ELSE 'Other' END AS rail,
      ROUND(COALESCE(SUM(CASE WHEN transaction_type='DEBIT' THEN ABS(amount) END),0),2) AS sent,
      ROUND(COALESCE(SUM(CASE WHEN transaction_type='CREDIT' THEN ABS(amount) END),0),2) AS received,
      COUNT(*) AS count
    FROM classified_transactions
    WHERE account_type <> 'CREDIT' AND ${period}
    GROUP BY rail ORDER BY (sent + received) DESC
  `).all(scope) as Array<{ rail: string; sent: number; received: number; count: number }>;

  const totalsRow = db.prepare(`
    SELECT
      ROUND(COALESCE(SUM(CASE WHEN transaction_type='DEBIT' THEN ABS(amount) END),0),2) AS sent,
      ROUND(COALESCE(SUM(CASE WHEN transaction_type='CREDIT' THEN ABS(amount) END),0),2) AS received,
      COUNT(*) AS count,
      ROUND(COALESCE(SUM(CASE WHEN transaction_type='DEBIT' AND ${selfExpr("$.receiver.name")}=0 THEN ABS(amount) END),0),2) AS externalSent
    FROM classified_transactions WHERE ${pixWhere}
  `).get(scope) as { sent: number; received: number; count: number; externalSent: number };

  const monthly = db.prepare(`
    SELECT substr(transaction_date,1,7) AS month,
      ROUND(COALESCE(SUM(CASE WHEN transaction_type='DEBIT' THEN ABS(amount) END),0),2) AS sent,
      ROUND(COALESCE(SUM(CASE WHEN transaction_type='CREDIT' THEN ABS(amount) END),0),2) AS received
    FROM classified_transactions WHERE ${pixWhere}
    GROUP BY month ORDER BY month
  `).all(scope) as Array<{ month: string; sent: number; received: number }>;

  const outflowSplit = db.prepare(`
    SELECT CASE
        WHEN classification='expense' THEN 'Spending'
        WHEN classification='investment' THEN 'Investments'
        WHEN ${selfExpr("$.receiver.name")}=1 THEN 'To myself'
        ELSE 'Other people' END AS name,
      ROUND(SUM(ABS(amount)),2) AS value
    FROM classified_transactions WHERE ${pixWhere} AND transaction_type='DEBIT'
    GROUP BY name ORDER BY value DESC
  `).all(scope) as Array<{ name: string; value: number }>;

  const spendingByCategory = db.prepare(`
    SELECT effective_category AS category, ROUND(SUM(ABS(amount)),2) AS amount, COUNT(*) AS count
    FROM classified_transactions
    WHERE ${pixWhere} AND classification='expense' AND excluded_from_spending=0
    GROUP BY category ORDER BY amount DESC LIMIT 10
  `).all(scope) as Array<{ category: string; amount: number; count: number }>;

  const leaderboard = (dir: "DEBIT" | "CREDIT", namePath: string) => db.prepare(`
    SELECT ${jsonTextSql("payment_data_json", namePath)} AS party,
      ROUND(SUM(ABS(amount)),2) AS amount, COUNT(*) AS count
    FROM classified_transactions
    WHERE ${pixWhere} AND transaction_type='${dir}'
      AND ${jsonTextSql("payment_data_json", namePath)} IS NOT NULL
      AND ${selfExpr(namePath)}=0
    GROUP BY party ORDER BY amount DESC LIMIT 10
  `).all(scope) as Array<{ party: string; amount: number; count: number }>;

  return {
    period: { from, to },
    totals: {
      sent: money(totalsRow.sent), received: money(totalsRow.received),
      net: money(totalsRow.received - totalsRow.sent), count: totalsRow.count,
      externalSent: money(totalsRow.externalSent),
    },
    rails,
    monthly,
    outflowSplit,
    spendingByCategory,
    topPayees: leaderboard("DEBIT", "$.receiver.name"),
    topSenders: leaderboard("CREDIT", "$.payer.name"),
  };
}

type AuditAggregate = { currency: string; count: number; amount: number };

function auditIssue(db: SqliteDatabase, periodSql: string, condition: string, params: Record<string, unknown>) {
  const totals = db.prepare(`
    SELECT COALESCE(ct.currency_code, 'BRL') AS currency, COUNT(*) AS count, ROUND(SUM(ABS(ct.amount)), 2) AS amount
    FROM classified_transactions ct WHERE ${periodSql} AND (${condition})
    GROUP BY currency ORDER BY currency
  `).all(params) as AuditAggregate[];
  const rows = db.prepare(`
    SELECT ct.id, ct.transaction_date AS date, ct.effective_description AS description,
      ROUND(ABS(ct.amount), 2) AS amount, COALESCE(ct.currency_code, 'BRL') AS currency,
      ct.effective_category AS category, ct.classification, ct.account_id AS accountId,
      ct.account_name AS account, ct.account_type AS accountType, ct.operation_type AS rail,
      ct.transaction_type AS transactionType, ${counterpartyExpression()} AS counterparty,
      ct.is_forecast AS isForecast, ct.has_override AS hasOverride,
      ct.excluded_from_spending AS excludeFromSpending,
      (SELECT note FROM transaction_overrides WHERE transaction_id=ct.id) AS note
    FROM classified_transactions ct WHERE ${periodSql} AND (${condition})
    ORDER BY ABS(ct.amount) DESC, ct.transaction_date DESC, ct.id DESC LIMIT 20`).all(params);
  return { count: totals.reduce((sum, row) => sum + row.count, 0), totalsByCurrency: totals, sample: rows };
}

export function getSpendingAudit(db: SqliteDatabase, filters: Pick<ActivityFilters, "from" | "to" | "includeForecast"> = {}) {
  const period = periodWhere(filters);
  const selfReceiver = isOwnerNameSql("json_extract(ct.payment_data_json, '$.receiver.name')");
  const conditions = {
    uncategorized: `ct.classification='expense' AND ct.excluded_from_spending=0 AND ${uncategorizedSql("ct.effective_category")}`,
    excludedExpenses: "ct.classification='expense' AND ct.excluded_from_spending=1",
    externalPixOutsideSpending: `ct.operation_type='PIX' AND ct.transaction_type='DEBIT' AND COALESCE((${selfReceiver}), 0)=0 AND ct.classification<>'expense'`,
    selfPixAsSpending: `ct.operation_type='PIX' AND ct.transaction_type='DEBIT' AND (${selfReceiver}) AND ct.classification='expense' AND ct.excluded_from_spending=0`,
    possibleCardPayments: `
    ct.account_type<>'CREDIT' AND ct.classification='expense' AND ct.excluded_from_spending=0 AND (
      lower(ct.effective_category) LIKE '%credit card%' OR lower(ct.effective_category) LIKE '%cartão%' OR
      lower(ct.effective_description) LIKE '%fatura%' OR lower(ct.effective_description) LIKE '%pagamento cart%'
    )`,
  };
  const uncategorized = auditIssue(db, period.sql, conditions.uncategorized, period.params);
  const excludedExpenses = auditIssue(db, period.sql, conditions.excludedExpenses, period.params);
  const externalPixOutsideSpending = auditIssue(db, period.sql, conditions.externalPixOutsideSpending, period.params);
  const selfPixAsSpending = auditIssue(db, period.sql, conditions.selfPixAsSpending, period.params);
  const possibleCardPayments = auditIssue(db, period.sql, conditions.possibleCardPayments, period.params);
  const data = db.prepare(`
    SELECT MAX(CASE WHEN is_forecast=0 THEN substr(transaction_date,1,10) END) AS dataThrough,
      COUNT(CASE WHEN status='PENDING' THEN 1 END) AS pendingCount
    FROM classified_transactions ct WHERE date(transaction_date) BETWEEN date(@from) AND date(@to)
  `).get(period.params) as { dataThrough: string | null; pendingCount: number };
  const latestSync = db.prepare(`SELECT status, completed_at AS completedAt FROM sync_runs ORDER BY id DESC LIMIT 1`).get() ?? null;
  const issues = { uncategorized, excludedExpenses, externalPixOutsideSpending, selfPixAsSpending, possibleCardPayments };
  const findingCount = Object.values(issues).reduce((sum, issue) => sum + issue.count, 0);
  const summary = db.prepare(`
    SELECT COALESCE(ct.currency_code, 'BRL') AS currency,
      COUNT(CASE WHEN ct.classification='expense' THEN 1 END) AS expenseCount,
      COUNT(CASE WHEN ct.classification='expense' AND ct.excluded_from_spending=0 THEN 1 END) AS spendingCount,
      ROUND(COALESCE(SUM(CASE WHEN ct.classification='expense' AND ct.excluded_from_spending=0 THEN ABS(ct.amount) END), 0), 2) AS spendingAmount,
      COUNT(CASE WHEN ct.classification='expense' AND ct.excluded_from_spending=1 THEN 1 END) AS excludedCount,
      ROUND(COALESCE(SUM(CASE WHEN ct.classification='expense' AND ct.excluded_from_spending=1 THEN ABS(ct.amount) END), 0), 2) AS excludedAmount
    FROM classified_transactions ct WHERE ${period.sql}
    GROUP BY currency ORDER BY currency
  `).all(period.params);
  const uniqueTransactionsToReview = (db.prepare(`
    SELECT COUNT(*) AS count FROM classified_transactions ct WHERE ${period.sql}
      AND (${Object.values(conditions).map((condition) => `(${condition})`).join(" OR ")})
  `).get(period.params) as { count: number }).count;
  return {
    period: dates(filters), dataThrough: data.dataThrough, pendingCount: data.pendingCount, latestSync,
    summary: { totalsByCurrency: summary },
    findingCount, uniqueTransactionsToReview,
    issues,
    warnings: [
      ...(uncategorized.count ? ["Uncategorized included expenses need merchant review."] : []),
      ...(externalPixOutsideSpending.count ? ["External outgoing PIX outside spending may include payments hidden as transfers, investments, or other movements."] : []),
      ...(selfPixAsSpending.count ? ["PIX transfers to the account owner are currently counted as spending."] : []),
      ...(possibleCardPayments.count ? ["Possible credit-card payments are currently counted as spending and may duplicate card purchases."] : []),
    ],
  };
}

// --- Spending and income: totals, sources and drill-down -------------------

export const FLOW_DIRECTIONS = ["spending", "income"] as const;
export type FlowDirection = typeof FLOW_DIRECTIONS[number];
export const FLOW_SORT_FIELDS = ["date", "amount", "description"] as const;
// A source is a credit-card account or, off the cards, the rail the money moved on. TED and DOC are both bank transfers.
const FLOW_METHODS = { pix: "PIX", boleto: "Boleto", transfer: "Transfer", other: "Other" } as const;
export const FLOW_SOURCE_PATTERN = /^(account:.+|method:(pix|boleto|transfer|other))$/;
// The longest category and merchant a drill-down request takes. Every key getFlows emits fits, so each one opens.
export const FLOW_CATEGORY_MAX = 80;
export const FLOW_MERCHANT_MAX = 200;

export type FlowFilters = Pick<Filters, "from" | "to"> & { direction: FlowDirection; source?: string[]; category?: string; merchant?: string };
export type FlowTransactionFilters = FlowFilters & { limit?: number; offset?: number; sort?: typeof FLOW_SORT_FIELDS[number]; dir?: "asc" | "desc" };

type FlowRow = {
  id: string; postedAt: string; date: string; amount: number; currency: string; category: string | null; uncategorized: 0 | 1;
  accountId: string; accountType: string | null; rail: string; description: string; counterparty: string | null;
} & InstalmentColumns;
type Tally = { amount: number; count: number };

const collapseSpaces = (value: string) => value.trim().replace(/\s+/g, " ");
const NO_DESCRIPTION = "No description";
// The first `length` UTF-16 units of a name, never ending inside a character.
const cutTo = (name: string, length: number) => {
  const code = name.charCodeAt(length - 1);
  return name.slice(0, code >= 0xd800 && code <= 0xdbff ? length - 1 : length);
};
// A name as the label shown for it: whole when it fits, else cut to fit and marked with an ellipsis.
const fitLabel = (name: string, max: number) => name.length <= max ? name : `${cutTo(name, max - 1)}…`;
// A name as a drill-down key that fits the route: whole when it fits, else its start, an ellipsis and a short hash of
// the whole name (as `fold` normalizes it), so long names that share their start are still told apart.
function boundedKey(name: string, max: number, fold = (value: string) => value) {
  if (name.length <= max) return name;
  const hash = createHash("sha256").update(fold(name)).digest("hex").slice(0, 8);
  return `${cutTo(name, max - hash.length - 2)}… ${hash}`;
}
const foldMerchant = (name: string) => name.toLocaleLowerCase();
const categoryKey = (category: string) => boundedKey(category, FLOW_CATEGORY_MAX);
const merchantKey = (merchant: string) => boundedKey(merchant, FLOW_MERCHANT_MAX, foldMerchant);

function flowRows(db: SqliteDatabase, direction: FlowDirection, from: string, to: string) {
  // The same rows and the same amounts as the overview's spending and income totals, never a forecast.
  const kind = direction === "spending" ? "ct.classification = 'expense' AND ct.excluded_from_spending = 0" : "ct.classification = 'income'";
  return db.prepare(`
    SELECT ct.id, ct.transaction_date AS postedAt, date(ct.transaction_date) AS date, ABS(ct.amount) AS amount,
      ${effectiveCurrencySql("ct.currency_code", "a.currency_code")} AS currency, ct.effective_category AS category,
      CASE WHEN ${uncategorizedSql("ct.effective_category")} THEN 1 ELSE 0 END AS uncategorized,
      ct.account_id AS accountId, ct.account_type AS accountType, upper(COALESCE(ct.operation_type, '')) AS rail,
      ct.effective_description AS description, ${instalmentSql("ct.raw_json")}, ${counterpartyExpression()} AS counterparty
    FROM classified_transactions ct JOIN accounts a ON a.id = ct.account_id
    WHERE ${kind} AND ct.is_forecast = 0 AND date(ct.transaction_date) BETWEEN date(@from) AND date(@to)
  `).all({ from, to }) as FlowRow[];
}

const flowSource = (row: FlowRow) => {
  if (row.accountType === "CREDIT") return `account:${row.accountId}`;
  const method = row.rail === "PIX" ? "pix" : row.rail === "BOLETO" ? "boleto" : row.rail === "TED" || row.rail === "DOC" ? "transfer" : "other";
  return `method:${method}`;
};

// Uncategorized by the one test a transaction search and the spending audit use too (uncategorizedSql).
const flowCategory = (row: FlowRow) => row.uncategorized ? UNCATEGORIZED : row.category as string;

// Who was paid, or who paid: the counterparty a PIX or transfer names (or Magie found), else the description without
// its installment marker (the row's own instalment number and total confirming one after a sign), so the instalments
// of one purchase and the payments to one person group together. A row with neither has a fixed name, so it can still
// be opened.
const flowMerchant = (row: FlowRow) => (row.counterparty && collapseSpaces(row.counterparty)) || collapseSpaces(cleanMerchant(row.description, instalmentOf(row))) || NO_DESCRIPTION;

// What a request's filters select, and the ledger facts every flow read shares: the main currency (the one most
// accounts use, so amounts are only ever added within one currency) and the card accounts that can be sources.
function flowScope(db: SqliteDatabase, filters: FlowFilters) {
  const currency = (db.prepare(`
    SELECT ${accountCurrencySql("currency_code")} AS currency FROM accounts
    GROUP BY currency ORDER BY COUNT(*) DESC, currency LIMIT 1
  `).get() as { currency: string } | undefined)?.currency ?? "BRL";
  const cards = new Map((db.prepare(`SELECT id, COALESCE(marketing_name, name, 'Account') AS name FROM accounts WHERE type = 'CREDIT'`)
    .all() as Array<{ id: string; name: string }>).map((card) => [card.id, card.name.trim()]));
  const label = (key: string) => key.startsWith("method:") ? FLOW_METHODS[key.slice(7) as keyof typeof FLOW_METHODS] : cards.get(key.slice(8));
  const sources = new Set(filters.source ?? []);
  for (const key of sources) if (!FLOW_SOURCE_PATTERN.test(key) || !label(key)) throw validationError("A source must be one of the credit cards or PIX, Boleto, Transfer or Other.");
  const merchant = filters.merchant === undefined ? undefined : foldMerchant(filters.merchant.trim());
  const matches = (row: FlowRow, ignoreSources = false) => (ignoreSources || !sources.size || sources.has(flowSource(row)))
    && (!filters.category || categoryKey(flowCategory(row)) === filters.category)
    && (!merchant || foldMerchant(merchantKey(flowMerchant(row))) === merchant);
  return { currency, sources, label, matches };
}

const tally = <K>(map: Map<K, Tally>, key: K, amount: number) => {
  const entry = map.get(key) ?? { amount: 0, count: 0 };
  entry.amount += amount;
  entry.count += 1;
  map.set(key, entry);
};

// Spending or income for a period, narrowed by source, category and merchant. The breakdown is by category at the top,
// by merchant inside a category, and absent once a merchant is chosen, where the transactions are all that is left.
// Uncategorized rows are counted apart from the ranked categories. The source totals ignore the source filter, so the
// filter chips always show every way the money moved, and they partition the unfiltered total.
export function getFlows(db: SqliteDatabase, filters: FlowFilters) {
  const { from, to } = dates(filters);
  const scope = flowScope(db, filters);
  const all = flowRows(db, filters.direction, from, to);
  const rows = all.filter((row) => scope.matches(row));
  const local = rows.filter((row) => row.currency === scope.currency);
  const amount = money(local.reduce((sum, row) => sum + row.amount, 0));
  const previous = previousPeriod(from, to);
  const previousAmount = money(flowRows(db, filters.direction, previous.from, previous.to)
    .filter((row) => row.currency === scope.currency && scope.matches(row)).reduce((sum, row) => sum + row.amount, 0));

  const monthMap = new Map(monthsBetween(from, to).map((month) => [month, { amount: 0, count: 0 }]));
  for (const row of local) { const bucket = monthMap.get(row.date.slice(0, 7)); if (bucket) { bucket.amount += row.amount; bucket.count += 1; } }

  const sourceMap = new Map<string, Tally>([...scope.sources].map((key) => [key, { amount: 0, count: 0 }]));
  for (const row of all) if (row.currency === scope.currency && scope.matches(row, true)) tally(sourceMap, flowSource(row), row.amount);
  const methodOrder = Object.keys(FLOW_METHODS).map((method) => `method:${method}`);
  const sources = [...sourceMap.entries()]
    .map(([key, value]) => ({ key, label: scope.label(key) ?? key, kind: key.startsWith("account:") ? "card" as const : "method" as const, amount: money(value.amount), count: value.count }))
    .sort((a, b) => a.kind !== b.kind ? (a.kind === "card" ? -1 : 1)
      : a.kind === "card" ? b.amount - a.amount || a.label.localeCompare(b.label) : methodOrder.indexOf(a.key) - methodOrder.indexOf(b.key));

  // The chosen category and merchant as the page shows them (label, cut when long) and by their whole stored name, from
  // any row of the scope whatever the sources; with none, the key the request gave is all there is.
  const named = all.find((row) => scope.matches(row, true));
  const selection = (key: string, name: string | undefined, max: number) => ({ key, label: fitLabel(name ?? key, max), name: name ?? key });
  const selected = {
    ...(filters.category ? { category: selection(filters.category, named && flowCategory(named), FLOW_CATEGORY_MAX) } : {}),
    ...(filters.merchant ? { merchant: selection(filters.merchant, named && flowMerchant(named), FLOW_MERCHANT_MAX) } : {}),
  };

  const by = filters.merchant ? null : filters.category ? "merchant" as const : "category" as const;
  const groups = new Map<string, Tally & { key: string; label: string }>();
  const uncategorized = { amount: 0, count: 0 };
  for (const row of local) {
    const category = flowCategory(row);
    if (category === UNCATEGORIZED) { uncategorized.amount += row.amount; uncategorized.count += 1; }
    if (!by || (by === "category" && category === UNCATEGORIZED)) continue;
    // The first spelling met names a merchant; its others are the same merchant in another case.
    const name = by === "category" ? category : flowMerchant(row);
    const key = by === "category" ? categoryKey(name) : merchantKey(name);
    const id = by === "category" ? key : foldMerchant(key);
    const group = groups.get(id) ?? { key, label: fitLabel(name, by === "category" ? FLOW_CATEGORY_MAX : FLOW_MERCHANT_MAX), amount: 0, count: 0 };
    group.amount += row.amount;
    group.count += 1;
    groups.set(id, group);
  }
  const share = (value: number) => amount > 0 ? Number(((value / amount) * 100).toFixed(1)) : 0;
  const breakdown = by ? {
    by,
    rows: [...groups.values()].map((group) => ({ key: group.key, label: group.label, amount: money(group.amount), count: group.count, share: share(group.amount) }))
      .sort((a, b) => b.amount - a.amount || a.label.localeCompare(b.label)),
  } : undefined;

  const foreign = new Map<string, Tally>();
  for (const row of rows) if (row.currency !== scope.currency) tally(foreign, row.currency, row.amount);

  return {
    period: { from, to },
    direction: filters.direction,
    currency: scope.currency,
    total: { amount, count: local.length, previousAmount, deltaPct: pctChange(amount, previousAmount) },
    monthly: [...monthMap.entries()].map(([month, value]) => ({ month, amount: money(value.amount), count: value.count })),
    sources,
    selected,
    ...(breakdown ? { breakdown } : {}),
    uncategorized: { amount: money(uncategorized.amount), count: uncategorized.count },
    otherCurrencies: [...foreign.entries()].map(([currency, value]) => ({ currency, amount: money(value.amount), count: value.count }))
      .sort((a, b) => b.count - a.count || a.currency.localeCompare(b.currency)),
  };
}

// The transactions behind a getFlows figure, in the main currency, shaped like activity rows. Sources and merchants
// are worked out per row, so the page is chosen here and only its rows are read in full.
export function getFlowTransactions(db: SqliteDatabase, filters: FlowTransactionFilters) {
  const { from, to } = dates(filters);
  const scope = flowScope(db, filters);
  const sign = filters.dir === "asc" ? 1 : -1;
  const recent = (a: FlowRow, b: FlowRow) => (a.postedAt < b.postedAt ? 1 : a.postedAt > b.postedAt ? -1 : 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  const order = filters.sort === "amount" ? (a: FlowRow, b: FlowRow) => sign * (a.amount - b.amount) || recent(a, b)
    : filters.sort === "description" ? (a: FlowRow, b: FlowRow) => sign * a.description.localeCompare(b.description) || recent(a, b)
    : (a: FlowRow, b: FlowRow) => -sign * recent(a, b);
  const matched = flowRows(db, filters.direction, from, to).filter((row) => row.currency === scope.currency && scope.matches(row)).sort(order);
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 500);
  const offset = Math.max(filters.offset ?? 0, 0);
  const page = matched.slice(offset, offset + limit);
  const ids = page.map((row) => row.id);
  const params = Object.fromEntries(ids.map((id, index) => [`id${index}`, id]));
  const byId = new Map(ids.length ? (db.prepare(`SELECT ${ACTIVITY_COLUMNS} FROM classified_transactions ct WHERE ct.id IN (${ids.map((_, index) => `@id${index}`).join(", ")})`)
    .all(params) as Array<{ id: string }>).map((row) => [row.id, row]) : []);
  // Each row carries the currency the totals counted it in, its account's when it has none of its own, not the
  // activity row's default.
  return { total: matched.length, rows: page.flatMap((flow) => { const row = byId.get(flow.id); return row ? [{ ...row, currency: flow.currency }] : []; }) };
}
