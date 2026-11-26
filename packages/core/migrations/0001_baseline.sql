-- Core baseline: the ledger tables as schema version 5 created them. Every
-- statement is idempotent and textually identical to the old schema.sql, so
-- applying this to an existing ledger changes nothing in sqlite_schema.

CREATE TABLE IF NOT EXISTS schema_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

INSERT INTO schema_metadata (key, value)
VALUES ('schema_version', '5')
ON CONFLICT (key) DO UPDATE SET value = excluded.value;

CREATE TABLE IF NOT EXISTS sync_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
    item_ids_json TEXT NOT NULL,
    error TEXT
);

CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    connector_id INTEGER,
    connector_name TEXT,
    client_user_id TEXT,
    status TEXT,
    execution_status TEXT,
    created_at TEXT,
    updated_at TEXT,
    last_updated_at TEXT,
    next_auto_sync_at TEXT,
    raw_json TEXT NOT NULL,
    synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS consents (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    products_json TEXT,
    permissions_json TEXT,
    created_at TEXT,
    expires_at TEXT,
    revoked_at TEXT,
    raw_json TEXT NOT NULL,
    synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS identities (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE,
    full_name TEXT,
    social_name TEXT,
    tax_number TEXT,
    document TEXT,
    document_type TEXT,
    birth_date TEXT,
    company_name TEXT,
    job_title TEXT,
    raw_json TEXT NOT NULL,
    synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    type TEXT,
    subtype TEXT,
    name TEXT,
    marketing_name TEXT,
    number TEXT,
    tax_number TEXT,
    balance REAL,
    currency_code TEXT,
    raw_json TEXT NOT NULL,
    synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bills (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    due_date TEXT,
    close_date TEXT,
    state TEXT,
    total_amount REAL,
    minimum_payment REAL,
    currency_code TEXT,
    raw_json TEXT NOT NULL,
    synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    bill_id TEXT,
    transaction_date TEXT,
    description TEXT,
    description_raw TEXT,
    amount REAL,
    currency_code TEXT,
    category_id TEXT,
    category_name TEXT,
    transaction_type TEXT,
    operation_type TEXT,
    status TEXT,
    payment_data_json TEXT,
    raw_json TEXT NOT NULL,
    synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS investments (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    type TEXT,
    subtype TEXT,
    name TEXT,
    issuer TEXT,
    balance REAL,
    amount REAL,
    amount_original REAL,
    amount_profit REAL,
    currency_code TEXT,
    due_date TEXT,
    raw_json TEXT NOT NULL,
    synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS investment_transactions (
    id TEXT PRIMARY KEY,
    investment_id TEXT NOT NULL REFERENCES investments(id) ON DELETE CASCADE,
    transaction_date TEXT,
    trade_date TEXT,
    transaction_type TEXT,
    quantity REAL,
    unit_value REAL,
    amount REAL,
    raw_json TEXT NOT NULL,
    synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS loans (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    type TEXT,
    product_name TEXT,
    contract_number TEXT,
    balance_due REAL,
    amount REAL,
    currency_code TEXT,
    due_date TEXT,
    raw_json TEXT NOT NULL,
    synced_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_consents_item_id ON consents(item_id);
CREATE INDEX IF NOT EXISTS idx_accounts_item_id ON accounts(item_id);
CREATE INDEX IF NOT EXISTS idx_transactions_account_date
    ON transactions(account_id, transaction_date);
CREATE INDEX IF NOT EXISTS idx_transactions_category ON transactions(category_name);
CREATE INDEX IF NOT EXISTS idx_bills_account_due_date ON bills(account_id, due_date);
CREATE INDEX IF NOT EXISTS idx_investments_item_id ON investments(item_id);
CREATE INDEX IF NOT EXISTS idx_investment_transactions_investment_date
    ON investment_transactions(investment_id, transaction_date);
CREATE INDEX IF NOT EXISTS idx_loans_item_id ON loans(item_id);

CREATE TABLE IF NOT EXISTS transaction_overrides (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    classification TEXT CHECK (
        classification IN ('expense', 'income', 'internal_transfer', 'investment', 'debt_payment', 'other')
    ),
    category_name TEXT,
    exclude_from_spending INTEGER CHECK (exclude_from_spending IN (0, 1)),
    note TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
    name TEXT PRIMARY KEY COLLATE NOCASE,
    source TEXT NOT NULL CHECK (source IN ('imported', 'user')),
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS change_batches (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    summary TEXT,
    source TEXT NOT NULL CHECK (source IN ('dashboard', 'advisor', 'cli')),
    status TEXT NOT NULL CHECK (status IN ('draft', 'applied', 'undone', 'discarded')),
    created_categories_json TEXT NOT NULL DEFAULT '[]',
    session_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
    assistant_message_id INTEGER REFERENCES chat_messages(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    applied_at TEXT,
    undone_at TEXT,
    discarded_at TEXT
);

CREATE TABLE IF NOT EXISTS change_batch_items (
    batch_id TEXT NOT NULL REFERENCES change_batches(id) ON DELETE CASCADE,
    transaction_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    before_json TEXT NOT NULL,
    after_json TEXT NOT NULL,
    preview_json TEXT NOT NULL,
    PRIMARY KEY (batch_id, transaction_id)
);

CREATE INDEX IF NOT EXISTS idx_change_batches_created_at ON change_batches(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_change_batch_items_transaction ON change_batch_items(transaction_id);

-- Legacy parents kept in core only because change_batches references them by foreign key.
CREATE TABLE IF NOT EXISTS chat_sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    accessed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_session
    ON chat_messages(session_id, id);

CREATE TABLE IF NOT EXISTS account_balance_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    captured_at TEXT NOT NULL,
    balance REAL NOT NULL,
    UNIQUE (account_id, captured_at)
);

CREATE TABLE IF NOT EXISTS investment_balance_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    investment_id TEXT NOT NULL REFERENCES investments(id) ON DELETE CASCADE,
    captured_at TEXT NOT NULL,
    balance REAL NOT NULL,
    UNIQUE (investment_id, captured_at)
);

CREATE INDEX IF NOT EXISTS idx_account_snapshots_date
    ON account_balance_snapshots(account_id, captured_at);
CREATE INDEX IF NOT EXISTS idx_investment_snapshots_date
    ON investment_balance_snapshots(investment_id, captured_at);

-- Optional statement enrichments add safer descriptions and categorization
-- hints without modifying the original Open Finance transaction rows.
CREATE TABLE IF NOT EXISTS enrichment_imports (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL CHECK (source IN ('magie')),
    file_name TEXT NOT NULL,
    file_hash TEXT NOT NULL,
    row_count INTEGER NOT NULL,
    matched_count INTEGER NOT NULL,
    review_count INTEGER NOT NULL,
    unmatched_count INTEGER NOT NULL,
    imported_at TEXT NOT NULL,
    UNIQUE (source, file_hash)
);

CREATE TABLE IF NOT EXISTS enrichment_rows (
    id TEXT PRIMARY KEY,
    import_id TEXT NOT NULL REFERENCES enrichment_imports(id) ON DELETE CASCADE,
    sheet_name TEXT NOT NULL,
    row_number INTEGER NOT NULL,
    occurred_at TEXT NOT NULL,
    amount REAL NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
    enriched_description TEXT NOT NULL,
    counterparty TEXT,
    counterparty_key TEXT,
    institution TEXT,
    source_account TEXT,
    status TEXT NOT NULL CHECK (status IN ('matched', 'review', 'unmatched', 'dismissed')),
    transaction_id TEXT REFERENCES transactions(id) ON DELETE SET NULL,
    confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    match_reason TEXT NOT NULL,
    candidate_ids_json TEXT NOT NULL DEFAULT '[]',
    suggested_category TEXT,
    sanitized_row_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (import_id, sheet_name, row_number)
);

CREATE TABLE IF NOT EXISTS transaction_enrichments (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    enrichment_row_id TEXT NOT NULL REFERENCES enrichment_rows(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('magie')),
    enriched_description TEXT NOT NULL,
    counterparty TEXT,
    institution TEXT,
    confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    suggested_category TEXT,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_enrichment_rows_import_status ON enrichment_rows(import_id, status);
CREATE INDEX IF NOT EXISTS idx_enrichment_rows_transaction ON enrichment_rows(transaction_id);
CREATE INDEX IF NOT EXISTS idx_enrichment_rows_counterparty ON enrichment_rows(counterparty_key);

-- Extra spellings of the account owner's name, beyond the synced identities.
-- An outgoing PIX to any of these names is an internal transfer.
CREATE TABLE IF NOT EXISTS owner_aliases (
    name TEXT PRIMARY KEY COLLATE NOCASE,
    created_at TEXT NOT NULL
);

-- Personal one-off classification rules kept as data in the user's own ledger.
-- description_key is compared with lower(trim(COALESCE(description, description_raw, '')));
-- a NULL condition column matches anything. account_type, transaction_type and
-- rail are stored upper-case (`saldo rule add` does this). The lowest matching id wins.
CREATE TABLE IF NOT EXISTS local_rules (
    id INTEGER PRIMARY KEY,
    description_key TEXT NOT NULL,
    account_type TEXT,
    transaction_type TEXT,
    rail TEXT,
    classification TEXT CHECK (
        classification IS NULL OR
        classification IN ('expense', 'income', 'internal_transfer', 'investment', 'debt_payment', 'other')
    ),
    category TEXT,
    created_at TEXT NOT NULL,
    CHECK (classification IS NOT NULL OR category IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_local_rules_description ON local_rules(description_key);

-- User decisions archived by sync immediately before it deletes a transaction
-- Pluggy no longer returns. kind is the source table; payload_json is the full
-- row. Sync restores them if the same transaction ID returns. No foreign key:
-- the transaction is gone while the row is archived.
CREATE TABLE IF NOT EXISTS detached_overlays (
    id INTEGER PRIMARY KEY,
    transaction_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    detached_at TEXT NOT NULL,
    restored_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_detached_overlays_transaction ON detached_overlays(transaction_id);
