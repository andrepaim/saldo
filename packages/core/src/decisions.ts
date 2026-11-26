import { createHash } from "node:crypto";
import type { SqliteDatabase } from "./database.js";
import type { Classification, OverridePatch } from "./changes.js";

// The SQL view owns inferred semantics. Previews consume those same fallbacks,
// including personal PIX/renovation rules, instead of reverting to bank labels.
export function resolveEffectiveDecision(base: { inferredClassification: string; inferredCategory: string }, override: OverridePatch) {
  const classification = override.classification ?? base.inferredClassification as Classification;
  return { classification, category: override.category ?? base.inferredCategory,
    excludeFromSpending: override.excludeFromSpending ?? classification !== "expense", note: override.note ?? null };
}

export const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Version marker of the ledger fingerprint scheme. Batch previews store it as
// fingerprintVersion; version 1 was the planning-aware transactionFingerprint,
// which now lives in the engine.
export const LEDGER_FINGERPRINT_VERSION = 2;

/**
 * Fingerprint of the core-owned state a batch preview depends on: the
 * classified transaction row, its override and the category list. Sync and
 * edit timestamps alone do not change meaning, so they are left out. The hashed
 * value carries a scheme marker so it can never equal a version-1 hash.
 */
export function ledgerFingerprint(db: SqliteDatabase, id: string): string | null {
  const transaction = db.prepare("SELECT * FROM classified_transactions WHERE id=?").get(id) as Record<string, unknown> | undefined;
  if (!transaction) return null;
  delete transaction.synced_at;
  const override = (db.prepare("SELECT * FROM transaction_overrides WHERE transaction_id=?").get(id) ?? null) as Record<string, unknown> | null;
  if (override) delete override.updated_at;
  return fingerprint({ scheme: "saldo-ledger", version: LEDGER_FINGERPRINT_VERSION, transaction, override,
    categories: db.prepare("SELECT name,source FROM categories ORDER BY name COLLATE NOCASE").all() });
}
