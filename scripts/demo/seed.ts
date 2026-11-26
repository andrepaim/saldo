// Seed a complete Saldo home with the fake demo ledger.
//
//   npm run demo:seed -- --out <dir> [--synced-at <ISO timestamp>|now]
//
// The ledger goes through the importer `saldo sync` runs: the generated
// Pluggy responses are served to Saldo's own Pluggy client by an in-process
// fetch (no network), and runSync writes them. Nothing is inserted into a
// table directly. Every run writes the same ledger; only the wall-clock
// bookkeeping Saldo keeps itself (when migrations ran, when categories were
// first seen) differs between runs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { openEngineDatabase } from "@saldo/engine/database";
import { parsePythonJson, PluggyClient } from "@saldo/core/pluggy";
import { runSync, syncTimestamp, type SyncResult } from "@saldo/core/sync";
import { buildDemoLedger, DEFAULT_SYNCED_AT } from "./ledger.js";
import { demoFetch } from "./pluggy-stub.js";

export class DemoSeedError extends Error {}

/** Where the demo may go: a new or empty directory, never a real Saldo home. */
export function checkOutputDirectory(out: string, home = os.homedir()): string {
  const target = path.resolve(out);
  // The real Saldo home and the developer sandbox, as written and with the
  // home directory's own symlinks resolved. Nothing under them is touched:
  // the path is refused before any file under it is looked at.
  const realHome = fs.existsSync(home) ? fs.realpathSync(home) : home;
  const forbidden = [...new Set([home, realHome])].flatMap((base) => [path.join(base, ".saldo"), path.join(base, ".saldo-sandbox")]);
  const refuse = (candidate: string) => {
    const root = forbidden.find((entry) => candidate === entry || candidate.startsWith(`${entry}${path.sep}`));
    if (root) throw new DemoSeedError(`Refusing to write the demo ledger under ${root}.`);
  };
  refuse(target);
  // Then follow symlinks through the deepest part of the path that exists.
  let existing = target, rest: string[] = [];
  while (!fs.existsSync(existing)) { rest = [path.basename(existing), ...rest]; existing = path.dirname(existing); }
  const resolved = path.join(fs.realpathSync(existing), ...rest);
  refuse(resolved);
  if (fs.existsSync(resolved)) {
    if (!fs.statSync(resolved).isDirectory()) throw new DemoSeedError(`${resolved} exists and is not a directory.`);
    if (fs.readdirSync(resolved).length) throw new DemoSeedError(`${resolved} is not empty; give a new or empty directory.`);
  }
  return resolved;
}

export interface SeedOptions {
  out: string;
  /** When the sync ran (an ISO timestamp). Defaults to a fixed instant just
   * after the last transaction, so two seeds write the same ledger. */
  syncedAt?: string;
}

export interface SeedResult { home: string; databasePath: string; sync: SyncResult }

export async function seedDemoLedger(options: SeedOptions): Promise<SeedResult> {
  const home = checkOutputDirectory(options.out);
  const syncedAt = new Date(options.syncedAt ?? DEFAULT_SYNCED_AT);
  if (Number.isNaN(syncedAt.valueOf())) throw new DemoSeedError(`--synced-at must be an ISO timestamp or "now", received: ${options.syncedAt}`);
  const ledger = buildDemoLedger(syncedAt.toISOString());

  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  const databasePath = path.join(home, "finance.db");
  // The full CLI's open: core and engine migrations, then the views.
  const db = openEngineDatabase(databasePath);
  try {
    const client = new PluggyClient({ apiKey: "demo-offline", fetchImpl: demoFetch(ledger), parseJson: parsePythonJson, sleep: async () => undefined });
    // started_at (every synced_at), then completed_at a few seconds later.
    const clock = [syncTimestamp(syncedAt), syncTimestamp(new Date(syncedAt.valueOf() + 4_250))];
    const sync = await runSync({
      db, client, itemIds: ledger.items.map((entry) => String(entry.item.id)), incremental: true,
      timestamp: () => clock.length > 1 ? clock.shift()! : clock[0],
    });
    db.pragma("wal_checkpoint(TRUNCATE)");
    return { home, databasePath, sync };
  } finally {
    db.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string" }, "synced-at": { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help || !values.out) {
    process.stdout.write("Usage: npm run demo:seed -- --out <new-or-empty-dir> [--synced-at <ISO timestamp>|now]\n");
    process.exit(values.help ? 0 : 2);
  }
  // npm runs scripts from the repository root; a relative --out means the caller's directory.
  const out = path.resolve(process.env.INIT_CWD ?? process.cwd(), values.out);
  const syncedAt = values["synced-at"] === "now" ? new Date().toISOString() : values["synced-at"];
  try {
    const { home, sync } = await seedDemoLedger({ out, syncedAt });
    process.stdout.write([
      `Demo ledger written to ${home}`,
      `  mode: ${sync.mode}`,
      ...Object.entries(sync.counts).filter(([, count]) => count > 0).map(([key, count]) => `  ${key}: ${count}`),
      "",
      `Try: SALDO_HOME=${home} saldo status`,
      "",
    ].join("\n"));
  } catch (error) {
    process.stderr.write(`demo:seed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(error instanceof DemoSeedError ? 2 : 1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
