import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { connectDatabase, type SqliteDatabase } from "@saldo/core/database";
import { applyMigrations, coreMigrations, listMigrations, type MigrationSet } from "@saldo/core/migrations";
import { engineMigrations, migrateEngineDatabase, openEngineDatabase } from "@saldo/engine/database";
import { getPlan } from "@saldo/engine/plan";

// Replay actual prefixes with the production runner, including the guarded
// ALTER statements. Deleting migration receipts on a current DB would leave
// its newer columns and tables in place and miss upgrade-only failures.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-migration-replay-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

function prefixes(set: MigrationSet) {
  const files = listMigrations(set);
  return Array.from({ length: files.length + 1 }, (_, version) => {
    const directory = path.join(scratch, set.owner, String(version));
    fs.mkdirSync(directory, { recursive: true });
    for (const { file } of files.slice(0, version)) fs.copyFileSync(file, path.join(directory, path.basename(file)));
    return { ...set, directory };
  });
}

const core = prefixes(coreMigrations);
const engine = prefixes(engineMigrations);
const schema = (db: SqliteDatabase) => db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all();
const changes = (db: SqliteDatabase) => db.prepare("SELECT total_changes()").pluck().get();
const fresh = openEngineDatabase(":memory:");
const expectedSchema = schema(fresh);
fresh.close();

function seed(db: SqliteDatabase, coreVersion: number, engineVersion: number) {
  if (!coreVersion) return;
  applyMigrations(db, core[1]);
  db.exec(`
    CREATE VIEW classified_transactions AS SELECT id, amount FROM transactions;
    INSERT INTO schema_metadata (key,value) VALUES ('core_views_sha256','outdated');
    INSERT INTO items (id,raw_json,synced_at) VALUES ('sample','{}','2026-08-02');
    INSERT INTO accounts (id,item_id,name,type,currency_code,raw_json,synced_at)
      VALUES ('card','sample','Test card','CREDIT','BRL','{}','2026-08-02');
    INSERT INTO bills (id,account_id,due_date,total_amount,raw_json,synced_at)
      VALUES ('bill','card','2026-08-20',27.50,'{}','2026-08-02');
    INSERT INTO transactions (id,account_id,transaction_date,amount,description,transaction_type,status,raw_json,synced_at)
      VALUES ('purchase','card','2026-08-01',27.50,'Sample market','DEBIT','POSTED','{"creditCardMetadata":{"billId":"bill"}}','2026-08-02');
    INSERT INTO categories (name,source,created_at) VALUES ('Groceries','user','2026-08-02');
    INSERT INTO local_rules (description_key,category,created_at) VALUES ('sample market','Groceries','2026-08-02');
    INSERT INTO transaction_overrides (transaction_id,classification,category_name,note,updated_at)
      VALUES ('purchase','expense','Groceries','Weekly shop','2026-08-02');
    INSERT INTO change_batches (id,title,source,status,created_at) VALUES ('batch','Review','cli','applied','2026-08-02');
  `);
  applyMigrations(db, core[coreVersion]);
  if (!engineVersion) return;
  applyMigrations(db, engine[1]);
  db.exec(`
    INSERT INTO plan_months (month,model_version,created_at) VALUES ('2026-08',2,'2026-08-02');
    INSERT INTO plan_month_lines (id,month,name,direction,scope,mode,baseline_amount,current_amount,created_at,updated_at)
      VALUES ('line','2026-08','Market','expense','household','fixed',50,45,'2026-08-02','2026-08-03');
    INSERT INTO plan_transaction_assignments (transaction_id,month,line_id,created_at)
      VALUES ('purchase','2026-08','line','2026-08-03');
  `);
  if (engineVersion >= 3) {
    applyMigrations(db, engine[3]);
    db.exec(`INSERT INTO manual_review_promotion_runs
      (id,workspace_id,high_water_rowid,plan_hash,status,batch_id,created_at)
      VALUES ('review','sample',1,'fixture','applied','batch','2026-08-03')`);
  }
  applyMigrations(db, engine[engineVersion]);
}

const uid = (db: SqliteDatabase, table: "categories" | "local_rules") => db.prepare(`SELECT uid FROM ${table}`).pluck().get();

function assertPreserved(db: SqliteDatabase, engineVersion: number) {
  assert.deepEqual(db.prepare(`SELECT t.id, t.amount, t.bill_id, t.effective_category, t.classification, o.note
    FROM classified_transactions t JOIN transaction_overrides o ON o.transaction_id=t.id`).all(),
  [{ id: "purchase", amount: 27.5, bill_id: "bill", effective_category: "Groceries", classification: "expense", note: "Weekly shop" }]);
  for (const table of ["categories", "local_rules"] as const) {
    assert.match(String(uid(db, table)), /^[0-9a-f]{32}$/);
  }
  assert.deepEqual(db.prepare("SELECT status,rules_json FROM change_batches WHERE id='batch'").get(), { status: "applied", rules_json: "[]" });
  if (engineVersion >= 3) {
    assert.deepEqual(db.prepare("SELECT owner FROM change_batch_guards WHERE batch_id='batch'").pluck().all(), ["review-promotion:review"]);
  }
  if (engineVersion) {
    const plan = getPlan(db, "2026-08");
    assert.equal(plan.lines.length, 1);
    const line = plan.lines[0];
    assert.deepEqual([line.id, line.baselineAmount, line.currentAmount, line.actual], ["line", 50, 45, 27.5]);
    assert.equal(line.matchedTransactions[0].planMatch, "manual");
    assert.equal(plan.reconciliation.difference, 0);
  }
}

describe("synthetic ledger migration replay", () => {
  for (const coreVersion of core.keys()) {
    for (const engineVersion of engine.keys()) {
      // Engine 4 writes core 2's guard table. The engine never ships alone.
      if ((!coreVersion && engineVersion) || (coreVersion < 2 && engineVersion >= 4)) continue;
      it(`upgrades core ${coreVersion}, engine ${engineVersion} without losing data or replaying writes`, () => {
        const db = connectDatabase(":memory:");
        try {
          seed(db, coreVersion, engineVersion);
          const ruleId = coreVersion >= 9 ? uid(db, "local_rules") : undefined;
          const categoryId = coreVersion >= 10 ? uid(db, "categories") : undefined;
          const expected = [...listMigrations(coreMigrations).slice(coreVersion), ...listMigrations(engineMigrations).slice(engineVersion)]
            .map(({ owner, version, name }) => ({ owner, version, name }));
          assert.deepEqual(migrateEngineDatabase(db), { applied: expected, views: "applied" });
          if (coreVersion >= 9) assert.equal(uid(db, "local_rules"), ruleId);
          if (coreVersion >= 10) assert.equal(uid(db, "categories"), categoryId);
          assert.deepEqual(schema(db), expectedSchema);
          assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
          assert.deepEqual(db.pragma("foreign_key_check"), []);
          if (coreVersion) assertPreserved(db, engineVersion);
          const written = changes(db);
          assert.deepEqual(migrateEngineDatabase(db), { applied: [], views: "unchanged" });
          assert.equal(changes(db), written);
        } finally { db.close(); }
      });
    }
  }
});
