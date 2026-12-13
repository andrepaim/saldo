import { transactionCurrencySql } from "@saldo/core/currency";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SqliteDatabase } from "@saldo/core/database";
import { applySingleChange, CLASSIFICATIONS, undoChangeBatch } from "@saldo/core/changes";
import { fingerprint } from "@saldo/core/decisions";
import { engineMigrations } from "./database.js";
import { transactionFingerprint } from "./fingerprint.js";
import { guardReviewBatch, reviewGuardOwner } from "./batch-guards.js";
import { SaldoError, validationError } from "@saldo/core/errors";
import { findCategory } from "@saldo/core/categories";
import { assignPlanProject, getTransactionProjectContext, getClassificationPlanningScope } from "./plan.js";
import { parseRange } from "@saldo/core/dates";
import { createRedactor } from "@saldo/core/redaction";
import { jsonCountSql, jsonTextSql } from "@saldo/core/provider-json";
import { describeTransactionTime } from "./transaction-time.js";
import { lookupReferenceHolidays } from "./holiday-calendar.js";
import { getClassificationCategoryChoices } from "./classification-category-choices.js";
import { localProvider, knowledgeScope, matchesScope, type ClassificationFeatures, type ClassificationProvider,
  type ClassificationDecision, type KnowledgeExample, type ReviewedDecision } from "./classification-provider.js";

const now = () => new Date().toISOString();
const conflict = (message: string) => new SaldoError("CONFLICT", message);
const parse = <T>(value: unknown): T => JSON.parse(String(value));
const confirmedFieldSchema = z.enum(["classification", "category"]);
const reviewInputSchema = z.object({
  requestKey: z.string().trim().min(1).max(120), action: z.enum(["approve", "correct", "skip"]),
  futurePattern: z.boolean().default(false),
  confirmedFields: z.array(confirmedFieldSchema).min(1).max(2)
    .refine((fields) => new Set(fields).size === fields.length, "Choose each confirmed field only once.").optional(),
  decision: z.object({ classification: z.enum(CLASSIFICATIONS), category: z.string().trim().min(1).max(80),
    excludeFromSpending: z.boolean(), projectId: z.string().min(1).nullable(), note: z.string().max(500).nullable().optional() }).strict().optional(),
}).strict();
export type ReviewInput = z.input<typeof reviewInputSchema>;
type ConfirmedField = "classification" | "category";
const allConfirmedFields: ConfirmedField[] = ["classification", "category"];
const fieldScoreSchema = z.object({ label: z.string().max(80).nullable(), rawScore: z.number().finite().min(0).max(1).nullable(),
  calibratedLowerBound: z.number().finite().min(0).max(1).nullable(), threshold: z.number().finite().min(0).max(1).nullable(),
  state: z.enum(["uncalibrated", "calibrated"]) }).strict();
const evidenceSchema = z.object({ id: z.string().min(1).max(160), source: z.enum(["validated_local", "public_merchant"]),
  providerVersion: z.string().min(1).max(200), retrievedAt: z.string().max(40), summary: z.string().max(1000),
  terms: z.array(z.string().max(80)).max(64), url: z.string().max(500).optional() }).strict();
