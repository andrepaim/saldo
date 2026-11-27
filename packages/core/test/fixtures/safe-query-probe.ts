import { createRequire } from "node:module";
import path from "node:path";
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
  // Opening an in-memory database fails, as it would when memory runs out;
  // the native constructor is the only place better-sqlite3 lets that be seen.
  const root = path.dirname(createRequire(import.meta.url).resolve("better-sqlite3/package.json"));
  const addon = createRequire(path.join(root, "package.json"))("bindings")({ bindings: "better_sqlite3.node", module_root: root });
  const Native = addon.Database;
  addon.Database = function (...args: unknown[]) {
    if (args[2] === true) throw Object.assign(new Error("out of memory"), { code: "SQLITE_NOMEM" });
    return new Native(...args);
  };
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
