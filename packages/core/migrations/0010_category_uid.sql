-- A random identity for each category, set when the category is created and
-- never given to another, like a local rule's (0009): a category's name is not
-- one, since a deleted category can be created again under the same name. An
-- applied change batch records, in created_category_uids_json, the uid of each
-- category it created (a JSON object from name to uid), and undo deletes a
-- category only while it still has that uid (see src/changes.ts). Categories
-- stored before this migration get one now; batches applied before it have no
-- record, and undo keeps every category they created, since nothing tells one
-- from a category created again under the same name since. The guards keep
-- the migration safe to re-run, like 0007.
-- migrate:if-column-missing categories uid
ALTER TABLE categories ADD COLUMN uid TEXT;
UPDATE categories SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL;
-- migrate:if-column-missing change_batches created_category_uids_json
ALTER TABLE change_batches ADD COLUMN created_category_uids_json TEXT;
