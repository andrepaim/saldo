import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createCategory, deleteCategory, findCategory } from "@saldo/core/categories";
import { applyChangeBatch, createChangeBatch, undoChangeBatch } from "@saldo/core/changes";
import type { SqliteDatabase } from "@saldo/core/database";
import { engineMigrations, openEngineDatabase } from "../src/database.js";
import { createPlanLine, deletePlanLine, getPlan, updatePlanLine } from "../src/plan.js";

// Invented names only. A category a batch created stays on undo while the plan refers to it.
describe("categories the plan refers to", () => {
  let db: SqliteDatabase;
  beforeEach(() => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-08-20')").run();
    db.prepare("INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Checking','{}','2026-08-20')").run();
    db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,category_name,transaction_type,status,raw_json,synced_at)
      VALUES ('desk','bank','2026-08-12T12:00:00Z','Invented desk shop',-25,'Shopping','DEBIT','POSTED','{}','2026-08-20')`).run();
  });
  afterEach(() => db.close());

  const applied = () => {
    const draft = createChangeBatch(db, { title: "Desk", source: "cli", createCategories: ["Invented Desk"], changes: [{ transactionId: "desk", category: "Invented Desk" }] });
    return applyChangeBatch(db, draft.id).id;
  };

  it("undo keeps a category a plan budget names, and deleting it is refused", () => {
    const id = applied();
    createPlanLine(db, "2026-08", { name: "Invented desk budget", direction: "expense", amount: 100, budgetCategory: "invented desk" });
    assert.deepEqual(undoChangeBatch(db, id, { migrations: [engineMigrations] }).keptCategories, ["Invented Desk"]);
    assert.throws(() => deleteCategory(db, "Invented Desk", [engineMigrations]), /still in use/);
  });

  it("undo keeps a category a plan line's match rule names", () => {
    const id = applied();
    createPlanLine(db, "2026-08", { name: "Invented desk line", direction: "expense", amount: 100, matchRules: [{ category: "Invented Desk" }], recurring: false });
    assert.deepEqual(undoChangeBatch(db, id, { migrations: [engineMigrations] }).keptCategories, ["Invented Desk"]);
  });

  it("keeps a recurring rule when its edited occurrence is removed for one month", () => {
    const id = applied();
    const line = createPlanLine(db, "2026-08", { name: "Invented desk line", direction: "expense", amount: 100 });
    updatePlanLine(db, line.id, { matchRules: [{ category: "Invented Desk" }] }, "future");
    deletePlanLine(db, line.id, "month");
    assert.deepEqual(undoChangeBatch(db, id, { migrations: [engineMigrations] }).keptCategories, ["Invented Desk"]);
    assert.deepEqual(getPlan(db, "2026-09").lines[0].matchRules, [{ category: "Invented Desk" }]);
  });

  it("undo deletes a category the plan does not name, once given the engine's check", () => {
    const id = applied();
    assert.deepEqual(undoChangeBatch(db, id, { migrations: [engineMigrations] }).keptCategories, []);
    assert.equal(findCategory(db, "Invented Desk"), undefined);
  });

  it("undo keeps the category when not given the engine's check for a ledger the engine has migrated", () => {
    const id = applied();
    assert.deepEqual(undoChangeBatch(db, id).keptCategories, ["Invented Desk"]);
  });

  it("refuses to delete a category without the engine's check on a ledger the engine has migrated, and points to the full program", () => {
    createCategory(db, "Invented Desk");
    createPlanLine(db, "2026-08", { name: "Invented desk line", direction: "expense", amount: 100, budgetCategory: "Invented Desk" });
    assert.throws(() => deleteCategory(db, "Invented Desk"), /cannot check whether the engine tables of this ledger use Invented Desk\. Nothing was changed\. Delete it with the full saldo command/);
    assert.equal(findCategory(db, "Invented Desk")?.name, "Invented Desk");
    assert.throws(() => deleteCategory(db, "Invented Desk", [engineMigrations]), /still in use/);
  });

  it("keeps a category the plan names with another case of a non-ASCII letter, as the plan matches it", () => {
    // SQLite's NOCASE folds only A to Z; the plan's budget and match rules compare lower-cased text, so "água" names "Água".
    const draft = createChangeBatch(db, { title: "Water", source: "cli", createCategories: ["Invented Água"], changes: [{ transactionId: "desk", category: "Invented Água" }] });
    const id = applyChangeBatch(db, draft.id).id;
    createPlanLine(db, "2026-08", { name: "Invented water budget", direction: "expense", amount: 100, budgetCategory: "invented água" });
    // The budget matches the transaction.
    assert.equal(getPlan(db, "2026-08").lines.find((line) => line.name === "Invented water budget")?.actual, 25);
    // Undo gives the transaction its bank category back; the plan still names the category.
    assert.deepEqual(undoChangeBatch(db, id, { migrations: [engineMigrations] }).keptCategories, ["Invented Água"]);
  });

  it("keeps a category a match rule names with another case of a non-ASCII letter", () => {
    createCategory(db, "Invented Água");
    createPlanLine(db, "2026-08", { name: "Invented water line", direction: "expense", amount: 100, matchRules: [{ category: "INVENTED ÁGUA".toLocaleLowerCase() }], recurring: false });
    assert.throws(() => deleteCategory(db, "Invented Água", [engineMigrations]), /still in use/);
  });
});
