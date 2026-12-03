-- What the public company registry says about a CNPJ, cached so that a company
-- is looked up once (the Chat's company_lookup tool). A model-triggered tool
-- writes it, so it must not be able to change what the ledger shows: it is a
-- table of its own, keyed by CNPJ and linked to nothing, and no view, read
-- model or safe-query snapshot reads it. It holds only what the registry
-- publishes for a company (names, activity, city and state, status); never a
-- CPF, a person's name or anything from a transaction.
--
-- status 'found' carries the record in record_json (validated by the code
-- that reads it, which treats a row it cannot read as absent); 'not_found' is
-- the registry's answer that no company has this CNPJ, kept for a short time.
CREATE TABLE IF NOT EXISTS company_registry (
    cnpj TEXT PRIMARY KEY CHECK (length(cnpj) = 14),
    status TEXT NOT NULL CHECK (status IN ('found', 'not_found')),
    record_json TEXT CHECK (record_json IS NULL OR json_valid(record_json)),
    source TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    CHECK ((status = 'found') = (record_json IS NOT NULL))
);
