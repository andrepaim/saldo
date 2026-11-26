import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { prepareLedger, readLedger, runBeforeSql, runTypeScript } from "./fixtures/sync-harness.js";
import { SYNC_SCENARIOS } from "./fixtures/sync-scenarios.js";

// Parity with the Python importer this port replaced. Before it was deleted,
// both importers ran every scenario below from the same recorded responses
// and clock and left identical ledgers; sync-parity-expected.json is what the
// Python importer produced. The port must keep producing it, apart from two
// deliberate differences: it asks Pluggy for one day more than the old
// cutoff (B9), a failed run stores a code instead of response text (L5),
// so failed runs' error text is masked here and checked separately, and a full
// run keeps history older than what Pluggy returned (B3), which the Python
// importer deleted; those rows are listed in the scenario as keptByPort.
// The port also reads a card transaction's bill from creditCardMetadata.billId
// (B33), falling back to a top-level billId. The recorded card transaction
// carries only the top-level field, which both importers read, so B33 leaves
// these ledgers unchanged; the real payload shape is tested in sync.test.ts.
//
// The views are not sync's and change with the schema, so the views hash is
// left out and the recorded schema is not compared; a table a later migration
// adds is ignored. A later migration that changes a recorded table's columns
// needs this fixture re-recorded from the port, after reviewing the diff.
const EXPECTED = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "fixtures/sync-parity-expected.json"), "utf8")) as Record<string, {
  runs: Array<{ succeeded: boolean; requests: string[]; sleepsSeconds: number[]; tables: Record<string, string[]> }>;
}>;

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-sync-parity-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const dayBefore = (date: string) => { const value = new Date(`${date}T00:00:00Z`); value.setUTCDate(value.getUTCDate() - 1); return value.toISOString().slice(0, 10); };
/** The Python importer's request, as the port makes it: a day earlier (B9). */
const asPortRequests = (requests: string[]) => requests.map((request) => request.replace(/ dateFrom=(\d{4}-\d{2}-\d{2})$/, (_match, date: string) => ` dateFrom=${dayBefore(date)}`)).sort();

/** Derived state the port writes at the end of a sync and the Python
 * importer left to the next open of the database (C5): rows it adds there are
 * not compared (nor their row counters), but every recorded row must still be
 * present. */
const DERIVED = ["account_balance_snapshots", "investment_balance_snapshots", "categories"];

/** The recorded tables only, without the views hash, the bookkeeping rows of
 * migrations added after the recording, or derived rows the port adds. */
function comparable(tables: Record<string, string[]>, recorded: Record<string, string[]>) {
  const added = (name: string, row: string) => (name === "schema_migrations" || DERIVED.includes(name)) && !recorded[name].includes(row)
    || name === "sqlite_sequence" && DERIVED.some((table) => row.startsWith(`'${table}'|`));
  return Object.fromEntries(Object.keys(recorded).map((name) => [name, (tables[name] ?? [])
    .filter((row) => !row.startsWith("'core_views_sha256'|"))
    .filter((row) => !added(name, row))]));
}

describe("sync parity with the Python importer", () => {
  for (const scenario of SYNC_SCENARIOS) {
    it(scenario.name, async () => {
      const expected = EXPECTED[scenario.name];
      assert.ok(expected, "recorded result exists");
      assert.equal(expected.runs.length, scenario.runs.length);
      const file = path.join(scratch, `${scenario.schema}-${Math.random().toString(36).slice(2)}.db`);
      prepareLedger(file, scenario);
      for (const [index, run] of scenario.runs.entries()) {
        const recorded = expected.runs[index];
        runBeforeSql(file, run);
        const kept = (readLedger(file).tables.transactions ?? []).filter((row) => run.keptByPort?.some((id) => row.startsWith(`'${id}'|`)));
        assert.equal(kept.length, run.keptByPort?.length ?? 0, `run ${index}: rows the port keeps exist before the run`);
        const port = await runTypeScript(file, run);
        assert.equal(port.ok, recorded.succeeded, `run ${index}: ${port.ok ? "succeeded" : String(port.error)}`);
        assert.equal(port.ok, !run.expectFailure);
        const requests = port.requests.map((request) => `${request.key}${request.dateFrom ? ` dateFrom=${request.dateFrom}` : ""}`).sort();
        assert.deepEqual(requests, asPortRequests(recorded.requests), `run ${index}: requests`);
        assert.deepEqual(port.sleeps, recorded.sleepsSeconds.map((seconds) => seconds * 1000), `run ${index}: retry waits`);
        const expectedTables = kept.length ? { ...recorded.tables, transactions: [...recorded.tables.transactions, ...kept].sort() } : recorded.tables;
        assert.deepEqual(comparable(readLedger(file, { maskErrors: true }).tables, recorded.tables), comparable(expectedTables, recorded.tables), `run ${index}: ledger`);
        if (!port.ok) {
          const db = readLedger(file).tables.sync_runs.at(-1) ?? "";
          assert.match(db, /'failed'\|'\["item-alpha","item-beta"\]'\|'PLUGGY_HTTP_ERROR \(HTTP 500\)'$/, "a failed run stores a code and status only");
        }
      }
    });
  }
});
