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
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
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
