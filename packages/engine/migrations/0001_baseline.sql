-- Engine baseline: advisor, planning and classification tables as schema
-- version 5 created them. Every statement is idempotent and textually identical
-- to the old schema.sql, so applying this to an existing ledger is a no-op.
-- (chat_sessions and chat_messages are in core's baseline; see there.)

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
