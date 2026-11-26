-- Removed transactions whose user decisions sync archived (T3.C12b).
-- detached_overlays keeps the decisions but not the transaction they belonged
-- to, so a re-issue arriving in a later sync than the removal could not be
-- matched. Sync records here the fields the re-issue match needs, at the
-- moment it archives the decisions. A row is matched only while the
-- transaction still has unrestored archives in detached_overlays.
-- Archives made before this migration have no row here and are matched only
-- within the sync that removed them, as before.
CREATE TABLE IF NOT EXISTS removed_transactions (
    transaction_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    transaction_date TEXT,
    description TEXT,
    amount REAL,
    transaction_type TEXT,
    status TEXT,
    removed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_removed_transactions_account ON removed_transactions(account_id);
