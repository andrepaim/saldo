import { validationError } from "./errors.js";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// SQLite's date() silently yields NULL for anything it cannot read, which turns a
// malformed range into an empty result set rather than an error. Callers that
// report those rows as fact (the CLI's agent-facing JSON, above all) need the
// failure to be loud, so every boundary validates before it reaches SQL.
export function parseDate(value: string, label: string) {
  if (typeof value !== "string" || !ISO_DATE.test(value)) {
    throw validationError(`${label} must be a date in YYYY-MM-DD format, received: ${String(value)}`);
  }
  // Date.UTC treats 00–99 as 1900–1999, including computed comparison periods.
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw validationError(`${label} is not a real calendar date: ${value}`);
  }
  return value;
}

export function parseRange<T extends { from?: string; to?: string }>(range: T) {
  const from = range.from === undefined ? undefined : parseDate(range.from, "from");
  const to = range.to === undefined ? undefined : parseDate(range.to, "to");
  if (from !== undefined && to !== undefined && from > to) {
    throw validationError(`from (${from}) must not be after to (${to}).`);
  }
  return { ...range, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) };
}

/** Calendar presets use the host's local day. Stored posting timestamps are
 * independently normalized by SQLite date() when selecting ledger rows. */
export function localDay(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** Resolve both ends before checking their order. An omitted start follows
 * the selected end month, including when only a historical end was given. */
export function resolveDates(range: { from?: string; to?: string }, now = new Date()) {
  const to = range.to === undefined ? localDay(now) : parseDate(range.to, "to");
  const from = range.from === undefined ? `${to.slice(0, 7)}-01` : range.from;
  return parseRange({ from, to });
}
