import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { openEngineDatabase } from "@saldo/engine/database";
import { initializePlan } from "@saldo/engine/plan";

const script = path.resolve("scripts/dev/golden.ts");
const asOf = "2026-08-18";
let dir: string, database: string;

const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", script, ...args], { encoding: "utf8" });
const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-golden-test-"));
  database = path.join(dir, "finance.db");
  const db = openEngineDatabase(database);
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-18')").run();
  db.prepare("INSERT INTO accounts (id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Checking','{}','2026-08-18')").run();
  const insert = db.prepare(`INSERT INTO transactions (id,account_id,transaction_date,description,amount,category_name,transaction_type,status,raw_json,synced_at)
    VALUES (?,?,?,?,?,?,?,'POSTED','{}','2026-08-18')`);
  insert.run("salary", "bank", "2026-08-05", "Employer salary", 1000, "Salary", "CREDIT");
  insert.run("rent", "bank", "2026-08-06", "Landlord", -500, "Rent", "DEBIT");
  insert.run("cafe", "bank", "2026-08-07", "Cafe", -20, "Eating out", "DEBIT");
  initializePlan(db, "2026-08", [
    { name: "Salary", direction: "income", amount: 1000, budgetCategory: "Salary" },
    { name: "Rent", direction: "expense", amount: 500, budgetCategory: "Rent" },
  ]);
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("golden harness", () => {
  it("is deterministic, prints only digests, and never changes the source file", () => {
    const beforeHash = sha(database);
    const first = run("--database", database, "--as-of", asOf);
    const second = run("--database", database, "--as-of", asOf);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, second.stdout);
    assert.equal(sha(database), beforeHash);
    const parsed = JSON.parse(first.stdout);
    assert.equal(parsed.asOf, asOf);
    assert.ok(parsed.checks["plan:2026-08"] && parsed.checks["flexible:2026-08"] && parsed.checks.overview);
    for (const value of Object.values(parsed.checks)) assert.match(value as string, /^[a-f0-9]{64}$/);
    assert.ok(!first.stdout.includes("Landlord"));
  });

  it("--compare names a check that changed after an override", () => {
    const baseline = path.join(dir, "baseline.json");
    assert.equal(run("--database", database, "--as-of", asOf, "--out", baseline).status, 0);
    assert.equal(run("--database", database, "--as-of", asOf, "--compare", baseline).status, 0);
    const changed = path.join(dir, "changed.db");
    fs.copyFileSync(database, changed);
    const db = openEngineDatabase(changed);
    db.prepare("INSERT INTO transaction_overrides (transaction_id, category_name, updated_at) VALUES ('cafe', 'Groceries', '2026-08-18')").run();
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();
    const result = run("--database", changed, "--as-of", asOf, "--compare", baseline);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /differs: classified_transactions/);
    assert.ok(!result.stdout.includes("Cafe"));
  });
});
