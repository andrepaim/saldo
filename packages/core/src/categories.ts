import { absoluteAmountSql, primaryCurrency, transactionCurrencySql } from "./currency.js";
import { randomUUID } from "node:crypto";
import type { SqliteDatabase } from "./database.js";
import { SaldoError, validationError } from "./errors.js";
import { recordedOwners, type MigrationSet } from "./migrations.js";

export function normalizeCategoryName(value: string) {
  const name = value.trim().replace(/\s+/g, " ");
  if (!name) throw validationError("Category name cannot be empty.");
  if (name.length > 80) throw validationError("Category name cannot exceed 80 characters.");
  return name;
}

export function findCategory(db: SqliteDatabase, value: string) {
  const name = normalizeCategoryName(value);
  return db.prepare("SELECT name, source, created_at AS createdAt FROM categories WHERE name = ? COLLATE NOCASE")
    .get(name) as { name: string; source: "imported" | "user"; createdAt: string } | undefined;
}

/** Whether two category names are one category, as the ledger compares them (SQLite's NOCASE, which folds only A to Z,
 * so "Água" and "água" are two), as `findCategory` finds one. */
export function sameCategoryName(db: SqliteDatabase): (left: string, right: string) => boolean {
  const same = db.prepare("SELECT ? = ? COLLATE NOCASE").pluck();
  return (left, right) => same.get(left, right) === 1;
}

/** Creates the category, with a random `uid` no other category is ever given (core migration 0010), or returns the
 * one that exists under that name. */
export function createCategory(db: SqliteDatabase, value: string, source: "imported" | "user" = "user") {
  const name = normalizeCategoryName(value);
  const existing = findCategory(db, name);
  if (existing) return existing;
  const createdAt = new Date().toISOString();
  db.prepare("INSERT INTO categories (name, source, created_at, uid) VALUES (?, ?, ?, ?)").run(name, source, createdAt, randomUUID());
  return { name, source, createdAt };
}

/** Whether anything refers to the category by name, as categories are matched (SQLite's NOCASE): a transaction's own
 * override, the bank's imported category, a local rule, or the tables of one of `owners` (by its own check, such as the
 * engine's plan budgets). Neither deleting it nor undoing the batch that created it removes it while one does. */
export function categoryInUse(db: SqliteDatabase, name: string, owners: MigrationSet[] = []) {
  return db.prepare(`SELECT EXISTS (SELECT 1 FROM transaction_overrides WHERE category_name = @name COLLATE NOCASE)
    OR EXISTS (SELECT 1 FROM transactions WHERE category_name = @name COLLATE NOCASE) OR EXISTS (SELECT 1 FROM local_rules WHERE category = @name COLLATE NOCASE)`).pluck().get({ name }) === 1
    || owners.some((owner) => owner.categoryInUse?.(db, name) === true);
}

/** The owners, other than core, that have migrated the ledger and whose tables `owners` cannot check: any of them may
 * refer to a category. */
export function uncheckedOwners(db: SqliteDatabase, owners: MigrationSet[] = []) {
  return recordedOwners(db).filter((owner) => owner !== "core" && !owners.some((set) => set.owner === owner && set.categoryInUse));
}

/** Make every category the ledger uses a canonical one: imported bank
 * categories, and any category an override carries (a restored or legacy
 * one). Sync runs this after writing; it once ran on every open. */
export function seedCategories(db: SqliteDatabase) {
  const imported = db.prepare("SELECT DISTINCT category_name AS name FROM transactions WHERE trim(COALESCE(category_name, '')) <> ''").all() as Array<{ name: string }>;
  const user = db.prepare("SELECT DISTINCT category_name AS name FROM transaction_overrides WHERE trim(COALESCE(category_name, '')) <> ''").all() as Array<{ name: string }>;
  for (const row of imported) createCategory(db, row.name, "imported");
  for (const row of user) createCategory(db, row.name, "user");
}

/** Deletes a category the person created that nothing uses (see `categoryInUse`; `owners`, the further owners whose
 * tables to check too). Refused in a ledger another owner has migrated without its check here, such as the engine's
 * plan from the core-only program. Checked and deleted in one write transaction, begun at once, so another connection
 * cannot start using it in between. */
export function deleteCategory(db: SqliteDatabase, value: string, owners: MigrationSet[] = []) {
  return db.transaction(() => {
    const category = findCategory(db, value);
    if (!category) throw new SaldoError("NOT_FOUND", `Category not found: ${normalizeCategoryName(value)}`);
    if (category.source !== "user") throw validationError(`Imported category cannot be deleted: ${category.name}`);
    if (categoryInUse(db, category.name, owners)) throw validationError(`Category is still in use: ${category.name}`);
    const unchecked = uncheckedOwners(db, owners);
    if (unchecked.length) {
      throw validationError(`This program cannot check whether the ${unchecked.join(", ")} tables of this ledger use ${category.name}. Nothing was changed. Delete it with the full saldo command, which checks them.`);
    }
    db.prepare("DELETE FROM categories WHERE name = ? COLLATE NOCASE").run(category.name);
    return { name: category.name, deleted: true };
  }).immediate();
}