const providerDecisionSchema = z.object({
  classification: z.enum(CLASSIFICATIONS).nullable(), category: z.string().min(1).max(80).nullable(),
  excludeFromSpending: z.boolean().nullable(), projectId: z.string().min(1).nullable(),
  reason: z.string().min(1).max(1000), evidence: z.array(z.string().max(500)).max(30), warnings: z.array(z.string().max(500)).max(30),
  confidence: z.object({ kind: z.enum(["heuristic", "validated_pattern", "abstain", "model_uncalibrated", "model_calibrated"]), score: z.number().finite().min(0).max(1).nullable() }).strict(),
  knowledgeIds: z.array(z.string()).max(100), requiresCorrection: z.boolean(),
  model: z.object({ modelVersion: z.string().min(1).max(200), algorithm: z.string().max(100), dataKind: z.enum(["synthetic", "reviewed"]),
    classification: fieldScoreSchema, category: fieldScoreSchema }).strict().optional(),
  routing: z.object({ stage: z.enum(["validated_knowledge", "local_model", "enriched_model", "review"]),
    passes: z.number().int().min(0).max(2), contextCalls: z.number().int().min(0).max(4), externalCalls: z.number().int().min(0).max(1),
    elapsedMs: z.number().finite().min(0).max(15000), budgetExhausted: z.boolean(), evidence: z.array(evidenceSchema).max(8),
    reason: z.string().max(1000) }).strict().optional(),
  jev: z.object({ model: z.literal("jev-1.13.0"), status: z.enum(["suggested", "unavailable"]),
    alternatives: z.array(z.object({ category: z.string().min(1).max(80), probability: z.number().finite().min(0).max(1) }).strict()).max(3),
    needsReview: z.boolean(), nativeConfidence: z.number().finite().min(0).max(1).nullable(), economicTypeDisagrees: z.boolean(), examplesUsed: z.number().int().min(0).max(6),
    reviewEvidence: z.array(z.object({ reviewId: z.string().min(1).max(200), transactionId: z.string().min(1).max(200),
      afterFingerprint: z.string().regex(/^[a-f0-9]{64}$/), reviewFingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(6),
  }).strict().optional(),
}).strict();

function evidenceCurrent(provider: ClassificationProvider, decision: ClassificationDecision) {
  try { return provider.isDecisionCurrent?.(decision) ?? true; } catch { return false; }
}

// Feature text keeps its case and masks formatted tax IDs, long digit runs,
// links and e-mails. Input fingerprints hash its output, so it stays exact.
const featureText = createRedactor({ identifiers: "features", text: "raw", maxLength: 500 });
const safeText = (value: unknown) => featureText.text(String(value ?? ""));

export function classificationFeatures(db: SqliteDatabase, id: string): ClassificationFeatures {
  const row = db.prepare(`SELECT id, effective_description AS description, ABS(amount) AS amount,
    ${transactionCurrencySql("classified_transactions")} AS currency, transaction_date AS date, account_id AS accountId,
    account_type AS accountType, transaction_type AS transactionType, operation_type AS rail,
    effective_category AS category, classification, excluded_from_spending AS excludeFromSpending,
    has_override AS hasOverride, status, is_forecast AS isForecast,
    ${jsonTextSql("raw_json", "$.creditCardMetadata.purchaseDate")} AS purchaseDate,
    ${jsonCountSql("raw_json", "$.creditCardMetadata.totalInstallments")} AS totalInstallments,
    ${jsonCountSql("raw_json", "$.creditCardMetadata.installmentNumber")} AS installmentNumber
    FROM classified_transactions WHERE id=?`).get(id) as Record<string, unknown> | undefined;
  if (!row) throw new SaldoError("NOT_FOUND", "Transaction is no longer available.");
  const context = getTransactionProjectContext(db, id);
  return { ...row, description: safeText(row.description), amount: Number(row.amount),
    excludeFromSpending: Boolean(row.excludeFromSpending), hasOverride: Boolean(row.hasOverride), isForecast: Boolean(row.isForecast),
    planningMonth: context.month, projectId: context.projectId } as ClassificationFeatures;
}

function knowledge(db: SqliteDatabase): KnowledgeExample[] {
  return (db.prepare("SELECT id,scope_json,decision_json FROM classification_knowledge WHERE active=1 ORDER BY id").all() as Array<Record<string, unknown>>)
    .map((row) => ({ id: String(row.id), scope: parse<KnowledgeExample["scope"]>(row.scope_json), decision: parse<ReviewedDecision>(row.decision_json) }));
}

function contextKnowledge(db: SqliteDatabase, features: ClassificationFeatures): KnowledgeExample[] {
  const target = knowledgeScope(features);
  return knowledge(db).filter(({ scope }) => scope.descriptionKey === target.descriptionKey && scope.accountId === target.accountId
    && scope.accountType === target.accountType && scope.direction === target.direction && scope.rail === target.rail && scope.currency === target.currency)
    .slice(0, 20).map((example) => ({ ...example, decision: { ...example.decision,
      note: example.decision.note ? safeText(example.decision.note) : null } }));
}

function inputFingerprint(db: SqliteDatabase, id: string): string | null {
  const transaction = transactionFingerprint(db, id);
  if (!transaction) return null;
  const features = classificationFeatures(db, id);
  return fingerprint({ featureVersion: 2, transaction, knowledge: knowledge(db).filter((item) => matchesScope(item.scope, features)), contextKnowledge: contextKnowledge(db, features) });
}

export type ClassificationQueueInput = { from: string; to: string; month?: string; page?: number; pageSize?: number };
type ScopeTransaction = { id: string; hasOverride: number; isForecast: number; status: string | null; date: string; category: string };
function classificationQueueScope(db: SqliteDatabase, input: ClassificationQueueInput) {
  const dates = parseRange(input);
  if (!dates.from || !dates.to) throw validationError("A bounded date range is required.");
  if (input.month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month)) throw validationError("Choose a valid planning month.");
  const planning = input.month ? getClassificationPlanningScope(db, input.month) : null;
  const rows = db.prepare(`SELECT id,has_override AS hasOverride,is_forecast AS isForecast,status,transaction_date AS date,effective_category AS category
    FROM classified_transactions WHERE ${planning ? "id IN (SELECT value FROM json_each(?))" : "date(transaction_date) BETWEEN date(?) AND date(?)"}
    ORDER BY transaction_date DESC,id`).all(...(planning ? [JSON.stringify(planning.transactionIds)] : [dates.from, dates.to])) as ScopeTransaction[];
  const eligible = rows.filter((row) => !row.isForecast && !row.hasOverride);
  const unplanned = new Set(planning?.unplannedIds ?? []), conflicts = new Set(planning?.conflictIds ?? []);
  // Explicit reviews stay authoritative after corrections change their own input
  // fingerprint. A new generation request must not reopen those decisions.
  const ids = new Set(rows.map((row) => row.id));
  const reviews = db.prepare(`SELECT p.transaction_id AS transactionId,r.after_fingerprint AS fingerprint FROM classification_reviews r
    JOIN classification_proposals p ON p.id=r.proposal_id WHERE r.status='applied'`).all() as Array<{ transactionId: string; fingerprint: string }>;
  const reviewed = new Set<string>();
  for (const review of reviews) if (ids.has(review.transactionId) && !reviewed.has(review.transactionId)
    && transactionFingerprint(db, review.transactionId, false) === review.fingerprint) reviewed.add(review.transactionId);
  return { dates, rows, eligible, planning, unplanned, conflicts, reviewed };
}

export function enqueueClassification(db: SqliteDatabase, input: ClassificationQueueInput & { limit?: number }, provider: ClassificationProvider = localProvider) {
  const dates = parseRange(input);
  if (!dates.from || !dates.to) throw validationError("A bounded date range is required.");
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw validationError("Limit must be between 1 and 500.");
  const scope = classificationQueueScope(db, input);
  const eligibleIds = scope.eligible.map((row) => row.id);
  const ids = [...scope.eligible].sort((left, right) => Number(scope.conflicts.has(right.id) || scope.unplanned.has(right.id)) - Number(scope.conflicts.has(left.id) || scope.unplanned.has(left.id))
    || right.date.localeCompare(left.date) || left.id.localeCompare(right.id));
  let queued = 0;
  db.transaction(() => {
    // A later manual correction or source deletion can leave a stale card that
    // cannot be regenerated. An explicit refresh retires it without losing audit.
    db.prepare(`UPDATE classification_proposals SET status='superseded' WHERE status='pending'
      AND ${scope.planning ? "transaction_id IN (SELECT value FROM json_each(?))" : "date(json_extract(features_json,'$.date')) BETWEEN date(?) AND date(?)"}
      AND transaction_id NOT IN (SELECT value FROM json_each(?))`)
      .run(...(scope.planning ? [JSON.stringify(scope.planning.transactionIds)] : [dates.from, dates.to]), JSON.stringify(eligibleIds));
    // Materialize IDs before writes: better-sqlite3 prohibits writing while a
    // statement iterator on this connection is still active.
    for (const { id } of ids) {
      if (queued >= limit) break;
      if (scope.reviewed.has(id)) continue;
      const key = inputFingerprint(db, id)!;
      const version = `${provider.id}:${provider.version}`;
      db.prepare("UPDATE classification_proposals SET status='superseded' WHERE transaction_id=? AND status='pending' AND (input_fingerprint<>? OR provider_version<>?)").run(id, key, version);
      const existing = db.prepare("SELECT id,status,attempts FROM classification_jobs WHERE transaction_id=? AND input_fingerprint=? AND provider_version=?").get(id, key, version) as { id: string; status: string; attempts: number } | undefined;
      if (existing) {
        const pending = db.prepare("SELECT id,status,decision_json FROM classification_proposals WHERE job_id=?").get(existing.id) as { id: string; status: string; decision_json: string } | undefined;
        const candidate = pending ? parse<ClassificationDecision>(pending.decision_json) : null;
        const staleEvidence = candidate !== null && !evidenceCurrent(provider, candidate);
        const retryUnavailable = candidate?.jev?.status === "unavailable" && existing.attempts < 3;
        if (existing.status === "completed" && pending && ["pending", "superseded"].includes(pending.status) && (staleEvidence || retryUnavailable)
          && !db.prepare("SELECT 1 FROM classification_reviews WHERE proposal_id=? LIMIT 1").get(pending.id)) {
          db.prepare("UPDATE classification_proposals SET status='superseded' WHERE id=?").run(pending.id);
          db.prepare("UPDATE classification_jobs SET status='queued',error=NULL,attempts=? WHERE id=?").run(staleEvidence ? 0 : existing.attempts, existing.id);
          queued++; continue;
        }
        if ((existing.status === "failed" || existing.status === "obsolete") && existing.attempts < 3) {
          db.prepare("UPDATE classification_jobs SET status='queued',error=NULL WHERE id=?").run(existing.id); queued++;
        }
        if (existing.status === 'completed') db.prepare("UPDATE classification_proposals SET status='pending' WHERE job_id=? AND status='superseded'").run(existing.id);
        continue;
      }
      db.prepare(`INSERT INTO classification_jobs (id,transaction_id,input_fingerprint,provider_version,status,created_at)
        VALUES (?,?,?,?,'queued',?)`).run(randomUUID(), id, key, version, now());
      queued++;
    }
  })();
  return { queued };
}

// One job per tick; external work is never performed in a SQLite transaction.
// Hosted category suggestions are explicitly configured and remain review-only.
export async function processNextClassification(db: SqliteDatabase, provider: ClassificationProvider = localProvider): Promise<boolean> {
  const version = `${provider.id}:${provider.version}`;
  const job = db.transaction(() => {
    // A crashed worker's lease may be retried, with bounded attempts.
    db.prepare(`UPDATE classification_jobs SET status=CASE WHEN attempts<3 THEN 'queued' ELSE 'failed' END,
      error='Worker lease expired' WHERE status='running' AND julianday(started_at)<julianday('now','-1 minute')`).run();
    const found = db.prepare("SELECT * FROM classification_jobs WHERE status='queued' AND provider_version=? ORDER BY created_at,id LIMIT 1").get(version) as { id: string; transaction_id: string; input_fingerprint: string; started_at: string | null } | undefined;
    if (!found) return null;
    const lease = now();
    db.prepare("UPDATE classification_jobs SET status='running',attempts=attempts+1,started_at=? WHERE id=?").run(lease, found.id);
    return { ...found, started_at: lease };
  })();
  if (!job) return false;
  const id = String(job.transaction_id);
  const finish = (status: string, error: string | null = null) => db.prepare("UPDATE classification_jobs SET status=?,error=?,completed_at=? WHERE id=? AND status='running' AND started_at=?").run(status, error, now(), job.id, job.started_at);
  if (inputFingerprint(db, id) !== job.input_fingerprint) { finish("obsolete"); return true; }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const features = classificationFeatures(db, id);
    if (features.isForecast || features.hasOverride) { finish("obsolete"); return true; }
    const examples = knowledge(db).filter((item) => matchesScope(item.scope, features));
    const categories = (db.prepare("SELECT name FROM categories ORDER BY name COLLATE NOCASE").all() as Array<{ name: string }>).map((row) => row.name);
    const result: ClassificationDecision = await Promise.race([provider.classify({ features, categories, knowledge: examples, contextKnowledge: contextKnowledge(db, features) }, controller.signal),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("Provider timeout")); }, 15_000); })]);
    const decision = providerDecisionSchema.parse(result);
    if (!evidenceCurrent(provider, decision)) { finish("obsolete"); return true; }
    if (decision.category && !categories.includes(decision.category)) throw validationError("Provider returned an unknown category.");
    if (decision.jev && (decision.jev.alternatives.some((item) => !categories.includes(item.category))
      || decision.jev.examplesUsed !== decision.jev.reviewEvidence.length || !decision.requiresCorrection)) throw validationError("Invalid hosted category suggestion.");
    const context = getTransactionProjectContext(db, id);
    if (decision.projectId && !context.projects.some((project) => project.id === decision.projectId)) {
      if (!examples.some((example) => example.decision.projectId === decision.projectId)) throw validationError("Provider returned a project outside the transaction scope.");
      decision.projectId = null; decision.requiresCorrection = true;
      decision.warnings.push("The approved pattern's project is unavailable in this planning month. Choose household or a current project.");
    }
    if (decision.knowledgeIds.some((key) => !examples.some((item) => item.id === key))) throw validationError("Provider returned evidence outside the supplied scope.");
    if (!decision.requiresCorrection && (decision.classification === null || decision.category === null || decision.excludeFromSpending === null)) throw validationError("Provider returned an incomplete approval decision.");
    if (context.ambiguous) {
      decision.requiresCorrection = true;
      decision.warnings.push("Multiple projects match. Project attribution is not confirmed by field confirmation; correct it separately if needed.");
    }
    db.transaction(() => {
      if (inputFingerprint(db, id) !== job.input_fingerprint || !evidenceCurrent(provider, decision)) { finish("obsolete"); return; }
      const currentJob = db.prepare("SELECT status,started_at FROM classification_jobs WHERE id=?").get(job.id) as Record<string, unknown>;
      // A second worker may have recovered a timed-out lease; never publish its result twice.
      if (currentJob.status !== 'running' || currentJob.started_at !== job.started_at) return;
      db.prepare(`INSERT OR IGNORE INTO classification_proposals
        (id,job_id,transaction_id,version,input_fingerprint,provider_version,features_json,decision_json,status,created_at)
        VALUES (?,?,?,1,?,?,?,?,'pending',?)
        ON CONFLICT(job_id) DO UPDATE SET version=classification_proposals.version+1,features_json=excluded.features_json,
          decision_json=excluded.decision_json,status='pending',created_at=excluded.created_at
        WHERE classification_proposals.status='superseded' AND NOT EXISTS(SELECT 1 FROM classification_reviews WHERE proposal_id=classification_proposals.id)`)
        .run(randomUUID(), job.id, id, job.input_fingerprint, version, JSON.stringify(features), JSON.stringify(decision), now());
      finish("completed");
    })();
  } catch {
    // Provider diagnostics can contain prompts or secrets. Persist a safe code,
    // never arbitrary exception bodies or request/response payloads.
    finish("failed", "Provider failed or returned an invalid decision; retry explicitly (maximum three attempts).");
  } finally { if (timer) clearTimeout(timer); controller.abort(); }
  return true;
}

