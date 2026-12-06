import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { connectDatabase, type SqliteDatabase } from "../../src/database.js";
import { migrateDatabase } from "../../src/migrations.js";
import { parsePythonJson, PluggyClient } from "../../src/pluggy.js";
import { runSync, type SyncResult } from "../../src/sync.js";
import { jsonBody, requestKey, type RecordedResponse, type SyncRunSpec, type SyncScenario } from "./sync-scenarios.js";

export const LEGACY_SCHEMA = path.resolve(import.meta.dirname, "schema-v5.sql");

export interface EncodedResponse { status: number; text: string; headers: Record<string, string>; network?: boolean; hook?: string }

export function encodeResponses(responses: SyncRunSpec["responses"]): Record<string, EncodedResponse[]> {
  const encode = (response: RecordedResponse & { hook?: string }): EncodedResponse => ({
    status: response.status ?? 200,
    text: response.text ?? (response.body === undefined ? "" : jsonBody(response.body)),
    headers: response.headers ?? {},
    ...(response.network ? { network: true } : {}),
    ...(response.hook ? { hook: response.hook } : {}),
  });
  return Object.fromEntries(Object.entries(responses).map(([key, value]) => [key, (Array.isArray(value) ? value : [value]).map(encode)]));
}

export interface RecordedRequest { key: string; dateFrom: string | null }

/** A fetch that answers from recorded responses and records each request. */
export function stubFetch(responses: Record<string, EncodedResponse[]>, requests: RecordedRequest[], onHook?: (hook: string) => void): typeof fetch {
  const queues = Object.fromEntries(Object.entries(responses).map(([key, value]) => [key, [...value]]));
  return (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    const key = requestKey(decodeURIComponent(url.pathname), [...url.searchParams.entries()]);
    requests.push({ key, dateFrom: url.searchParams.get("dateFrom") });
    const dateFrom = url.searchParams.get("dateFrom");
    const queue = (dateFrom ? queues[`${key}#dateFrom=${dateFrom}`] : undefined) ?? queues[key];
    if (!queue?.length) throw new Error(`no recorded response for ${key}`);
    const response = queue.length > 1 ? queue.shift()! : queue[0];
    if (response.hook) onHook?.(response.hook);
    if (response.network) throw new TypeError("fetch failed");
    return new Response(response.text, { status: response.status, headers: response.headers });
  }) as typeof fetch;
}

/** A ledger file in the scenario's starting state. */
export function prepareLedger(file: string, scenario: SyncScenario) {
  const db = connectDatabase(file);
  try {
    if (scenario.schema === "legacy") db.exec(fs.readFileSync(LEGACY_SCHEMA, "utf8"));
    else migrateDatabase(db);
    for (const sql of scenario.seed) db.exec(sql);
  } finally { db.close(); }
}

export function runBeforeSql(file: string, run: SyncRunSpec) {
  if (!run.before?.length) return;
  const db = connectDatabase(file);
  try { for (const sql of run.before) db.exec(sql); } finally { db.close(); }
}

export interface TsRunReport { ok: boolean; error?: unknown; result?: SyncResult; requests: RecordedRequest[]; sleeps: number[]; hooks: Array<Record<string, string>> }

/** Hooks: "interrupt" aborts the run as Ctrl-C does; "concurrentWrite" has
 * another connection write to the ledger without waiting for a lock. */
function hookHandler(file: string, controller: AbortController, hooks: TsRunReport["hooks"]) {
  return (hook: string) => {
    if (hook === "interrupt") {
      controller.abort();
      throw new DOMException("The operation was aborted", "AbortError");
    }
    if (hook === "concurrentWrite") {
      const other = new Database(file, { timeout: 0 });
      try {
        other.prepare("INSERT INTO categories (name, source, created_at) VALUES ('Concurrent', 'user', 'now')").run();
        hooks.push({ concurrentWrite: "ok" });
      } catch (error) {
        hooks.push({ concurrentWrite: error instanceof Error ? error.message : String(error) });
      } finally { other.close(); }
    }
  };
}

/** One recorded run through the TypeScript importer (core migrations only,
 * as the Python importer applied). */
export async function runTypeScript(file: string, run: SyncRunSpec): Promise<TsRunReport> {
  const requests: RecordedRequest[] = [], sleeps: number[] = [], hooks: TsRunReport["hooks"] = [];
  const db = connectDatabase(file);
  try {
    migrateDatabase(db);
    const clock = [...run.clock];
    const controller = new AbortController();
    const client = new PluggyClient({
      apiKey: "parity-test-key", fetchImpl: stubFetch(encodeResponses(run.responses), requests, hookHandler(file, controller, hooks)),
      sleep: async (milliseconds) => { sleeps.push(milliseconds); }, parseJson: parsePythonJson, signal: controller.signal,
    });
    try {
      const result = await runSync({
        db, client, itemIds: run.itemIds, incremental: run.incremental, lookbackDays: run.lookbackDays ?? 7, since: run.since ?? null,
        signal: controller.signal,
        timestamp: () => { const next = clock.shift(); if (!next) throw new Error("clock exhausted"); return next; },
      });
      return { ok: true, result, requests, sleeps, hooks };
    } catch (error) {
      return { ok: false, error, requests, sleeps, hooks };
    }
  } finally { db.close(); }
}

/** Every table's rows as SQL literals (quote() keeps the storage class),
 * sorted, plus the schema. schema_migrations.applied_at is the wall clock and
 * the uid of a category or rule is random (migrations 0009 and 0010), so they
 * are left out; with maskErrors, so is the text of failed runs' errors. */
export function dumpLedger(db: SqliteDatabase, options: { maskErrors?: boolean } = {}) {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
  const dump: Record<string, string[]> = {};
  for (const table of tables) {
    const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((row) => row.name)
      .filter((column) => !(table === "schema_migrations" && column === "applied_at") && !((table === "categories" || table === "local_rules") && column === "uid"));
    const select = columns.map((column) => (options.maskErrors && table === "sync_runs" && column === "error")
      ? `CASE WHEN status='failed' THEN '<failed>' ELSE quote("error") END`
      : `quote("${column}")`).join(" || '|' || ");
    dump[table] = (db.prepare(`SELECT ${select} AS row FROM "${table}"`).all() as Array<{ row: string }>).map((row) => row.row).sort();
  }
  const schema = (db.prepare("SELECT type || ' ' || name || ': ' || COALESCE(sql, '') AS entry FROM sqlite_master ORDER BY type, name").all() as Array<{ entry: string }>).map((row) => row.entry);
  return { schema, tables: dump };
}

export function readLedger(file: string, options: { maskErrors?: boolean } = {}) {
  const db = connectDatabase(file);
  try { return dumpLedger(db, options); } finally { db.close(); }
}
