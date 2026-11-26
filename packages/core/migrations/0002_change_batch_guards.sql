-- Guards on applied change batches. Another owner (the engine) that applied a
-- batch as part of a larger operation records a guard here, and core refuses to
-- undo that batch on its own while any guard is held by someone other than the
-- caller. `message` is what the refusal says, so core never needs to know which
-- owner wrote the guard or why.

CREATE TABLE IF NOT EXISTS change_batch_guards (
    batch_id TEXT NOT NULL REFERENCES change_batches(id) ON DELETE CASCADE,
    owner TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (batch_id, owner)
);
