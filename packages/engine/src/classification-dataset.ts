import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { openReadOnlyDatabase, type SqliteDatabase } from "@saldo/core/database";
import { transactionFingerprint } from "./fingerprint.js";
import { validationError } from "@saldo/core/errors";
import { merchantGroupKey, pseudonymousAccountId, validateExamples, type ValidatedExample } from "./classification-model.js";
import { getTransaction } from "@saldo/core/analytics";
import { describeTransactionTime } from "./transaction-time.js";
import { fingerprint } from "@saldo/core/decisions";
import { assertOutsideRepository } from "../research/output-guard.js";
import type { ReviewedSourceReceipt } from "./classification-provider.js";

type Row = Record<string, unknown>;
type LabelField = "classification" | "category";
const labelFields: LabelField[] = ["classification", "category"];
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const parse = (value: unknown) => JSON.parse(String(value)) as Row;
const instant = (value: unknown) => {
  const text = String(value ?? "");
  const normalized = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(text) ? `${text.replace(" ", "T")}Z` : text;
  return Number.isFinite(Date.parse(normalized)) ? new Date(normalized).toISOString() : null;
};

function selectedFields(review: Row): LabelField[] | null {
  try {
    const request = parse(review.request_json);
    const selected = request.confirmedFields ?? labelFields;
    if (!Array.isArray(selected) || selected.length < 1 || selected.length > 2 || new Set(selected).size !== selected.length
      || selected.some((field) => !labelFields.includes(field as LabelField))) return null;
    return selected as LabelField[];
  } catch { return null; }
}

export function collectReviewedTrainingExamples(db: SqliteDatabase, options: { includeContext?: boolean;
  maxReviews?: number; onEligible?: (example: ValidatedExample, receipt: ReviewedSourceReceipt) => void } = {}) {
  if (options.maxReviews !== undefined && (!Number.isInteger(options.maxReviews) || options.maxReviews < 1 || options.maxReviews > 1000)) throw validationError("Invalid reviewed context limit.");
  const rows = db.prepare(`SELECT r.rowid AS sequence,r.*,p.transaction_id,p.features_json
    FROM classification_reviews r JOIN classification_proposals p ON p.id=r.proposal_id
    ORDER BY r.created_at ${options.maxReviews ? "DESC" : "ASC"},r.rowid ${options.maxReviews ? "DESC LIMIT ?" : "ASC"}`)
    .all(...(options.maxReviews ? [options.maxReviews] : [])) as Row[];
  if (options.maxReviews) rows.reverse();
  const excluded: Record<string, number> = {};
  const count = (reason: string) => { excluded[reason] = (excluded[reason] ?? 0) + 1; };
  const active = rows.filter((row) => row.status === "applied" && ["approve", "correct"].includes(String(row.action))
    && instant(row.created_at) !== null);
  const latest = new Map<string, string>();
  for (const row of active) for (const field of selectedFields(row) ?? []) latest.set(`${row.transaction_id}:${field}`, String(row.id));

  const examples: ValidatedExample[] = [];
  const context: Record<string, object> = {};
  for (const row of rows) {
    const reviewedAt = instant(row.created_at);
    if (!reviewedAt) { count("invalid_review_time"); continue; }
    if (row.status !== "applied") { count("undone"); continue; }
    if (!["approve", "correct"].includes(String(row.action))) { count("skipped"); continue; }
    const approvedFields = (selectedFields(row) ?? []).filter((field) => latest.get(`${row.transaction_id}:${field}`) === row.id);
    if (!approvedFields.length) { count("superseded_or_invalid_fields"); continue; }
    try {
      const request = parse(row.request_json), decision = parse(row.decision_json), features = parse(row.features_json);
      if (request.action !== row.action || request.proposalId !== row.proposal_id || !decision || !features) { count("invalid_review"); continue; }
      if (transactionFingerprint(db, String(row.transaction_id), false) !== row.after_fingerprint) { count("source_changed_after_review"); continue; }
      const current = db.prepare(`SELECT classification,effective_category AS category FROM classified_transactions WHERE id=?`).get(row.transaction_id) as Row | undefined;
      if (!current || approvedFields.some((field) => current[field] !== decision[field])) { count("current_label_changed"); continue; }
      const occurredAt = instant(features.date);
      if (!occurredAt) { count("invalid_occurrence"); continue; }
      const transactionId = hash(["saldo:transaction", row.transaction_id]);
      const accountId = pseudonymousAccountId(String(features.accountId));
      const projectId = decision.projectId == null ? null : hash(["saldo:project", decision.projectId]);
      if (options.includeContext) {
        const source = getTransaction(db, String(row.transaction_id)) as Row | null;
        if (!source) { count("missing_context"); continue; }
        // Explicit source-only allowlist: current effective labels, overrides,
        // review notes, project decisions and learned enrichment labels are excluded.
        context[transactionId] = {
          importedDescription: source.importedDescription, originalBankCategory: source.importedCategory,
          accountProduct: source.account, accountSubtype: source.accountSubtype, counterparty: source.counterparty,
          enrichmentSource: source.enrichmentSource, enrichedCounterparty: source.enrichedCounterparty,
          enrichedInstitution: source.enrichedInstitution, enrichmentConfidence: source.enrichmentConfidence,
          temporal: describeTransactionTime({ postingDate: String(features.date), purchaseDate: features.purchaseDate == null ? null : String(features.purchaseDate) }),
        };
      }
      examples.push({
        id: transactionId,
        merchantGroup: merchantGroupKey(features as ValidatedExample["features"]),
        occurredAt,
        features: { ...features, id: transactionId, accountId, projectId } as ValidatedExample["features"],
        decision: { ...decision, projectId } as ValidatedExample["decision"],
        provenance: { kind: "human_review", reviewId: hash(["saldo:review", row.id]), reviewedAt, approvedFields },
      });
      options.onEligible?.(examples.at(-1)!, { reviewId: String(row.id), transactionId: String(row.transaction_id), afterFingerprint: String(row.after_fingerprint),
        reviewFingerprint: fingerprint([row.action, row.status, row.request_json, row.decision_json, row.after_fingerprint]) });
    } catch { count("invalid_or_unsupported_review"); }
  }
  const validated = examples.length ? validateExamples(examples) : [];
  const range = (values: string[]) => values.length ? { first: values.slice().sort()[0], last: values.slice().sort().at(-1)! } : null;
  return {
    examples: validated,
    ...(options.includeContext ? { benchmarkContext: {
      transactions: context,
      categoryOptions: (db.prepare("SELECT name FROM categories ORDER BY name COLLATE NOCASE").all() as Array<{ name: string }>).map((row) => row.name),
    } } : {}),
    // Local redaction input only, kept out of the dataset. Never forward it to a provider.
    ...(options.includeContext ? { redactionNames: (db.prepare("SELECT full_name AS name FROM identities WHERE full_name IS NOT NULL UNION SELECT social_name AS name FROM identities WHERE social_name IS NOT NULL").all() as Array<{ name: string }>).map((row) => row.name) } : {}),
    receipt: {
      version: 1, consideredReviews: rows.length, eligibleExamples: validated.length,
      approvedFields: Object.fromEntries(labelFields.map((field) => [field, validated.filter((row) => row.provenance.approvedFields.includes(field)).length])),
      independentMerchantGroups: new Set(validated.map((row) => row.merchantGroup)).size,
      occurredAtRange: range(validated.map((row) => row.occurredAt)), reviewedAtRange: range(validated.map((row) => row.provenance.reviewedAt)),
      excluded, datasetFingerprint: hash(validated.map((row) => hash(row)).sort()),
      privacy: "Identifiers are pseudonymized; descriptions remain private model inputs and are never included in the CLI receipt.",
    },
  };
}

