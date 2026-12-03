-- Rules a change batch adds. A batch may carry, besides its transaction
-- changes, local rules to add when it is applied (see src/changes.ts). The
-- column holds them as a JSON array: a draft's rules as drafted, an applied
-- batch's with the ID and creation time of each rule it added, and an undone
-- batch's with what undo did to each. Nothing reaches local_rules until the
-- batch is applied. Batches recorded before this migration carry no rules.
-- The guard keeps the migration safe to re-run, like 0005.
-- migrate:if-column-missing change_batches rules_json
ALTER TABLE change_batches ADD COLUMN rules_json TEXT NOT NULL DEFAULT '[]';
