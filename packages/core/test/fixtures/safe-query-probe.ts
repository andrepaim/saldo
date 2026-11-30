import { registerHooks } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";

/** Runs the safe-query worker in this thread with better-sqlite3 observed, so a
 * test can commit a write between two of the snapshot's reads and can see
 * which connections the worker left open. `writeBefore` names a fragment of the
 * snapshot SQL; the first statement prepared with it triggers `writeSql`,
 * committed through a separate connection before that statement runs. */
export type ProbeData = { writeBefore?: string; writeSql?: string; failMemoryOpen?: boolean };

const { probe } = workerData as { probe: ProbeData };
if (probe.failMemoryOpen) {
  // The query module gets a driver whose in-memory open fails; everything else,
  // including the ledger connection it opens through the database module, is
  // the real driver.
  const failing = new URL("./memory-failing-sqlite.ts", import.meta.url).href;
  registerHooks({ resolve: (specifier, context, next) => specifier === "better-sqlite3" && context.parentURL?.endsWith("/src/query.ts") ? { url: failing, shortCircuit: true } : next(specifier, context) });
}
const writer = probe.writeSql ? new Database((workerData as { databasePath: string }).databasePath) : null;
const seen = new Set<Database.Database>();
let written = false;
const original = { prepare: Database.prototype.prepare, pragma: Database.prototype.pragma, exec: Database.prototype.exec };
Database.prototype.prepare = function (this: Database.Database, sql: string) {
  seen.add(this);
  if (writer && !written && probe.writeBefore && sql.includes(probe.writeBefore)) { written = true; original.exec.call(writer, probe.writeSql!); }
  return original.prepare.call(this, sql);
} as typeof original.prepare;
Database.prototype.pragma = function (this: Database.Database, ...args: Parameters<typeof original.pragma>) {
  seen.add(this);
  return original.pragma.apply(this, args);
} as typeof original.pragma;
Database.prototype.exec = function (this: Database.Database, sql: string) {
  seen.add(this);
  return original.exec.call(this, sql);
};
// The query module runs its worker body on import when workerData asks for it.
await import("../../src/query.js");
writer?.close();
parentPort?.postMessage({ type: "probe", written, connections: seen.size, open: [...seen].filter((db) => db.open).length });
