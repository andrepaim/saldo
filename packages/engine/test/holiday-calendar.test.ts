import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import {
  HOLIDAY_CALENDAR_MAX_BYTES, NATIONAL_REFERENCE_LABEL, REFERENCE_HOLIDAY_YEARS,
  loadHolidayCalendar, lookupReferenceHolidays, parseHolidayCalendar, setHolidayCalendarFile, type HolidayCalendar,
} from "../src/holiday-calendar.js";

// An invented home reference. Real state and municipal observances live only in
// the owner's private ${SALDO_HOME}/holiday_calendar.json.
const lawSource = { title: "Vila Inventada municipal holidays — Synthetic law 1/2000", url: "https://legislation.example/vila-inventada/law-1-2000",
  publisher: "Vila Inventada city hall (synthetic)", document: "Synthetic municipal law 1/2000", verifiedAt: "2026-10-20" };
const synthetic = {
  version: 1,
  reference: { label: "Vila Inventada, ZZ, Brazil — home reference", state: "ZZ", municipality: "Vila Inventada" },
  holidays: [
    { date: "09-07", scope: "state", kind: "public_holiday", name: "Synthetic state day",
      source: { title: "Synthetic state constitution, art. 1", url: "https://legislation.example/zz/constitution", publisher: "ZZ assembly (synthetic)", document: "Synthetic constitution, art. 1", verifiedAt: "2026-10-20" } },
    { date: "08-22", scope: "municipal", kind: "public_holiday", name: "Synthetic patron saint day", source: lawSource },
    { date: "12-10", scope: "municipal", kind: "public_holiday", name: "Vila Inventada anniversary", source: lawSource },
    { easterOffset: 60, scope: "municipal", kind: "public_holiday", name: "Corpus Christi", source: lawSource },
    { date: "02-16", firstYear: 2026, lastYear: 2026, scope: "municipal", kind: "optional_observance", name: "Carnaval",
      note: "Municipal public administration; not a national public holiday",
      source: { title: "Synthetic 2026 administrative calendar", url: "https://legislation.example/vila-inventada/decree-2026", publisher: "Vila Inventada city hall (synthetic)", document: "Synthetic decree 2026", verifiedAt: "2026-10-20" } },
    { date: "04-03", firstYear: 2026, lastYear: 2026, scope: "institutional", kind: "calendar_observance", name: "Good Friday — synthetic court calendar",
      note: "Synthetic courts only; general municipal statutory status is unverified",
      source: { title: "Synthetic 2026 court calendar", url: "https://courts.example/2026", publisher: "Synthetic court", document: "2026 court calendar, p. 1", verifiedAt: "2026-10-20" } },
    { date: "06-01", scope: "institutional", kind: "calendar_observance", name: "Unsourced synthetic closure", jurisdiction: "Synthetic institute" },
  ],
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-holidays-"));
let counter = 0;
function writeCalendar(content: unknown, raw = false) {
  const file = path.join(tmp, `calendar-${counter += 1}.json`);
  fs.writeFileSync(file, raw ? String(content) : JSON.stringify(content), { mode: 0o600 });
  return file;
}
const privateCalendar = () => loadHolidayCalendar(writeCalendar(synthetic)) as HolidayCalendar;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
afterEach(() => setHolidayCalendarFile(undefined));

describe("national reference holiday calendar (no private file)", () => {
  it("uses a generic reference label and names no state or municipality", () => {
    const result = lookupReferenceHolidays("2026-08-22", null);
    assert.deepEqual(result.reference, { country: "BR", state: null, municipality: null, label: NATIONAL_REFERENCE_LABEL, locationAssumption: "home_reference" });
    assert.equal(result.status, "unknown");
    assert.deepEqual(result.holidays, []);
    assert.match(result.notes.join(" "), /does not establish transaction location/);
    assert.match(result.notes.join(" "), /only national holidays are listed/);
  });

  it("treats a missing private file as national holidays only", () => {
    setHolidayCalendarFile(path.join(tmp, "absent.json"));
    assert.equal(loadHolidayCalendar(), null);
    assert.deepEqual(lookupReferenceHolidays("2026-12-10"), lookupReferenceHolidays("2026-12-10", null));
    assert.equal(lookupReferenceHolidays("2026-12-10").reference.label, NATIONAL_REFERENCE_LABEL);
  });

  it("lists the nine verified national fixed holidays in 2026", () => {
    for (const day of ["01-01", "04-21", "05-01", "09-07", "10-12", "11-02", "11-15", "11-20", "12-25"]) {
      const result = lookupReferenceHolidays(`2026-${day}`, null);
      assert.equal(result.status, "public_holiday", day);
      assert.ok(result.holidays.every((holiday) => holiday.kind === "public_holiday" && holiday.jurisdiction === "BR"), day);
      assert.equal(result.holidays.length, 1, day);
    }
  });

  it("begins national November 20 treatment in 2024, not before enactment", () => {
    assert.ok(lookupReferenceHolidays("2024-11-20", null).holidays.some((holiday) => holiday.jurisdiction === "BR" && holiday.source.document?.includes("14.759")));
    assert.equal(lookupReferenceHolidays("2023-11-20", null).holidays.some((holiday) => holiday.jurisdiction === "BR"), false);
    assert.equal(lookupReferenceHolidays("2023-11-20", null).status, "unknown");
  });

  it("does not treat Corpus Christi, Carnaval or Good Friday as national statutory holidays", () => {
    for (const date of ["2026-06-04", "2026-02-16", "2026-04-03"]) assert.equal(lookupReferenceHolidays(date, null).status, "unknown", date);
  });

  it("does not extrapolate beyond verified scope", () => {
    assert.deepEqual(REFERENCE_HOLIDAY_YEARS, { first: 2007, last: 2026 });
    for (const date of ["2006-12-25", "1990-01-01", "2027-01-01", "2099-01-01"]) {
      const result = lookupReferenceHolidays(date, null);
      assert.equal(result.date, date);
      assert.equal(result.status, "unknown");
      assert.equal(result.coverage, "unavailable");
      assert.deepEqual(result.holidays, []);
    }
  });

  it("rejects invalid dates and timestamps rather than inferring a timezone", () => {
    for (const date of [null, "", "2026-02-30", "2025-02-29", "2026-13-01", "2026-04-31", "2026-6-04", "2026-06-04T00:00:00Z", "yesterday"]) {
      const result = lookupReferenceHolidays(date, null);
      assert.equal(result.date, null);
      assert.equal(result.coverage, "unavailable");
      assert.equal(result.status, "unknown");
      assert.deepEqual(result.holidays, []);
    }
    assert.equal(lookupReferenceHolidays("2024-02-29", null).date, "2024-02-29");
  });

  it("attaches complete verified primary-source metadata to every national item", () => {
    for (const date of ["2026-01-01", "2026-04-21", "2026-10-12", "2026-11-20"]) {
      for (const holiday of lookupReferenceHolidays(date, null).holidays) {
        assert.ok(holiday.source.title);
        assert.ok(holiday.source.publisher);
        assert.ok(holiday.source.document);
        assert.equal(holiday.source.verifiedAt, "2026-10-20");
        assert.equal(new URL(holiday.source.url).protocol, "https:");
        assert.match(new URL(holiday.source.url).hostname, /(?:planalto\.gov\.br|normas\.leg\.br)$/);
      }
    }
  });
});

describe("private state and municipal holiday calendar", () => {
  it("identifies the configured reference without claiming transaction location", () => {
    const result = lookupReferenceHolidays("2026-08-22", privateCalendar());
    assert.deepEqual(result.reference, { country: "BR", state: "ZZ", municipality: "Vila Inventada",
      label: "Vila Inventada, ZZ, Brazil — home reference", locationAssumption: "home_reference" });
    assert.match(result.notes.join(" "), /does not establish transaction location/);
    assert.doesNotMatch(result.notes.join(" "), /only national holidays/);
  });

  it("loads the configured file by default", () => {
    setHolidayCalendarFile(writeCalendar(synthetic));
    assert.equal(lookupReferenceHolidays("2026-12-10").status, "public_holiday");
    assert.equal(lookupReferenceHolidays("2026-12-10").holidays[0].jurisdiction, "Vila Inventada");
  });

  it("keeps municipal fixed holidays scoped to the configured municipality", () => {
    const calendar = privateCalendar();
    for (const day of ["08-22", "12-10"]) {
      const result = lookupReferenceHolidays(`2025-${day}`, calendar);
      assert.equal(result.status, "public_holiday");
      assert.ok(result.holidays.every((holiday) => holiday.jurisdiction === "Vila Inventada"));
      assert.ok(result.holidays.every((holiday) => holiday.source.document === "Synthetic municipal law 1/2000"));
    }
    assert.equal(lookupReferenceHolidays("2007-08-22", calendar).status, "public_holiday");
  });

  it("computes Easter-relative dates while retaining municipal jurisdiction", () => {
    const calendar = privateCalendar();
    for (const date of ["2023-06-08", "2024-05-30", "2025-06-19", "2026-06-04"]) {
      const result = lookupReferenceHolidays(date, calendar);
      assert.equal(result.status, "public_holiday", date);
      const corpus = result.holidays.find((holiday) => holiday.name === "Corpus Christi");
      assert.ok(corpus, date);
      assert.equal(corpus.jurisdiction, "Vila Inventada");
      assert.equal(result.holidays.some((holiday) => holiday.jurisdiction === "BR"), false);
    }
    assert.equal(lookupReferenceHolidays("2026-06-19", calendar).holidays.some((holiday) => holiday.name === "Corpus Christi"), false);
  });

  it("records a state date separately from its coinciding national holiday", () => {
    const result = lookupReferenceHolidays("2026-09-07", privateCalendar());
    assert.deepEqual(result.holidays.map((holiday) => holiday.jurisdiction), ["BR", "ZZ"]);
    assert.ok(result.holidays[1].source.document?.includes("art. 1"));
  });

  it("limits dated optional observances to their years", () => {
    const calendar = privateCalendar();
    const result = lookupReferenceHolidays("2026-02-16", calendar);
    assert.equal(result.status, "optional_observance");
    assert.ok(result.holidays.every((holiday) => holiday.kind === "optional_observance" && holiday.jurisdiction === "Vila Inventada"));
    assert.match(result.holidays[0].scope ?? "", /Municipal public administration; not a national public holiday/);
    assert.equal(lookupReferenceHolidays("2025-02-16", calendar).status, "unknown");
    assert.equal(lookupReferenceHolidays("2027-02-16", calendar).coverage, "unavailable");
  });

  it("marks institutional calendar observances with their limited scope", () => {
    const calendar = privateCalendar();
    const result = lookupReferenceHolidays("2026-04-03", calendar);
    assert.equal(result.status, "calendar_observance");
    assert.equal(result.holidays[0].kind, "calendar_observance");
    assert.equal(result.holidays[0].jurisdiction, "Vila Inventada");
    assert.match(result.holidays[0].scope ?? "", /Synthetic courts only/);
    assert.equal(lookupReferenceHolidays("2025-04-18", calendar).status, "unknown");
  });

  it("uses an explicit jurisdiction label and a neutral source when an entry has no source", () => {
    const [holiday] = lookupReferenceHolidays("2026-06-01", privateCalendar()).holidays;
    assert.equal(holiday.jurisdiction, "Synthetic institute");
    assert.equal(holiday.source.url, "");
    assert.equal(holiday.source.verifiedAt, "not recorded");
    assert.ok(holiday.source.title && holiday.source.publisher);
  });

  it("uses partial coverage and unknown status for supported nonmatches", () => {
    const result = lookupReferenceHolidays("2026-08-14", privateCalendar());
    assert.equal(result.coverage, "partial");
    assert.equal(result.status, "unknown");
    assert.deepEqual(result.holidays, []);
    assert.match(result.notes[0], /No listed holiday/);
  });

  it("returns independent metadata objects so callers cannot mutate future results", () => {
    const calendar = privateCalendar();
    const first = lookupReferenceHolidays("2026-08-22", calendar);
    first.reference.municipality = "Other";
    first.holidays[0].source.title = "Changed";
    first.holidays.length = 0;
    const next = lookupReferenceHolidays("2026-08-22", calendar);
    assert.equal(next.reference.municipality, "Vila Inventada");
    assert.equal(next.holidays.length, 1);
    assert.match(next.holidays[0].source.title, /Vila Inventada/);
    const national = lookupReferenceHolidays("2026-12-25", null);
    national.holidays[0].source.title = "Changed";
    assert.notEqual(lookupReferenceHolidays("2026-12-25", null).holidays[0].source.title, "Changed");
  });

  it("re-reads the file after it changes", () => {
    const file = writeCalendar(synthetic);
    assert.equal(lookupReferenceHolidays("2026-12-10", loadHolidayCalendar(file)).status, "public_holiday");
    fs.writeFileSync(file, JSON.stringify({ ...synthetic, holidays: [] }));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    assert.equal(lookupReferenceHolidays("2026-12-10", loadHolidayCalendar(file)).status, "unknown");
  });
});

describe("private holiday calendar validation", () => {
  const canary = "CANARY-PRIVATE-VALUE";
  const entry = synthetic.holidays[1];
  const invalid: Array<[string, unknown]> = [
    ["unknown top-level key", { ...synthetic, extra: canary }],
    ["wrong version", { ...synthetic, version: 2 }],
    ["missing reference label", { ...synthetic, reference: { municipality: canary } }],
    ["impossible month-day", { ...synthetic, holidays: [{ ...entry, date: "02-30", name: canary }] }],
    ["both date and Easter offset", { ...synthetic, holidays: [{ ...entry, easterOffset: 1, name: canary }] }],
    ["neither date nor Easter offset", { ...synthetic, holidays: [{ scope: "municipal", kind: "public_holiday", name: canary }] }],
    ["unknown scope", { ...synthetic, holidays: [{ ...entry, scope: canary }] }],
    ["unknown kind", { ...synthetic, holidays: [{ ...entry, kind: canary }] }],
    ["non-https source", { ...synthetic, holidays: [{ ...entry, source: { url: `http://example.org/${canary}` } }] }],
    ["years out of order", { ...synthetic, holidays: [{ ...entry, firstYear: 2026, lastYear: 2020, name: canary }] }],
    ["unknown entry key", { ...synthetic, holidays: [{ ...entry, comment: canary }] }],
  ];
  for (const [label, content] of invalid) {
    it(`fails closed without echoing content: ${label}`, () => {
      const file = writeCalendar(content);
      assert.throws(() => loadHolidayCalendar(file), (error: Error & { code?: string }) => {
        assert.equal(error.code, "VALIDATION_ERROR");
        assert.match(error.message, /holiday calendar file .* is invalid/);
        assert.ok(!error.message.includes(canary));
        return true;
      });
      setHolidayCalendarFile(file);
      assert.throws(() => lookupReferenceHolidays("2026-08-22"), /holiday calendar file/);
    });
  }

  it("rejects malformed JSON, oversized files and non-files", () => {
    assert.throws(() => loadHolidayCalendar(writeCalendar(`{"reference": "${"x".repeat(10)}`, true)), /not valid JSON/);
    assert.throws(() => loadHolidayCalendar(writeCalendar(" ".repeat(HOLIDAY_CALENDAR_MAX_BYTES + 1), true)), /larger than/);
    assert.throws(() => parseHolidayCalendar(" ".repeat(HOLIDAY_CALENDAR_MAX_BYTES + 1)), /larger than/);
    assert.throws(() => loadHolidayCalendar(tmp), /not a regular file/);
  });
});
