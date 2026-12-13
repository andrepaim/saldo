/**
 * The output redaction mode (D9): `--redact`, `SALDO_REDACT=1`, and the MCP
 * server by default. It masks, in every string of a command's result:
 *
 * - the owner's names (identity record plus `owner_aliases`, via
 *   `ownerNameKeys`) as [ACCOUNT_OWNER];
 * - every other party's name the ledger holds (PIX/TED payer and receiver
 *   names, enrichment counterparties) as [COUNTERPARTY], and each word of
 *   those that look like a person's; counterparty fields are masked whole,
 *   and a name found in one is masked anywhere else in the same result;
 * - person-name-like runs in free text as [PERSON];
 * - identifier-like patterns with the Jev outbound rules: CPF and CNPJ
 *   ([TAX_ID]), phones, e-mails, links, UUIDs and long hex (which covers every
 *   PIX key form), card and account numbers, and digit runs of five or more.
 *
 * Values under opaque-ID keys (`id`, `accountId`, `bill_id`, fingerprints,
 * hashes) and ISO dates are left as they are, so an agent can still follow
 * up on a row. Numbers and booleans are never touched.
 */
import fs from "node:fs";
import type { SqliteDatabase } from "./database.js";
import { openReadOnlyDatabase } from "./database.js";
import { isPersonDocument } from "./company-registry.js";
import { ownerNameKeys } from "./local-rules.js";
import { COUNTERPARTY_PLACEHOLDER, createRedactor, type CounterpartyName, type Redactor } from "./redaction.js";

export interface RedactionNames {
  ownerNames: string[];
  /** Every other party's name. */
  counterpartyNames: string[];
  /** The subsets paid to or from a CPF (a person) and a CNPJ (a company). */
  personNames?: string[];
  organisationNames?: string[];
}

export interface OutputRedactor {
  /** Redact a JSON-like command result. */
  value(value: unknown): unknown;
  /** Redact one string that belongs to `key` (a field or column name). */
  field(key: string | undefined, value: string): string;
  /** Redact free text such as an error message. */
  text(value: string): string;
}

/** Whether `SALDO_REDACT` asks for redaction. Unrecognized values turn it on:
 * a typo must not silently disable it. */
export function redactionFromEnvironment(environment: NodeJS.ProcessEnv = process.env): boolean {
  const value = environment.SALDO_REDACT;
  if (value === undefined) return false;
  return !/^(0|false|no|off|)$/i.test(value.trim());
}

const missingTable = (error: unknown) => error instanceof Error && /no such (table|column)/i.test(error.message);
function rows(db: SqliteDatabase, sql: string): string[] {
  try { return db.prepare(sql).pluck().all().filter((value): value is string => typeof value === "string" && value.trim() !== ""); } catch (error) {
    if (missingTable(error)) return [];
    throw error;
  }
}

