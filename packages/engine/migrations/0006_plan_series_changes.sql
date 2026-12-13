-- Keep the original template on plan_series. Sparse changes take effect in
-- month order, even when months are first opened out of order. A deletion
-- applies to just that occurrence and never erases a future change.
CREATE TABLE IF NOT EXISTS plan_series_changes (
    series_id TEXT NOT NULL REFERENCES plan_series(id) ON DELETE CASCADE,
    month TEXT NOT NULL,
    future_json TEXT NOT NULL DEFAULT '{}',
    overrides_json TEXT NOT NULL DEFAULT '{}',
    skipped INTEGER NOT NULL DEFAULT 0 CHECK (skipped IN (0, 1)),
    PRIMARY KEY (series_id, month)
);

-- In v5 a future edit overwrote the template. Recover an edited field only
-- if its revisions form an unbroken chain, in month order, from the original
-- occurrence to today's template. Never rewrite an occurrence or a revision.
-- Unknown history (e.g. a deleted original line) keeps the v5 template.
WITH templates AS (
    SELECT s.id, s.active_from,
      COALESCE((SELECT r.before_json FROM plan_revisions r WHERE r.line_id=l.id ORDER BY r.id LIMIT 1),
        json_object('name', l.name, 'currentAmount', l.baseline_amount, 'dueDay', l.due_day,
          'direction', l.direction, 'scope', l.scope, 'mode', l.mode, 'cadence', l.cadence,
          'cadenceMonthsJson', l.cadence_months_json, 'matchRulesJson', l.match_rules_json,
          'budgetCategory', l.budget_category, 'sortOrder', l.sort_order)) AS original,
      json_object('name', s.name, 'currentAmount', s.amount, 'dueDay', s.due_day,
        'direction', s.direction, 'scope', s.scope, 'mode', s.mode, 'cadence', s.cadence,
        'cadenceMonthsJson', s.cadence_months_json, 'matchRulesJson', s.match_rules_json,
        'budgetCategory', s.budget_category, 'sortOrder', s.sort_order) AS latest
    FROM plan_series s JOIN plan_month_lines l ON l.series_id=s.id AND l.month=s.active_from
    WHERE NOT EXISTS (SELECT 1 FROM plan_series_changes WHERE series_id=s.id)
      AND NOT EXISTS (
        SELECT 1 FROM plan_month_lines m JOIN plan_revisions r ON r.line_id=m.id
        WHERE m.series_id=s.id AND r.propagation='future'
          AND (NOT json_valid(r.before_json) OR NOT json_valid(r.after_json))
      )
), edits AS (
    SELECT t.id, t.active_from, l.month, r.id AS revision, b.key AS field, b.value AS prior, a.value AS revised,
      json_extract(CASE WHEN json_valid(t.original) THEN t.original END, '$.' || b.key) AS initial,
      json_extract(t.latest, '$.' || b.key) AS final
    FROM templates t JOIN plan_month_lines l ON l.series_id=t.id
      JOIN plan_revisions r ON r.line_id=l.id
      JOIN json_each(CASE WHEN json_valid(r.before_json) THEN r.before_json END) b
      JOIN json_each(CASE WHEN json_valid(r.after_json) THEN r.after_json END) a ON a.key=b.key
    WHERE r.propagation='future' AND b.value IS NOT a.value
      AND b.key IN ('name','currentAmount','dueDay','direction','scope','mode','cadence',
                    'cadenceMonthsJson','matchRulesJson','budgetCategory','sortOrder')
      AND json_valid(t.original)
), chain AS (
    SELECT *,
      lag(revised, 1, initial) OVER history AS expected,
      lag(month, 1, active_from) OVER history AS previous_month,
      lead(revision) OVER history AS next_revision,
      row_number() OVER history AS position
    FROM edits WINDOW history AS (PARTITION BY id, field ORDER BY revision)
), reliable AS (
    SELECT id, field FROM chain GROUP BY id, field
    HAVING max(prior IS NOT expected OR month < previous_month OR
               (next_revision IS NULL AND revised IS NOT final) OR
               (field IN ('cadenceMonthsJson','matchRulesJson') AND
                 (json_type(CASE WHEN json_valid(prior) THEN prior END) IS NOT 'array' OR
                  json_type(CASE WHEN json_valid(revised) THEN revised END) IS NOT 'array')))=0
), versions AS (
    SELECT id, active_from AS month, field, initial AS value, 0 AS revision
    FROM chain JOIN reliable USING (id, field) WHERE position=1 AND month>active_from
    UNION ALL
    SELECT id, month, field, revised, revision FROM chain JOIN reliable USING (id, field)
), fields AS (
    SELECT id, month,
      CASE field WHEN 'currentAmount' THEN 'amount' WHEN 'cadenceMonthsJson' THEN 'cadenceMonths'
        WHEN 'matchRulesJson' THEN 'matchRules' ELSE field END AS key,
      CASE WHEN field IN ('cadenceMonthsJson','matchRulesJson') THEN value ELSE json_quote(value) END AS encoded,
      row_number() OVER (PARTITION BY id, month, field ORDER BY revision DESC) AS last_in_month
    FROM versions
)
INSERT INTO plan_series_changes (series_id, month, future_json)
SELECT id, month, json_group_object(key, json(encoded)) FROM fields
WHERE last_in_month=1
GROUP BY id, month;
