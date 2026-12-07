// Personal classification data that lives in the user's own ledger instead of
// in the shared view definition: owner name aliases (self-transfer detection)
// and one-off local rules keyed on an exact normalized description.
import { randomUUID } from "node:crypto";
import type { SqliteDatabase } from "./database.js";
import { findCategory } from "./categories.js";
import { CLASSIFICATIONS, type Classification } from "./changes.js";
import { SaldoError, validationError } from "./errors.js";

export const ACCOUNT_TYPES = ["BANK", "CREDIT", "INVESTMENT", "LOAN"] as const;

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

/** The predicate the classification view (migrations/views.sql, local_rule_matches) uses to match rule `r` to
 * transaction `t` of account `a`, so a count or a preview describes exactly what a rule touches. Change both together. */
const ruleMatches = (r: string) => `${r}.description_key = lower(trim(COALESCE(t.description, t.description_raw, '')))
    AND (${r}.account_type IS NULL OR ${r}.account_type = a.type)
    AND (${r}.transaction_type IS NULL OR ${r}.transaction_type = t.transaction_type)
    AND (${r}.rail IS NULL OR ${r}.rail = upper(COALESCE(t.operation_type, '')))`;
const MATCHED_TRANSACTIONS = `(SELECT COUNT(*) FROM transactions t JOIN accounts a ON a.id = t.account_id
  WHERE ${ruleMatches("r")})`;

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

/** A rule's key and scope as stored: `descriptionKey` is normalized as the view compares it (SQLite's lower() and
 * trim()), the scope as `addLocalRule` stores it. */
export interface LocalRuleKey {
  descriptionKey: string;
  accountType: string | null;
  direction: string | null;
  rail: string | null;
}

/** Validates a rule's description and scope (account type, direction, rail) as `addLocalRule` does, and normalizes
 * them as it stores them. */
export function localRuleKey(db: SqliteDatabase, input: Pick<LocalRuleInput, "description" | "accountType" | "direction" | "rail">): LocalRuleKey {
  if (typeof input.description !== "string" || !input.description.trim()) throw validationError("Rule description cannot be empty.");
  return {
    descriptionKey: (db.prepare("SELECT lower(trim(?)) AS key").get(input.description) as { key: string }).key,
    accountType: optionalUpper("Account type", input.accountType, ACCOUNT_TYPES),
    direction: direction(input.direction),
    rail: optionalUpper("Rail", input.rail),
  };
}

const keyParameters = ({ descriptionKey, accountType, direction, rail }: LocalRuleKey) => ({ descriptionKey, accountType, direction, rail });

/** The transactions a rule with this key matches now, newest first, by the view's own predicate. */
export function localRuleMatches(db: SqliteDatabase, key: LocalRuleKey): string[] {
  return db.prepare(`WITH r (description_key, account_type, transaction_type, rail) AS (SELECT @descriptionKey, @accountType, @direction, @rail)
    SELECT t.id FROM r, transactions t JOIN accounts a ON a.id = t.account_id
    WHERE ${ruleMatches("r")} ORDER BY t.transaction_date DESC, t.id`).pluck().all(keyParameters(key)) as string[];
}

/** The oldest stored rule that can match a transaction this key matches and that sets a field `fields` names (its
 * category, its classification), or none. The view takes each field from the oldest matching rule that sets it, so a
 * new rule like this would not decide that field where the two meet. */
export function overlappingLocalRule(db: SqliteDatabase, key: LocalRuleKey, fields: { category: boolean; classification: boolean }) {
  return db.prepare(`SELECT ${RULE_COLUMNS}, ${MATCHED_TRANSACTIONS} AS matchedTransactions FROM local_rules r
    WHERE r.description_key = @descriptionKey
      AND (r.account_type IS NULL OR @accountType IS NULL OR r.account_type = @accountType)
      AND (r.transaction_type IS NULL OR @direction IS NULL OR r.transaction_type = @direction)
      AND (r.rail IS NULL OR @rail IS NULL OR r.rail = @rail)
      AND ((@category AND r.category IS NOT NULL) OR (@classification AND r.classification IS NOT NULL))
    ORDER BY r.id LIMIT 1`).get({ ...keyParameters(key), category: Number(fields.category), classification: Number(fields.classification) }) as LocalRule | undefined;
}