export function createClassificationWorker(db: SqliteDatabase, provider: ClassificationProvider = localProvider) {
  let stopped = false, running = false, wakeRequested = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    let worked = false;
    try { worked = await processNextClassification(db, provider); } catch { /* queue remains durable; next explicit request can retry */ }
    finally { running = false; if (!stopped) { timer = setTimeout(() => { void tick(); }, wakeRequested ? 0 : worked ? 10 : 1000); wakeRequested = false; } }
  };
  return {
    start() {
      if (timer || running || stopped) return;
      db.prepare("UPDATE classification_jobs SET status='obsolete',error=NULL,completed_at=? WHERE status IN ('queued','running') AND provider_version<>?").run(now(), `${provider.id}:${provider.version}`);
      void tick();
    },
    wake() {
      if (stopped) return;
      if (running) { wakeRequested = true; return; }
      if (timer) clearTimeout(timer);
      timer = undefined; void tick();
    },
    async close() { stopped = true; if (timer) clearTimeout(timer); while (running) await new Promise((resolve) => setTimeout(resolve, 10)); },
  };
}

type StoredProposal = { id: string; transaction_id: string; version: number; input_fingerprint: string; provider_version: string;
  features_json: string; decision_json: string; status: string; created_at: string };
function requireProposal(db: SqliteDatabase, id: string) {
  const proposal = db.prepare("SELECT * FROM classification_proposals WHERE id=?").get(id) as StoredProposal | undefined;
  if (!proposal) throw new SaldoError("NOT_FOUND", "Classification proposal not found.");
  return proposal;
}

