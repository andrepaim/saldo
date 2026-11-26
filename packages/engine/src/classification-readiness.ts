import { createHash } from "node:crypto";
import { openReadOnlyDatabase, type SqliteDatabase } from "@saldo/core/database";
import { SaldoError } from "@saldo/core/errors";

const fields = ["classification", "category", "excludeFromSpending", "note"] as const;
const labelFields = ["classification", "category"] as const;
type Field = typeof fields[number];
type LabelField = typeof labelFields[number];
type Snapshot = { exists: boolean } & Record<Field, string | boolean | null>;
type Origin = { batchId: string; source: string; at: number };
type Origins = Record<Field, Origin | null>;
type History = { transactionId: string; batchId: string; source: string; status: string; appliedAt: string | null;
  undoneAt: string | null; beforeJson: string; afterJson: string };
type Review = { batchId: string | null; transactionId: string | null; action: string; status: string;
  createdAt: string; decisionJson: string | null; requestJson: string | null };
const emptyOrigins = (): Origins => ({ classification: null, category: null, excludeFromSpending: null, note: null });
function instant(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const iso = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(raw) ? `${raw.replace(" ", "T")}Z` : raw;
  if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.test(iso)) return null;
  const [year, month, day] = iso.slice(0, 10).split("-").map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  const result = Date.parse(iso);
  return Number.isFinite(result) ? result : null;
}
function snapshot(raw: string): Snapshot | null {
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || typeof value.exists !== "boolean"
      || fields.some((field) => !Object.hasOwn(value, field))) return null;
    if (["classification", "category", "note"].some((field) => value[field] !== null && typeof value[field] !== "string")
      || (value.excludeFromSpending !== null && typeof value.excludeFromSpending !== "boolean")) return null;
    if (!value.exists && fields.some((field) => value[field] !== null)) return null;
    return { exists: value.exists, classification: value.classification, category: value.category,
      excludeFromSpending: value.excludeFromSpending, note: value.note };
  } catch { return null; }
}
const equal = (a: Snapshot, b: Snapshot) => a.exists === b.exists && fields.every((field) => a[field] === b[field]);
const range = (values: number[]) => values.length ? { first: new Date(Math.min(...values)).toISOString(), last: new Date(Math.max(...values)).toISOString() } : null;
const countBy = <T>(values: T[], classify: (value: T) => string) => values.reduce<Record<string, number>>((counts, value) => {
  const key = classify(value); counts[key] = (counts[key] ?? 0) + 1; return counts;
}, {});

function confirmedLabelFields(review: Review): readonly LabelField[] {
  // Older batch-linked reviews predate selected-field confirmation. Their
  // complete forms reviewed the two label heads; notes/exclusion are not heads.
  if (review.requestJson === null) return review.batchId ? labelFields : [];
  try {
    const request = JSON.parse(review.requestJson);
    if (!request || typeof request !== "object" || Array.isArray(request)) return [];
    if (!Object.hasOwn(request, "confirmedFields")) return labelFields;
    const selected: unknown = request.confirmedFields;
    if (!Array.isArray(selected) || selected.length < 1 || selected.length > 2
      || new Set(selected).size !== selected.length || selected.some((field) => !labelFields.includes(field as LabelField))) return [];
    return selected as LabelField[];
  } catch { return []; }
}

/** Returns counters and date ranges only. IDs, descriptions, notes, labels and
 * audit payloads never leave this function. Does not migrate or train. */
