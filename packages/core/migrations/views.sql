-- Core views. Repeatable: re-applied only when this file's SHA-256 differs
-- from the one recorded in schema_metadata (key core_views_sha256).

-- Every spelling of the account owner's name, normalized like a PIX recipient.
-- The one definition of "the owner" shared by the classification view,
-- analytics and enrichment (src/local-rules.ts ownerNameKeySql mirrors the
-- normalization expression).
DROP VIEW IF EXISTS owner_names;
CREATE VIEW owner_names AS
SELECT DISTINCT name FROM (
    SELECT lower(trim(replace(replace(replace(name, 'É', 'E'), 'é', 'e'), char(769), ''))) AS name
    FROM (
        SELECT full_name AS name FROM identities
        UNION ALL SELECT social_name FROM identities
        UNION ALL SELECT name FROM owner_aliases
    )
)
WHERE name IS NOT NULL AND name <> '';

DROP VIEW IF EXISTS classified_transactions;
CREATE VIEW classified_transactions AS
WITH normalized_recipients AS (
    SELECT t.id,
        -- Use the receiver, never the payer (the payer is us on outgoing PIX).
        -- Description fallback covers connectors without structured payment data.
        lower(trim(replace(replace(replace(COALESCE(
            NULLIF(trim(json_extract(CASE WHEN json_valid(t.payment_data_json) THEN t.payment_data_json ELSE '{}' END, '$.receiver.name')), ''),
            NULLIF(trim(t.description), ''), t.description_raw, ''
        ), 'É', 'E'), 'é', 'e'), char(769), ''))) AS recipient
    FROM transactions t
), pix_recipients AS (
    SELECT id, recipient,
        -- A description fallback carries the bank's phrase before the name.
        -- Strip the longest matching phrase first.
        CASE
            WHEN substr(recipient, 1, length('pix enviado por whatsapp ')) = 'pix enviado por whatsapp '
                THEN substr(recipient, length('pix enviado por whatsapp ') + 1)
            WHEN substr(recipient, 1, length('pagamento de pix qr code ')) = 'pagamento de pix qr code '
                THEN substr(recipient, length('pagamento de pix qr code ') + 1)
            WHEN substr(recipient, 1, length('pix enviado ')) = 'pix enviado '
                THEN substr(recipient, length('pix enviado ') + 1)
            ELSE recipient
        END AS stripped
    FROM normalized_recipients
), local_rule_matches AS (
    SELECT t.id,
        (SELECT r.classification FROM local_rules r
            WHERE r.classification IS NOT NULL
                AND r.description_key = lower(trim(COALESCE(t.description, t.description_raw, '')))
                AND (r.account_type IS NULL OR r.account_type = a.type)
                AND (r.transaction_type IS NULL OR r.transaction_type = t.transaction_type)
                AND (r.rail IS NULL OR r.rail = upper(COALESCE(t.operation_type, '')))
            ORDER BY r.id LIMIT 1) AS classification,
        (SELECT r.category FROM local_rules r
            WHERE r.category IS NOT NULL
                AND r.description_key = lower(trim(COALESCE(t.description, t.description_raw, '')))
                AND (r.account_type IS NULL OR r.account_type = a.type)
                AND (r.transaction_type IS NULL OR r.transaction_type = t.transaction_type)
                AND (r.rail IS NULL OR r.rail = upper(COALESCE(t.operation_type, '')))
            ORDER BY r.id LIMIT 1) AS category
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
), base AS (
    SELECT
        t.*,
        a.type AS account_type,
        a.subtype AS account_subtype,
        COALESCE(a.marketing_name, a.name, 'Account') AS account_name,
        CASE
            WHEN t.category_name = 'Credit card payment' THEN 'debt_payment'
            WHEN local_rule.classification IS NOT NULL THEN local_rule.classification
            -- Generic transfer categories do not establish an internal transfer.
            -- Only an exact account-owner recipient qualifies on outgoing PIX.
            WHEN a.type = 'BANK' AND upper(COALESCE(t.operation_type, '')) = 'PIX'
                AND t.transaction_type = 'DEBIT'
                AND t.category_name IN ('Same person transfer', 'Transfers', 'Transfer - PIX')
                AND recipient.recipient NOT IN (SELECT name FROM owner_names)
                AND recipient.stripped NOT IN (SELECT name FROM owner_names)
                THEN 'expense'
            WHEN t.category_name IN ('Same person transfer', 'Transfers', 'Transfer - PIX') THEN 'internal_transfer'
            WHEN t.category_name IN ('Automatic investment', 'Fixed income', 'Investments') THEN 'investment'
            WHEN a.type = 'CREDIT' AND t.transaction_type = 'DEBIT' THEN 'expense'
            WHEN a.type = 'CREDIT' AND t.transaction_type = 'CREDIT' THEN 'income'
            WHEN a.type <> 'CREDIT' AND t.transaction_type = 'DEBIT' THEN 'expense'
            WHEN a.type <> 'CREDIT' AND t.transaction_type = 'CREDIT' THEN 'income'
            WHEN t.amount > 0 THEN 'income'
            WHEN t.amount < 0 THEN 'expense'
            ELSE 'other'
        END AS inferred_classification
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    JOIN pix_recipients recipient ON recipient.id = t.id
    JOIN local_rule_matches local_rule ON local_rule.id = t.id
), categorized AS (
    SELECT base.*,
        COALESCE(
            local_rule.category,
            CASE WHEN base.account_type = 'BANK' AND upper(COALESCE(base.operation_type, '')) = 'PIX'
                AND base.transaction_type = 'DEBIT' AND base.inferred_classification = 'expense'
                AND base.category_name IN ('Same person transfer', 'Transfers', 'Transfer - PIX')
                THEN 'Uncategorized' END,
            base.category_name, 'Uncategorized'
        ) AS inferred_category
    FROM base
    JOIN local_rule_matches local_rule ON local_rule.id = base.id
)
SELECT
    base.*,
    COALESCE(enrichment.enriched_description, base.description, base.description_raw, 'Transaction') AS effective_description,
    enrichment.source AS enrichment_source,
    enrichment.counterparty AS enriched_counterparty,
    enrichment.institution AS enriched_institution,
    enrichment.confidence AS enrichment_confidence,
    enrichment.suggested_category AS suggested_category,
    COALESCE(overrides.classification, base.inferred_classification) AS classification,
    COALESCE(overrides.category_name, base.inferred_category) AS effective_category,
    COALESCE(
        overrides.exclude_from_spending,
        CASE WHEN COALESCE(overrides.classification, base.inferred_classification) = 'expense' THEN 0 ELSE 1 END
    ) AS excluded_from_spending,
    CASE WHEN base.status = 'PENDING' AND datetime(base.transaction_date) > datetime('now') THEN 1 ELSE 0 END AS is_forecast,
    CASE WHEN overrides.transaction_id IS NULL THEN 0 ELSE 1 END AS has_override
FROM categorized base
LEFT JOIN transaction_overrides overrides ON overrides.transaction_id = base.id
LEFT JOIN transaction_enrichments enrichment ON enrichment.transaction_id = base.id;
