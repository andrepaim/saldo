import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import { collectClassificationReadiness, getClassificationReadiness } from "../src/classification-readiness.js";
import { SaldoError } from "@saldo/core/errors";
import { fileURLToPath } from "node:url";

type Snapshot = { exists: boolean; classification: string | null; category: string | null; excludeFromSpending: boolean | null; note: string | null };
type FieldReport = { currentNonNull: number; unsetFallsBack: number; auditedCurrentValue: number; untrackedOrInheritedWithoutOrigin: number;
  historicallyExplicitReviewCurrentValue: number; auditSourceCounts: Record<string, number>; auditAnnotationRange: { first: string; last: string } | null;
  explicitReviewAnnotationRange: { first: string; last: string } | null; currentEffectiveNonNull: number; historicallyExplicitReviewFallbackValue: number };
const absent: Snapshot = { exists: false, classification: null, category: null, excludeFromSpending: null, note: null };
const original: Snapshot = { exists: true, classification: "expense", category: "Private category alpha", excludeFromSpending: false, note: null };
const jan10 = "2026-01-10T10:00:00.000Z", jan20 = "2026-01-20T10:00:00.000Z", jan30 = "2026-01-30T10:00:00.000Z";

// Deliberately omit all engine tables and schema_metadata. This is sufficient
// legacy evidence for the read-only report and makes accidental initialization
// observable independently of the production schema.
const legacySchema = `
  CREATE TABLE transactions(id TEXT PRIMARY KEY,transaction_date TEXT,status TEXT,is_forecast INTEGER,effective_description TEXT);
  CREATE VIEW classified_transactions AS SELECT * FROM transactions;
  CREATE TABLE transaction_overrides(transaction_id TEXT PRIMARY KEY,classification TEXT,category_name TEXT,exclude_from_spending INTEGER,note TEXT,updated_at TEXT);
  CREATE TABLE change_batches(id TEXT PRIMARY KEY,source TEXT,status TEXT,applied_at TEXT,undone_at TEXT);
  CREATE TABLE change_batch_items(transaction_id TEXT,batch_id TEXT,before_json TEXT,after_json TEXT);
`;

function seed(db: Database.Database) {
  db.exec(legacySchema);
  db.prepare("INSERT INTO transactions VALUES ('private-txn-sentinel','2026-01-01','POSTED',0,'Private merchant sentinel')").run();
}
function current(db: Database.Database, state: Snapshot, updatedAt: string) {
  db.prepare(`INSERT OR REPLACE INTO transaction_overrides VALUES ('private-txn-sentinel',?,?,?,?,?)`)
    .run(state.classification, state.category, state.excludeFromSpending === null ? null : Number(state.excludeFromSpending), state.note, updatedAt);
}
function event(db: Database.Database, id: string, before: Snapshot, after: Snapshot,
  options: { source?: string; status?: string; appliedAt?: string | null; undoneAt?: string | null } = {}) {
  db.prepare("INSERT INTO change_batches VALUES (?,?,?,?,?)").run(id, options.source ?? "cli", options.status ?? "applied", options.appliedAt === undefined ? jan10 : options.appliedAt, options.undoneAt ?? null);
  db.prepare("INSERT INTO change_batch_items VALUES ('private-txn-sentinel',?,?,?)").run(id, JSON.stringify(before), JSON.stringify(after));
}
const field = (report: ReturnType<typeof collectClassificationReadiness>, name: string) => report.fields[name] as FieldReport;

