-- Card installment fields of a removed transaction (T3.C12c). Banks project
-- a future installment of a card purchase as a pending row and later issue
-- the posted installment under a new ID, dated on the real bill, often more
-- than a month earlier. The re-issue is recognised by the purchase date and
-- installment number and count from the bank's card metadata
-- (creditCardMetadata in raw_json), which sync copies here when it archives
-- the decisions. Rows remembered before this migration keep NULLs and are
-- matched by the five-day rule only.
-- The guards keep the migration safe to re-run, like the CREATE IF NOT EXISTS
-- of the earlier ones.
-- migrate:if-column-missing removed_transactions card_purchase_date
ALTER TABLE removed_transactions ADD COLUMN card_purchase_date TEXT;
-- migrate:if-column-missing removed_transactions card_installment_number
ALTER TABLE removed_transactions ADD COLUMN card_installment_number INTEGER;
-- migrate:if-column-missing removed_transactions card_total_installments
ALTER TABLE removed_transactions ADD COLUMN card_total_installments INTEGER;
