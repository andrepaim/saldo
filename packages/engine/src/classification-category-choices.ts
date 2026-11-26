import type { SqliteDatabase } from "@saldo/core/database";

// Preference metadata comes only from actual applied human reviews. Neither a
// current override nor an unapproved model proposal establishes category use.
const qualifyingReviews = `WITH safe_reviews AS (
  SELECT id,created_at,action,status,
    CASE WHEN json_valid(request_json) THEN request_json ELSE '{}' END AS request,
    CASE WHEN json_valid(decision_json) THEN decision_json ELSE '{}' END AS decision,
    json_valid(request_json) AS valid_request,json_valid(decision_json) AS valid_decision
  FROM classification_reviews
), reviewed AS (
  SELECT r.id,r.created_at,c.name
  FROM safe_reviews r
  JOIN categories c ON c.name=json_extract(r.decision,'$.category') COLLATE NOCASE
  WHERE r.status='applied' AND r.action IN ('approve','correct')
    AND r.valid_request=1 AND r.valid_decision=1
    AND json_type(r.request,'$')='object' AND json_type(r.decision,'$')='object'
    AND json_type(r.decision,'$.category')='text'
    AND julianday(r.created_at) IS NOT NULL
    AND (json_type(r.request,'$.action') IS NULL OR json_extract(r.request,'$.action')=r.action)
    AND (
      -- Older full approve/correct reviews predate field-level confirmation.
      json_type(r.request,'$.confirmedFields') IS NULL
      OR (
        json_type(r.request,'$.confirmedFields')='array'
        AND json_array_length(r.request,'$.confirmedFields') BETWEEN 1 AND 2
        AND EXISTS (SELECT 1 FROM json_each(r.request,'$.confirmedFields') f WHERE f.type='text' AND f.value='category')
        AND NOT EXISTS (SELECT 1 FROM json_each(r.request,'$.confirmedFields') f
          WHERE f.type<>'text' OR f.value NOT IN ('classification','category'))
        AND (SELECT COUNT(DISTINCT f.value) FROM json_each(r.request,'$.confirmedFields') f)=json_array_length(r.request,'$.confirmedFields')
      )
    )
)`;

export function getClassificationCategoryChoices(db: SqliteDatabase): { recent: string[]; frequent: string[] } {
  const recent = db.prepare(`${qualifyingReviews}, ranked AS (
    SELECT name,created_at,id,ROW_NUMBER() OVER (PARTITION BY name COLLATE NOCASE ORDER BY created_at DESC,id DESC) AS position
    FROM reviewed
  ) SELECT name FROM ranked WHERE position=1 ORDER BY created_at DESC,id DESC,name COLLATE NOCASE,name LIMIT 5`)
    .all() as Array<{ name: string }>;
  const frequent = db.prepare(`${qualifyingReviews}
    SELECT name,COUNT(*) AS uses,MAX(created_at) AS latest FROM reviewed
    GROUP BY name COLLATE NOCASE HAVING COUNT(*)>=2
    ORDER BY uses DESC,latest DESC,name COLLATE NOCASE,name LIMIT 5`).all() as Array<{ name: string }>;
  return { recent: recent.map((row) => row.name), frequent: frequent.map((row) => row.name) };
}
