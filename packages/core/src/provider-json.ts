/**
 * Fields read out of a provider payload (raw_json, payment_data_json) with SQLite's JSON functions. json_extract
 * hands an object or array back as JSON text, which a read would then pass on as a name, a date or a number, provider
 * fields and all; these terms yield a field only when it holds a scalar of the expected JSON type, and NULL otherwise.
 * `path` is always a literal from the calling code, never input.
 */
type JsonScalar = "text" | "integer" | "real";

/** The field when its JSON type is one of `types`, else NULL. */
export const jsonScalarSql = (column: string, path: string, types: readonly JsonScalar[]) =>
  `CASE WHEN json_type(${column}, '${path}') IN (${types.map((type) => `'${type}'`).join(", ")}) THEN json_extract(${column}, '${path}') END`;
/** A name or a date: JSON text only. */
export const jsonTextSql = (column: string, path: string) => jsonScalarSql(column, path, ["text"]);
/** An installment number or count, as an integer: a JSON integer, a real with no fraction, or text of digits only;
 * anything else is NULL. Compared as sent, the text "1" would be greater than the number 1. */
export const jsonCountSql = (column: string, path: string) => {
  const value = `json_extract(${column}, '${path}')`;
  return `CASE json_type(${column}, '${path}')
    WHEN 'integer' THEN ${value}
    WHEN 'real' THEN CASE WHEN ${value} = CAST(${value} AS INTEGER) THEN CAST(${value} AS INTEGER) END
    WHEN 'text' THEN CASE WHEN ${value} <> '' AND ${value} NOT GLOB '*[^0-9]*' THEN CAST(${value} AS INTEGER) END END`;
};
