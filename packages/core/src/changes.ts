import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { SqliteDatabase } from "./database.js";
import { categoryInUse, createCategory, findCategory, normalizeCategoryName, sameCategoryName, uncheckedOwners } from "./categories.js";
import { SaldoError, validationError } from "./errors.js";
import { fingerprint, LEDGER_FINGERPRINT_VERSION, ledgerFingerprint, resolveEffectiveDecision } from "./decisions.js";
import { applyReattachment, planReattachment, plannedOverride, reattachmentOf, undoReattachment, validateCandidateIds } from "./reattachment.js";
import { getLocalRule, localRuleKey, localRuleMatches, overlappingLocalRule, type LocalRule, type LocalRuleKey } from "./local-rules.js";
import { viewsPath, type MigrationSet } from "./migrations.js";
import { countsAsSpendingSql } from "./analytics.js";

export const CLASSIFICATIONS = ["expense", "income", "internal_transfer", "investment", "debt_payment", "other"] as const;
export type Classification = typeof CLASSIFICATIONS[number];
export type ChangeSource = "dashboard" | "advisor" | "cli";

export type OverridePatch = {
  category?: string | null;
  classification?: Classification | null;
  excludeFromSpending?: boolean | null;
  note?: string | null;
};

/** A local rule a batch adds when it is applied (see local-rules.ts): every transaction whose description matches,
 * within the optional scope, takes its category, its classification, or both, unless the transaction has its own. */
export type BatchRuleInput = {
  description: string;
  category?: string;
  classification?: Classification;
  accountType?: string;
  direction?: string;
  rail?: string;
};

export type ChangeBatchInput = {
  title: string;
  summary?: string;
  source: ChangeSource;
  createCategories?: string[];
  /** May be empty when the batch adds rules. */
  changes: Array<OverridePatch & { transactionId: string }>;
  /** Local rules to add on Apply. */
  rules?: BatchRuleInput[];
  /** Refuse a rule that matches no transaction now. */
  rulesMustMatch?: boolean;
  sessionId?: string;
  assistantMessageId?: number;
};

/** A rule as a batch stores it: as drafted; once applied, with the local rule it added; once undone, with what undo
 * did to that rule. */
export type BatchRule = LocalRuleKey & {
  /** The description as given, trimmed; `descriptionKey` is what the view compares. */
  description: string;
  category: string | null;
  classification: Classification | null;
  ruleId?: number;
  createdAt?: string;
  /** The random `uid` Apply gave the rule it added (core migration 0009), which no other rule ever has. A batch applied
   * before that migration has none, and undo recognizes its rule by ID, creation time and columns alone. */
  ruleUid?: string;
  /** removed: undo deleted the rule. changed: it was no longer as this batch added it, so undo left it. deleted: it
   * had already been deleted (another rule may have its ID since, which undo leaves). */
  undo?: "removed" | "changed" | "deleted";
};

/** What a transaction shows: its effective category and classification, and whether it is left out of spending, as
 * every spending figure counts it (analytics' `countsAsSpendingSql`: anything but an expense is left out too). */
type Shown = { category: string; classification: Classification; excludedFromSpending: boolean };
const SHOWN_FIELDS = ["category", "classification", "excludedFromSpending"] as const;

/** One transaction a draft's rule matches now: `category`, `classification` and `excludedFromSpending`, what it shows
 * now; `after`, what it shows once the whole draft is applied. `fields`, field by field, what there is to say: change,
 * the rule moves it (it shows otherwise than with the draft's own changes alone, and otherwise than with the rest of
 * the draft without this rule, even where it is the value this rule sets; a classification can move the category and
 * whether it counts as spending); own, the rule sets it but the transaction's own value wins; proposal,
 * the draft's own change to the transaction sets or moves it. `outcome`, the rule's effect on the whole: change, it
 * moves a field; otherwise, of the fields the rule sets, proposal or own if one is so, else same. */
export type RuleMatch = {
  id: string; date: string; description: string; amount: number; currency: string;
  category: string; classification: Classification; excludedFromSpending: boolean; after: Shown; outcome: "change" | "same" | "own" | "proposal";
  fields: Partial<Record<typeof SHOWN_FIELDS[number], "change" | "own" | "proposal">>;
};

/** What a draft's rule does if applied now, computed when the batch is read. `conflict`: a stored rule that Apply
 * refuses this one for (see `ruleConflict`). */
export type RulePreview = {
  count: number; changes: number; own: number; proposal: number;
  /** The most recent matches, at most RULE_SAMPLE. */
  sample: RuleMatch[];
  conflict: string | null;
};

const MAX_BATCH_RULES = 50;
const RULE_SAMPLE = 10;
const MAX_RULE_DESCRIPTION = 500;

type OverrideSnapshot = {
  exists: boolean;
  classification: Classification | null;
  category: string | null;
  excludeFromSpending: boolean | null;
  note: string | null;
};

export type ChangeBatch = {
  id: string;
  title: string;
  summary: string | null;
  source: ChangeSource;
  status: "draft" | "applied" | "undone" | "discarded";
  /** A draft's declared categories; once applied, the ones applying created. */
  createdCategories: string[];
  /** For a draft, the declared categories applying it would create now, found the way apply finds them; otherwise
   * none. What a person approving the draft is shown. */
  pendingCategories: string[];
  /** For an undone batch, the categories it created that undo left and that are still there (see `undoChangeBatch`):
   * one still in use (by another owner's tables too, or any while they could not be checked), or every one of a batch
   * applied before categories had a `uid`. Each can be deleted if not needed. Otherwise none. */
  keptCategories: string[];
  /** For an undone batch applied before categories had a `uid`: its `keptCategories` are found by name alone, so each
   * may be one deleted and created again under that name since rather than the one it created, and is to be named
   * neutrally, as a category of that name left in place. */
  keptByName: boolean;
  sessionId: string | null;
  assistantMessageId: number | null;
  createdAt: string;
  appliedAt: string | null;
  undoneAt: string | null;
  discardedAt: string | null;
  items: Array<{ transactionId: string; before: OverrideSnapshot; after: OverrideSnapshot; preview: Record<string, unknown> }>;
  /** The rules the batch adds on Apply. For a draft, each carries `preview`, computed when the batch is read. */
  rules: Array<BatchRule & { preview?: RulePreview }>;
  /** For a draft with rules, a fingerprint of what its rules' previews say, every match included (see `previewRules`):
   * Apply adds the rules only when given the revision of the preview that was checked, and it is still the same. */
  revision: string | null;
};

const has = (value: object, key: string) => Object.hasOwn(value, key);
const emptySnapshot = (): OverrideSnapshot => ({ exists: false, classification: null, category: null, excludeFromSpending: null, note: null });

function currentSnapshot(db: SqliteDatabase, transactionId: string): OverrideSnapshot {
  const row = db.prepare(`
    SELECT classification, category_name AS category, exclude_from_spending AS excludeFromSpending, note
    FROM transaction_overrides WHERE transaction_id = ?
  `).get(transactionId) as { classification: Classification | null; category: string | null; excludeFromSpending: number | null; note: string | null } | undefined;
  return row ? { exists: true, classification: row.classification, category: row.category, excludeFromSpending: row.excludeFromSpending == null ? null : Boolean(row.excludeFromSpending), note: row.note } : emptySnapshot();
}