export function collectClassificationReadiness(db: SqliteDatabase) {
  const columns = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
  const viewColumns = columns("classified_transactions");
  const overrides = db.prepare(`SELECT o.transaction_id AS id, o.classification, o.category_name AS category,
    o.exclude_from_spending AS excluded, o.note, o.updated_at AS updatedAt,
    ct.transaction_date AS occurredAt, ct.status, ct.is_forecast AS forecast,
    ct.effective_description AS description,
    ${viewColumns.has("classification") ? "ct.classification" : "o.classification"} AS effectiveClassification,
    ${viewColumns.has("effective_category") ? "ct.effective_category" : "o.category_name"} AS effectiveCategory
    FROM transaction_overrides o LEFT JOIN classified_transactions ct ON ct.id=o.transaction_id`).all() as Array<{
      id: string; classification: string | null; category: string | null; excluded: number | null; note: string | null;
      updatedAt: string; occurredAt: string | null; status: string | null; forecast: number | null; description: string | null;
      effectiveClassification: string | null; effectiveCategory: string | null;
    }>;
  const batches = db.prepare("SELECT id,source,status,applied_at AS appliedAt,undone_at AS undoneAt FROM change_batches").all() as Array<{
    id: string; source: string; status: string; appliedAt: string | null; undoneAt: string | null;
  }>;
  const history = db.prepare(`SELECT i.transaction_id AS transactionId,i.batch_id AS batchId,b.source,b.status,
    b.applied_at AS appliedAt,b.undone_at AS undoneAt,i.before_json AS beforeJson,i.after_json AS afterJson
    FROM change_batch_items i JOIN change_batches b ON b.id=i.batch_id
    JOIN transaction_overrides o ON o.transaction_id=i.transaction_id`).all() as History[];
  const reviewTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='classification_reviews'").get());
  const reviewColumns = reviewTable ? columns("classification_reviews") : new Set<string>();
  const proposalColumns = columns("classification_proposals");
  const canJoinProposals = reviewColumns.has("proposal_id") && proposalColumns.has("id") && proposalColumns.has("transaction_id");
  const reviews = reviewTable ? db.prepare(`SELECT r.batch_id AS batchId,r.action,r.status,r.created_at AS createdAt,r.decision_json AS decisionJson,
    ${reviewColumns.has("request_json") ? "r.request_json" : "NULL"} AS requestJson,
    ${canJoinProposals ? "p.transaction_id" : "NULL"} AS transactionId
    FROM classification_reviews r ${canJoinProposals ? "LEFT JOIN classification_proposals p ON p.id=r.proposal_id" : ""}`).all() as Review[] : [];
  const annotations = reviews.flatMap((review) => {
    if (review.status !== "applied" || !["approve", "correct"].includes(review.action)) return [];
    const at = instant(review.createdAt), selected = confirmedLabelFields(review);
    if (at === null || !selected.length || !review.decisionJson) return [];
    try {
      const decision: unknown = JSON.parse(review.decisionJson);
      if (!decision || typeof decision !== "object" || Array.isArray(decision)) return [];
      return [{ review, at, selected, decision: decision as Record<string, unknown> }];
    } catch { return []; }
  });
  const reviewByBatch = new Map<string, typeof annotations>();
  const confirmationByTransaction = new Map<string, typeof annotations>();
  for (const annotation of annotations) {
    if (annotation.review.batchId) reviewByBatch.set(annotation.review.batchId, [...(reviewByBatch.get(annotation.review.batchId) ?? []), annotation]);
    else if (annotation.review.transactionId) confirmationByTransaction.set(annotation.review.transactionId, [...(confirmationByTransaction.get(annotation.review.transactionId) ?? []), annotation]);
  }
  const byTransaction = new Map<string, History[]>();
  for (const row of history) byTransaction.set(row.transactionId, [...(byTransaction.get(row.transactionId) ?? []), row]);
  const activeBatches = new Set(batches.filter((batch) => batch.status === "applied").map((batch) => batch.id));
  let invalidHistoryRows = 0, brokenChains = 0, ambiguousOrder = 0, noAppliedHistory = 0, currentStateMismatch = 0, timestampMismatch = 0;
  let inheritedByLatestEvent = 0, earlierFieldMutations = 0, historicalUndoneFieldMutations = 0;
  const activeChanges = Object.fromEntries(fields.map((field) => [field, 0])) as Record<Field, number>;
  const undoneChanges = { ...activeChanges }, supersededChanges = { ...activeChanges };
  const allUpdated: number[] = [], occurrences: number[] = [];
  const rows = overrides.map((override) => {
    const current: Snapshot = { exists: true, classification: override.classification, category: override.category,
      excludeFromSpending: override.excluded === null ? null : Boolean(override.excluded), note: override.note };
    const effective: Snapshot = { ...current, classification: override.effectiveClassification, category: override.effectiveCategory };
    const eligible = override.status?.toUpperCase() === "POSTED" && override.forecast === 0;
    const occurred = instant(override.occurredAt), updated = instant(override.updatedAt);
    if (updated !== null) allUpdated.push(updated);
    if (eligible && occurred !== null) occurrences.push(occurred);
    const events: Array<{ row: History; from: Snapshot; to: Snapshot; at: number; undo: boolean }> = [];
    let invalid = false;
    for (const row of byTransaction.get(override.id) ?? []) {
      if (!["applied", "undone"].includes(row.status)) continue;
      const before = snapshot(row.beforeJson), after = snapshot(row.afterJson), applied = instant(row.appliedAt), undone = instant(row.undoneAt);
      if (!before || !after || applied === null || (row.status === "undone" && (undone === null || undone < applied))) {
        invalidHistoryRows++; invalid = true; continue;
      }
      for (const field of fields) if (before[field] !== after[field]) {
        earlierFieldMutations++;
        if (row.status === "undone") { historicalUndoneFieldMutations++; undoneChanges[field]++; }
        else activeChanges[field]++;
      }
      events.push({ row, from: before, to: after, at: applied, undo: false });
      if (row.status === "undone") events.push({ row, from: after, to: before, at: undone!, undo: true });
    }
    events.sort((a, b) => a.at - b.at);
    const tied = events.some((event, index) => index > 0 && event.at === events[index - 1].at);
    if (tied) ambiguousOrder++;
    let origins = emptyOrigins(), state: Snapshot | null = null, gaps = 0;
    const saved = new Map<string, { before: Snapshot; origins: Origins }>();
    for (const event of events) {
      if (state && !equal(state, event.from)) { origins = emptyOrigins(); gaps++; }
      if (event.undo) {
        const prior = saved.get(event.row.batchId);
        origins = prior && equal(prior.before, event.to) ? { ...prior.origins } : emptyOrigins();
      } else {
        saved.set(event.row.batchId, { before: event.from, origins: { ...origins } });
        for (const field of fields) {
          if (event.to[field] === null) origins[field] = null;
          else if (event.from[field] !== event.to[field]) origins[field] = { batchId: event.row.batchId, source: event.row.source, at: event.at };
        }
      }
      state = event.to;
    }
    if (gaps) brokenChains++;
    const latest = events.at(-1);
    if (!latest) noAppliedHistory++;
    const stateMatches = state !== null && equal(state, current);
    if (latest && !stateMatches) currentStateMismatch++;
    // writeSnapshot stores UTC seconds just before the audit's ISO timestamp.
    // One-second boundary crossing is allowed, never an arbitrary later edit.
    const timeMatches = latest !== undefined && updated !== null && Math.floor(latest.at / 1000) - Math.floor(updated / 1000) >= 0
      && Math.floor(latest.at / 1000) - Math.floor(updated / 1000) <= 1;
    if (latest && !timeMatches) timestampMismatch++;
    const linked = Boolean(latest && stateMatches && timeMatches && !invalid && !tied);
    const explicit: Record<Field, { at: number } | null> = { classification: null, category: null, excludeFromSpending: null, note: null };
    for (const field of fields) {
      if (!linked || (origins[field] && !activeBatches.has(origins[field]!.batchId))) origins[field] = null;
      const origin = origins[field];
      if (origin) supersededChanges[field] += events.filter((event) => !event.undo && event.row.status === "applied"
        && event.at < origin.at && event.from[field] !== event.to[field]).length;
      if (eligible && origin && latest && !latest.undo && latest.from[field] === latest.to[field]) inheritedByLatestEvent++;
      if (origin && labelFields.includes(field as LabelField)) {
        for (const annotation of reviewByBatch.get(origin.batchId) ?? []) {
          if (annotation.selected.includes(field as LabelField) && effective[field] !== null && annotation.decision[field] === effective[field]) {
            explicit[field] = { at: Math.max(explicit[field]?.at ?? 0, origin.at, annotation.at) };
          }
        }
      }
    }
    // Metadata-only confirmations can explicitly review inherited effective
    // values without manufacturing an override mutation or a legacy audit origin.
    for (const annotation of confirmationByTransaction.get(override.id) ?? []) {
      for (const field of annotation.selected) {
        if (effective[field] !== null && annotation.decision[field] === effective[field]) {
          explicit[field] = { at: Math.max(explicit[field]?.at ?? 0, annotation.at) };
        }
      }
    }
    const group = createHash("sha256").update((override.description ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()).digest("hex");
    return { eligible, current, effective, origins, explicit, occurred, updated, group };
  });
  const eligible = rows.filter((row) => row.eligible);
  const fieldReport = Object.fromEntries(fields.map((field) => {
    const set = eligible.filter((row) => row.current[field] !== null);
    const audited = set.filter((row) => row.origins[field] !== null), explicit = eligible.filter((row) => row.explicit[field] !== null);
    const times = audited.map((row) => row.origins[field]!.at), latest = times.length ? Math.max(...times) : null;
    return [field, { currentNonNull: set.length, unsetFallsBack: eligible.length - set.length,
      auditedCurrentValue: audited.length, untrackedOrInheritedWithoutOrigin: set.length - audited.length,
      historicallyExplicitReviewCurrentValue: explicit.length,
      currentEffectiveNonNull: eligible.filter((row) => row.effective[field] !== null).length,
      historicallyExplicitReviewFallbackValue: explicit.filter((row) => row.current[field] === null).length,
      auditSourceCounts: countBy(audited, (row) => ["dashboard", "advisor", "cli"].includes(row.origins[field]!.source) ? row.origins[field]!.source : "unknown"),
      auditedDescriptionGroupProxies: new Set(audited.map((row) => row.group)).size,
      auditAnnotationRange: range(times), explicitReviewAnnotationRange: range(explicit.map((row) => row.explicit[field]!.at)),
      untrackedValueUpdatedAtRange: range(set.filter((row) => row.origins[field] === null && row.updated !== null).map((row) => row.updated!)),
      annotationBeforeOccurrence: audited.filter((row) => row.occurred !== null && row.origins[field]!.at < row.occurred).length,
      postedOverrideOccurrencesAfterLatestAuditAnnotation: latest === null ? null : eligible.filter((row) => row.occurred !== null && row.occurred > latest).length,
    }];
  }));
  return { version: 1, checkedAt: new Date().toISOString(),
    currentOverrides: overrides.length, postedNonForecastOverrides: eligible.length,
    overrideUpdatedAtRange: range(allUpdated), postedOverrideOccurrenceRange: range(occurrences), fieldScope: "posted_nonforecast_current_overrides", fields: fieldReport,
    history: { batches: batches.length, byStatus: countBy(batches, (batch) => ["draft", "applied", "undone", "discarded"].includes(batch.status) ? batch.status : "unknown"),
      bySource: countBy(batches, (batch) => ["dashboard", "advisor", "cli"].includes(batch.source) ? batch.source : "unknown"),
      currentOverrideHistoryItems: history.length, historicalFieldMutationsOnCurrentOverrides: earlierFieldMutations,
      historicalUndoneFieldMutations, inheritedCurrentFieldValuesInLatestEvent: inheritedByLatestEvent,
      activeHistoricalFieldChanges: activeChanges, undoneHistoricalFieldChanges: undoneChanges, supersededAuditedFieldChanges: supersededChanges,
      invalidHistoryRows, brokenChainTransactions: brokenChains, ambiguousEventOrderTransactions: ambiguousOrder,
      overridesWithoutAppliedHistory: noAppliedHistory, latestStateMismatchTransactions: currentStateMismatch,
      latestTimestampMismatchTransactions: timestampMismatch },
    explicitReviewTable: reviewTable ? "present" : "absent", explicitReviewStatusCounts: countBy(reviews, (review) => ["applied", "undone"].includes(review.status) ? review.status : "unknown"),
    currentSourceEvidenceValidation: "not_verified_by_this_metadata_only_report",
    interpretation: ["Audited current values trace changed fields through applied/undone snapshots and match the current override and mutation time.",
      "Legacy audit source and applied status do not prove human approval; historicallyExplicitReviewCurrentValue requires an active approve/correct review selecting that classification/category head and matching its current effective value.",
      "Batchless confirmations can review effective fallback labels without changing overrides. Explicit counts include those fallback confirmations; currentNonNull and auditedCurrentValue describe raw override fields.",
      "Even a historical explicit review is not a source-fresh training label until its original transaction evidence is revalidated. This metadata-only report does not inspect raw source payloads or compare review fingerprints.",
      "Inherited unchanged fields do not acquire a new annotation date. Gaps, missing metadata, ambiguous order and untracked edits are conservative exclusions.",
      "Description groups are proxies, not canonical independent merchants. Transaction dates are not annotation availability dates.",
      "This report returns aggregates only; it creates no dataset, model, migrations, database writes or external requests."] };
}

export function getClassificationReadiness(databasePath?: string) {
  let db: SqliteDatabase | undefined;
  try {
    db = openReadOnlyDatabase(databasePath);
    return db.transaction(() => collectClassificationReadiness(db!))();
  } catch {
    throw new SaldoError("UNEXPECTED_ERROR", "Could not complete the read-only aggregate provenance report. No raw values or database path were logged.");
  } finally { db?.close(); }
}
