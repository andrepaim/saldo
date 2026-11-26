import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { openEngineDatabase } from "../src/database.js";
import { ledgerFingerprint } from "@saldo/core/decisions";
import { applyChangeBatch, createChangeBatch, getChangeBatch } from "@saldo/core/changes";
import { createCategory } from "@saldo/core/categories";
import { SaldoError } from "@saldo/core/errors";
import { transactionFingerprint } from "../src/fingerprint.js";
import { seedFingerprintFixture } from "./fingerprint-fixture.js";

// Computed by running the original transactionFingerprint from
// @saldo/core/decisions at commit 0c19303, before it moved to the engine, over
// seedFingerprintFixture. Stored review, proposal and promotion fingerprints
// are compared against this function, so these values must never change.
const ORIGINAL = {
  "fixture-bank": {
    context: "6f2da141fabfce1c99c48cecac690ca584b359d6a542883f3637ae9fb120b320",
    noContext: "c33808a179660d9b12a4a1f526b49ecaa7cd581c2c93db74acb050f8ebb06656",
  },
  "fixture-card": {
    context: "fe452441c18027d31540fca589c06b478b395509d7cff7d89364c6d2e08229e6",
    noContext: "9f94ccfed6d26613c51fd8eb9c9dd128af845e0995fe8e1edf788e2cc303bb2e",
  },
} as const;

describe("planning-aware transaction fingerprint", () => {
  let db: Database.Database;
  beforeEach(() => { db = openEngineDatabase(":memory:"); seedFingerprintFixture(db); });
  afterEach(() => db.close());

  it("returns exactly the hashes the original core function produced", () => {
    for (const [id, expected] of Object.entries(ORIGINAL)) {
      assert.equal(transactionFingerprint(db, id), expected.context, `${id} with context`);
      assert.equal(transactionFingerprint(db, id, true), expected.context, `${id} with explicit context`);
      assert.equal(transactionFingerprint(db, id, false), expected.noContext, `${id} without context`);
    }
    assert.equal(transactionFingerprint(db, "fixture-missing"), null);
  });

  it("still reacts to every planning input the fixture covers", () => {
    const mutations = [
      "UPDATE plan_project_assignments SET created_at='2026-10-01T00:00:00Z'",
      "UPDATE plan_ignored_transactions SET month='2026-08'",
      "UPDATE plan_transaction_months SET note='Changed note'",
      "UPDATE plan_transaction_assignments SET created_at='2026-10-01T00:00:00Z'",
      "UPDATE plan_project_exclusions SET created_at='2026-10-01T00:00:00Z'",
    ];
    for (const sql of mutations) {
      const before = { bank: transactionFingerprint(db, "fixture-bank", false), card: transactionFingerprint(db, "fixture-card", false) };
      db.prepare(sql).run();
      const after = { bank: transactionFingerprint(db, "fixture-bank", false), card: transactionFingerprint(db, "fixture-card", false) };
      assert.notDeepEqual(after, before, sql);
    }
    const contextOnly = [
      "UPDATE plan_month_lines SET name='Renamed project' WHERE id='line-july-project'",
      "UPDATE plan_months SET model_version=2 WHERE month='2026-07'",
    ];
    for (const sql of contextOnly) {
      const plain = transactionFingerprint(db, "fixture-bank", false);
      const before = transactionFingerprint(db, "fixture-bank");
      db.prepare(sql).run();
      assert.notEqual(transactionFingerprint(db, "fixture-bank"), before, sql);
      assert.equal(transactionFingerprint(db, "fixture-bank", false), plain, sql);
    }
  });

  it("never coincides with the core ledger fingerprint", () => {
    for (const id of Object.keys(ORIGINAL)) {
      for (const context of [true, false]) assert.notEqual(ledgerFingerprint(db, id), transactionFingerprint(db, id, context));
    }
  });
});

describe("batch previews and planning state", () => {
  let db: Database.Database;
  beforeEach(() => { db = openEngineDatabase(":memory:"); seedFingerprintFixture(db); });
  afterEach(() => db.close());
  const conflict = (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT" && /evidence changed after preview/.test(error.message);

  it("does not go stale when only planning state changes", () => {
    const draft = createChangeBatch(db, { title: "Recategorize card purchase", source: "cli", changes: [{ transactionId: "fixture-card", category: "Fixture renovation" }] });
    const planningBefore = transactionFingerprint(db, "fixture-card");
    db.prepare("DELETE FROM plan_project_exclusions WHERE transaction_id='fixture-card'").run();
    db.prepare("INSERT INTO plan_project_assignments(transaction_id,month,line_id,created_at) VALUES ('fixture-card','2026-08','line-august-project','2026-09-23T00:00:00Z')").run();
    db.prepare("INSERT INTO plan_ignored_transactions(transaction_id,month,created_at) VALUES ('fixture-card','2026-08','2026-09-23T00:00:00Z')").run();
    db.prepare("UPDATE plan_month_lines SET name='Renamed project' WHERE id='line-august-project'").run();
    // The planning-aware fingerprint sees the change; the batch preview no longer depends on it.
    assert.notEqual(transactionFingerprint(db, "fixture-card"), planningBefore);
    assert.equal(applyChangeBatch(db, draft.id).status, "applied");
  });

  it("still goes stale when the override or the category list changes", () => {
    const overridden = createChangeBatch(db, { title: "Override race", source: "cli", changes: [{ transactionId: "fixture-bank", note: "Draft note" }] });
    db.prepare("UPDATE transaction_overrides SET note='Edited elsewhere' WHERE transaction_id='fixture-bank'").run();
    assert.throws(() => applyChangeBatch(db, overridden.id), conflict);
    assert.equal(getChangeBatch(db, overridden.id)?.status, "draft");

    const categories = createChangeBatch(db, { title: "Category race", source: "cli", changes: [{ transactionId: "fixture-card", category: "Fixture renovation" }] });
    createCategory(db, "Fixture late category");
    assert.throws(() => applyChangeBatch(db, categories.id), conflict);
    assert.equal(getChangeBatch(db, categories.id)?.status, "draft");
  });
});
