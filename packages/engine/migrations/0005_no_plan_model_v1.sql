-- Plan model v1 and its v1-to-v2 migration code were removed (T3.E2, D8).
-- The engine now reads every plan month as model v2, so a ledger that still
-- has a v1 month must not be opened by this version: refuse, and apply no
-- engine migration. The plan_months.model_version column and plan_migrations
-- table stay as history.
--
-- SQLite allows RAISE only inside a trigger. A temporary trigger aborts the
-- no-op UPDATE below on the first v1 row; when there is none, the UPDATE
-- touches no row. The trigger is dropped either way: on success here, on
-- failure by the rollback of the migration transaction.
CREATE TEMP TRIGGER engine_refuse_plan_model_v1 BEFORE UPDATE ON plan_months
BEGIN
    SELECT RAISE(ABORT, 'This ledger still has plan months on plan model v1, which this version of Saldo no longer reads. Convert them with `saldo plan migration` in an earlier Saldo release, then upgrade again. No engine migration was applied.');
END;
UPDATE plan_months SET model_version = model_version WHERE model_version <> 2;
DROP TRIGGER engine_refuse_plan_model_v1;
