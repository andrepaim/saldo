import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createCategory } from "@saldo/core/categories";
import { applySingleChange, getChangeBatch, listChangeBatchGuards, undoChangeBatch } from "@saldo/core/changes";
import type { SqliteDatabase } from "@saldo/core/database";
import { SaldoError } from "@saldo/core/errors";
import { MATERIALIZATION_GUARD_MESSAGE, materializationGuardOwner, PROMOTION_GUARD_MESSAGE, promotionGuardOwner, REVIEW_GUARD_MESSAGE, reviewGuardOwner } from "../src/batch-guards.js";
import { enqueueClassification, getClassificationReview, processNextClassification, reviewClassification, undoClassificationReview } from "../src/classification.js";
import { migrateEngineDatabase, openEngineDatabase } from "../src/database.js";

const range = { from: "2026-08-01", to: "2026-08-31" };
const conflictWith = (message: string) => (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT" && error.message === message;
const guards = (db: SqliteDatabase) => db.prepare("SELECT batch_id AS batchId, owner, message FROM change_batch_guards ORDER BY created_at, rowid").all();

/** Forget engine migration 4 and every guard, as a ledger linked before guards existed. */
function beforeGuards(db: SqliteDatabase) {
  db.prepare("DELETE FROM change_batch_guards").run();
  db.prepare("DELETE FROM schema_migrations WHERE owner='engine' AND version=4").run();
}

describe("engine batch guards", () => {
  let db: SqliteDatabase;
  beforeEach(() => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-08-20')").run();
    db.prepare("INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Checking','{}','2026-08-20')").run();
    for (const name of ["Shopping", "Groceries"]) createCategory(db, name);
    const insert = db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
      VALUES (?,'bank','2026-08-12T12:00:00Z','Corner Market',-25,'BRL','Shopping','DEBIT','POSTED','{}','2026-08-20')`);
    for (const id of ["reviewed", "promoted", "materialized", "undone", "plain"]) insert.run(id);
  });
  afterEach(() => db.close());

  async function review(transactionId: string, requestKey: string) {
    enqueueClassification(db, range);
    while (await processNextClassification(db)) { /* synthetic fixture only */ }
    const proposal = getClassificationReview(db, range).proposals.find((row) => row.transactionId === transactionId)!;
    return reviewClassification(db, proposal.id, { requestKey, action: "correct",
      decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null } });
  }
  const batchOf = (reviewId: string) => (db.prepare("SELECT batch_id AS batchId FROM classification_reviews WHERE id=?").get(reviewId) as { batchId: string }).batchId;

  it("creates no guards on a fresh ledger with empty review and promotion journals", () => {
    assert.deepEqual(guards(db), []);
    beforeGuards(db);
    assert.deepEqual(migrateEngineDatabase(db).applied.map((row) => `${row.owner}:${row.version}`), ["engine:4"]);
    assert.deepEqual(guards(db), []);
  });

  it("backfills guards for links made before guards existed, and keeps promotion and materialization batches guarded", async () => {
    const reviewed = await review("reviewed", "backfill-review");
    const undone = await review("undone", "backfill-undone");
    undoClassificationReview(db, undone.id);
    const promoted = applySingleChange(db, "promoted", { category: "Groceries" }, "cli").id;
    const materialized = applySingleChange(db, "materialized", { category: "Groceries" }, "cli").id;
    const promotion = db.prepare(`INSERT INTO manual_review_promotion_runs (id,workspace_id,high_water_rowid,high_water_at,plan_hash,backup_path,status,batch_id,created_at,undone_at)
      VALUES (?,'fixture-workspace',1,NULL,'hash',NULL,?,?,?,NULL)`);
    promotion.run("run-applied", "applied", promoted, "2026-08-20T10:00:00.000Z");
    promotion.run("run-without-batch", "applied", null, "2026-08-20T10:01:00.000Z");
    promotion.run("run-vanished-batch", "applied", "batch-that-no-longer-exists", "2026-08-20T10:02:00.000Z");
    promotion.run("run-undone", "undone", applySingleChange(db, "plain", { note: "Undone promotion" }, "cli").id, "2026-08-20T10:03:00.000Z");
    const materialization = db.prepare(`INSERT INTO manual_review_materialization_runs (id,parent_run_id,batch_id,plan_hash,backup_path,status,created_at,undone_at)
      VALUES (?,?,?,'hash',NULL,?,'2026-08-20T11:00:00.000Z',NULL)`);
    materialization.run("child-applied", "run-applied", materialized, "applied");
    materialization.run("child-vanished-batch", "run-without-batch", "another-missing-batch", "applied");
    materialization.run("child-undone", "run-applied", applySingleChange(db, "plain", { note: "Undone child" }, "cli").id, "undone");

    beforeGuards(db);
    assert.deepEqual(migrateEngineDatabase(db).applied.map((row) => `${row.owner}:${row.version}`), ["engine:4"]);
    assert.deepEqual(guards(db), [
      { batchId: materialized, owner: materializationGuardOwner("child-applied"), message: MATERIALIZATION_GUARD_MESSAGE },
      { batchId: promoted, owner: promotionGuardOwner("run-applied"), message: PROMOTION_GUARD_MESSAGE },
      { batchId: batchOf(reviewed.id), owner: reviewGuardOwner(reviewed.id), message: REVIEW_GUARD_MESSAGE },
    ]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

    // The backfilled guards hold exactly as the old table checks did.
    assert.throws(() => undoChangeBatch(db, materialized), conflictWith(MATERIALIZATION_GUARD_MESSAGE));
    assert.throws(() => undoChangeBatch(db, promoted), conflictWith(PROMOTION_GUARD_MESSAGE));
    assert.throws(() => undoChangeBatch(db, batchOf(reviewed.id)), conflictWith(REVIEW_GUARD_MESSAGE));

    // Review's own undo path releases its guard.
    undoClassificationReview(db, reviewed.id);
    assert.equal(getChangeBatch(db, batchOf(reviewed.id))?.status, "undone");

    // Promotion and materialization were removed from the runtime (T3.E1).
    // Their guards are history: they stay, and a plain undo is still refused.
    assert.deepEqual(guards(db), [
      { batchId: materialized, owner: materializationGuardOwner("child-applied"), message: MATERIALIZATION_GUARD_MESSAGE },
      { batchId: promoted, owner: promotionGuardOwner("run-applied"), message: PROMOTION_GUARD_MESSAGE },
    ]);
    assert.throws(() => undoChangeBatch(db, materialized), conflictWith(MATERIALIZATION_GUARD_MESSAGE));
    assert.throws(() => undoChangeBatch(db, promoted), conflictWith(PROMOTION_GUARD_MESSAGE));
    assert.equal(getChangeBatch(db, promoted)?.status, "applied");
    assert.equal(getChangeBatch(db, materialized)?.status, "applied");
    // Reopening and migrating again changes nothing about them.
    assert.deepEqual(migrateEngineDatabase(db).applied, []);
    assert.equal(guards(db).length, 2);
  });

  it("keeps the old precedence when one batch carries more than one backfilled link", () => {
    const shared = applySingleChange(db, "promoted", { category: "Groceries" }, "cli").id;
    db.prepare(`INSERT INTO manual_review_promotion_runs (id,workspace_id,high_water_rowid,high_water_at,plan_hash,backup_path,status,batch_id,created_at,undone_at)
      VALUES ('run','fixture-workspace',1,NULL,'hash',NULL,'applied',?,'2026-08-20T10:00:00.000Z',NULL)`).run(shared);
    db.prepare(`INSERT INTO manual_review_materialization_runs (id,parent_run_id,batch_id,plan_hash,backup_path,status,created_at,undone_at)
      VALUES ('child','run',?,'hash',NULL,'applied','2026-08-20T09:00:00.000Z',NULL)`).run(shared);
    beforeGuards(db);
    migrateEngineDatabase(db);
    assert.throws(() => undoChangeBatch(db, shared), conflictWith(MATERIALIZATION_GUARD_MESSAGE));
    assert.throws(() => undoChangeBatch(db, shared, { owner: materializationGuardOwner("child") }), conflictWith(PROMOTION_GUARD_MESSAGE));
  });
});
