-- Plans created before category budgets and the hybrid plan model lack these
-- columns. Each guarded statement runs only when its column is missing, so
-- this is a no-op on a database created from the current baseline.
-- migrate:if-column-missing plan_series budget_category
ALTER TABLE plan_series ADD COLUMN budget_category TEXT;
-- migrate:if-column-missing plan_month_lines budget_category
ALTER TABLE plan_month_lines ADD COLUMN budget_category TEXT;
-- migrate:if-column-missing plan_months model_version
ALTER TABLE plan_months ADD COLUMN model_version INTEGER NOT NULL DEFAULT 1;

-- A category bucket can only be evaluated by the hybrid plan model. Repair
-- months created with the old heuristic, which mistook preserved named items
-- for proof that the whole month was still legacy.
UPDATE plan_months SET model_version=2
    WHERE model_version=1 AND EXISTS (
      SELECT 1 FROM plan_month_lines
      WHERE plan_month_lines.month=plan_months.month
        AND plan_month_lines.scope='household'
        AND plan_month_lines.budget_category IS NOT NULL
    );
