-- A random identity for each local rule, set when the rule is added and never
-- given to another. A rule's ID is not one: SQLite hands the highest ID out
-- again once that rule is deleted. An applied change batch records the uid of
-- each rule it added, and undo removes a rule only while it still has that
-- uid (see src/changes.ts). Rules stored before this migration get one now;
-- batches applied before it recorded none, and undo matches their rules as
-- before. The guard keeps the migration safe to re-run, like 0007.
-- migrate:if-column-missing local_rules uid
ALTER TABLE local_rules ADD COLUMN uid TEXT;
UPDATE local_rules SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL;