describe("aggregate classification readiness provenance", () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(":memory:"); seed(db); });
  afterEach(() => db.close());

  it("keeps the original field annotation source and time through a later note-only edit", () => {
    const withNote = { ...original, note: "Private factual note sentinel" };
    event(db, "original-category", absent, original, { source: "cli", appliedAt: jan10 });
    event(db, "later-note", original, withNote, { source: "dashboard", appliedAt: jan20 });
    current(db, withNote, jan20);
    const report = collectClassificationReadiness(db);
    assert.equal(report.currentOverrides, 1);
    assert.equal(report.postedNonForecastOverrides, 1);
    assert.equal(field(report, "category").auditedCurrentValue, 1);
    assert.deepEqual(field(report, "category").auditSourceCounts, { cli: 1 });
    assert.deepEqual(field(report, "category").auditAnnotationRange, { first: jan10, last: jan10 });
    assert.deepEqual(field(report, "note").auditSourceCounts, { dashboard: 1 });
    assert.deepEqual(field(report, "note").auditAnnotationRange, { first: jan20, last: jan20 });
    assert.ok(report.history.inheritedCurrentFieldValuesInLatestEvent >= 1);
    assert.equal(field(report, "category").historicallyExplicitReviewCurrentValue, 0, "An audit source alone is not explicit review provenance");
  });

  it("restores the prior field source and annotation time after an audited undo", () => {
    const changed = { ...original, category: "Private category beta" };
    event(db, "first-value", absent, original, { source: "cli", appliedAt: jan10 });
    event(db, "undone-value", original, changed, { source: "dashboard", status: "undone", appliedAt: jan20, undoneAt: jan30 });
    current(db, original, jan30);
    const report = collectClassificationReadiness(db);
    assert.equal(field(report, "category").auditedCurrentValue, 1);
    assert.deepEqual(field(report, "category").auditSourceCounts, { cli: 1 });
    assert.deepEqual(field(report, "category").auditAnnotationRange, { first: jan10, last: jan10 });
    assert.equal(report.history.historicalUndoneFieldMutations, 1);
    assert.equal(report.history.latestStateMismatchTransactions, 0);
  });

  it("does not invent a category annotation from an inherited legacy before snapshot", () => {
    const withNote = { ...original, note: "Legacy note without category origin" };
    event(db, "note-only-history", original, withNote, { source: "cli", appliedAt: jan20 });
    current(db, withNote, jan20);
    const report = collectClassificationReadiness(db);
    assert.equal(field(report, "category").currentNonNull, 1);
    assert.equal(field(report, "category").auditedCurrentValue, 0);
    assert.equal(field(report, "category").untrackedOrInheritedWithoutOrigin, 1);
    assert.equal(field(report, "category").auditAnnotationRange, null);
    assert.equal(field(report, "note").auditedCurrentValue, 1);
    assert.deepEqual(field(report, "note").auditAnnotationRange, { first: jan20, last: jan20 });
  });

  it("excludes a current value whose state no longer matches audited history", () => {
    event(db, "audited-category", absent, original);
    current(db, { ...original, category: "Untracked replacement category" }, jan10);
    const report = collectClassificationReadiness(db);
    assert.equal(field(report, "category").auditedCurrentValue, 0);
    assert.equal(field(report, "category").untrackedOrInheritedWithoutOrigin, 1);
    assert.equal(report.history.latestStateMismatchTransactions, 1);
  });

  it("excludes even matching values when a later untracked mutation time breaks the lineage", () => {
    event(db, "audited-category", absent, original);
    current(db, original, jan20);
    const report = collectClassificationReadiness(db);
    assert.equal(field(report, "category").auditedCurrentValue, 0);
    assert.equal(report.history.latestTimestampMismatchTransactions, 1);
    assert.equal(report.history.latestStateMismatchTransactions, 0);
  });

  it("rejects an impossible calendar timestamp instead of normalizing it into a valid annotation", () => {
    event(db, "impossible-calendar", absent, original, { appliedAt: "2026-02-30T10:00:00Z" });
    current(db, original, "2026-03-02T10:00:00Z");
    const report = collectClassificationReadiness(db);
    assert.equal(report.history.invalidHistoryRows, 1);
    assert.equal(field(report, "category").auditedCurrentValue, 0);
    assert.equal(field(report, "category").auditAnnotationRange, null);
  });

  it("rejects timezone-less ISO timestamps as unavailable annotation instants", () => {
    event(db, "ambiguous-timezone", absent, original, { appliedAt: "2026-01-10T10:00:00" });
    current(db, original, jan10);
    const report = collectClassificationReadiness(db);
    assert.equal(report.history.invalidHistoryRows, 1);
    assert.equal(field(report, "category").auditedCurrentValue, 0);
  });

  it("continues accepting SQLite UTC mutation timestamps", () => {
    event(db, "sqlite-utc", absent, original, { appliedAt: "2026-01-10 10:00:00" });
    current(db, original, "2026-01-10 10:00:00");
    const report = collectClassificationReadiness(db);
    assert.equal(report.history.invalidHistoryRows, 0);
    assert.equal(field(report, "category").auditedCurrentValue, 1);
    assert.deepEqual(field(report, "category").auditAnnotationRange, { first: jan10, last: jan10 });
  });

  it("does not claim draft, discarded or undone-only history as a current label origin", () => {
    event(db, "unapplied-draft", absent, original, { status: "draft", appliedAt: null });
    event(db, "discarded-draft", absent, original, { source: "dashboard", status: "discarded", appliedAt: null });
    event(db, "undone-only", absent, original, { source: "advisor", status: "undone", appliedAt: jan10, undoneAt: jan20 });
    current(db, original, jan20);
    const report = collectClassificationReadiness(db);
    assert.equal(field(report, "category").currentNonNull, 1);
    assert.equal(field(report, "category").auditedCurrentValue, 0);
    assert.equal(field(report, "category").historicallyExplicitReviewCurrentValue, 0);
    assert.deepEqual(report.history.byStatus, { draft: 1, discarded: 1, undone: 1 });
    assert.deepEqual(field(report, "category").auditSourceCounts, {});
  });

  it("distinguishes an active linked review from legacy audit provenance and an undone review", () => {
    event(db, "category-batch", absent, original, { source: "cli", appliedAt: jan10 });
    current(db, original, jan10);
    const legacy = collectClassificationReadiness(db);
    assert.equal(legacy.explicitReviewTable, "absent");
    assert.equal(field(legacy, "category").auditedCurrentValue, 1);
    assert.equal(field(legacy, "category").historicallyExplicitReviewCurrentValue, 0);
    db.exec("CREATE TABLE classification_reviews(batch_id TEXT,action TEXT,status TEXT,created_at TEXT,decision_json TEXT)");
    const reviewedAt = "2026-01-11T10:00:00.000Z";
    db.prepare("INSERT INTO classification_reviews VALUES ('category-batch','correct','applied',?,?)")
      .run(reviewedAt, JSON.stringify({ classification: original.classification, category: original.category, excludeFromSpending: original.excludeFromSpending, projectId: null, note: null }));
    const explicit = collectClassificationReadiness(db);
    assert.equal(explicit.explicitReviewTable, "present");
    assert.equal(field(explicit, "category").historicallyExplicitReviewCurrentValue, 1);
    assert.equal(field(explicit, "classification").historicallyExplicitReviewCurrentValue, 1);
    assert.equal(field(explicit, "excludeFromSpending").historicallyExplicitReviewCurrentValue, 0, "Legacy full forms confirm label heads, not spending-exclusion provenance");
    assert.deepEqual(field(explicit, "category").auditAnnotationRange, { first: jan10, last: jan10 });
    assert.deepEqual(field(explicit, "category").explicitReviewAnnotationRange, { first: reviewedAt, last: reviewedAt });
    db.prepare("UPDATE classification_reviews SET status='undone'").run();
    const undone = collectClassificationReadiness(db);
    assert.equal(field(undone, "category").historicallyExplicitReviewCurrentValue, 0);
    assert.equal(field(undone, "category").auditedCurrentValue, 1);
    assert.deepEqual(undone.explicitReviewStatusCounts, { undone: 1 });
  });

  it("counts only the selected category head in a batchless confirmation of an effective fallback label", () => {
    db.exec(`ALTER TABLE transactions ADD COLUMN classification TEXT;
      ALTER TABLE transactions ADD COLUMN effective_category TEXT;
      CREATE TABLE classification_proposals(id TEXT PRIMARY KEY,transaction_id TEXT);
      CREATE TABLE classification_reviews(batch_id TEXT,action TEXT,status TEXT,created_at TEXT,decision_json TEXT,request_json TEXT,proposal_id TEXT);`);
    db.prepare("UPDATE transactions SET classification='expense',effective_category='Imported fallback category'").run();
    current(db, { ...original, category: null, note: "Earlier legacy explanation" }, jan10);
    const before = db.prepare("SELECT * FROM transaction_overrides").all();
    db.prepare("INSERT INTO classification_proposals VALUES ('confirmation-proposal','private-txn-sentinel')").run();
    db.prepare("INSERT INTO classification_reviews VALUES (NULL,'approve','applied',?,?,?,'confirmation-proposal')")
      .run(jan20, JSON.stringify({ classification: "expense", category: "Imported fallback category", excludeFromSpending: false, projectId: null }), JSON.stringify({ confirmedFields: ["category"] }));
    const report = collectClassificationReadiness(db);
    assert.equal(field(report, "category").currentNonNull, 0, "Confirming a fallback must not manufacture a category override");
    assert.equal(field(report, "category").currentEffectiveNonNull, 1);
    assert.equal(field(report, "category").historicallyExplicitReviewCurrentValue, 1);
    assert.equal(field(report, "category").historicallyExplicitReviewFallbackValue, 1);
    assert.equal(field(report, "category").auditedCurrentValue, 0);
    assert.equal(field(report, "category").auditAnnotationRange, null);
    assert.deepEqual(field(report, "category").explicitReviewAnnotationRange, { first: jan20, last: jan20 });
    assert.equal(field(report, "classification").historicallyExplicitReviewCurrentValue, 0);
    assert.equal(field(report, "excludeFromSpending").historicallyExplicitReviewCurrentValue, 0);
    assert.equal(field(report, "note").historicallyExplicitReviewCurrentValue, 0);
    assert.equal(report.currentSourceEvidenceValidation, "not_verified_by_this_metadata_only_report");
    assert.deepEqual(db.prepare("SELECT * FROM transaction_overrides").all(), before);
    db.prepare("UPDATE classification_reviews SET status='undone'").run();
    assert.equal(field(collectClassificationReadiness(db), "category").historicallyExplicitReviewCurrentValue, 0);
    db.prepare("UPDATE classification_reviews SET status='applied',action='skip'").run();
    assert.equal(field(collectClassificationReadiness(db), "category").historicallyExplicitReviewCurrentValue, 0);
    assert.deepEqual(db.prepare("SELECT * FROM transaction_overrides").all(), before);
  });

  it("honors selected heads in batch-linked reviews and conservatively rejects malformed confirmation scopes", () => {
    event(db, "selected-category-batch", absent, original, { appliedAt: jan10 });
    current(db, original, jan10);
    // This legacy shape has request_json but no proposal_id/proposal table.
    db.exec("CREATE TABLE classification_reviews(batch_id TEXT,action TEXT,status TEXT,created_at TEXT,decision_json TEXT,request_json TEXT)");
    db.prepare("INSERT INTO classification_reviews VALUES ('selected-category-batch','correct','applied',?,?,?)")
      .run(jan20, JSON.stringify({ classification: original.classification, category: original.category }), JSON.stringify({ confirmedFields: ["category"] }));
    const report = collectClassificationReadiness(db);
    assert.equal(field(report, "category").historicallyExplicitReviewCurrentValue, 1);
    assert.equal(field(report, "classification").historicallyExplicitReviewCurrentValue, 0);
    for (const request of ["{not-json", JSON.stringify({ confirmedFields: ["category", "note"] }), JSON.stringify({ confirmedFields: [] })]) {
      db.prepare("UPDATE classification_reviews SET request_json=?").run(request);
      const invalid = collectClassificationReadiness(db);
      assert.equal(field(invalid, "category").historicallyExplicitReviewCurrentValue, 0);
      assert.equal(field(invalid, "classification").historicallyExplicitReviewCurrentValue, 0);
      assert.equal(field(invalid, "category").auditedCurrentValue, 1, "Malformed review scope does not erase a separate legacy mutation origin");
    }
  });

  it("does not count a batchless confirmation whose selected value differs from the effective label", () => {
    current(db, original, jan10);
    db.exec(`CREATE TABLE classification_proposals(id TEXT PRIMARY KEY,transaction_id TEXT);
      CREATE TABLE classification_reviews(batch_id TEXT,action TEXT,status TEXT,created_at TEXT,decision_json TEXT,request_json TEXT,proposal_id TEXT);`);
    db.prepare("INSERT INTO classification_proposals VALUES ('confirmation-proposal','private-txn-sentinel')").run();
    db.prepare("INSERT INTO classification_reviews VALUES (NULL,'approve','applied',?,?,?,'confirmation-proposal')")
      .run(jan20, JSON.stringify({ classification: "expense", category: "A different category" }), JSON.stringify({ confirmedFields: ["category"] }));
    const report = collectClassificationReadiness(db);
    assert.equal(field(report, "category").historicallyExplicitReviewCurrentValue, 0);
    assert.equal(field(report, "classification").historicallyExplicitReviewCurrentValue, 0);
  });

  it("reports historical explicit reviews without claiming current source evidence was revalidated", () => {
    event(db, "reviewed-category", absent, original, { appliedAt: jan10 });
    current(db, original, jan10);
    db.exec("CREATE TABLE classification_reviews(batch_id TEXT,action TEXT,status TEXT,created_at TEXT,decision_json TEXT)");
    db.prepare("INSERT INTO classification_reviews VALUES ('reviewed-category','correct','applied','2026-01-11',?)")
      .run(JSON.stringify({ category: original.category, classification: original.classification, excludeFromSpending: false, projectId: null }));
    const before = collectClassificationReadiness(db);
    assert.equal(field(before, "category").historicallyExplicitReviewCurrentValue, 1);
    assert.equal(before.currentSourceEvidenceValidation, "not_verified_by_this_metadata_only_report");
    db.prepare("UPDATE transactions SET effective_description='Changed private merchant sentinel',transaction_date='2026-01-20' WHERE id='private-txn-sentinel'").run();
    const after = collectClassificationReadiness(db);
    assert.equal(field(after, "category").historicallyExplicitReviewCurrentValue, 1, "Historical review lineage remains a historical fact after source changes");
    assert.equal(after.currentSourceEvidenceValidation, "not_verified_by_this_metadata_only_report");
    assert.equal(Object.hasOwn(field(after, "category"), "explicitReviewCurrentValue"), false);
    assert.doesNotMatch(JSON.stringify(after), /Changed private merchant sentinel/);
  });

  it("returns only aggregate counters without labels, notes, merchant strings or identifiers", () => {
    const sensitive = { ...original, note: "Private factual note sentinel" };
    event(db, "private-batch-sentinel", absent, sensitive, { source: "private-source-sentinel" });
    current(db, sensitive, jan10);
    const report = collectClassificationReadiness(db);
    assert.deepEqual(field(report, "category").auditSourceCounts, { unknown: 1 });
    assert.equal(field(report, "category").auditedCurrentValue, 1);
    assert.doesNotMatch(JSON.stringify(report), /Private category alpha|Private factual note sentinel|Private merchant sentinel|private-txn-sentinel|private-batch-sentinel|private-source-sentinel/);
  });
});

