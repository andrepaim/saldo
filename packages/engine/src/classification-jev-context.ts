import type { SqliteDatabase } from "@saldo/core/database";
import { getTransaction } from "@saldo/core/analytics";
import { collectReviewedTrainingExamples } from "./classification-dataset.js";
import { fingerprint } from "@saldo/core/decisions";
import { transactionFingerprint } from "./fingerprint.js";
import { describeTransactionTime } from "./transaction-time.js";
import type { ClassificationInput, ReviewedSourceReceipt } from "./classification-provider.js";
import type { ValidatedExample } from "./classification-model.js";

export type JevSourceContext = {
  ownerNames: string[];
  target: Record<string, unknown>;
  examples: Array<{ example: ValidatedExample; receipt: ReviewedSourceReceipt; source: Record<string, unknown> }>;
};
export interface JevContextSource {
  read(input: ClassificationInput): JevSourceContext;
  isCurrent(receipts: ReviewedSourceReceipt[]): boolean;
}

function source(db: SqliteDatabase, id: string, postingDate: string, purchaseDate: string | null) {
  const row = getTransaction(db, id) as Record<string, unknown> | null;
  if (!row) throw new Error("Transaction context unavailable.");
  // Current overrides, labels, notes, projects and learned enrichment labels
  // cannot enter the outbound source evidence.
  return { importedDescription: row.importedDescription, originalBankCategory: row.importedCategory,
    accountProduct: row.account, accountSubtype: row.accountSubtype, counterparty: row.counterparty,
    enrichmentSource: row.enrichmentSource, enrichedCounterparty: row.enrichedCounterparty,
    enrichedInstitution: row.enrichedInstitution, enrichmentConfidence: row.enrichmentConfidence,
    temporal: describeTransactionTime({ postingDate, purchaseDate }) };
}

export function createJevContextSource(database: () => SqliteDatabase): JevContextSource {
  return {
    read(input) {
      const db = database();
      return db.transaction(() => {
        const receipts = new Map<string, ReviewedSourceReceipt>();
        const result = collectReviewedTrainingExamples(db, { maxReviews: 1000,
          onEligible(example, receipt) { receipts.set(example.id, receipt); } });
        const names = db.prepare("SELECT full_name AS name FROM identities WHERE full_name IS NOT NULL UNION SELECT social_name AS name FROM identities WHERE social_name IS NOT NULL").all() as Array<{ name: string }>;
        return { ownerNames: names.map((row) => row.name), target: source(db, input.features.id, input.features.date, input.features.purchaseDate),
          examples: result.examples.filter((example) => example.provenance.approvedFields.includes("category") && example.provenance.approvedFields.includes("classification"))
            .map((example) => { const receipt = receipts.get(example.id)!; return { example, receipt, source: source(db, receipt.transactionId, example.features.date, example.features.purchaseDate) }; }) };
      })();
    },
    isCurrent(receipts) {
      if (receipts.length > 6) return false;
      const db = database();
      return receipts.every((receipt) => {
        const row = db.prepare("SELECT action,status,request_json,decision_json,after_fingerprint FROM classification_reviews WHERE id=?").get(receipt.reviewId) as Record<string, unknown> | undefined;
        return row?.status === "applied" && fingerprint([row.action, row.status, row.request_json, row.decision_json, row.after_fingerprint]) === receipt.reviewFingerprint
          && transactionFingerprint(db, receipt.transactionId, false) === receipt.afterFingerprint;
      });
    },
  };
}
