import type { SqliteDatabase } from "@saldo/core/database";
import { fingerprint } from "@saldo/core/decisions";

// Planning-aware transaction fingerprint. Moved unchanged from core: its output
// is stored in classification_reviews.after_fingerprint, classification
// proposal and job input fingerprints, promotion records and older batch
// previews, and those stored values are compared against it. Any change to
// what it reads, or how, invalidates them; fingerprint.test.ts pins it.
// Core's batch previews use ledgerFingerprint instead.
export function transactionFingerprint(db: SqliteDatabase, id: string, context = true): string | null {
  const transaction = db.prepare(`SELECT ct.* FROM classified_transactions ct WHERE id=?`).get(id) as Record<string, unknown> | undefined;
  if (!transaction) return null;
  // Sync timestamps alone do not change meaning. Do include raw source evidence;
  // it is hashed locally and never sent to a classifier or returned to the UI.
  delete transaction.synced_at;
  const one = (table: string) => db.prepare(`SELECT * FROM ${table} WHERE transaction_id=?`).get(id) ?? null;
  const override = one("transaction_overrides") as Record<string, unknown> | null;
  if (override) delete override.updated_at;
  const postedMonth = String(transaction.transaction_date).slice(0, 7);
  const monthOverride = one("plan_transaction_months") as { month?: string } | null;
  let purchaseMonth = postedMonth;
  try {
    const raw = JSON.parse(String(transaction.raw_json));
    if (transaction.account_type === 'CREDIT' && typeof raw.creditCardMetadata?.purchaseDate === 'string') purchaseMonth = raw.creditCardMetadata.purchaseDate.slice(0, 7);
  } catch { /* The source fingerprint still detects malformed or changed evidence. */ }
  const relevantMonths = [...new Set([postedMonth, monthOverride?.month ?? purchaseMonth])];
  const placeholders = relevantMonths.map(() => '?').join(',');
  return fingerprint({ version: 1, transaction, override,
    project: one("plan_project_assignments"), assignment: one("plan_transaction_assignments"),
    ignored: one("plan_ignored_transactions"), month: one("plan_transaction_months"), projectExclusion: one("plan_project_exclusions"),
    categories: context ? db.prepare("SELECT name,source FROM categories ORDER BY name COLLATE NOCASE").all() : undefined,
    // Changes to possible project scope invalidate reviewed attribution too.
    projects: context ? db.prepare(`SELECT id,month,name,direction,scope,match_rules_json FROM plan_month_lines WHERE scope='project' AND month IN (${placeholders}) ORDER BY id`).all(...relevantMonths) : undefined,
    models: context ? db.prepare(`SELECT month,model_version FROM plan_months WHERE month IN (${placeholders}) ORDER BY month`).all(...relevantMonths) : undefined,
  });
}