const EXPORT_FILES = ["examples.json", "receipt.json", "redaction-names.json"];
const EXPORT_ERROR = /^(?:Output must be outside the repository|Classifier dataset output|The database has no source-fresh reviewed labels|Invalid reviewed context limit)/;

/** Export the main database's reviewed examples for private training and
 * research. Nothing is promoted or changed: the database opens read-only, the
 * output directory must be new and outside the repository (mode 700, files
 * 600), and errors never carry private values or paths. The owner's names go
 * to a separate redaction-names.json, never into examples.json. */
export function exportReviewedTrainingDataset(options: { databasePath: string; outputDirectory: string; includeContext?: boolean }) {
  let db: SqliteDatabase | undefined, output: string | undefined, created = false;
  try {
    output = assertOutsideRepository(options.outputDirectory);
    if (fs.existsSync(output)) throw validationError("Classifier dataset output must be a new directory.");
    db = openReadOnlyDatabase(options.databasePath);
    const result = db.transaction(() => collectReviewedTrainingExamples(db!, { includeContext: options.includeContext }))();
    if (!result.examples.length) throw validationError("The database has no source-fresh reviewed labels to export.");
    fs.mkdirSync(output, { mode: 0o700 }); created = true;
    fs.chmodSync(output, 0o700);
    const write = (name: string, content: string) => fs.writeFileSync(path.join(output!, name), content, { flag: "wx", mode: 0o600 });
    write("examples.json", `${JSON.stringify({ version: 1, description: "Explicit source-fresh human reviews", examples: result.examples, ...(result.benchmarkContext ? { benchmarkContext: result.benchmarkContext } : {}) })}\n`);
    write("receipt.json", `${JSON.stringify(result.receipt, null, 2)}\n`);
    if (result.redactionNames) write("redaction-names.json", `${JSON.stringify({ version: 1, names: result.redactionNames })}\n`);
    return { ...result.receipt, artifactFilesWritten: true, redactionNamesWritten: Boolean(result.redactionNames) };
  } catch (error) {
    if (created && output) {
      for (const name of EXPORT_FILES) try { fs.unlinkSync(path.join(output, name)); } catch { /* best effort */ }
      try { fs.rmdirSync(output); } catch { /* a private partial directory is safer than broad deletion */ }
    }
    if (error instanceof Error && EXPORT_ERROR.test(error.message)) throw error;
    throw validationError("Could not export the reviewed classifier dataset. No private values or paths were logged.");
  } finally { db?.close(); }
}