export function listCategories(db: SqliteDatabase) {
  const currency = primaryCurrency(db);
  type Totals = { currency: string; transactionCount: number; spending: number; excludedSpending: number };
  type Category = { name: string; source: string; createdAt: string };
  const rows = db.prepare(`
    SELECT c.name, c.source, c.created_at AS createdAt, ${transactionCurrencySql()} AS currency,
      COUNT(ct.id) AS transactionCount,
      ROUND(COALESCE(SUM(CASE WHEN ct.classification = 'expense' AND ct.excluded_from_spending=0 THEN ${absoluteAmountSql("ct.amount")} END), 0), 2) AS spending,
      ROUND(COALESCE(SUM(CASE WHEN ct.classification = 'expense' AND ct.excluded_from_spending=1 THEN ${absoluteAmountSql("ct.amount")} END), 0), 2) AS excludedSpending
    FROM categories c
    LEFT JOIN classified_transactions ct ON ct.effective_category = c.name COLLATE NOCASE
    GROUP BY c.name, currency ORDER BY c.name COLLATE NOCASE, currency
  `).all() as Array<Category & Totals>;
  // Category pickers need one entry per name. Keep amounts split even when
  // the same category has both domestic and foreign transactions.
  const categories = new Map<string, Category & Totals & { otherCurrencies: Totals[] }>();
  for (const { name, source, createdAt, ...totals } of rows) {
    const entry = categories.get(name) ?? {
      name, source, createdAt, currency, transactionCount: 0, spending: 0, excludedSpending: 0, otherCurrencies: [] as Totals[],
    };
    if (totals.currency === currency) Object.assign(entry, totals);
    else if (totals.transactionCount) entry.otherCurrencies.push(totals);
    categories.set(name, entry);
  }
  return [...categories.values()];
}

export function getCategorySummary(db: SqliteDatabase, from: string, to: string) {
  return db.prepare(`
    SELECT effective_category AS category, classification, ${transactionCurrencySql()} AS currency, COUNT(*) AS count,
      ROUND(SUM(${absoluteAmountSql()}), 2) AS amount,
      COUNT(CASE WHEN classification='expense' AND excluded_from_spending=0 THEN 1 END) AS spendingCount,
      ROUND(COALESCE(SUM(CASE WHEN classification='expense' AND excluded_from_spending=0 THEN ${absoluteAmountSql()} END), 0), 2) AS spendingAmount,
      COUNT(CASE WHEN classification='expense' AND excluded_from_spending=1 THEN 1 END) AS excludedCount,
      ROUND(COALESCE(SUM(CASE WHEN classification='expense' AND excluded_from_spending=1 THEN ${absoluteAmountSql()} END), 0), 2) AS excludedAmount
    FROM classified_transactions ct
    WHERE date(transaction_date) BETWEEN date(?) AND date(?) AND is_forecast = 0
    GROUP BY effective_category, classification, currency
    ORDER BY amount DESC, category COLLATE NOCASE
  `).all(from, to);
}

export function getMerchantSummary(db: SqliteDatabase, input: {
  from: string; to: string; category?: string; minCount?: number; limit?: number;
}) {
  const minCount = Math.max(1, input.minCount ?? 1);
  const limit = Math.min(500, Math.max(1, input.limit ?? 100));
  return db.prepare(`
    SELECT lower(trim(effective_description)) AS merchant,
      effective_category AS category, classification, ${transactionCurrencySql()} AS currency, COUNT(*) AS count,
      ROUND(SUM(${absoluteAmountSql()}), 2) AS amount, ROUND(AVG(${absoluteAmountSql()}), 2) AS averageAmount,
      COUNT(CASE WHEN classification='expense' AND excluded_from_spending=0 THEN 1 END) AS spendingCount,
      ROUND(COALESCE(SUM(CASE WHEN classification='expense' AND excluded_from_spending=0 THEN ${absoluteAmountSql()} END), 0), 2) AS spendingAmount,
      COUNT(CASE WHEN classification='expense' AND excluded_from_spending=1 THEN 1 END) AS excludedCount,
      ROUND(COALESCE(SUM(CASE WHEN classification='expense' AND excluded_from_spending=1 THEN ${absoluteAmountSql()} END), 0), 2) AS excludedAmount
    FROM classified_transactions ct
    WHERE date(transaction_date) BETWEEN date(@from) AND date(@to) AND is_forecast = 0
      AND (@category IS NULL OR effective_category = @category COLLATE NOCASE)
    GROUP BY merchant, effective_category, classification, currency
    HAVING COUNT(*) >= @minCount
    ORDER BY amount DESC, merchant LIMIT @limit
  `).all({ ...input, category: input.category ?? null, minCount, limit });
}
