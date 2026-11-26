// Read commands open the ledger read-only (T2.6, C5). They never migrate, seed
// categories, capture balance snapshots or materialize a plan month; a ledger
// whose schema is behind must be migrated explicitly with `saldo migrate`.
// Every name and amount is invented.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { openEngineDatabase } from "@saldo/engine/database";
import { ensurePlanMonth } from "@saldo/engine/plan";

const directories: string[] = [];
const scratch = () => { const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-read-only-")); directories.push(directory); return directory; };
afterEach(() => { while (directories.length) { const directory = directories.pop()!; fs.chmodSync(directory, 0o700); fs.rmSync(directory, { recursive: true, force: true }); } });

const CLIS = { full: "dist/src/cli/index.js", core: "packages/core/dist/src/cli/index.js", engine: "packages/engine/dist/src/cli/index.js" };

function run(file: string, args: string[], cli = CLIS.full) {
  const home = path.dirname(file);
  return spawnSync(process.execPath, [cli, "--database", file, ...args], {
    encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, SALDO_HOME: home, TZ: "UTC" },
  });
}

const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const siblings = (file: string) => ["-wal", "-shm", "-journal"].filter((suffix) => fs.existsSync(file + suffix) && fs.statSync(file + suffix).size > 0 && suffix !== "-shm");

/** A migrated ledger with one account whose balance has no snapshot yet and
 * whose category is not in the category list, so any open-time write shows
 * up in the file, plus an existing plan month. */
function ledger() {
  const file = path.join(scratch(), "finance.db");
  const db = openEngineDatabase(file);
  db.exec(`
    INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-20T12:00:00.000Z');
    INSERT INTO accounts (id, item_id, type, name, balance, raw_json, synced_at) VALUES ('account', 'item', 'BANK', 'Checking', 250, '{}', '2026-08-20T12:00:00.000Z');
    INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at)
      VALUES ('tx-1', 'account', '2026-08-12T10:00:00.000Z', 'Mercado Fictício', -12.5, 'Groceries', 'DEBIT', 'POSTED', '{}', '2026-08-20T12:00:00.000Z');
    INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES ('2026-08-20T11:59:00.000Z', '2026-08-20T12:00:00.000Z', 'completed', '["item"]');
  `);
  ensurePlanMonth(db, "2026-08");
  db.close();
  return file;
}

describe("read-only opens", () => {
  it("leave the database file byte-identical after overview, status, plan show and query", () => {
    const file = ledger();
    const before = hash(file);
    const queryFile = path.join(path.dirname(file), "query.sql");
    fs.writeFileSync(queryFile, "SELECT COUNT(*) AS n FROM transactions");
    for (const args of [["--json", "overview"], ["--json", "status"], ["--json", "plan", "show", "--month", "2026-08"], ["--json", "query", "run", "--file", queryFile], ["--json", "transaction", "list"], ["--json", "batch", "list"], ["--json", "reattach", "list"]]) {
      const result = run(file, args);
      assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
      assert.equal(hash(file), before, `${args.join(" ")} changed the database file`);
      assert.deepEqual(siblings(file), [], `${args.join(" ")} left pending writes`);
    }
  });

  it("succeed against a database file the owner made read-only (chmod 400)", () => {
    const file = ledger();
    fs.chmodSync(file, 0o400);
    for (const cli of Object.values(CLIS)) {
      for (const args of [["--json", "status"], ["--json", "overview"], ["--json", "category", "list"]]) {
        const result = run(file, args, cli);
        assert.equal(result.status, 0, `${cli} ${args.join(" ")}: ${result.stderr}`);
      }
    }
    assert.equal(run(file, ["--json", "plan", "show", "--month", "2026-08"]).status, 0);
  });

  it("refuse, without migrating, a database whose schema is behind, until `saldo migrate` runs", () => {
    const file = ledger();
    const db = openEngineDatabase(file);
    db.prepare("DELETE FROM schema_migrations WHERE owner='core' AND version=(SELECT MAX(version) FROM schema_migrations WHERE owner='core')").run();
    db.close();
    const before = hash(file);
    const result = run(file, ["--json", "overview"]);
    assert.notEqual(result.status, 0);
    assert.match(JSON.parse(result.stderr).error.message, /schema is behind.*saldo migrate/);
    const queryFile = path.join(path.dirname(file), "query.sql");
    fs.writeFileSync(queryFile, "SELECT 1 AS one");
    for (const args of [["--json", "status"], ["--json", "plan", "show", "--month", "2026-08"], ["--json", "query", "run", "--file", queryFile]]) {
      const refused = run(file, args);
      assert.equal(refused.status, 4, `${args.join(" ")}: ${refused.stderr}`);
      assert.match(JSON.parse(refused.stderr).error.message, /saldo migrate/);
    }
    assert.equal(hash(file), before);

    const migrated = run(file, ["migrate"]);
    assert.equal(migrated.status, 0, migrated.stderr);
    assert.equal(run(file, ["--json", "overview"]).status, 0);
  });

  it("let a missing plan month still be created by plan show, which then writes", () => {
    const file = ledger();
    const before = hash(file);
    const result = run(file, ["--json", "plan", "show", "--month", "2026-09"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).month, "2026-09");
    assert.notEqual(hash(file), before);
  });

  it("report a missing database instead of creating it", () => {
    const file = path.join(scratch(), "absent.db");
    const result = run(file, ["--json", "status"]);
    assert.notEqual(result.status, 0);
    assert.match(JSON.parse(result.stderr).error.message, /No Saldo database/);
    assert.equal(fs.existsSync(file), false);
  });
});
