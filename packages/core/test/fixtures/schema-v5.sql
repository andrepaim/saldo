PRAGMA foreign_keys = ON;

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

CREATE TABLE IF NOT EXISTS insight_runs (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
    period_from TEXT NOT NULL,
    period_to TEXT NOT NULL,
    result_json TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_account_snapshots_date
    ON account_balance_snapshots(account_id, captured_at);
CREATE INDEX IF NOT EXISTS idx_investment_snapshots_date
    ON investment_balance_snapshots(investment_id, captured_at);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session
    ON chat_messages(session_id, id);

-- Monthly planning is intentionally separate from imported Open Finance data.
-- Series hold the forward-looking template; month lines are immutable-baseline
-- snapshots with an independently revised amount.
CREATE TABLE IF NOT EXISTS plan_series (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('income', 'expense')),
    scope TEXT NOT NULL CHECK (scope IN ('household', 'project')),
    mode TEXT NOT NULL CHECK (mode IN ('fixed', 'variable', 'reserve')),
    amount REAL NOT NULL CHECK (amount >= 0),
    due_day INTEGER CHECK (due_day BETWEEN 1 AND 31),
    cadence TEXT NOT NULL DEFAULT 'monthly' CHECK (cadence IN ('monthly', 'quarterly', 'annual')),
    cadence_months_json TEXT NOT NULL DEFAULT '[]',
    match_rules_json TEXT NOT NULL DEFAULT '[]',
    budget_category TEXT,
    active_from TEXT NOT NULL,
    active_to TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_months (
    month TEXT PRIMARY KEY,
    model_version INTEGER NOT NULL DEFAULT 2 CHECK (model_version IN (1, 2)),
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_month_lines (
    id TEXT PRIMARY KEY,
    month TEXT NOT NULL REFERENCES plan_months(month) ON DELETE CASCADE,
    series_id TEXT REFERENCES plan_series(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('income', 'expense')),
    scope TEXT NOT NULL CHECK (scope IN ('household', 'project')),
    mode TEXT NOT NULL CHECK (mode IN ('fixed', 'variable', 'reserve')),
    baseline_amount REAL NOT NULL CHECK (baseline_amount >= 0),
    current_amount REAL NOT NULL CHECK (current_amount >= 0),
    due_day INTEGER CHECK (due_day BETWEEN 1 AND 31),
    cadence TEXT NOT NULL DEFAULT 'monthly' CHECK (cadence IN ('monthly', 'quarterly', 'annual')),
    cadence_months_json TEXT NOT NULL DEFAULT '[]',
    match_rules_json TEXT NOT NULL DEFAULT '[]',
    budget_category TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    line_id TEXT NOT NULL REFERENCES plan_month_lines(id) ON DELETE CASCADE,
    before_json TEXT NOT NULL,
    after_json TEXT NOT NULL,
    propagation TEXT NOT NULL CHECK (propagation IN ('month', 'future')),
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_transaction_assignments (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    month TEXT NOT NULL,
    line_id TEXT NOT NULL REFERENCES plan_month_lines(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
);

-- Project membership is an overlay in model v2: a transaction still belongs
-- to its economic category and may additionally belong to one project.
CREATE TABLE IF NOT EXISTS plan_project_assignments (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    month TEXT NOT NULL,
    line_id TEXT NOT NULL REFERENCES plan_month_lines(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
);

-- Category-model migrations are previewed and fingerprinted before apply. The
-- stored before/after documents make a migration auditable and safely undoable.
CREATE TABLE IF NOT EXISTS plan_migrations (
    id TEXT PRIMARY KEY,
    month TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'applied', 'undone')),
    source_fingerprint TEXT NOT NULL,
    preview_json TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    created_at TEXT NOT NULL,
    applied_at TEXT,
    undone_at TEXT
);

-- Planning competence is independent of the immutable bank posting date.
CREATE TABLE IF NOT EXISTS plan_transaction_months (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    month TEXT NOT NULL,
    note TEXT,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plan_transaction_month_revisions (
    id INTEGER PRIMARY KEY,
    transaction_id TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_ignored_transactions (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    month TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plan_series_active ON plan_series(active_from, active_to);
CREATE INDEX IF NOT EXISTS idx_plan_month_lines_month ON plan_month_lines(month, sort_order);
CREATE INDEX IF NOT EXISTS idx_plan_assignments_month ON plan_transaction_assignments(month);
CREATE INDEX IF NOT EXISTS idx_plan_project_assignments_month ON plan_project_assignments(month);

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

-- Every spelling of the account owner's name, normalized like a PIX recipient.
-- The one definition of "the owner" shared by the classification view,
-- analytics and enrichment (src/local-rules.ts ownerNameKeySql mirrors the
-- normalization expression).
DROP VIEW IF EXISTS owner_names;
CREATE VIEW owner_names AS
SELECT DISTINCT name FROM (
    SELECT lower(trim(replace(replace(replace(name, 'É', 'E'), 'é', 'e'), char(769), ''))) AS name
    FROM (
        SELECT full_name AS name FROM identities
        UNION ALL SELECT social_name FROM identities
        UNION ALL SELECT name FROM owner_aliases
    )
)
WHERE name IS NOT NULL AND name <> '';

DROP VIEW IF EXISTS classified_transactions;
CREATE VIEW classified_transactions AS
WITH normalized_recipients AS (
    SELECT t.id,
        -- Use the receiver, never the payer (the payer is us on outgoing PIX).
        -- Description fallback covers connectors without structured payment data.
        lower(trim(replace(replace(replace(COALESCE(
            NULLIF(trim(json_extract(CASE WHEN json_valid(t.payment_data_json) THEN t.payment_data_json ELSE '{}' END, '$.receiver.name')), ''),
            NULLIF(trim(t.description), ''), t.description_raw, ''
        ), 'É', 'E'), 'é', 'e'), char(769), ''))) AS recipient
    FROM transactions t
), pix_recipients AS (
    SELECT id, recipient,
        -- A description fallback carries the bank's phrase before the name.
        -- Strip the longest matching phrase first.
        CASE
            WHEN substr(recipient, 1, length('pix enviado por whatsapp ')) = 'pix enviado por whatsapp '
                THEN substr(recipient, length('pix enviado por whatsapp ') + 1)
            WHEN substr(recipient, 1, length('pagamento de pix qr code ')) = 'pagamento de pix qr code '
                THEN substr(recipient, length('pagamento de pix qr code ') + 1)
            WHEN substr(recipient, 1, length('pix enviado ')) = 'pix enviado '
                THEN substr(recipient, length('pix enviado ') + 1)
            ELSE recipient
        END AS stripped
    FROM normalized_recipients
), local_rule_matches AS (
    SELECT t.id,
        (SELECT r.classification FROM local_rules r
            WHERE r.classification IS NOT NULL
                AND r.description_key = lower(trim(COALESCE(t.description, t.description_raw, '')))
                AND (r.account_type IS NULL OR r.account_type = a.type)
                AND (r.transaction_type IS NULL OR r.transaction_type = t.transaction_type)
                AND (r.rail IS NULL OR r.rail = upper(COALESCE(t.operation_type, '')))
            ORDER BY r.id LIMIT 1) AS classification,
        (SELECT r.category FROM local_rules r
            WHERE r.category IS NOT NULL
                AND r.description_key = lower(trim(COALESCE(t.description, t.description_raw, '')))
                AND (r.account_type IS NULL OR r.account_type = a.type)
                AND (r.transaction_type IS NULL OR r.transaction_type = t.transaction_type)
                AND (r.rail IS NULL OR r.rail = upper(COALESCE(t.operation_type, '')))
            ORDER BY r.id LIMIT 1) AS category
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
), base AS (
    SELECT
        t.*,
        a.type AS account_type,
        a.subtype AS account_subtype,
        COALESCE(a.marketing_name, a.name, 'Account') AS account_name,
        CASE
            WHEN t.category_name = 'Credit card payment' THEN 'debt_payment'
            WHEN local_rule.classification IS NOT NULL THEN local_rule.classification
            -- Generic transfer categories do not establish an internal transfer.
            -- Only an exact account-owner recipient qualifies on outgoing PIX.
            WHEN a.type = 'BANK' AND upper(COALESCE(t.operation_type, '')) = 'PIX'
                AND t.transaction_type = 'DEBIT'
                AND t.category_name IN ('Same person transfer', 'Transfers', 'Transfer - PIX')
                AND recipient.recipient NOT IN (SELECT name FROM owner_names)
                AND recipient.stripped NOT IN (SELECT name FROM owner_names)
                THEN 'expense'
            WHEN t.category_name IN ('Same person transfer', 'Transfers', 'Transfer - PIX') THEN 'internal_transfer'
            WHEN t.category_name IN ('Automatic investment', 'Fixed income', 'Investments') THEN 'investment'
            WHEN a.type = 'CREDIT' AND t.transaction_type = 'DEBIT' THEN 'expense'
            WHEN a.type = 'CREDIT' AND t.transaction_type = 'CREDIT' THEN 'income'
            WHEN a.type <> 'CREDIT' AND t.transaction_type = 'DEBIT' THEN 'expense'
            WHEN a.type <> 'CREDIT' AND t.transaction_type = 'CREDIT' THEN 'income'
            WHEN t.amount > 0 THEN 'income'
            WHEN t.amount < 0 THEN 'expense'
            ELSE 'other'
        END AS inferred_classification
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    JOIN pix_recipients recipient ON recipient.id = t.id
    JOIN local_rule_matches local_rule ON local_rule.id = t.id
), categorized AS (
    SELECT base.*,
        COALESCE(
            local_rule.category,
            CASE WHEN base.account_type = 'BANK' AND upper(COALESCE(base.operation_type, '')) = 'PIX'
                AND base.transaction_type = 'DEBIT' AND base.inferred_classification = 'expense'
                AND base.category_name IN ('Same person transfer', 'Transfers', 'Transfer - PIX')
                THEN 'Uncategorized' END,
            base.category_name, 'Uncategorized'
        ) AS inferred_category
    FROM base
    JOIN local_rule_matches local_rule ON local_rule.id = base.id
)
SELECT
    base.*,
    COALESCE(enrichment.enriched_description, base.description, base.description_raw, 'Transaction') AS effective_description,
    enrichment.source AS enrichment_source,
    enrichment.counterparty AS enriched_counterparty,
    enrichment.institution AS enriched_institution,
    enrichment.confidence AS enrichment_confidence,
    enrichment.suggested_category AS suggested_category,
    COALESCE(overrides.classification, base.inferred_classification) AS classification,
    COALESCE(overrides.category_name, base.inferred_category) AS effective_category,
    COALESCE(
        overrides.exclude_from_spending,
        CASE WHEN COALESCE(overrides.classification, base.inferred_classification) = 'expense' THEN 0 ELSE 1 END
    ) AS excluded_from_spending,
    CASE WHEN base.status = 'PENDING' AND datetime(base.transaction_date) > datetime('now') THEN 1 ELSE 0 END AS is_forecast,
    CASE WHEN overrides.transaction_id IS NULL THEN 0 ELSE 1 END AS has_override
FROM categorized base
LEFT JOIN transaction_overrides overrides ON overrides.transaction_id = base.id
LEFT JOIN transaction_enrichments enrichment ON enrichment.transaction_id = base.id;

-- Review provenance deliberately has no FK to imported transactions: a provider
-- deletion must not erase validated personal knowledge or review history.
CREATE TABLE IF NOT EXISTS classification_jobs (
    id TEXT PRIMARY KEY,
    transaction_id TEXT NOT NULL,
    input_fingerprint TEXT NOT NULL,
    provider_version TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','obsolete')),
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT,
    UNIQUE(transaction_id,input_fingerprint,provider_version)
);
CREATE TABLE IF NOT EXISTS classification_proposals (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL UNIQUE REFERENCES classification_jobs(id),
    transaction_id TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    input_fingerprint TEXT NOT NULL,
    provider_version TEXT NOT NULL,
    features_json TEXT NOT NULL,
    decision_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','approved','corrected','skipped','undone','superseded')),
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS classification_reviews (
    id TEXT PRIMARY KEY,
    proposal_id TEXT NOT NULL REFERENCES classification_proposals(id),
    request_key TEXT NOT NULL UNIQUE,
    request_json TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('approve','correct','skip')),
    decision_json TEXT,
    batch_id TEXT REFERENCES change_batches(id),
    before_project_json TEXT,
    after_project_json TEXT,
    after_fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('applied','undone')),
    created_at TEXT NOT NULL,
    undone_at TEXT
);
CREATE TABLE IF NOT EXISTS classification_knowledge (
    id TEXT PRIMARY KEY,
    review_id TEXT NOT NULL UNIQUE REFERENCES classification_reviews(id),
    version INTEGER NOT NULL DEFAULT 1,
    scope_json TEXT NOT NULL,
    decision_json TEXT NOT NULL,
    active INTEGER NOT NULL CHECK(active IN (0,1)),
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_classification_jobs_status ON classification_jobs(status,created_at);
CREATE INDEX IF NOT EXISTS idx_classification_proposals_status ON classification_proposals(status,created_at);

-- An explicit household decision must suppress automatic project rules too.
CREATE TABLE IF NOT EXISTS plan_project_exclusions (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
);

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
