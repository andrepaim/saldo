// The engine's guards on core change batches (core's change_batch_guards).
// A classification review applies a batch as one part of a larger change; core
// must not undo that batch alone. The review writes a guard in the transaction
// that links the batch, and its own undo path presents the owner and releases
// the guard.
//
// Review promotion and materialization, removed in T3.E1, guarded their batches
// the same way. Their guards stay in the ledger as history and still block a
// plain undo of those batches; nothing in the runtime releases them any more.
//
// Engine migration 0004 backfills guards for links made before guards existed.
// It writes the same owners and messages as these constants; keep them in step.
import { addChangeBatchGuard } from "@saldo/core/changes";
import type { SqliteDatabase } from "@saldo/core/database";

export const REVIEW_GUARD_MESSAGE = "Undo this correction through Review so its project attribution and learned pattern are reversed together.";
export const PROMOTION_GUARD_MESSAGE = "Undo this batch through review-promotion undo so promoted provenance and project attribution are reversed together.";
export const MATERIALIZATION_GUARD_MESSAGE = "Undo this batch through review-promotion materialization-undo so its parent promotion guard is restored safely.";

export const reviewGuardOwner = (reviewId: string) => `classification-review:${reviewId}`;
export const promotionGuardOwner = (runId: string) => `review-promotion:${runId}`;
export const materializationGuardOwner = (runId: string) => `review-materialization:${runId}`;

export function guardReviewBatch(db: SqliteDatabase, batchId: string, reviewId: string) {
  addChangeBatchGuard(db, batchId, reviewGuardOwner(reviewId), REVIEW_GUARD_MESSAGE);
}
