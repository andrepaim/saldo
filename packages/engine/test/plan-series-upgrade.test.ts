import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { migrateEngineDatabase, openEngineDatabase } from "../src/database.js";
import { getPlan, updatePlanLine } from "../src/plan.js";

// Simulate a v5 ledger after an October future edit, with September never
// opened. The old engine stored the latest values directly on plan_series.
function legacyPlan() {
  const db = openEngineDatabase(":memory:");
  db.exec(`
    DROP TABLE plan_series_changes;
    DELETE FROM schema_migrations WHERE owner='engine' AND version=6;
    INSERT INTO plan_months (month,model_version,created_at) VALUES ('2026-08',2,'a'), ('2026-10',2,'b');
    INSERT INTO plan_series (id,name,direction,scope,mode,amount,due_day,match_rules_json,active_from,created_at,updated_at)
      VALUES ('rent','Lease','expense','household','fixed',750,5,'[{"description":"Landlord"}]','2026-08','a','c');
    INSERT INTO plan_month_lines (id,month,series_id,name,direction,scope,mode,baseline_amount,current_amount,
                                  due_day,match_rules_json,created_at,updated_at) VALUES
      ('aug','2026-08','rent','Rent','expense','household','fixed',500,500,NULL,'[]','a','a'),
      ('oct','2026-10','rent','Lease','expense','household','fixed',500,750,5,'[{"description":"Landlord"}]','b','c');
  `);
  const before = {
    id: "oct", month: "2026-10", seriesId: "rent", name: "Rent", direction: "expense", scope: "household",
    mode: "fixed", baselineAmount: 500, currentAmount: 500, dueDay: null, cadence: "monthly",
    cadenceMonthsJson: "[]", matchRulesJson: "[]", budgetCategory: null, sortOrder: 0,
  };
  const first = { ...before, name: "Lease", currentAmount: 700, dueDay: 5 };
  const after = { ...first, currentAmount: 750, matchRulesJson: JSON.stringify([{ description: "Landlord" }]) };
  const revision = db.prepare(`INSERT INTO plan_revisions (line_id, before_json, after_json, propagation, created_at)
    VALUES ('oct', ?, ?, 'future', 'c')`);
  revision.run(JSON.stringify(before), JSON.stringify(first));
  revision.run(JSON.stringify(first), JSON.stringify(after));
  return db;
}

describe("engine migration 6", () => {
  it("reconstructs recorded future edits per field without changing saved months or revisions", () => {
    const db = legacyPlan();
    try {
      const saved = () => ["plan_series", "plan_month_lines", "plan_revisions"].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
      const before = saved();
      migrateEngineDatabase(db);
      assert.deepEqual(saved(), before);
      const rent = (month: string) => getPlan(db, month).lines[0];
      const september = rent("2026-09");
      assert.deepEqual([september.name, september.currentAmount, september.dueDay, september.matchRules], ["Rent", 500, null, []]);
      updatePlanLine(db, "aug", { amount: 600, sortOrder: 4 }, "future");
      assert.equal(rent("2026-09").currentAmount, 600);
      for (const month of ["2026-10", "2026-11"]) {
        const line = rent(month);
        assert.deepEqual([line.name, line.currentAmount, line.dueDay, line.sortOrder, line.matchRules],
          ["Lease", 750, 5, 4, [{ description: "Landlord" }]]);
      }
      assert.deepEqual(migrateEngineDatabase(db).applied, []);
    } finally { db.close(); }
  });

  it("leaves a field with an incomplete history alone while restoring intact fields", () => {
    const db = legacyPlan();
    try {
      db.exec("UPDATE plan_revisions SET before_json=json_set(before_json,'$.currentAmount',650) WHERE id=2");
      migrateEngineDatabase(db);
      const september = getPlan(db, "2026-09").lines[0];
      assert.equal(september.currentAmount, 750);
      assert.equal(september.name, "Rent");
      assert.equal(getPlan(db, "2026-08").lines[0].currentAmount, 500);
    } finally { db.close(); }
  });
});
