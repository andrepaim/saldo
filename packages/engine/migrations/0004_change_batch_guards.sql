-- Guard the change batches the engine linked before core had batch guards:
-- applied classification reviews, review promotions and review
-- materializations with a batch. The owners and messages are the ones
-- src/batch-guards.ts writes; keep them in step. Links whose batch no longer
-- exists are skipped (the guard references change_batches), and empty
-- journals add nothing.
--
-- Rows go in materialization, promotion, review order with one timestamp per
-- statement, so on a batch with more than one guard a refused undo reports
-- them in the order the pre-guard checks did.

INSERT OR IGNORE INTO change_batch_guards (batch_id, owner, message, created_at)
SELECT run.batch_id, 'review-materialization:' || run.id,
    'Undo this batch through review-promotion materialization-undo so its parent promotion guard is restored safely.',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM manual_review_materialization_runs run JOIN change_batches batch ON batch.id = run.batch_id
WHERE run.status = 'applied'
ORDER BY run.created_at, run.id;

INSERT OR IGNORE INTO change_batch_guards (batch_id, owner, message, created_at)
SELECT run.batch_id, 'review-promotion:' || run.id,
    'Undo this batch through review-promotion undo so promoted provenance and project attribution are reversed together.',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM manual_review_promotion_runs run JOIN change_batches batch ON batch.id = run.batch_id
WHERE run.status = 'applied'
ORDER BY run.created_at, run.id;

INSERT OR IGNORE INTO change_batch_guards (batch_id, owner, message, created_at)
SELECT review.batch_id, 'classification-review:' || review.id,
    'Undo this correction through Review so its project attribution and learned pattern are reversed together.',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM classification_reviews review JOIN change_batches batch ON batch.id = review.batch_id
WHERE review.status = 'applied'
ORDER BY review.created_at, review.id;