describe("read-only readiness file opener", () => {
  let directory: string;
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-readiness-report-")); });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("reads a legacy fixture through the report and CLI without review tables, schema initialization or persistent writes", () => {
    const databasePath = path.join(directory, "private-readiness-source.db");
    const fixture = new Database(databasePath);
    seed(fixture);
    event(fixture, "private-batch-sentinel", absent, original);
    current(fixture, original, jan10);
    const schemaBefore = fixture.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();
    fixture.close();
    const contentsBefore = fs.readFileSync(databasePath);
    const modifiedBefore = fs.statSync(databasePath).mtimeMs;
    const filesBefore = fs.readdirSync(directory).sort();
    const report = getClassificationReadiness(databasePath);
    assert.equal(report.currentOverrides, 1);
    assert.equal(report.explicitReviewTable, "absent");
    assert.equal(field(report, "category").auditedCurrentValue, 1);
    const output = execFileSync(process.execPath, [fileURLToPath(new URL("../dist/src/cli/index.js", import.meta.url)), "--json", "--database", databasePath, "query", "provenance"],
      { encoding: "utf8", timeout: 10_000 });
    const cliReport = JSON.parse(output) as ReturnType<typeof collectClassificationReadiness>;
    assert.equal(cliReport.currentOverrides, 1);
    assert.equal(cliReport.explicitReviewTable, "absent");
    assert.equal(field(cliReport, "category").auditedCurrentValue, 1);
    assert.equal(cliReport.currentSourceEvidenceValidation, "not_verified_by_this_metadata_only_report");
    assert.doesNotMatch(output, /private-readiness-source|private-txn-sentinel|Private merchant sentinel|Private category alpha/);
    assert.deepEqual(fs.readFileSync(databasePath), contentsBefore);
    assert.equal(fs.statSync(databasePath).mtimeMs, modifiedBefore);
    assert.deepEqual(fs.readdirSync(directory).sort(), filesBefore);
    const readBack = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      assert.deepEqual(readBack.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all(), schemaBefore);
      assert.equal(readBack.prepare("SELECT name FROM sqlite_master WHERE name='schema_metadata'").get(), undefined);
      assert.equal(readBack.prepare("SELECT name FROM sqlite_master WHERE name='classification_jobs'").get(), undefined);
    } finally { readBack.close(); }
    assert.doesNotMatch(JSON.stringify(report), /private-readiness-source|private-txn-sentinel|Private merchant sentinel|Private category alpha/);
  });

  it("does not create a missing database or expose its path on failure", () => {
    const missing = path.join(directory, "private-absent-source.db");
    assert.throws(() => getClassificationReadiness(missing), (error: unknown) => {
      assert.ok(error instanceof SaldoError);
      assert.equal(error.code, "UNEXPECTED_ERROR");
      assert.doesNotMatch(error.message, /private-absent-source|saldo-readiness-report/);
      return true;
    });
    assert.equal(fs.existsSync(missing), false);
    assert.deepEqual(fs.readdirSync(directory), []);
  });
});