function reviewResult(db: SqliteDatabase, id: string) {
  const row = db.prepare(`SELECT r.*,p.features_json FROM classification_reviews r JOIN classification_proposals p ON p.id=r.proposal_id WHERE r.id=?`).get(id) as Record<string, unknown> | undefined;
  if (!row) throw new SaldoError("NOT_FOUND", "Classification review not found.");
  const features = parse<ClassificationFeatures>(row.features_json);
  const request = parse<{ confirmedFields?: ConfirmedField[] }>(row.request_json);
  return { id: String(row.id), proposalId: String(row.proposal_id), action: String(row.action), status: String(row.status),
    createdAt: String(row.created_at), undoneAt: row.undone_at, decision: row.decision_json ? parse<ReviewedDecision>(row.decision_json) : null,
    description: features.description, batchId: row.batch_id,
    confirmedFields: row.action === 'skip' ? [] : request.confirmedFields ?? [...allConfirmedFields] };
}

export function getClassificationReview(db: SqliteDatabase, input: ClassificationQueueInput, provider: ClassificationProvider = localProvider) {
  const range = parseRange(input);
  if (!range.from || !range.to) throw validationError("A bounded date range is required.");
  const requestedPage = input.page ?? 1, pageSize = input.pageSize ?? 200;
  if (!Number.isInteger(requestedPage) || requestedPage < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) throw validationError("Choose a positive page and a page size between 1 and 200.");
  const scope = classificationQueueScope(db, input);
  const proposalCondition = scope.planning ? "transaction_id IN (SELECT value FROM json_each(?))" : "date(json_extract(features_json,'$.date')) BETWEEN date(?) AND date(?)";
  const scopeParameters = scope.planning ? [JSON.stringify(scope.planning.transactionIds)] : [range.from, range.to];
  const rows = db.prepare(`SELECT * FROM classification_proposals WHERE status='pending'
    AND ${proposalCondition} ORDER BY json_extract(features_json,'$.date') DESC,created_at,id`).all(...scopeParameters) as StoredProposal[];
  const fingerprints = new Map<string, string | null>();
  const currentFingerprint = (id: string) => { if (!fingerprints.has(id)) fingerprints.set(id, inputFingerprint(db, id)); return fingerprints.get(id)!; };
  // A proposal is useful only while its evidence fingerprint and provider still
  // match. Keep stale rows as audit records, but do not present disabled cards
  // in the actionable queue or include them in its pagination totals.
  const currentRows = rows.map((row) => {
    const features = parse<ClassificationFeatures>(row.features_json);
    const fingerprint = currentFingerprint(row.transaction_id);
    const stale = fingerprint !== row.input_fingerprint || row.provider_version !== `${provider.id}:${provider.version}` || features.hasOverride
      || !evidenceCurrent(provider, parse<ClassificationDecision>(row.decision_json));
    return { row, features, fingerprint, stale };
  }).filter((item) => !item.stale);
  const total = currentRows.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize)), page = Math.min(requestedPage, totalPages);
  const proposals = currentRows.slice((page - 1) * pageSize, page * pageSize).map(({ row, features, fingerprint }) => {
    const available = fingerprint !== null;
    // Derive display context from this proposal's evidence snapshot. This must
    // not rewrite dates, invalidate reviews, or change classification features.
    const time = describeTransactionTime({ postingDate: features.date, purchaseDate: features.purchaseDate });
    return { id: row.id, transactionId: row.transaction_id, version: row.version, inputFingerprint: row.input_fingerprint,
      providerVersion: row.provider_version, features, temporal: { ...time, holiday: lookupReferenceHolidays(time.primaryDate) },
      decision: parse<ClassificationDecision>(row.decision_json), status: row.status, createdAt: row.created_at,
      stale: false,
      projects: available ? getTransactionProjectContext(db, row.transaction_id).projects : [],
      planning: { unplanned: scope.unplanned.has(row.transaction_id), conflict: scope.conflicts.has(row.transaction_id) } };
  });
  const reviewRows = db.prepare(`SELECT r.id FROM classification_reviews r JOIN classification_proposals p ON p.id=r.proposal_id
    WHERE ${scope.planning ? "p.transaction_id IN (SELECT value FROM json_each(?))" : "date(json_extract(p.features_json,'$.date')) BETWEEN date(?) AND date(?)"} ORDER BY r.created_at DESC,r.id DESC LIMIT 30`).all(...scopeParameters) as Array<{ id: string }>;
  const jobs = db.prepare(`SELECT j.id,j.status,j.error FROM classification_jobs j JOIN transactions t ON t.id=j.transaction_id
    WHERE ${scope.planning ? "j.transaction_id IN (SELECT value FROM json_each(?))" : "date(t.transaction_date) BETWEEN date(?) AND date(?)"} ORDER BY j.created_at DESC LIMIT 500`).all(...scopeParameters);
  const scopeIds = new Set(scope.rows.map((row) => row.id));
  const allJobs = (db.prepare(`SELECT j.transaction_id AS transactionId,j.input_fingerprint AS fingerprint,j.provider_version AS providerVersion,j.status,j.attempts,
    p.status AS proposalStatus FROM classification_jobs j LEFT JOIN classification_proposals p ON p.job_id=j.id`).all() as Array<{
      transactionId: string; fingerprint: string; providerVersion: string; status: string; attempts: number; proposalStatus: string | null;
    }>).filter((job) => scopeIds.has(job.transactionId));
  const jobsByTransaction = new Map<string, typeof allJobs>();
  for (const job of allJobs) { const entries = jobsByTransaction.get(job.transactionId) ?? []; entries.push(job); jobsByTransaction.set(job.transactionId, entries); }
  let needsPreparation = 0;
  for (const transaction of scope.eligible) {
    if (scope.reviewed.has(transaction.id)) continue;
    const previous = jobsByTransaction.get(transaction.id);
    if (!previous?.length) { needsPreparation++; continue; }
    const key = currentFingerprint(transaction.id);
    const current = previous.find((job) => job.fingerprint === key && job.providerVersion === `${provider.id}:${provider.version}`);
    if (!current || current.status === 'obsolete' || current.status === 'failed' && current.attempts < 3 || current.status === 'completed'
      && (current.proposalStatus === 'superseded' || !currentRows.some((item) => item.row.transaction_id === transaction.id))) needsPreparation++;
  }
  return { provider: { id: provider.id, version: provider.version, readiness: provider.readiness ?? { mode: "local_evidence", calibrationState: "uncalibrated", externalEnrichment: false } },
    pagination: { page, pageSize, total, totalPages },
    scope: { dateBasis: scope.planning ? 'planning_month' as const : 'posting_date' as const, from: range.from, to: range.to, month: input.month ?? null,
      ...(scope.planning ? { planExists: scope.planning.planExists, modelVersion: scope.planning.modelVersion } : {}),
      totalTransactions: scope.rows.length, eligibleTransactions: scope.eligible.length,
      excludedForecast: scope.rows.filter((row) => row.isForecast).length,
      excludedProtectedOverrides: scope.rows.filter((row) => !row.isForecast && row.hasOverride).length,
      needsPreparation, unplannedCount: scope.unplanned.size, conflictCount: scope.conflicts.size,
      unplannedEligible: scope.eligible.filter((row) => scope.unplanned.has(row.id)).length, conflictEligible: scope.eligible.filter((row) => scope.conflicts.has(row.id)).length,
      pending: total, reviewed: scope.reviewed.size, queued: allJobs.filter((job) => job.status === 'queued').length,
      running: allJobs.filter((job) => job.status === 'running').length, failed: allJobs.filter((job) => job.status === 'failed').length },
    proposals, jobs, categories: db.prepare("SELECT name FROM categories ORDER BY name COLLATE NOCASE").all(),
    categoryChoices: getClassificationCategoryChoices(db),
    history: reviewRows.map((row) => reviewResult(db, row.id)),
    knowledge: db.prepare("SELECT id,version,active,created_at AS createdAt FROM classification_knowledge ORDER BY created_at DESC LIMIT 100").all() };
}

