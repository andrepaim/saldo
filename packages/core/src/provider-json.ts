/**
 * Fields read out of a provider payload (raw_json, payment_data_json) with SQLite's JSON functions. json_extract
 * hands an object or array back as JSON text, which a read would then pass on as a name, a date or a number, provider
 * fields and all; these terms yield a field only when it holds a scalar of the expected JSON type, and NULL otherwise.
 * `path` is always a literal from the calling code, never input.
 */
export type JsonScalar = "text" | "integer" | "real";
/** An installment number or count: any scalar, as readers turn it into a number themselves; never an object. */
export const COUNT_TYPES: readonly JsonScalar[] = ["integer", "real", "text"];

/** The field when its JSON type is one of `types`, else NULL. */
export const jsonScalarSql = (column: string, path: string, types: readonly JsonScalar[]) =>
  `CASE WHEN json_type(${column}, '${path}') IN (${types.map((type) => `'${type}'`).join(", ")}) THEN json_extract(${column}, '${path}') END`;
/** A name or a date: JSON text only. */
export const jsonTextSql = (column: string, path: string) => jsonScalarSql(column, path, ["text"]);
