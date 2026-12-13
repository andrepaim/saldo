import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrateEngineDatabase, openEngineDatabase } from "../src/database.js";
import { ensurePlanMonth, getPlan, initializePlan } from "../src/plan.js";

const storedVersion = (db: Database.Database, month: string) =>
  (db.prepare("SELECT model_version AS version FROM plan_months WHERE month=?").get(month) as { version: number }).version;
const engineVersions = (db: Database.Database) =>
  (db.prepare("SELECT version FROM schema_migrations WHERE owner='engine' ORDER BY version").all() as Array<{ version: number }>).map((row) => row.version);

function scratch() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-plan-version-"));
  return { directory, databasePath: path.join(directory, "fixture.db") };
}

describe("plan model version lifecycle", () => {
  it("inherits a category-based plan for later months even when it has only named items", () => {
    const db = openEngineDatabase(":memory:");
    try {
      initializePlan(db, "2026-08", [{
        name: "Salary", direction: "income", amount: 1000,
        matchRules: [{ category: "Salary" }],
      }]);
      assert.equal(getPlan(db, "2026-08").modelVersion, 2);

      ensurePlanMonth(db, "2026-09");
      assert.equal(getPlan(db, "2026-09").modelVersion, 2);
      assert.equal(storedVersion(db, "2026-09"), 2);
    } finally {
      db.close();
    }
  });

  it("repairs an existing legacy-tagged month that already has category buckets", () => {
    const { directory, databasePath } = scratch();
    try {
      const original = openEngineDatabase(databasePath);
      initializePlan(original, "2026-10", [{
        name: "Eating out", direction: "expense", amount: 500,
        mode: "variable", budgetCategory: "Eating out",
      }]);
      original.prepare("UPDATE plan_months SET model_version=1 WHERE month='2026-10'").run();
      // The repair is engine migration 2 and runs once, so model a ledger from
      // before that migration was recorded (it used to run on every open).
      original.prepare("DELETE FROM schema_migrations WHERE owner='engine' AND version=2").run();
      original.close();

      const repaired = openEngineDatabase(databasePath);
      try {
        assert.equal(storedVersion(repaired, "2026-10"), 2);
        assert.equal(getPlan(repaired, "2026-10").modelVersion, 2);
      } finally {
        repaired.close();
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  // Engine migration 5: plan model v1 was removed (T3.E2), so a ledger that
  // still has a v1 month is refused before the engine reads it.
  it("refuses to migrate a ledger with a plan model v1 month and applies no engine migration", () => {
    const { directory, databasePath } = scratch();
    try {
      const original = openEngineDatabase(databasePath);
      initializePlan(original, "2026-07", [{ name: "Salary", direction: "income", amount: 1000, matchRules: [{ category: "Salary" }] }]);
      ensurePlanMonth(original, "2026-08");
      original.prepare("UPDATE plan_months SET model_version=1 WHERE month='2026-07'").run();
      original.prepare("DELETE FROM schema_migrations WHERE owner='engine' AND version>=5").run();
      original.close();

      assert.throws(() => openEngineDatabase(databasePath).close(), /still has plan months on plan model v1.*No engine migration was applied/);

      const inspect = new Database(databasePath, { readonly: true });
      try {
        assert.deepEqual(engineVersions(inspect), [1, 2, 3, 4]);
        assert.equal(storedVersion(inspect, "2026-07"), 1);
        assert.equal(storedVersion(inspect, "2026-08"), 2);
      } finally {
        inspect.close();
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("passes on a ledger without plan model v1 months and is a no-op the second time", () => {
    const { directory, databasePath } = scratch();
    try {
      const original = openEngineDatabase(databasePath);
      initializePlan(original, "2026-07", [{ name: "Salary", direction: "income", amount: 1000, matchRules: [{ category: "Salary" }] }]);
      const before = original.prepare("SELECT * FROM plan_months ORDER BY month").all();
      original.prepare("DELETE FROM schema_migrations WHERE owner='engine' AND version>=5").run();
      original.close();

      const upgraded = openEngineDatabase(databasePath);
      try {
        assert.deepEqual(engineVersions(upgraded), [1, 2, 3, 4, 5, 6]);
        assert.deepEqual(upgraded.prepare("SELECT * FROM plan_months ORDER BY month").all(), before);
        assert.equal(upgraded.prepare("SELECT 1 FROM sqlite_temp_master WHERE type='trigger'").get(), undefined);
        const written = (upgraded.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
        assert.deepEqual(migrateEngineDatabase(upgraded), { applied: [], views: "unchanged" });
        assert.equal((upgraded.prepare("SELECT total_changes() AS n").get() as { n: number }).n, written);
      } finally {
        upgraded.close();
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
