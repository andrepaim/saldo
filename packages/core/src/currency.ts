import type { SqliteDatabase } from "./database.js";

// Use the same whitespace as String.trim(), including non-breaking spaces.
const spaces = [9, 10, 11, 12, 13, 32, 160, 5760, ...Array.from({ length: 11 }, (_, i) => 8192 + i), 8232, 8233, 8239, 8287, 12288, 65279];
export const trimSql = (column: string) => `trim(${column}, char(${spaces.join(", ")}))`;
const code = (column: string) => `NULLIF(upper(${trimSql(column)}), '')`;

/** SQL expressions take column names from the query, never user input. */
export const accountCurrencySql = (account: string) => `COALESCE(${code(account)}, 'BRL')`;
export const effectiveCurrencySql = (transaction: string, account: string) => `COALESCE(${code(transaction)}, ${accountCurrencySql(account)})`;

// Use when the read model doesn't already join accounts. COALESCE only needs
// the indexed account lookup when the row has no currency of its own.
export const transactionCurrencySql = (alias = "ct") => effectiveCurrencySql(`${alias}.currency_code`,
  `(SELECT a.currency_code FROM accounts a WHERE a.id = ${alias}.account_id)`);

/** Sum the same two-decimal amounts shown in Activity. Rounding only the sum
 * changes totals for fractional-cent imports when the grouping changes. */
export const absoluteAmountSql = (column = "amount") => `ROUND(ABS(${column}), 2)`;

/** The most common account currency, stable across periods and filters. */
export function primaryCurrency(db: SqliteDatabase, cardsOnly = false) {
  const row = db.prepare(`
    SELECT ${accountCurrencySql("currency_code")} AS currency FROM accounts ${cardsOnly ? "WHERE type = 'CREDIT'" : ""}
    GROUP BY currency ORDER BY COUNT(*) DESC, currency LIMIT 1
  `).get() as { currency: string } | undefined;
  return row?.currency ?? "BRL";
}