function projectSnapshot(db: SqliteDatabase, id: string) {
  return { assignment: db.prepare("SELECT * FROM plan_project_assignments WHERE transaction_id=?").get(id) ?? null,
    exclusion: db.prepare("SELECT * FROM plan_project_exclusions WHERE transaction_id=?").get(id) ?? null,
    ignored: db.prepare("SELECT * FROM plan_ignored_transactions WHERE transaction_id=?").get(id) ?? null };
}

function restoreProject(db: SqliteDatabase, id: string, snapshot: ReturnType<typeof projectSnapshot>) {
  for (const [table, row] of [["plan_project_assignments", snapshot.assignment], ["plan_project_exclusions", snapshot.exclusion], ["plan_ignored_transactions", snapshot.ignored]] as const) {
    db.prepare(`DELETE FROM ${table} WHERE transaction_id=?`).run(id);
    if (row) {
      const keys = Object.keys(row);
      db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(row));
    }
  }
}

function canonicalDecision(db: SqliteDatabase, decision: ReviewedDecision, features: ClassificationFeatures) {
  const category = findCategory(db, decision.category);
  if (!category) throw validationError("Choose an existing canonical category.");
  if (decision.classification !== 'expense' && !decision.excludeFromSpending) throw validationError("Only expenses may be included in spending.");
  if (features.accountType === 'CREDIT' && features.transactionType === 'CREDIT' && decision.classification === 'expense') throw validationError("Refund credits cannot be counted as positive expenses. Keep this excluded while refund reconciliation is unresolved.");
  if (decision.projectId && (decision.classification !== 'expense' || decision.excludeFromSpending)) throw validationError("Only an included expense may be assigned to a project.");
  const context = getTransactionProjectContext(db, features.id);
  if (decision.projectId && !context.projects.some((project) => project.id === decision.projectId)) throw validationError("Choose a project in the transaction's planning month.");
  return { ...decision, category: category.name, note: decision.note?.trim() || null };
}