function transactionPreview(db: SqliteDatabase, transactionId: string) {
  const columns = db.prepare("PRAGMA table_info(classified_transactions)").all() as Array<{ name: string }>;
  const modern = columns.some((column) => column.name === "inferred_category");
  // The amount's currency is the transaction's own, else its account's (a blank code counts as none), else BRL, the
  // same rule analytics applies to the flows.
  const preview = db.prepare(`
    SELECT id, substr(transaction_date, 1, 10) AS date,
      effective_description AS description,
      ROUND(ABS(amount), 2) AS amount,
      COALESCE(NULLIF(currency_code, ''), NULLIF((SELECT a.currency_code FROM accounts a WHERE a.id = classified_transactions.account_id), ''), 'BRL') AS currency,
      account_name AS account,
      category_name AS importedCategory, inferred_classification AS inferredClassification, ${modern ? "inferred_category" : "NULL"} AS inferredCategory,
      effective_category AS category, classification, excluded_from_spending AS excludeFromSpending,
      has_override AS hasOverride
    FROM classified_transactions WHERE id = ?
  `).get(transactionId) as Record<string, unknown> | undefined;
  if (preview && !modern) {
    // Older ledgers compute the same fallback directly inside effective_category.
    // Read that existing SELECT with only its override-category arm disabled;
    // do not migrate the live view or substitute the imported bank category.
    const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='classified_transactions'").get() as { sql: string } | undefined;
    const declaration = /^CREATE\s+VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:classified_transactions|"classified_transactions")\s+AS\s+/i;
    const overrideCategory = /\boverrides\s*\.\s*category_name\s*,/gi;
    if (!definition || !declaration.test(definition.sql) || [...definition.sql.matchAll(overrideCategory)].length !== 1) {
      throw validationError("This legacy classification view cannot provide a safe fallback preview. No ledger migration was performed.");
    }
    const body = definition.sql.replace(declaration, "").replace(overrideCategory, "NULL,").replace(/;\s*$/, "");
    const fallback = db.prepare(`SELECT effective_category AS category FROM (${body}) WHERE id=?`).get(transactionId) as { category: string } | undefined;
    if (!fallback) throw validationError("Legacy classification fallback is unavailable.");
    preview.inferredCategory = fallback.category;
  }
  return preview;
}

/** A requested category's canonical name, or undefined: see `createChangeBatch`. */
type CategoryLookup = (name: string) => string | undefined;

function targetSnapshot(before: OverrideSnapshot, patch: OverridePatch, canonicalCategory: CategoryLookup) {
  const after: OverrideSnapshot = before.exists ? { ...before } : { ...emptySnapshot(), exists: true };
  if (has(patch, "classification")) {
    if (patch.classification != null && !CLASSIFICATIONS.includes(patch.classification)) throw validationError(`Invalid classification: ${patch.classification}`);
    after.classification = patch.classification ?? null;
  }
  if (has(patch, "category")) {
    if (patch.category == null) after.category = null;
    else {
      if (typeof patch.category !== "string") throw validationError("Category values must be strings or null.");
      const normalized = normalizeCategoryName(patch.category);
      const canonical = canonicalCategory(normalized);
      if (!canonical) throw validationError(`Unknown category: ${normalized}. Create or declare it first.`);
      after.category = canonical;
    }
  }
  if (has(patch, "excludeFromSpending")) {
    if (patch.excludeFromSpending != null && typeof patch.excludeFromSpending !== "boolean") throw validationError("excludeFromSpending must be true, false, or null.");
    after.excludeFromSpending = patch.excludeFromSpending ?? null;
  }
  if (has(patch, "note")) {
    if (patch.note != null && typeof patch.note !== "string") throw validationError("Transaction notes must be strings or null.");
    if (patch.note != null && patch.note.length > 500) throw validationError("Transaction notes cannot exceed 500 characters.");
    after.note = patch.note ?? null;
  }
  if (after.classification == null && after.category == null && after.excludeFromSpending == null && after.note == null) return emptySnapshot();
  return after;
}

function effectiveAfter(preview: Record<string, unknown>, after: OverrideSnapshot) {
  return resolveEffectiveDecision({ inferredClassification: String(preview.inferredClassification), inferredCategory: String(preview.inferredCategory) }, after);
}

function parseJson<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function snapshotEqual(left: OverrideSnapshot, right: OverrideSnapshot) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function writeSnapshot(db: SqliteDatabase, transactionId: string, snapshot: OverrideSnapshot) {
  if (!snapshot.exists) {
    db.prepare("DELETE FROM transaction_overrides WHERE transaction_id = ?").run(transactionId);
    return;
  }
  db.prepare(`
    INSERT INTO transaction_overrides
      (transaction_id, classification, category_name, exclude_from_spending, note, updated_at)
    VALUES (@id, @classification, @category, @excluded, @note, datetime('now'))
    ON CONFLICT(transaction_id) DO UPDATE SET
      classification=excluded.classification, category_name=excluded.category_name,
      exclude_from_spending=excluded.exclude_from_spending, note=excluded.note, updated_at=excluded.updated_at
  `).run({ id: transactionId, classification: snapshot.classification, category: snapshot.category,
    excluded: snapshot.excludeFromSpending == null ? null : Number(snapshot.excludeFromSpending), note: snapshot.note });
}

// --- Rules in a batch ----------------------------------------------------------
// A batch may add local rules (see local-rules.ts) besides its transaction changes. A draft only stores them; Apply
// adds them in the transaction that writes the changes and records each one's ID; Undo deletes exactly those, and
// only while each is still as the batch added it. A rule is refused, when drafted and again at Apply, if a stored rule
// already sets the same field for transactions it would match: the view takes each field from the oldest such rule,
// so the new one would not do what the person approved.

const sameScope = (left: string | null, right: string | null) => left === null || right === null || left === right;
const rulesOverlap = (left: LocalRuleKey & { category: string | null; classification: Classification | null }, right: typeof left) =>
  left.descriptionKey === right.descriptionKey && sameScope(left.accountType, right.accountType) && sameScope(left.direction, right.direction)
    && sameScope(left.rail, right.rail) && ((left.category !== null && right.category !== null) || (left.classification !== null && right.classification !== null));
const ruleScope = (rule: LocalRuleKey) => {
  const parts = [rule.accountType, rule.direction, rule.rail].filter((part): part is string => part !== null);
  return parts.length ? ` (${parts.join(", ")})` : "";
};
const ruleSets = (rule: { category: string | null; classification: Classification | null }) => [rule.category, rule.classification].filter((part) => part !== null).join(", ");

/** The stored rule Apply refuses `rule` for, with the reason, or null. `when` says who reads the reason: the drafter
 * (the chat's model) or the person pressing Apply. */
