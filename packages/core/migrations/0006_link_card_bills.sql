-- Link card transactions to their bills (B33). Pluggy gives a card
-- transaction's bill at creditCardMetadata.billId; sync read only a top-level
-- billId, which Pluggy leaves empty, so bill_id stayed NULL (the Python
-- importer had the same bug). Fill it from the stored payload, preferring the
-- card metadata and falling back to the top-level field as sync now does, and
-- only where that bill is stored. A row already linked is left alone, so the
-- statement is safe to re-run. transactions.bill_id has no foreign key.
UPDATE transactions
SET bill_id = (
    SELECT b.id FROM bills b
    WHERE b.id = CASE WHEN json_valid(transactions.raw_json) THEN COALESCE(
        NULLIF(json_extract(transactions.raw_json, '$.creditCardMetadata.billId'), ''),
        NULLIF(json_extract(transactions.raw_json, '$.billId'), '')) END
)
WHERE bill_id IS NULL
  AND EXISTS (
    SELECT 1 FROM bills b
    WHERE b.id = CASE WHEN json_valid(transactions.raw_json) THEN COALESCE(
        NULLIF(json_extract(transactions.raw_json, '$.creditCardMetadata.billId'), ''),
        NULLIF(json_extract(transactions.raw_json, '$.billId'), '')) END
  );