export function reviewClassification(db: SqliteDatabase, proposalId: string, raw: ReviewInput, provider: ClassificationProvider = localProvider) {
  const checked = reviewInputSchema.safeParse(raw);
  if (!checked.success) throw validationError("Invalid classification review.");
  const input = checked.data;
  const selectedFields = input.action === 'skip' ? [] : allConfirmedFields.filter((field) => (input.confirmedFields ?? allConfirmedFields).includes(field));
  const requestJson = JSON.stringify({ proposalId, ...input, confirmedFields: selectedFields });
  return db.transaction(() => {
    const previous = db.prepare("SELECT id,request_json FROM classification_reviews WHERE request_key=?").get(input.requestKey) as { id: string; request_json: string } | undefined;
    if (previous) {
      if (previous.request_json !== requestJson) throw conflict("This request key was already used for a different review.");
      return reviewResult(db, previous.id);
    }
    if (input.action !== 'correct' && input.decision) throw validationError("Only a correction accepts replacement fields.");
    if (input.action === 'skip' && input.futurePattern) throw validationError("Skipped transactions cannot teach future patterns.");
    if (input.action === 'skip' && input.confirmedFields) throw validationError("Skipped transactions do not confirm fields.");
    const proposal = requireProposal(db, proposalId);
    if (proposal.status !== 'pending') throw conflict("This proposal has already been reviewed.");
    if (proposal.provider_version !== `${provider.id}:${provider.version}`) throw conflict("The model or routing policy changed. Generate a fresh suggestion.");
    if (inputFingerprint(db, proposal.transaction_id) !== proposal.input_fingerprint) throw conflict("Transaction evidence or validated knowledge changed. Generate a fresh suggestion.");
    const features = classificationFeatures(db, proposal.transaction_id);
    if (features.hasOverride && input.action !== 'skip') throw conflict("An existing manual correction is authoritative. Review it through Activity.");
    if (input.confirmedFields && selectedFields.length !== 2) throw validationError("A full classification review confirms both economic type and category.");
    const suggestion = parse<ClassificationDecision>(proposal.decision_json);
    if (!evidenceCurrent(provider, suggestion)) throw conflict("Reviewed examples changed. Generate a fresh suggestion before saving.");
    let decision: ReviewedDecision | null = null;
    if (input.action === 'approve') {
      if (suggestion.requiresCorrection || !suggestion.classification || !suggestion.category || suggestion.excludeFromSpending === null) throw validationError("This case needs an explicit correction or skip.");
      decision = canonicalDecision(db, { classification: suggestion.classification, category: suggestion.category,
        excludeFromSpending: suggestion.excludeFromSpending, projectId: suggestion.projectId }, features);
    } else if (input.action === 'correct') {
      if (!input.decision) throw validationError("Choose the economic type, category and project for this correction.");
      decision = canonicalDecision(db, input.decision, features);
    }
    const reviewId = randomUUID();
    const beforeProject = projectSnapshot(db, features.id);
    let batchId: string | null = null;
    if (decision) {
      const currentOverride = db.prepare(`SELECT classification,category_name AS category,exclude_from_spending AS excluded,note
        FROM transaction_overrides WHERE transaction_id=?`).get(features.id) as { classification: string | null; category: string | null; excluded: number | null; note: string | null } | undefined;
      const sameOverride = currentOverride && currentOverride.classification === decision.classification && currentOverride.category === decision.category
        && currentOverride.excluded === Number(decision.excludeFromSpending) && currentOverride.note === decision.note;
      if (!sameOverride) batchId = applySingleChange(db, features.id, { classification: decision.classification, category: decision.category,
        excludeFromSpending: decision.excludeFromSpending, note: decision.note }, 'dashboard', 'Review transaction classification').id;
      if (decision.projectId) assignPlanProject(db, features.planningMonth, features.id, decision.projectId);
      else {
        db.prepare("DELETE FROM plan_project_assignments WHERE transaction_id=?").run(features.id);
        db.prepare("INSERT OR REPLACE INTO plan_project_exclusions (transaction_id,created_at) VALUES (?,?)").run(features.id, now());
      }
    }
    const afterProject = projectSnapshot(db, features.id);
    db.prepare(`INSERT INTO classification_reviews
      (id,proposal_id,request_key,request_json,action,decision_json,batch_id,before_project_json,after_project_json,after_fingerprint,status,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'applied',?)`).run(reviewId, proposalId, input.requestKey, requestJson, input.action,
      decision ? JSON.stringify(decision) : null, batchId, JSON.stringify(beforeProject), JSON.stringify(afterProject), transactionFingerprint(db, features.id, false)!, now());
    // The batch is one part of this review; only undoing the review may undo it.
    if (batchId) guardReviewBatch(db, batchId, reviewId);
    if (input.futurePattern && decision) {
      if (/\[(identifier|email|link)\]/.test(features.description) || features.description.length >= 500) throw validationError("A redacted or truncated description cannot establish a reusable pattern. Save this transaction without future-pattern opt-in.");
      if (features.totalInstallments && features.totalInstallments > 1 && !features.purchaseDate) throw validationError("Installment patterns require a reliable purchase date.");
      db.prepare(`INSERT INTO classification_knowledge (id,review_id,version,scope_json,decision_json,active,created_at)
        VALUES (?,?,1,?,?,1,?)`).run(randomUUID(), reviewId, JSON.stringify(knowledgeScope(features)), JSON.stringify(decision), now());
    }
    db.prepare("UPDATE classification_proposals SET status=? WHERE id=?").run(input.action === 'skip' ? 'skipped' : input.action === 'approve' ? 'approved' : 'corrected', proposalId);
    return reviewResult(db, reviewId);
  })();
}

