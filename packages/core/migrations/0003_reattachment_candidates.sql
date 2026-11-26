-- Re-attachment candidates (T3.C12). Sync records one when it removes a
-- transaction whose user decisions it archived in detached_overlays and, in
-- the same run, adds one on the same account with the same amount, direction
-- and description a few days apart: usually a bank re-issuing a pending
-- transaction under a new ID. Nothing is re-attached automatically; the owner
-- drafts an audited change batch from a candidate and applies it.
-- removed_json keeps the removed transaction's date, description, amount,
-- type and status, since its row is gone. batch_id is the latest batch drafted
-- from the candidate.
CREATE TABLE IF NOT EXISTS reattachment_candidates (
    id INTEGER PRIMARY KEY,
    removed_transaction_id TEXT NOT NULL,
    new_transaction_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    removed_json TEXT NOT NULL,
    detected_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'applied')),
    batch_id TEXT REFERENCES change_batches(id) ON DELETE SET NULL,
    updated_at TEXT,
    UNIQUE (removed_transaction_id, new_transaction_id)
);

CREATE INDEX IF NOT EXISTS idx_reattachment_candidates_status ON reattachment_candidates(status);