function ruleConflict(db: SqliteDatabase, rule: BatchRule, when: "draft" | "apply"): { rule: LocalRule; message: string } | null {
  const existing = overlappingLocalRule(db, rule, { category: rule.category !== null, classification: rule.classification !== null });
  if (!existing) return null;
  const same = existing.descriptionKey === rule.descriptionKey && existing.accountType === rule.accountType && existing.direction === rule.direction
    && existing.rail === rule.rail && existing.category === rule.category && existing.classification === rule.classification;
  const stored = `rule ${existing.id}: “${existing.descriptionKey}”${ruleScope(existing)} → ${ruleSets(existing)}`;
  const reason = same ? `Saldo already has this rule (${stored}).` : `Saldo already has a rule for “${rule.description}” that this one would contradict (${stored}).`;
  return { rule: existing, message: when === "draft"
    ? `${reason} Leave this rule out of the proposal. Only the person can change or delete a stored rule, with saldo rule.`
    : `${reason} Nothing was changed. Discard this proposal.` };
}

/** A string, or undefined for an absent or null field; anything else is refused. */
function optionalText(label: string, value: unknown) {
  if (value == null) return undefined;
  if (typeof value !== "string") throw validationError(`${label} must be a string.`);
  return value;
}

function prepareRules(db: SqliteDatabase, inputs: BatchRuleInput[], canonicalCategory: CategoryLookup, mustMatch: boolean): BatchRule[] {
  const rules = inputs.map((input): BatchRule => {
    const description = (optionalText("Rule description", input.description) ?? "").trim();
    if (!description) throw validationError("Rule description cannot be empty.");
    if (description.length > MAX_RULE_DESCRIPTION) throw validationError(`A rule description cannot exceed ${MAX_RULE_DESCRIPTION} characters.`);
    const categoryName = optionalText("A rule's category", input.category), classification = optionalText("A rule's classification", input.classification);
    if (categoryName === undefined && classification === undefined) throw validationError(`The rule for “${description}” needs a category, a classification, or both.`);
    if (classification !== undefined && !CLASSIFICATIONS.includes(classification as Classification)) throw validationError(`Invalid classification: ${classification}`);
    let category: string | null = null;
    if (categoryName !== undefined) {
      const normalized = normalizeCategoryName(categoryName);
      category = canonicalCategory(normalized) ?? null;
      if (!category) throw validationError(`Unknown category: ${normalized}. Create or declare it first.`);
    }
    const key = localRuleKey(db, { description, accountType: optionalText("Account type", input.accountType),
      direction: optionalText("Direction", input.direction), rail: optionalText("Rail", input.rail) });
    const rule: BatchRule = { description, ...key, category, classification: (classification ?? null) as Classification | null };
    const conflict = ruleConflict(db, rule, "draft");
    if (conflict) throw new SaldoError("CONFLICT", conflict.message, 4, 409, { ruleId: conflict.rule.id });
    if (mustMatch && !localRuleMatches(db, key).length) {
      throw validationError(`No transaction has the description “${description}”${ruleScope(key)}. A rule must use a description exactly as a transaction stores it.`);
    }
    return rule;
  });
  rules.forEach((rule, index) => {
    const other = rules.slice(0, index).find((earlier) => rulesOverlap(earlier, rule));
    if (other) throw validationError(`Two rules in this batch set the same thing for “${rule.description}”. Keep one.`);
  });
  return rules;
}

type MatchRow = { id: string; date: string; description: string; amount: number; currency: string; category: string; classification: Classification;
  excludedFromSpending: number; overrideCategory: string | null; overrideClassification: Classification | null };

let shippedView: { statement: string; body: string } | undefined;
/** The classification view's statement as views.sql ships it, without its ";" (what SQLite stores for the view that
 * file creates), and its query alone. It ends at the first line after its declaration that ends in ";", as a guarded
 * migration statement does. */
function shippedViewStatement() {
  if (shippedView === undefined) {
    const text = fs.readFileSync(viewsPath, "utf8"), declaration = /CREATE VIEW classified_transactions AS\s/.exec(text);
    const end = declaration ? text.slice(declaration.index).search(/;[ \t]*(\r?\n|$)/) : -1;
    if (!declaration || end < 0) throw new Error(`${viewsPath} does not define classified_transactions.`);
    const statement = text.slice(declaration.index, declaration.index + end);
    shippedView = { statement, body: statement.slice(declaration[0].length) };
  }
  return shippedView;
}

/** The classification view's own query, as views.sql ships it, run with `local_rules` and `transaction_overrides`
 * bound by name to the stored rows with a draft's laid over them, as Apply would write them (its rules after every
 * stored one, which is the order the view takes rules in). The bindings are common table expressions, which SQLite
 * resolves before any table of that name, however it is spelled; they read the tables themselves as `main.`. The view
 * text is not edited, and the ledger's own view must be exactly the shipped one, or nothing is previewed: so a preview
 * is the view's own answer for the draft applied, whatever the view's precedence is, and it writes nothing, so it
 * works on a read-only connection too. Parameters: @rules and @overrides, JSON arrays of BatchRule and of
 * `{ transactionId, ...OverrideSnapshot }`; @ids, the transactions to show. */
function overlaidView(db: SqliteDatabase) {
  const stored = db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='classified_transactions'").pluck().get(), shipped = shippedViewStatement();
  if (stored !== shipped.statement) {
    throw validationError("This ledger's classification view is not the one this version of Saldo ships, so a proposal's rules cannot be shown or applied. Nothing was changed. Discard the proposal.");
  }
  return `WITH local_rules (id, description_key, account_type, transaction_type, rail, classification, category) AS (
      SELECT id, description_key, account_type, transaction_type, rail, classification, category FROM main.local_rules
      UNION ALL SELECT (SELECT COALESCE(MAX(id), 0) FROM main.local_rules) + 1 + key, json_extract(value, '$.descriptionKey'), json_extract(value, '$.accountType'),
        json_extract(value, '$.direction'), json_extract(value, '$.rail'), json_extract(value, '$.classification'), json_extract(value, '$.category') FROM json_each(@rules)
    ), transaction_overrides (transaction_id, classification, category_name, exclude_from_spending, note, updated_at) AS (
      SELECT transaction_id, classification, category_name, exclude_from_spending, note, updated_at FROM main.transaction_overrides
        WHERE transaction_id NOT IN (SELECT json_extract(value, '$.transactionId') FROM json_each(@overrides))
      UNION ALL SELECT json_extract(value, '$.transactionId'), json_extract(value, '$.classification'), json_extract(value, '$.category'),
        json_extract(value, '$.excludeFromSpending'), json_extract(value, '$.note'), '' FROM json_each(@overrides) WHERE json_extract(value, '$.exists')
    )
    SELECT id, effective_category AS category, classification, NOT (${countsAsSpendingSql()}) AS excludedFromSpending FROM (${shipped.body}
    ) WHERE id IN (SELECT value FROM json_each(@ids))`;
}

/** What each of a draft's rules does if the draft is applied now, read from the view itself (see `overlaidView`): what
 * each matched transaction shows with the draft's own changes alone, with the whole draft but this rule, and with the
 * whole draft. */