export function undoClassificationReview(db: SqliteDatabase, reviewId: string) {
  return db.transaction(() => {
    const row = db.prepare("SELECT * FROM classification_reviews WHERE id=?").get(reviewId) as Record<string, unknown> | undefined;
    if (!row) throw new SaldoError("NOT_FOUND", "Classification review not found.");
    if (row.status === 'undone') return reviewResult(db, reviewId);
    const proposal = requireProposal(db, String(row.proposal_id));
    if (transactionFingerprint(db, proposal.transaction_id, false) !== row.after_fingerprint) throw conflict("Transaction or project evidence changed after review. Undo would overwrite a later decision.");
    if (row.batch_id) undoChangeBatch(db, String(row.batch_id), { owner: reviewGuardOwner(reviewId), migrations: [engineMigrations] });
    if (row.before_project_json !== row.after_project_json) restoreProject(db, proposal.transaction_id, parse<ReturnType<typeof projectSnapshot>>(row.before_project_json));
    db.prepare("UPDATE classification_knowledge SET active=0 WHERE review_id=?").run(reviewId);
    db.prepare("UPDATE classification_reviews SET status='undone',undone_at=? WHERE id=?").run(now(), reviewId);
    db.prepare("UPDATE classification_proposals SET status=? WHERE id=?").run(inputFingerprint(db, proposal.transaction_id) === proposal.input_fingerprint ? 'pending' : 'undone', proposal.id);
    return reviewResult(db, reviewId);
  })();
}
