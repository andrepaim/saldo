import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { openEngineDatabase } from "../src/database.js";
import { assignPlanTransaction, getPlan, initializePlan, removePlanAssignment, setPlanTransactionMonth } from "../src/plan.js";
const opened: Database.Database[] = [];
afterEach(() => { while (opened.length) opened.pop()!.close(); });
function fixture() {
  const db = openEngineDatabase(":memory:"); opened.push(db);
  db.prepare("INSERT INTO items (id,raw_json,synced_at) VALUES ('item','{}','2026-09-22')").run();
  db.prepare("INSERT INTO accounts (id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Checking','{}','2026-09-22')").run();
  const insert = db.prepare(`INSERT INTO transactions (id,account_id,transaction_date,description,amount,category_name,transaction_type,status,raw_json,synced_at)
    VALUES (?,'bank','2026-08-28','Domestic help',?,'Domestic help','DEBIT','POSTED','{}','2026-09-22')`);
  insert.run("salary", -1500); insert.run("extra", -250);
  initializePlan(db,"2026-08",[{name:"Domestic help", direction:"expense",amount:2000,budgetCategory:"Domestic help",matchRules:[{category:"Domestic help"}]}]);
  return db;
}
describe("planning month overrides", () => {
  it("moves both payments exactly once, preserves bank dates and can be reversed", () => {
    const db=fixture();
    getPlan(db,"2026-09");
    assert.equal(getPlan(db,"2026-08").summary.actualExpenses,1750);
    for (const id of ["salary","extra"]) setPlanTransactionMonth(db,id,"2026-09","September paid in advance");
    assert.equal(getPlan(db,"2026-08").summary.actualExpenses,0);
    const september=getPlan(db,"2026-09",{asOf:"2026-09-22"});
    assert.equal(september.summary.actualExpenses,1750);
    assert.equal(september.lines[0].actual,1750);
    assert.equal(september.chart.filter(p=>p.actual!==null).at(-1)!.actual,1750);
    assert.ok(september.lines[0].matchedTransactions.every(r=>r.postedDate==="2026-08-28" && r.date==="2026-09-01"));
    assert.deepEqual(db.prepare("SELECT DISTINCT transaction_date FROM transactions").all(),[{transaction_date:"2026-08-28"}]);
    assignPlanTransaction(db,"2026-09","salary",september.lines[0].id);
    assert.throws(()=>setPlanTransactionMonth(db,"salary",null),/Remove existing plan assignments/);
    removePlanAssignment(db,"salary");
    for (const id of ["salary","extra"]) setPlanTransactionMonth(db,id,null);
    assert.equal(getPlan(db,"2026-08").summary.actualExpenses,1750);
    assert.equal(getPlan(db,"2026-09").summary.actualExpenses,0);
    assert.equal((db.prepare("SELECT count(*) n FROM plan_transaction_month_revisions").get() as {n:number}).n,4);
  });
  it("rejects invalid months and missing transactions without writes",()=>{
    const db=fixture();
    assert.throws(()=>setPlanTransactionMonth(db,"salary","2026-13"));
    assert.throws(()=>setPlanTransactionMonth(db,"missing","2026-09"));
    assert.deepEqual(db.prepare("SELECT * FROM plan_transaction_months").all(),[]);
  });
});