function previewRules(db: SqliteDatabase, items: ChangeBatch["items"], { rules, pending, missing }: ResolvedCategories): { rules: Array<BatchRule & { preview: RulePreview }>; revision: string | null } {
  if (!rules.length) return { rules: [], revision: null };
  const matched = rules.map((rule) => localRuleMatches(db, rule)), all = [...new Set(matched.flat())];
  const rows = new Map((db.prepare(`
    SELECT ct.id, substr(ct.transaction_date, 1, 10) AS date, ct.effective_description AS description, ROUND(ABS(ct.amount), 2) AS amount,
      COALESCE(NULLIF(ct.currency_code, ''), NULLIF((SELECT a.currency_code FROM accounts a WHERE a.id = ct.account_id), ''), 'BRL') AS currency,
      ct.effective_category AS category, ct.classification, NOT (${countsAsSpendingSql("ct")}) AS excludedFromSpending, o.category_name AS overrideCategory, o.classification AS overrideClassification
    FROM classified_transactions ct LEFT JOIN transaction_overrides o ON o.transaction_id = ct.id
    WHERE ct.id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(all)) as MatchRow[]).map((row) => [row.id, row]));
  const view = db.prepare(overlaidView(db)), overrides = JSON.stringify(items.map((item) => ({ transactionId: item.transactionId, ...item.after })));
  const shown = (added: BatchRule[], ids: string[]) => new Map((view.all({ rules: JSON.stringify(added), overrides, ids: JSON.stringify(ids) }) as Array<{ id: string; category: string; classification: Classification; excludedFromSpending: number }>)
    .map(({ id, category, classification, excludedFromSpending }): [string, Shown] => [id, { category, classification, excludedFromSpending: Boolean(excludedFromSpending) }]));
  const withItems = shown([], all), applied = shown(rules, all), shared = new Map<string, number>();
  for (const id of matched.flat()) shared.set(id, (shared.get(id) ?? 0) + 1);
  const changed = new Map(items.map((item) => [item.transactionId, item]));
  const previews = rules.map((rule, index) => {
    // The whole draft but this rule, so a rule is not credited with what the rest of the draft does anyway. A draft rule
    // reaches only the transactions it matches, so where no other draft rule matches any of this one's, that is the
    // draft's own changes alone, already read.
    const others = matched[index].every((id) => shared.get(id) === 1) ? withItems : shown(rules.filter((_rule, other) => other !== index), matched[index]);
    const matches = matched[index].flatMap((id): RuleMatch[] => {
      const row = rows.get(id), base = withItems.get(id), without = others.get(id), after = applied.get(id);
      if (!row || !base || !without || !after) return [];
      const item = changed.get(id), now: Shown = { category: row.category, classification: row.classification, excludedFromSpending: Boolean(row.excludedFromSpending) };
      const own = item ? item.after : { category: row.overrideCategory, classification: row.overrideClassification };
      // Field by field: the draft's own change sets a field the rule sets when it changes the transaction's own value.
      const fields: RuleMatch["fields"] = {};
      for (const field of SHOWN_FIELDS) {
        const sets = field !== "excludedFromSpending" && rule[field] !== null;
        // It moves the field, and this rule is why: without it the rest of the draft shows otherwise. Where the rest of
        // the draft gives the same (as a type can bring the bank's category back), it moves nothing, though it sets it.
        const moves = after[field] !== base[field] && after[field] !== without[field];
        const said = moves ? "change" : sets && item && item.after[field] != null && item.after[field] !== item.before[field] ? "proposal"
          : sets && own[field as "category"] != null ? "own" : base[field] !== now[field] ? "proposal" : null;
        if (said) fields[field] = said;
      }
      const set = (["category", "classification"] as const).filter((field) => rule[field] !== null).map((field) => fields[field]);
      const outcome = Object.values(fields).includes("change") ? "change" : set.includes("proposal") ? "proposal" : set.includes("own") ? "own" : "same";
      return [{ id, date: row.date, description: row.description, amount: row.amount, currency: row.currency, ...now, after, outcome, fields }];
    });
    return { matches, conflict: ruleConflict(db, rule, "apply")?.message ?? (missing[index] ? missingCategory(rule.category!) : null) };
  });
  // Over every match, not only the sample: a transaction synced since the preview was read changes it. And over the
  // categories Apply creates and the spelling of each rule's, which a category created or deleted since changes.
  return { revision: fingerprint({ scheme: "saldo-rule-preview", version: 4, rules, previews, pending }), rules: rules.map((rule, index) => {
    const { matches, conflict } = previews[index], count = (outcome: RuleMatch["outcome"]) => matches.filter((match) => match.outcome === outcome).length;
    return { ...rule, preview: { count: matches.length, changes: count("change"), own: count("own"), proposal: count("proposal"), sample: matches.slice(0, RULE_SAMPLE), conflict } };
  }) };
}

const missingCategory = (name: string) => `The category ${name} no longer exists. Nothing was changed. Discard this proposal.`;

/** Adds one of an applying batch's rules, as approved (its category resolved as `resolveCategories` does, and created
 * by now if pending), and returns it with the rule's ID. */
function addBatchRule(db: SqliteDatabase, rule: BatchRule, createdAt: string): BatchRule {
  const conflict = ruleConflict(db, rule, "apply");
  if (conflict) throw new SaldoError("CONFLICT", conflict.message, 4, 409, { ruleId: conflict.rule.id });
  const category = rule.category;
  if (category !== null && findCategory(db, category)?.name !== category) throw new SaldoError("CONFLICT", missingCategory(category), 4, 409, { category });
  const ruleUid = randomUUID();
  const result = db.prepare(`INSERT INTO local_rules (description_key, account_type, transaction_type, rail, classification, category, created_at, uid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(rule.descriptionKey, rule.accountType, rule.direction, rule.rail, rule.classification, category, createdAt, ruleUid);
  return { ...rule, category, ruleId: Number(result.lastInsertRowid), createdAt, ruleUid };
}

/** Removes a rule an undone batch added, only if it is still exactly as added, and says what was done. A rule is the
 * one the batch added by its `uid`, which no other rule has (SQLite hands a deleted highest ID out again): a rule with
 * the ID and another `uid` is another rule, and the batch's had been deleted. A batch applied before rules had one is
 * matched by ID, creation time and columns alone. */
function removeBatchRule(db: SqliteDatabase, rule: BatchRule): BatchRule {
  if (rule.ruleId === undefined) return rule;
  const stored = getLocalRule(db, rule.ruleId);
  if (!stored || (rule.ruleUid !== undefined && db.prepare("SELECT uid FROM local_rules WHERE id = ?").pluck().get(rule.ruleId) !== rule.ruleUid)) return { ...rule, undo: "deleted" };
  const same = stored.descriptionKey === rule.descriptionKey && stored.accountType === rule.accountType && stored.direction === rule.direction
    && stored.rail === rule.rail && stored.category === rule.category && stored.classification === rule.classification && stored.createdAt === rule.createdAt;
  if (!same) return { ...rule, undo: "changed" };
  db.prepare("DELETE FROM local_rules WHERE id = ?").run(rule.ruleId);
  return { ...rule, undo: "removed" };
}

export function createChangeBatch(db: SqliteDatabase, input: ChangeBatchInput) {
  if (!input || typeof input.title !== "string" || !Array.isArray(input.changes)) throw validationError("A batch requires a title and changes array.");
  if (!(["dashboard", "advisor", "cli"] as string[]).includes(input.source)) throw validationError(`Invalid change source: ${String(input.source)}`);
  if (input.summary != null && typeof input.summary !== "string") throw validationError("Batch summary must be a string.");
  const title = input.title.trim().replace(/\s+/g, " ");
  if (!title || title.length > 120) throw validationError("Batch title must contain 1 to 120 characters.");
  if (input.rules != null && !Array.isArray(input.rules)) throw validationError("rules must be an array.");
  const ruleInputs = input.rules ?? [];
  if (!input.changes.length && !ruleInputs.length) throw validationError("A batch must contain at least one change or rule.");
  if (input.changes.length > 500) throw validationError("A batch cannot contain more than 500 changes.");
  if (input.changes.some((change) => !change || typeof change !== "object")) throw validationError("Every batch change must be an object.");
  if (ruleInputs.length > MAX_BATCH_RULES) throw validationError(`A batch cannot add more than ${MAX_BATCH_RULES} rules.`);
  if (ruleInputs.some((rule) => !rule || typeof rule !== "object")) throw validationError("Every batch rule must be an object.");

  if (input.createCategories != null && !Array.isArray(input.createCategories)) throw validationError("createCategories must be an array.");
  if ((input.createCategories?.length ?? 0) > 50) throw validationError("A batch cannot create more than 50 categories.");
  if (input.createCategories?.some((value) => typeof value !== "string")) throw validationError("Every new category must be a string.");
  const declared = [...new Set((input.createCategories ?? []).map(normalizeCategoryName))];
  // Everything the draft reads (categories, previews, snapshots, fingerprints) and its insert run in one write
  // transaction, begun at once: another connection, such as a sync from the command line, cannot change a
  // transaction between what the draft shows and the fingerprint Apply checks.
  return db.transaction(() => {
    // A requested category is the stored one the database's own comparison finds (SQLite's NOCASE, which folds only A
    // to Z, so "Água" and "água" are two), else the first declared one it equals under that comparison, as
    // `resolveCategories` and Apply find them.
    const same = sameCategoryName(db);
    const canonicalCategory: CategoryLookup = (name) => findCategory(db, name)?.name ?? declared.find((other) => same(other, name));

    const seen = new Set<string>();
    const prepared = input.changes.map((change, position) => {
      const transactionId = String(change.transactionId ?? "").trim();
      if (!transactionId) throw validationError("Every change requires a transactionId.");
      if (seen.has(transactionId)) throw validationError(`Duplicate transaction ID: ${transactionId}`);
      seen.add(transactionId);
      const preview = transactionPreview(db, transactionId);
      if (!preview) throw new SaldoError("NOT_FOUND", `Transaction not found: ${transactionId}`, 3, 404, { transactionId });
      const patchKeys = ["category", "classification", "excludeFromSpending", "note"].filter((key) => has(change, key));
      if (!patchKeys.length) throw validationError(`Transaction ${transactionId} has no requested changes.`);
      const before = currentSnapshot(db, transactionId);
      const after = targetSnapshot(before, change, canonicalCategory);
      if (snapshotEqual(before, after)) throw validationError(`Transaction ${transactionId} would not change.`);
      return { transactionId, position, before, after, preview: { ...preview, inputFingerprint: ledgerFingerprint(db, transactionId), fingerprintVersion: LEDGER_FINGERPRINT_VERSION, before: {
        category: preview.category, classification: preview.classification,
        excludeFromSpending: Boolean(preview.excludeFromSpending), note: before.note,
      }, after: effectiveAfter(preview, after) } };
    });
    const rules = prepareRules(db, ruleInputs, canonicalCategory, Boolean(input.rulesMustMatch));

    const id = randomUUID();
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO change_batches
        (id, title, summary, source, status, created_categories_json, rules_json, session_id, assistant_message_id, created_at)
      VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)
    `).run(id, title, input.summary?.trim().slice(0, 500) || null, input.source, JSON.stringify(declared), JSON.stringify(rules), input.sessionId ?? null, input.assistantMessageId ?? null, createdAt);
    const insert = db.prepare(`
      INSERT INTO change_batch_items (batch_id, transaction_id, position, before_json, after_json, preview_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const item of prepared) insert.run(id, item.transactionId, item.position, JSON.stringify(item.before), JSON.stringify(item.after), JSON.stringify(item.preview));
    return getChangeBatch(db, id)!;
  }).immediate();
}

// --- Re-attachment batches ---------------------------------------------------
// A re-attachment puts the archived decisions of a transaction sync removed
// onto the transaction the bank re-issued it as (see reattachment.ts). Each
// item's before and after are the new transaction's override snapshots, as for
// any batch, and its preview carries the plan: which archived rows of which
// kinds go back, and which stay archived and why.

function requireSnapshot(db: SqliteDatabase, transactionId: string, expected: OverrideSnapshot) {
  if (!snapshotEqual(currentSnapshot(db, transactionId), expected)) throw new SaldoError("CONFLICT", `Transaction override differs from the batch's record: ${transactionId}`, 4, 409, { transactionId });
}

function overrideSnapshotOf(row: Record<string, unknown>): OverrideSnapshot {
  const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
  const excluded = row.exclude_from_spending;
  const snapshot: OverrideSnapshot = { exists: true, classification: text(row.classification) as Classification | null, category: text(row.category_name),
    excludeFromSpending: excluded === null || excluded === undefined ? null : Boolean(Number(excluded)), note: text(row.note) };
  return snapshot.classification == null && snapshot.category == null && snapshot.excludeFromSpending == null && snapshot.note == null ? { ...emptySnapshot(), exists: true } : snapshot;
}

/** Draft one audited batch that re-attaches the archived decisions of the
 * given candidates. Nothing changes until the batch is applied. */
export function createReattachmentBatch(db: SqliteDatabase, input: { candidateIds: number[]; title?: string; source?: ChangeSource }) {
  validateCandidateIds(input.candidateIds);
  // Read and written in one write transaction, begun at once, as createChangeBatch does and for the same reason.
  return db.transaction(() => draftReattachment(db, input)).immediate();
}

function draftReattachment(db: SqliteDatabase, input: { candidateIds: number[]; title?: string; source?: ChangeSource }) {
  const plans = input.candidateIds.map((candidateId) => planReattachment(db, candidateId));
  const claimed = new Map<string, number>();
  for (const plan of plans) {
    for (const transactionId of [plan.fromTransactionId, plan.transactionId]) {
      const other = claimed.get(transactionId);
      if (other !== undefined) throw validationError(`Candidates ${other} and ${plan.candidateId} compete for transaction ${transactionId}; draft only the one you choose.`);
      claimed.set(transactionId, plan.candidateId);
    }
    if (!plan.overlays.length) throw validationError(`Candidate ${plan.candidateId} has nothing that can be re-attached.`, { candidateId: plan.candidateId, unavailable: plan.unavailable });
    const draft = db.prepare("SELECT b.id FROM reattachment_candidates c JOIN change_batches b ON b.id=c.batch_id WHERE c.id=? AND b.status='draft'").get(plan.candidateId) as { id: string } | undefined;
    if (draft) throw new SaldoError("CONFLICT", `Candidate ${plan.candidateId} already has a draft batch: ${draft.id}. Apply or discard it first.`, 4, 409, { candidateId: plan.candidateId, batchId: draft.id });
  }
  const prepared = plans.map((plan, position) => {
    const preview = transactionPreview(db, plan.transactionId);
    if (!preview) throw new SaldoError("NOT_FOUND", `Transaction not found: ${plan.transactionId}`, 3, 404, { transactionId: plan.transactionId });
    const before = currentSnapshot(db, plan.transactionId);
    const override = plannedOverride(plan);
    const after = override ? overrideSnapshotOf(override) : before;
    return { transactionId: plan.transactionId, position, before, after, preview: { ...preview, inputFingerprint: ledgerFingerprint(db, plan.transactionId), fingerprintVersion: LEDGER_FINGERPRINT_VERSION,
      before: { category: preview.category, classification: preview.classification, excludeFromSpending: Boolean(preview.excludeFromSpending), note: before.note },
      after: effectiveAfter(preview, after), reattach: plan } };
  });
  // A restored override's category is a canonical one, as sync makes it (seedCategories): one deleted since it was
  // archived, as an undo does once nothing uses it, is declared, so Apply creates it, records its uid and shows it as
  // pending, as it does a proposal's. Each item's fingerprint covers the category list, so it is still missing at Apply.
  const declared = [...new Set(prepared.map((item) => item.after.category).filter((name): name is string => name !== null && name.trim() !== "" && !findCategory(db, name)))];
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const title = input.title?.trim() || `Re-attach decisions to ${plans.length} re-issued transaction${plans.length === 1 ? "" : "s"}`;
  db.transaction(() => {
    db.prepare("INSERT INTO change_batches (id, title, summary, source, status, created_categories_json, created_at) VALUES (?, ?, ?, ?, 'draft', ?, ?)")
      .run(id, title.slice(0, 120), `Re-attachment candidates ${input.candidateIds.join(", ")}`.slice(0, 500), input.source ?? "cli", JSON.stringify(declared), createdAt);
    const insert = db.prepare("INSERT INTO change_batch_items (batch_id, transaction_id, position, before_json, after_json, preview_json) VALUES (?, ?, ?, ?, ?, ?)");
    for (const item of prepared) insert.run(id, item.transactionId, item.position, JSON.stringify(item.before), JSON.stringify(item.after), JSON.stringify(item.preview));
    const link = db.prepare("UPDATE reattachment_candidates SET batch_id=?, updated_at=? WHERE id=?");
    for (const plan of plans) link.run(id, createdAt, plan.candidateId);
  })();
  return getChangeBatch(db, id)!;
}

/** The declared categories that applying creates: each one no category matches as findCategory looks it up (SQLite's
 * NOCASE, which folds only A to Z, so "Épargne" and "épargne" are two), once each under the same comparison. Apply
 * creates exactly these, and a draft reports them as pending, so what a person approves is what Apply does. */
function categoriesToCreate(db: SqliteDatabase, declared: string[]) {
  const same = sameCategoryName(db);
  const created: string[] = [];
  for (const name of declared) {
    if (findCategory(db, name) || created.some((other) => same(other, name))) continue;
    created.push(name);
  }
  return created;
}

/** A draft's categories as one read finds them: `pending`, the declared ones applying would create now; each rule with
 * its category as Apply would write it, the stored category's own spelling, else the pending one it names (`missing`
 * when neither exists, which Apply refuses). The preview, the card's new categories, the revision and Apply all use
 * this one answer. */
type ResolvedCategories = { pending: string[]; rules: BatchRule[]; missing: boolean[] };
function resolveCategories(db: SqliteDatabase, declared: string[], rules: BatchRule[]): ResolvedCategories {
  const pending = categoriesToCreate(db, declared), same = sameCategoryName(db);
  const names = rules.map((rule) => rule.category === null ? null : findCategory(db, rule.category)?.name ?? pending.find((name) => same(name, rule.category!)) ?? null);
  return { pending, rules: rules.map((rule, index) => ({ ...rule, category: names[index] ?? rule.category })), missing: names.map((name, index) => rules[index].category !== null && name === null) };
}

export function getChangeBatch(db: SqliteDatabase, id: string): ChangeBatch | null {
  const row = db.prepare(`
    SELECT id, title, summary, source, status, created_categories_json AS createdCategoriesJson, rules_json AS rulesJson,
      session_id AS sessionId, assistant_message_id AS assistantMessageId,
      created_at AS createdAt, applied_at AS appliedAt, undone_at AS undoneAt, discarded_at AS discardedAt
    FROM change_batches WHERE id = ?
  `).get(id) as Omit<ChangeBatch, "createdCategories" | "pendingCategories" | "keptCategories" | "keptByName" | "items" | "rules"> & { createdCategoriesJson: string; rulesJson: string } | undefined;
  if (!row) return null;
  const { createdCategoriesJson, rulesJson, ...batch } = row;
  const rows = db.prepare(`SELECT transaction_id AS transactionId, before_json AS beforeJson, after_json AS afterJson, preview_json AS previewJson FROM change_batch_items WHERE batch_id = ? ORDER BY position`).all(id) as Array<Record<string, unknown>>;
  const items = rows.map((item) => ({ transactionId: String(item.transactionId), before: parseJson<OverrideSnapshot>(item.beforeJson), after: parseJson<OverrideSnapshot>(item.afterJson), preview: parseJson<Record<string, unknown>>(item.previewJson) }));
  const createdCategories = parseJson<string[]>(createdCategoriesJson), rules = parseJson<BatchRule[]>(rulesJson);
  const categories = batch.status === "draft" ? resolveCategories(db, createdCategories, rules) : null;
  const previewed = categories ? previewRules(db, items, categories) : { rules, revision: null };
  return {
    ...batch,
    createdCategories,
    pendingCategories: categories?.pending ?? [],
    keptCategories: batch.status === "undone" ? keptCategories(db, id, createdCategories) : [],
    keptByName: batch.status === "undone" && createdCategoryUids(db, id) === null,
    items,
    ...previewed,
  };
}

/** The `uid` of each category an applied batch created, by name, or null for a batch applied before categories had
 * one (core migration 0010). */
function createdCategoryUids(db: SqliteDatabase, id: string) {
  return parseJson<Record<string, string> | null>(db.prepare("SELECT created_category_uids_json FROM change_batches WHERE id = ?").pluck().get(id) ?? "null");
}

/** Of the categories an undone batch created, those undo left and that are still there: each still in use then (see
 * `undoChangeBatch`), or every one of a batch applied before categories had a `uid`. */
function keptCategories(db: SqliteDatabase, id: string, created: string[]) {
  const uids = createdCategoryUids(db, id);
  return created.filter((name) => uids ? typeof uids[name] === "string" && db.prepare("SELECT 1 FROM categories WHERE uid = ?").get(uids[name]) !== undefined : findCategory(db, name) !== undefined);
}

export function listChangeBatches(db: SqliteDatabase, filters: { status?: string; source?: string; limit?: number } = {}) {
  const limit = Math.min(200, Math.max(1, filters.limit ?? 50));
  return db.prepare(`
    SELECT b.id, b.title, b.summary, b.source, b.status, b.created_at AS createdAt, b.applied_at AS appliedAt,
      b.undone_at AS undoneAt, b.discarded_at AS discardedAt, COUNT(i.transaction_id) AS changeCount, json_array_length(b.rules_json) AS ruleCount
    FROM change_batches b LEFT JOIN change_batch_items i ON i.batch_id = b.id
    WHERE (@status IS NULL OR b.status = @status) AND (@source IS NULL OR b.source = @source)
    GROUP BY b.id ORDER BY b.created_at DESC LIMIT @limit
  `).all({ status: filters.status ?? null, source: filters.source ?? null, limit });
}

function requireBatch(db: SqliteDatabase, id: string) {
  const batch = getChangeBatch(db, id);
  if (!batch) throw new SaldoError("NOT_FOUND", `Change batch not found: ${id}`);
  return batch;
}

// Previews store the ledger fingerprint they were made from. A preview with no
// fingerprint predates fingerprinting and relies on the override snapshot
// check alone. A fingerprint without the current scheme version came from the
// retired planning-aware scheme (version 1); it cannot be recomputed in core,
// so the draft must be recreated rather than applied unverified.
function verifyPreviewFingerprint(db: SqliteDatabase, batchId: string, item: ChangeBatch["items"][number]) {
  const expected = item.preview.inputFingerprint;
  if (!expected) return;
  if (item.preview.fingerprintVersion !== LEDGER_FINGERPRINT_VERSION) {
    throw new SaldoError("CONFLICT", `Draft ${batchId} was previewed with an older fingerprint scheme, so transaction ${item.transactionId} cannot be verified. Discard this draft and create a fresh one.`,
      4, 409, { batchId, transactionId: item.transactionId, fingerprintVersion: item.preview.fingerprintVersion ?? 1 });
  }
  if (ledgerFingerprint(db, item.transactionId) !== expected) throw new SaldoError("CONFLICT", `Transaction evidence changed after preview: ${item.transactionId}`);
}

/** Now, or just after the latest time a batch was applied if that is not earlier (several applied within one
 * millisecond, or the clock set back): so the order batches were applied in is the order of their apply times, which
 * undo relies on to find a later change to the same transaction. */
function applyTime(db: SqliteDatabase) {
  const now = Date.now(), last = Date.parse(String(db.prepare("SELECT MAX(applied_at) FROM change_batches").pluck().get()));
  return new Date(Number.isFinite(last) && last >= now ? last + 1 : now).toISOString();
}

export type ApplyChangeBatchOptions = {
  /** The `revision` of the draft as it was checked. A draft with rules is applied only with it, and only while its
   * rules' preview is still that one. */
  revision?: string;
};

export function applyChangeBatch(db: SqliteDatabase, id: string, options: ApplyChangeBatchOptions = {}) {
  // Read, checked and written in one write transaction, begun at once, so nothing a sync adds between the check of a
  // draft's rule preview and the rules' insert goes unseen.
  db.transaction(() => {
    const batch = requireBatch(db, id);
    if (batch.status !== "draft") throw new SaldoError("CONFLICT", `Only draft batches can be applied; this batch is ${batch.status}.`);
    for (const item of batch.items) {
      verifyPreviewFingerprint(db, batch.id, item);
      if (!snapshotEqual(currentSnapshot(db, item.transactionId), item.before)) throw new SaldoError("CONFLICT", `Transaction changed after preview: ${item.transactionId}`, 4, 409, { transactionId: item.transactionId });
    }
    // A rule reaches every transaction with its description, those synced after the draft was read too, so its
    // preview is checked as a whole: the revision read with it must still be the draft's.
    if (batch.revision !== null && options.revision === undefined) {
      throw validationError(`Batch ${id} adds rules, so applying it needs the revision of its preview as you checked it: read the batch (saldo batch show) and pass that revision. Nothing was changed.`, { batchId: id });
    }
    if (batch.revision !== null && options.revision !== batch.revision) {
      throw new SaldoError("CONFLICT", "This changed since you last looked: its rules now match other transactions, or would change them otherwise. Nothing was changed. Check it again, then apply.",
        4, 409, { batchId: id, revision: batch.revision, rules: batch.rules });
    }
    // As the batch was just read: the categories it lists as new, and its rules with their categories as resolved then.
    const created = batch.pendingCategories;
    for (const category of created) createCategory(db, category);
    // The identity of each, so undo deletes only these and never one created again under the same name since.
    const uids = Object.fromEntries(created.map((name) => [name, db.prepare("SELECT uid FROM categories WHERE name = ?").pluck().get(name)]));
    // Every category the batch writes exists once those are created. A re-attachment drafted by an older version declared
    // none for an archived category deleted since; writing it would leave a used category missing from the list.
    for (const { after: { category } } of batch.items) {
      if (category !== null && category.trim() !== "" && !findCategory(db, category)) {
        throw new SaldoError("CONFLICT", `The category ${category} no longer exists, and this draft does not create it. Nothing was changed. Discard this draft and make it again.`, 4, 409, { batchId: id, category });
      }
    }
    const appliedAt = applyTime(db);
    for (const item of batch.items) {
      const reattach = reattachmentOf(item.preview);
      if (!reattach) { writeSnapshot(db, item.transactionId, item.after); continue; }
      applyReattachment(db, reattach, batch.id, appliedAt);
      requireSnapshot(db, item.transactionId, item.after);
    }
    const rules = batch.rules.map(({ preview: _preview, ...rule }) => addBatchRule(db, rule, appliedAt));
    // Still a draft as it is marked applied, or nothing is: another connection may have discarded it meanwhile.
    if (db.prepare("UPDATE change_batches SET status='applied', applied_at=?, created_categories_json=?, created_category_uids_json=?, rules_json=? WHERE id=? AND status='draft'")
      .run(appliedAt, JSON.stringify(created), JSON.stringify(uids), JSON.stringify(rules), id).changes !== 1) throw new SaldoError("CONFLICT", `Only draft batches can be applied; this batch is ${requireBatch(db, id).status}.`);
  }).immediate();
  return getChangeBatch(db, id)!;
}

// --- Batch guards ------------------------------------------------------------
// A guard says that `owner` applied this batch as part of a larger operation
// and must undo it itself. Core neither knows nor names the owners: each one
// stores the message a refused undo shows, and presents its owner to undo.

export type ChangeBatchGuard = { batchId: string; owner: string; message: string; createdAt: string };

/** Guards on a batch, in the order a refused undo reports them: oldest first,
 * then in insertion order. */
export function listChangeBatchGuards(db: SqliteDatabase, batchId: string): ChangeBatchGuard[] {
  return db.prepare(`SELECT batch_id AS batchId, owner, message, created_at AS createdAt
    FROM change_batch_guards WHERE batch_id = ? ORDER BY created_at, rowid`).all(batchId) as ChangeBatchGuard[];
}

/** Guard a batch for `owner`. Call it in the transaction that links the batch,
 * so the batch is never applied and unguarded. Re-adding replaces the message. */
export function addChangeBatchGuard(db: SqliteDatabase, batchId: string, owner: string, message: string) {
  if (!owner.trim()) throw validationError("A batch guard requires an owner.");
  if (!message.trim()) throw validationError("A batch guard requires a message.");
  requireBatch(db, batchId);
  db.prepare(`INSERT INTO change_batch_guards (batch_id, owner, message, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (batch_id, owner) DO UPDATE SET message = excluded.message`).run(batchId, owner, message, new Date().toISOString());
}

/** Release `owner`'s guard on a batch. Returns whether one was removed. A
 * ledger that predates guards has none to remove. */
export function removeChangeBatchGuard(db: SqliteDatabase, batchId: string, owner: string): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='change_batch_guards'").get()) return false;
  return db.prepare("DELETE FROM change_batch_guards WHERE batch_id = ? AND owner = ?").run(batchId, owner).changes > 0;
}

export type UndoChangeBatchOptions = {
  /** The guard owner the caller undoes on behalf of. Its own guard does not
   * block the undo and is released with it; every other guard still does. */
  owner?: string;
  /** The further owners whose tables may refer to a category the batch created (see `categoryInUse`), such as the
   * engine's plan. Undo keeps every category it created in a ledger another owner has migrated without its check here. */
  migrations?: MigrationSet[];
};

export function undoChangeBatch(db: SqliteDatabase, id: string, options: UndoChangeBatchOptions = {}) {
  // Read and checked in the write transaction that undoes it, begun at once: of two undos that start together, the
  // second finds the batch undone and changes nothing, so the record of what the first did to its rules stays.
  db.transaction(() => {
    const batch = requireBatch(db, id);
    if (batch.status !== "applied") throw new SaldoError("CONFLICT", `Only applied batches can be undone; this batch is ${batch.status}.`);
    const blocking = listChangeBatchGuards(db, id).find((guard) => guard.owner !== options.owner);
    if (blocking) throw new SaldoError("CONFLICT", blocking.message);
    if (options.owner !== undefined) removeChangeBatchGuard(db, id, options.owner);
    // A batch applied after this one that is still applied and changed one of its transactions: restoring this one's
    // snapshot would erase that change, even one that set the value this batch set. One undone since does not count.
    // Apply times are strictly increasing (see `applyTime`); a batch applied in the same millisecond by an older version
    // is not told apart, and the snapshot check below still holds for it.
    const later = db.prepare(`SELECT b.id, b.title FROM change_batch_items i JOIN change_batches b ON b.id = i.batch_id
      WHERE i.transaction_id = ? AND b.status = 'applied' AND b.id <> ? AND b.applied_at > ? ORDER BY b.applied_at DESC LIMIT 1`);
    for (const item of batch.items) {
      const newer = later.get(item.transactionId, id, batch.appliedAt) as { id: string; title: string } | undefined;
      if (newer) {
        throw new SaldoError("CONFLICT", `A later change to this transaction is still applied: “${newer.title}” (batch ${newer.id}). Undo that one first. Nothing was changed.`,
          4, 409, { transactionId: item.transactionId, batchId: newer.id });
      }
    }
    for (const item of batch.items) {
      if (!snapshotEqual(currentSnapshot(db, item.transactionId), item.after)) throw new SaldoError("CONFLICT", `Transaction changed after this batch was applied: ${item.transactionId}`, 4, 409, { transactionId: item.transactionId });
    }
    const undoneAt = new Date().toISOString();
    for (const item of [...batch.items].reverse()) {
      // A category the restored override names is a canonical one, as sync makes it (seedCategories): another batch's
      // undo may have deleted it since, and it is created again, with an identity of its own.
      if (item.before.category !== null) createCategory(db, item.before.category);
      const reattach = reattachmentOf(item.preview);
      if (!reattach) { writeSnapshot(db, item.transactionId, item.before); continue; }
      undoReattachment(db, reattach, undoneAt);
      requireSnapshot(db, item.transactionId, item.before);
    }
    // The rules this batch added, each only while it is still as added; the others are left and reported.
    const rules = [...batch.rules].reverse().map((rule) => removeBatchRule(db, rule)).reverse();
    // Only categories this batch created, each only while it is the very one created (by its uid) and nothing else
    // refers to it. A batch applied before categories had one keeps them all: nothing tells a category it created from
    // one deleted and created again under the same name since. `keptCategories` reports what stays.
    // Likewise in a ledger whose other owner's tables may refer to it and cannot be checked here.
    const owners = options.migrations ?? [];
    const unchecked = uncheckedOwners(db, owners).length > 0;
    const uids = createdCategoryUids(db, id);
    if (uids && !unchecked) for (const category of batch.createdCategories) {
      if (typeof uids[category] === "string" && !categoryInUse(db, category, owners)) db.prepare("DELETE FROM categories WHERE name = ? COLLATE NOCASE AND uid = ?").run(category, uids[category]);
    }
    if (db.prepare("UPDATE change_batches SET status='undone', undone_at=?, rules_json=? WHERE id=? AND status='applied'").run(undoneAt, JSON.stringify(rules), id).changes !== 1) {
      throw new SaldoError("CONFLICT", `Only applied batches can be undone; this batch is ${requireBatch(db, id).status}.`);
    }
  }).immediate();
  return getChangeBatch(db, id)!;
}

export function discardChangeBatch(db: SqliteDatabase, id: string) {
  // Found without reading its preview, so a draft whose rules cannot be previewed can still be discarded.
  if (!db.prepare("SELECT 1 FROM change_batches WHERE id = ?").get(id)) throw new SaldoError("NOT_FOUND", `Change batch not found: ${id}`);
  // In one statement, so a batch applied meanwhile on another connection is never marked discarded.
  if (db.prepare("UPDATE change_batches SET status='discarded', discarded_at=? WHERE id=? AND status='draft'").run(new Date().toISOString(), id).changes !== 1) {
    throw new SaldoError("CONFLICT", `Only draft batches can be discarded; this batch is ${requireBatch(db, id).status}.`);
  }
  return getChangeBatch(db, id)!;
}

/** Mark one batch discarded if it is still a draft, and touch nothing else: no view, no override, no category. It
 * works on a ledger whatever its schema version, since `change_batches` and these columns are in every one. Returns
 * the batch's status afterwards (`discarded` when this or an earlier discard did it), or null when there is no such
 * batch. */
export function discardDraft(db: SqliteDatabase, id: string): ChangeBatch["status"] | null {
  db.prepare("UPDATE change_batches SET status='discarded', discarded_at=? WHERE id=? AND status='draft'").run(new Date().toISOString(), id);
  return (db.prepare("SELECT status FROM change_batches WHERE id=?").get(id) as { status: ChangeBatch["status"] } | undefined)?.status ?? null;
}

/** Discard every draft the desktop chat left behind in an earlier run: the advisor's drafts, which only the chat's
 * drafting tool makes, and which no window can show once that run has ended, since chats are not saved. Drafts an
 * older advisor recorded with a session or message are left alone. Status only, as `discardDraft`. Returns how many. */
export function discardAdvisorDrafts(db: SqliteDatabase): number {
  return db.prepare(`UPDATE change_batches SET status='discarded', discarded_at=?
    WHERE source='advisor' AND status='draft' AND session_id IS NULL AND assistant_message_id IS NULL`).run(new Date().toISOString()).changes;
}

export function applySingleChange(db: SqliteDatabase, transactionId: string, patch: OverridePatch, source: ChangeSource, title?: string) {
  const batch = createChangeBatch(db, { title: title ?? `Edit transaction ${transactionId}`, source, changes: [{ transactionId, ...patch }] });
  return applyChangeBatch(db, batch.id);
}

export function resetTransaction(db: SqliteDatabase, transactionId: string, source: ChangeSource) {
  const before = currentSnapshot(db, transactionId);
  if (!before.exists) throw validationError(`Transaction ${transactionId} has no override to reset.`);
  return applySingleChange(db, transactionId, { classification: null, category: null, excludeFromSpending: null, note: null }, source, `Reset transaction ${transactionId}`);
}
