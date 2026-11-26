// Personal classification data that lives in the user's own ledger instead of
// in the shared view definition: owner name aliases (self-transfer detection)
// and one-off local rules keyed on an exact normalized description.
import type { SqliteDatabase } from "./database.js";
import { findCategory } from "./categories.js";
import { CLASSIFICATIONS, type Classification } from "./changes.js";
import { SaldoError, validationError } from "./errors.js";

export const ACCOUNT_TYPES = ["BANK", "CREDIT", "INVESTMENT", "LOAN"] as const;
export const DIRECTIONS = ["DEBIT", "CREDIT"] as const;

export interface LocalRuleInput {
  description: string;
  accountType?: string;
  direction?: string;
  rail?: string;
  classification?: string;
  category?: string;
}

export interface LocalRule {
  id: number;
  descriptionKey: string;
  accountType: string | null;
  direction: string | null;
  rail: string | null;
  classification: Classification | null;
  category: string | null;
  createdAt: string;
  matchedTransactions: number;
}

const RULE_COLUMNS = `id, description_key AS descriptionKey, account_type AS accountType, transaction_type AS direction,
  rail, classification, category, created_at AS createdAt`;

// Same predicate the view uses, so counts describe exactly what the rule touches.
const MATCHED_TRANSACTIONS = `(SELECT COUNT(*) FROM transactions t JOIN accounts a ON a.id = t.account_id
  WHERE r.description_key = lower(trim(COALESCE(t.description, t.description_raw, '')))
    AND (r.account_type IS NULL OR r.account_type = a.type)
    AND (r.transaction_type IS NULL OR r.transaction_type = t.transaction_type)
    AND (r.rail IS NULL OR r.rail = upper(COALESCE(t.operation_type, ''))))`;

function optionalUpper(label: string, value: string | undefined, allowed?: readonly string[]) {
  if (value === undefined) return null;
  const normalized = value.trim().toUpperCase();
  if (!normalized) throw validationError(`${label} cannot be empty.`);
  if (allowed && !allowed.includes(normalized)) throw validationError(`${label} must be one of ${allowed.join(", ")}, received: ${value}`);
  return normalized;
}

function direction(value: string | undefined) {
  if (value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "debit" || normalized === "out") return "DEBIT";
  if (normalized === "credit" || normalized === "in") return "CREDIT";
  throw validationError(`Direction must be debit (out) or credit (in), received: ${value}`);
}

function readRule(db: SqliteDatabase, id: number) {
  return db.prepare(`SELECT ${RULE_COLUMNS}, ${MATCHED_TRANSACTIONS} AS matchedTransactions FROM local_rules r WHERE id = ?`).get(id) as LocalRule | undefined;
}

export function listLocalRules(db: SqliteDatabase) {
  return db.prepare(`SELECT ${RULE_COLUMNS}, ${MATCHED_TRANSACTIONS} AS matchedTransactions FROM local_rules r ORDER BY id`).all() as LocalRule[];
}

/** Adds a rule, or returns the identical existing rule so a setup script can be re-run safely. */
export function addLocalRule(db: SqliteDatabase, input: LocalRuleInput) {
  if (typeof input.description !== "string" || !input.description.trim()) throw validationError("Rule description cannot be empty.");
  if (input.classification === undefined && input.category === undefined) throw validationError("A rule needs --classification, --category, or both.");
  if (input.classification !== undefined && !CLASSIFICATIONS.includes(input.classification as Classification)) {
    throw validationError(`Invalid classification: ${input.classification}`);
  }
  let category: string | null = null;
  if (input.category !== undefined) {
    const found = findCategory(db, input.category);
    if (!found) throw new SaldoError("NOT_FOUND", `Category not found: ${input.category.trim()}. Create it first with saldo category create.`);
    category = found.name;
  }
  const values = {
    // Normalize in SQL so the key uses exactly the view's lower() and trim().
    description: input.description,
    accountType: optionalUpper("Account type", input.accountType, ACCOUNT_TYPES),
    direction: direction(input.direction),
    rail: optionalUpper("Rail", input.rail),
    classification: input.classification ?? null,
    category,
  };
  return db.transaction(() => {
    const existing = db.prepare(`SELECT id FROM local_rules
      WHERE description_key = lower(trim(@description)) AND account_type IS @accountType AND transaction_type IS @direction
        AND rail IS @rail AND classification IS @classification AND category IS @category
      ORDER BY id LIMIT 1`).get(values) as { id: number } | undefined;
    if (existing) return { ...readRule(db, existing.id)!, created: false };
    const result = db.prepare(`INSERT INTO local_rules
      (description_key, account_type, transaction_type, rail, classification, category, created_at)
      VALUES (lower(trim(@description)), @accountType, @direction, @rail, @classification, @category, @createdAt)`)
      .run({ ...values, createdAt: new Date().toISOString() });
    return { ...readRule(db, Number(result.lastInsertRowid))!, created: true };
  })();
}

export function deleteLocalRule(db: SqliteDatabase, id: number) {
  const rule = readRule(db, id);
  if (!rule) throw new SaldoError("NOT_FOUND", `Local rule not found: ${id}`);
  db.prepare("DELETE FROM local_rules WHERE id = ?").run(id);
  return { id, deleted: true };
}

/** SQL expression normalizing a name exactly as the `owner_names` view and the
 * classification view's PIX recipient do (ASCII lower case, trimmed, É/é and a
 * combining acute folded). Callers pass a trusted SQL expression, never input. */
export function ownerNameKeySql(expression: string) {
  return `lower(trim(replace(replace(replace(${expression}, 'É', 'E'), 'é', 'e'), char(769), '')))`;
}

/** SQL condition: true when `expression` names the account owner, using the same
 * owner-name set (identities plus owner_aliases) and normalization as the view. */
export function isOwnerNameSql(expression: string) {
  return `${ownerNameKeySql(expression)} IN (SELECT name FROM owner_names)`;
}

/** The account owner's names, normalized as in the `owner_names` view. */
export function ownerNameKeys(db: SqliteDatabase): string[] {
  return db.prepare("SELECT name FROM owner_names ORDER BY name").pluck().all() as string[];
}

function aliasName(value: string) {
  const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  if (!name) throw validationError("Owner alias cannot be empty.");
  if (name.length > 200) throw validationError("Owner alias cannot exceed 200 characters.");
  return name;
}

export function listOwnerAliases(db: SqliteDatabase) {
  return db.prepare("SELECT name, created_at AS createdAt FROM owner_aliases ORDER BY name COLLATE NOCASE").all() as Array<{ name: string; createdAt: string }>;
}

export function addOwnerAlias(db: SqliteDatabase, value: string) {
  const name = aliasName(value);
  const existing = db.prepare("SELECT name, created_at AS createdAt FROM owner_aliases WHERE name = ?").get(name) as { name: string; createdAt: string } | undefined;
  if (existing) return { ...existing, created: false };
  const createdAt = new Date().toISOString();
  db.prepare("INSERT INTO owner_aliases (name, created_at) VALUES (?, ?)").run(name, createdAt);
  return { name, createdAt, created: true };
}

export function deleteOwnerAlias(db: SqliteDatabase, value: string) {
  const name = aliasName(value);
  const existing = db.prepare("SELECT name FROM owner_aliases WHERE name = ?").get(name) as { name: string } | undefined;
  if (!existing) throw new SaldoError("NOT_FOUND", `Owner alias not found: ${name}`);
  db.prepare("DELETE FROM owner_aliases WHERE name = ?").run(existing.name);
  return { name: existing.name, deleted: true };
}
