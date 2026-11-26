import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { openDatabase, type SqliteDatabase } from "@saldo/core/database";
import { diagnoseSaldo } from "@saldo/core/doctor";
import { openEngineDatabase } from "../src/database.js";
import { engineDoctorChecks } from "../src/doctor.js";

// The local checks of the full `saldo doctor`, in the order it listed them
// before the plan check moved out of core.
const FULL_LOCAL_ORDER = [
  "database.access", "database.integrity", "database.foreign_keys", "database.schema", "files.private_modes", "database.classified_view", "sync.latest",
  "items.local_state", "transactions.available", "overrides.integrity", "categories.integrity", "plans.integrity",
  "enrichments.integrity", "sync.missing_from_source", "overlays.detached", "overlays.reattachment", "changes.history", "config.pluggy",
];

const directories: string[] = [];
const scratch = () => { const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-engine-doctor-")); directories.push(directory); return directory; };
afterEach(() => { while (directories.length) fs.rmSync(directories.pop()!, { recursive: true, force: true }); });

function seed(db: SqliteDatabase) {
  db.prepare("INSERT INTO items (id, status, execution_status, raw_json, synced_at) VALUES ('item', 'UPDATED', 'SUCCESS', '{}', '2026-08-21T12:00:00.000Z')").run();
  db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', '{}', '2026-08-21T12:00:00.000Z')").run();
  db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at)
    VALUES ('one', 'bank', '2026-08-10T00:00:00.000Z', 'Market', -30, 'Food', 'DEBIT', 'POSTED', '{}', '2026-08-21T12:00:00.000Z')`).run();
  db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES ('2026-08-21T11:59:00.000Z', '2026-08-21T12:00:00.000Z', 'completed', '[\"item\"]')").run();
}
function planAssignment(db: SqliteDatabase, month: string) {
  db.prepare("INSERT INTO plan_months (month, created_at) VALUES ('2026-08', 'x')").run();
  db.prepare(`INSERT INTO plan_month_lines (id, month, name, direction, scope, mode, baseline_amount, current_amount, created_at, updated_at)
    VALUES ('line', '2026-08', 'Food', 'expense', 'household', 'variable', 100, 100, 'x', 'x')`).run();
  db.prepare("INSERT INTO plan_transaction_assignments (transaction_id, month, line_id, created_at) VALUES ('one', ?, 'line', 'x')").run(month);
}
const local = (databasePath: string) => diagnoseSaldo({ databasePath, mode: "local", now: new Date("2026-08-21T13:00:00.000Z"),
  configFile: path.join(path.dirname(databasePath), "missing"), environment: { PLUGGY_ITEM_IDS: "item" }, checks: engineDoctorChecks });
const plans = async (databasePath: string) => (await local(databasePath)).checks.find((entry) => entry.id === "plans.integrity");

describe("engine doctor checks", () => {
  it("list plans.integrity where core used to, and pass consistent plan assignments", async () => {
    const databasePath = path.join(scratch(), "finance.db");
    const db = openEngineDatabase(databasePath); seed(db); planAssignment(db, "2026-08"); db.close();
    const report = await local(databasePath);
    assert.deepEqual(report.checks.map((entry) => entry.id), FULL_LOCAL_ORDER);
    assert.deepEqual(report.checks.find((entry) => entry.id === "plans.integrity"),
      { id: "plans.integrity", status: "pass", summary: "Plan assignments agree with their transaction and plan months" });
  });

  it("fail with the count of assignments whose month disagrees", async () => {
    const databasePath = path.join(scratch(), "finance.db");
    const db = openEngineDatabase(databasePath); seed(db); planAssignment(db, "2026-07"); db.close();
    assert.deepEqual(await plans(databasePath), { id: "plans.integrity", status: "fail", summary: "1 plan assignment has inconsistent months",
      details: { inconsistent: 1 }, remediation: "Review the affected plan assignments before relying on plan totals." });
  });

  it("pass an assignment that follows a transaction moved to another planning month (B32)", async () => {
    const databasePath = path.join(scratch(), "finance.db");
    const db = openEngineDatabase(databasePath); seed(db);
    db.prepare("INSERT INTO plan_months (month, created_at) VALUES ('2026-09', 'x')").run();
    db.prepare(`INSERT INTO plan_month_lines (id, month, name, direction, scope, mode, baseline_amount, current_amount, created_at, updated_at)
      VALUES ('next', '2026-09', 'Food', 'expense', 'household', 'variable', 100, 100, 'x', 'x')`).run();
    db.prepare("INSERT INTO plan_transaction_months (transaction_id, month, updated_at) VALUES ('one', '2026-09', 'x')").run();
    db.prepare("INSERT INTO plan_transaction_assignments (transaction_id, month, line_id, created_at) VALUES ('one', '2026-09', 'next', 'x')").run();
    db.close();
    assert.equal((await plans(databasePath))?.status, "pass");
  });

  it("skip a ledger the engine has never migrated", async () => {
    const databasePath = path.join(scratch(), "finance.db");
    const db = openDatabase(databasePath); seed(db); db.close();
    assert.deepEqual(await plans(databasePath), { id: "plans.integrity", status: "skipped", summary: "This database has no plan tables" });
  });

  it("are registered by the engine CLI", () => {
    const databasePath = path.join(scratch(), "finance.db");
    const db = openEngineDatabase(databasePath); seed(db); db.close();
    const result = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "--json", "doctor", "--local", "--config", path.join(path.dirname(databasePath), "missing")],
      { cwd: path.resolve("."), encoding: "utf8", env: { ...process.env, PLUGGY_ITEM_IDS: "item" } });
    const ids = (JSON.parse(result.stdout) as { checks: Array<{ id: string }> }).checks.map((entry) => entry.id);
    assert.equal(ids.indexOf("plans.integrity"), ids.indexOf("categories.integrity") + 1);
  });
});