/** The named payers or receivers (`side`) that carry a document, with that document parsed. */
function documented(db: SqliteDatabase, side: "receiver" | "payer"): Array<{ name: string; document: unknown }> {
  let found: Array<{ name: unknown; document: unknown }>;
  try {
    found = db.prepare(`SELECT DISTINCT json_extract(payment_data_json, '$.${side}.name') AS name, json_extract(payment_data_json, '$.${side}.documentNumber') AS document
      FROM transactions WHERE json_valid(payment_data_json) AND json_type(payment_data_json, '$.${side}.documentNumber') = 'object'`).all() as Array<{ name: unknown; document: unknown }>;
  } catch (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return found.flatMap(({ name, document }) => {
    if (typeof name !== "string" || name.trim() === "" || typeof document !== "string") return [];
    try { return [{ name, document: JSON.parse(document) as unknown }]; } catch { return []; }
  });
}

/** The names the output mode masks, read from the ledger. */
export function readRedactionNames(db: SqliteDatabase): RedactionNames {
  let ownerNames: string[];
  try { ownerNames = ownerNameKeys(db); } catch (error) {
    if (!missingTable(error)) throw error;
    ownerNames = [...rows(db, "SELECT full_name FROM identities"), ...rows(db, "SELECT social_name FROM identities"), ...rows(db, "SELECT name FROM owner_aliases")];
  }
  const parties = (type?: "CNPJ") => ["receiver", "payer"].flatMap((side) => rows(db, `SELECT DISTINCT json_extract(payment_data_json, '$.${side}.name')
    FROM transactions WHERE json_valid(payment_data_json)${type ? ` AND json_extract(payment_data_json, '$.${side}.documentNumber.type') = '${type}'` : ""}`));
  // A person's by company-registry.ts's isPersonDocument, the rule company_lookup uses: a CPF of any type spelling, or 11 digits.
  const people = () => (["receiver", "payer"] as const).flatMap((side) => documented(db, side).filter((row) => isPersonDocument(row.document)).map((row) => row.name));
  const sorted = (values: string[]) => [...new Set(values)].sort();
  const counterpartyNames = sorted([...parties(), ...rows(db, "SELECT DISTINCT counterparty FROM transaction_enrichments"), ...rows(db, "SELECT DISTINCT counterparty FROM enrichment_rows")]);
  return { ownerNames, counterpartyNames, personNames: sorted(people()), organisationNames: sorted(parties("CNPJ")) };
}

export function mergeRedactionNames(...sets: RedactionNames[]): RedactionNames {
  const merge = (pick: (names: RedactionNames) => string[] | undefined) => [...new Set(sets.flatMap((names) => pick(names) ?? []))].sort();
  return { ownerNames: merge((names) => names.ownerNames), counterpartyNames: merge((names) => names.counterpartyNames),
    personNames: merge((names) => names.personNames), organisationNames: merge((names) => names.organisationNames) };
}

/** Names for the database at `path`, read through `open` when it is already
 * open, otherwise through a short read-only connection. A missing file has
 * no names. */
export function readRedactionNamesAt(path: string, open?: SqliteDatabase): RedactionNames {
  if (open?.open) return readRedactionNames(open);
  if (path === ":memory:" || !fs.existsSync(path)) return { ownerNames: [], counterpartyNames: [] };
  const db = openReadOnlyDatabase(path);
  try { return readRedactionNames(db); } finally { db.close(); }
}

const OPAQUE_KEY = /^(?:id|ids)$|[a-z0-9](?:Id|Ids)$|_ids?$|fingerprint|Fingerprint|^hash$|Hash$|^revision$/;
/** Fields that hold another party's name: masked whole, and their values are
 * also masked wherever else they appear in the same result. */
const COUNTERPARTY_KEY = /^(?:enriched_?)?counterparty(?:_?key|_?name)?$|^(?:payer|receiver)(?:_?name)?$/i;
const ISO_DATE = /^\d{4}-\d{2}(?:-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)?$/;
const FIELD_NAME = /^[a-z][A-Za-z0-9_]*$/;
// Each gap belongs to just one placeholder, even on a long near-match.
const PLACEHOLDER_ONLY = /^\s*(?:\[[A-Z_]+\]\s*)+$/;

function textRedactor(names: RedactionNames) {
  const persons = new Set(names.personNames ?? []), organisations = new Set(names.organisationNames ?? []);
  const counterpartyNames: CounterpartyName[] = names.counterpartyNames.map((name) =>
    persons.has(name) ? { name, kind: "person" } : organisations.has(name) ? { name, kind: "organisation" } : name);
  const redactor: Redactor = createRedactor({ identifiers: "outbound", text: "preserve", ownerNames: names.ownerNames,
    counterpartyNames, personNames: true, digitRunsInWords: true });
  // Ledgers repeat the same strings (statuses, categories, accounts) many times.
  const cache = new Map<string, string>();
  return (value: string) => {
    if (!/[\p{L}\p{N}]/u.test(value)) return value;
    let result = cache.get(value);
    if (result === undefined) {
      result = redactor.text(value);
      if (cache.size > 100_000) cache.clear();
      cache.set(value, result);
    }
    return result;
  };
}

/** Counterparty-field values in a result that the ledger's name list lacks
 * (a workbook preview, for example). */
function unknownCounterparties(value: unknown, known: Set<string>, found = new Set<string>(), key?: string): Set<string> {
  if (typeof value === "string") { if (key !== undefined && COUNTERPARTY_KEY.test(key) && value.trim() && !known.has(value)) found.add(value); }
  else if (Array.isArray(value)) value.forEach((item) => unknownCounterparties(item, known, found, key));
  else if (value && typeof value === "object") for (const [name, item] of Object.entries(value)) unknownCounterparties(item, known, found, name);
  return found;
}

type FieldRedactor = (key: string | undefined, value: string) => string;

function fieldRedactor(text: (value: string) => string): FieldRedactor {
  return (key, value) => {
    if ((key !== undefined && OPAQUE_KEY.test(key)) || ISO_DATE.test(value)) return value;
    if (key !== undefined && COUNTERPARTY_KEY.test(key) && value.trim() && !PLACEHOLDER_ONLY.test(value)) return COUNTERPARTY_PLACEHOLDER;
    return text(value);
  };
}

function walker(text: (value: string) => string, field: FieldRedactor) {
  const visit = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") return field(key, value);
    if (Array.isArray(value)) return value.map((item) => visit(item, key));
    if (value && typeof value === "object") {
      // Field names stay; keys that carry data (a category, a month, a name) are redacted like values.
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [FIELD_NAME.test(name) || ISO_DATE.test(name) ? name : text(name), visit(item, name)]));
    }
    return value;
  };
  return visit;
}

export function createOutputRedactor(names: RedactionNames): OutputRedactor {
  const known = new Set(names.counterpartyNames);
  const text = textRedactor(names), field = fieldRedactor(text), visit = walker(text, field);
  return {
    value(value) {
      const extra = unknownCounterparties(value, known);
      if (!extra.size) return visit(value);
      const widened = textRedactor({ ...names, counterpartyNames: [...names.counterpartyNames, ...extra] });
      return walker(widened, fieldRedactor(widened))(value);
    },
    field,
    text,
  };
}
