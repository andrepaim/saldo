import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/app.js";
import { openEngineDatabase } from "@saldo/engine/database";
import { createCategory } from "@saldo/core/categories";
import { transactionFingerprint } from "@saldo/engine/fingerprint";
import { enqueueClassification, processNextClassification, getClassificationReview, reviewClassification } from "@saldo/engine/classification";
import { setHolidayCalendarFile } from "@saldo/engine/holiday-calendar";

const range = { from: "2026-01-01", to: "2026-12-31" };

describe("classification review temporal presentation", () => {
  let db: Database.Database;
  let app: FastifyInstance | undefined;
  // An invented home reference standing in for the owner's private calendar file.
  const calendarDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-temporal-calendar-"));
  const source = { url: "https://legislation.example/vila-inventada", title: "Synthetic municipal calendar", publisher: "Synthetic city hall", verifiedAt: "2026-10-20" };
  before(() => {
    const file = path.join(calendarDir, "holiday_calendar.json");
    fs.writeFileSync(file, JSON.stringify({ version: 1,
      reference: { label: "Vila Inventada, ZZ, Brazil — home reference", state: "ZZ", municipality: "Vila Inventada" },
      holidays: [
        { date: "08-22", scope: "municipal", kind: "public_holiday", name: "Synthetic patron saint day", source },
        { date: "02-17", firstYear: 2026, lastYear: 2026, scope: "municipal", kind: "optional_observance", name: "Carnaval",
          note: "Municipal public administration; not a national public holiday", source },
      ] }), { mode: 0o600 });
    setHolidayCalendarFile(file);
  });
  after(() => { setHolidayCalendarFile(undefined); fs.rmSync(calendarDir, { recursive: true, force: true }); });
  beforeEach(() => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('fixture-item','{}','2026-08-20')").run();
    db.prepare(`INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at)
      VALUES ('fixture-bank','fixture-item','BANK','Fixture checking','{}','2026-08-20'),
        ('fixture-card','fixture-item','CREDIT','Fixture card','{}','2026-08-20')`).run();
    createCategory(db, "Shopping", "imported");
  });
  afterEach(async () => { if (app) await app.close(); app = undefined; db.close(); });

  function add(id: string, postingDate: string, purchaseDate: string | null = null, account = "fixture-bank") {
    db.prepare(`INSERT INTO transactions
      (id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
      VALUES (?,?,?,'Invented temporal fixture',-25,'BRL','Shopping','DEBIT','POSTED',?,'2026-08-20')`)
      .run(id, account, postingDate, JSON.stringify(purchaseDate === null ? {} : { creditCardMetadata: { purchaseDate } }));
  }
  async function prepare() {
    enqueueClassification(db, range);
    while (await processNextClassification(db)) { /* only this in-memory fixture */ }
  }
  function proposal(id: string) {
    const item = getClassificationReview(db, range).proposals.find((entry) => entry.transactionId === id);
    assert.ok(item, `Missing proposal for ${id}`);
    return item;
  }
  const stored = () => ({
    transactions: db.prepare("SELECT id,transaction_date,raw_json FROM transactions ORDER BY id").all(),
    proposals: db.prepare("SELECT * FROM classification_proposals ORDER BY id").all(),
    reviews: db.prepare("SELECT * FROM classification_reviews ORDER BY id").all(),
    overrides: db.prepare("SELECT * FROM transaction_overrides ORDER BY transaction_id").all(),
    totalChanges: (db.prepare("SELECT total_changes() AS count").get() as { count: number }).count,
  });

  it("uses purchase timing before posting and converts explicit instants to Sao Paulo weekdays and hours", async () => {
    add("card-purchase", "2026-08-17T15:00:00Z", "2026-08-15T01:30:00Z", "fixture-card");
    add("bank-posting", "2026-08-17T01:30:00Z");
    await prepare();
    const card = proposal("card-purchase");
    assert.equal(card.temporal.timeZone, "America/Sao_Paulo");
    assert.equal(card.temporal.primarySource, "purchase");
    assert.equal(card.temporal.primaryDate, "2026-08-14");
    assert.equal(card.temporal.purchase.weekday, "Friday");
    assert.equal(card.temporal.purchase.time, "22:30");
    assert.equal(card.temporal.purchase.precision, "timestamp");
    assert.equal(card.temporal.posting.date, "2026-08-17");
    assert.equal(card.temporal.posting.weekday, "Monday");
    assert.equal(card.temporal.posting.time, "12:00");
    assert.equal(card.features.date, "2026-08-17T15:00:00Z");
    assert.equal(card.features.purchaseDate, "2026-08-15T01:30:00Z");
    const bank = proposal("bank-posting");
    assert.equal(bank.temporal.primarySource, "posting");
    assert.equal(bank.temporal.primaryDate, "2026-08-16");
    assert.equal(bank.temporal.posting.weekday, "Sunday");
    assert.equal(bank.temporal.posting.time, "22:30");
    assert.equal(bank.temporal.purchase.precision, "missing");
    assert.ok(bank.temporal.notes.some((note) => /not necessarily.*purchase|posting timing/i.test(note)));
  });

  it("preserves calendar-only dates without shifting them or inventing a time", async () => {
    add("calendar-only", "2026-08-15");
    await prepare();
    const item = proposal("calendar-only");
    assert.equal(item.temporal.primaryDate, "2026-08-15");
    assert.equal(item.temporal.primarySource, "posting");
    assert.equal(item.temporal.posting.date, "2026-08-15");
    assert.equal(item.temporal.posting.weekday, "Saturday");
    assert.equal(item.temporal.posting.precision, "date_only");
    assert.equal(item.temporal.posting.time, null);
    assert.equal(item.temporal.posting.timeZone, null);
    assert.equal(item.features.date, "2026-08-15");
    assert.ok(item.temporal.notes.some((note) => /calendar date only|no hour/i.test(note)));
  });

  it("keeps a purchase date with unknown timezone usable without fabricating its hour", async () => {
    add("unknown-timezone", "2026-08-17T15:00:00Z", "2026-08-15T13:45:00", "fixture-card");
    await prepare();
    const item = proposal("unknown-timezone");
    assert.equal(item.temporal.primarySource, "purchase");
    assert.equal(item.temporal.primaryDate, "2026-08-15");
    assert.equal(item.temporal.purchase.precision, "timezone_missing");
    assert.equal(item.temporal.purchase.time, null);
    assert.equal(item.temporal.purchase.timeZone, null);
    assert.ok(item.temporal.notes.some((note) => /timezone.*unavailable|no timezone/i.test(note)));
  });

  it("looks up the primary local date with explicit home-reference jurisdiction and observance kind", async () => {
    add("municipal-holiday", "2026-08-24T15:00:00Z", "2026-08-22T15:00:00Z", "fixture-card");
    add("optional-observance", "2026-02-17");
    add("prior-local-day", "2026-08-22T01:30:00Z");
    await prepare();
    const holiday = proposal("municipal-holiday").temporal.holiday;
    assert.equal(holiday.date, "2026-08-22");
    assert.equal(holiday.status, "public_holiday");
    assert.equal(holiday.reference.country, "BR");
    assert.equal(holiday.reference.state, "ZZ");
    assert.equal(holiday.reference.municipality, "Vila Inventada");
    assert.equal(holiday.reference.locationAssumption, "home_reference");
    assert.equal(holiday.coverage, "partial");
    assert.ok(holiday.holidays.some((entry) => entry.kind === "public_holiday" && entry.jurisdiction === "Vila Inventada"));
    assert.ok(holiday.holidays.every((entry) => entry.source.url.startsWith("https://") && entry.source.verifiedAt.length > 0));
    assert.ok(holiday.notes.some((note) => /does not establish transaction location/i.test(note)));
    const optional = proposal("optional-observance").temporal.holiday;
    assert.equal(optional.date, "2026-02-17");
    assert.equal(optional.status, "optional_observance");
    assert.ok(optional.holidays.every((entry) => entry.kind === "optional_observance"));
    assert.ok(optional.holidays.some((entry) => /administration|national public holiday/i.test(entry.scope ?? "")));
    const previousDay = proposal("prior-local-day").temporal.holiday;
    assert.equal(previousDay.date, "2026-08-21", "Lookup must use the Sao Paulo calendar date rather than the UTC date");
    assert.equal(previousDay.holidays.length, 0);
    assert.equal(previousDay.coverage, "partial");
  });

  it("derives direct and API presentation without rewriting source, proposal fingerprints, features or review receipts", async () => {
    add("display-target", "2026-08-17T15:00:00Z", "2026-08-15T15:00:00Z", "fixture-card");
    add("review-history", "2026-08-10");
    await prepare();
    const history = proposal("review-history");
    reviewClassification(db, history.id, { requestKey: "temporal-history-skip", action: "skip" });
    const snapshot = stored();
    const sourceFingerprint = transactionFingerprint(db, "display-target");
    const before = proposal("display-target");
    const persisted = db.prepare("SELECT input_fingerprint AS fingerprint,features_json AS features FROM classification_proposals WHERE id=?").get(before.id) as { fingerprint: string; features: string };
    assert.equal(before.inputFingerprint, persisted.fingerprint);
    assert.doesNotMatch(persisted.features, /"temporal"|"holiday"|"weekday"/);
    assert.equal(before.temporal.primarySource, "purchase");
    assert.equal(before.temporal.holiday.date, "2026-08-15");
    assert.deepEqual(stored(), snapshot);
    app = await createApp({ db, frontend: false });
    const response = await app.inject({ method: "GET", url: `/api/classification/review?from=${range.from}&to=${range.to}` });
    assert.equal(response.statusCode, 200);
    const presented = response.json().proposals.find((entry: { id: string }) => entry.id === before.id);
    assert.ok(presented);
    assert.deepEqual(presented.temporal, before.temporal);
    assert.equal(presented.inputFingerprint, persisted.fingerprint);
    assert.equal(response.json().history.length, 1);
    assert.equal(response.json().history[0].action, "skip");
    assert.equal(transactionFingerprint(db, "display-target"), sourceFingerprint);
    assert.deepEqual(stored(), snapshot, "Presentation reads must not perform even incidental row updates");
    assert.deepEqual(proposal("display-target").features, JSON.parse(persisted.features));
  });
});