/** The stored rule with this ID, or none. */
export function getLocalRule(db: SqliteDatabase, id: number) {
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
  const scope = {
    // Normalize in SQL so the key uses exactly the view's lower() and trim().
    description: input.description,
    accountType: optionalUpper("Account type", input.accountType, ACCOUNT_TYPES),
    direction: direction(input.direction),
    rail: optionalUpper("Rail", input.rail),
    classification: input.classification ?? null,
  };
  // The category is found in the write transaction, begun at once, that adds the rule, so another connection cannot
  // delete it in between.
  return db.transaction(() => {
    let category: string | null = null;
    if (input.category !== undefined) {
      const found = findCategory(db, input.category);
      if (!found) throw new SaldoError("NOT_FOUND", `Category not found: ${input.category.trim()}. Create it first with saldo category create.`);
      category = found.name;
    }
    const values = { ...scope, category };
    const existing = db.prepare(`SELECT id FROM local_rules
      WHERE description_key = lower(trim(@description)) AND account_type IS @accountType AND transaction_type IS @direction
        AND rail IS @rail AND classification IS @classification AND category IS @category
      ORDER BY id LIMIT 1`).get(values) as { id: number } | undefined;
    if (existing) return { ...getLocalRule(db, existing.id)!, created: false };
    const result = db.prepare(`INSERT INTO local_rules
      (description_key, account_type, transaction_type, rail, classification, category, created_at, uid)
      VALUES (lower(trim(@description)), @accountType, @direction, @rail, @classification, @category, @createdAt, @uid)`)
      .run({ ...values, createdAt: new Date().toISOString(), uid: randomUUID() });
    return { ...getLocalRule(db, Number(result.lastInsertRowid))!, created: true };
  }).immediate();
}

export function deleteLocalRule(db: SqliteDatabase, id: number) {
  const rule = getLocalRule(db, id);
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

/** Words a bank writes for a transfer between one owner's own accounts, lower case and without accents: the `Same
 * person transfer` category the classification view reads, and the phrase Brazilian banks use for it. Enrichment reads
 * them as a generic transfer leg; Chat's web lookup never searches a payment that says them. */
export const SAME_OWNER_TRANSFER_PHRASES = ["same person", "mesma titularidade"] as const;

/** `text` with its compatibility forms folded (NFKC: a full-width digit is the digit) and every decimal digit of any
 * script (Arabic-Indic, Devanagari and the rest) written as its ASCII digit; nothing else changes. Unicode encodes each
 * script's digits zero to nine in a row, in runs that are whole tens, so a digit's value is how many digits stand
 * before it in its run, modulo ten. */
export function withAsciiDigits(text: string): string {
  return text.normalize("NFKC").replace(/\p{Nd}/gu, (digit) => {
    let point = digit.codePointAt(0)!, before = 0;
    while (/\p{Nd}/u.test(String.fromCodePoint(point - 1))) { point--; before++; }
    return String(before % 10);
  });
}
/** A document's digits alone, read the one way for every document compared: withAsciiDigits, then every other
 * character dropped. */
export const documentDigitsOf = (text: string) => withAsciiDigits(text).replace(/[^0-9]/g, "");

/** A document and the type its source gives it (an identity's document type; none for a tax number), as stored. */
export type TypedDocument = { value: string; type: string | null };
/** Every identity document Saldo stores for the account owner (each Item's identity tax number and document, and each
 * account's holder tax number), as stored, trimmed, each once with its type: masks and separators kept, so a reader can
 * tell a whole document from a masked or incomplete one, a company's from a person's, and read its digits alike
 * (documentDigitsOf). */
export function ownerDocuments(db: SqliteDatabase): TypedDocument[] {
  const rows = db.prepare(`SELECT tax_number AS value, NULL AS type FROM identities UNION ALL SELECT document, document_type FROM identities
    UNION ALL SELECT tax_number, NULL FROM accounts`).all() as Array<{ value: unknown; type: unknown }>;
  const documents = new Map<string, TypedDocument>();
  for (const row of rows) {
    const value = typeof row.value === "string" || typeof row.value === "number" ? String(row.value).trim() : "";
    const type = typeof row.type === "string" && row.type.trim() ? row.type.trim() : null;
    if (value) documents.set(`${type ?? ""}\u0000${value}`, { value, type });
  }
  return [...documents.values()];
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
