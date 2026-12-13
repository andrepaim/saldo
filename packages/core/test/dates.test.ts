import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { localDay, parseDate, parseRange, resolveDates } from "../src/dates.js";
import { SaldoError } from "../src/errors.js";

const invalid = (pattern: RegExp) => (error: unknown) => error instanceof SaldoError && error.code === "VALIDATION_ERROR" && error.exitCode === 2 && pattern.test(error.message);

describe("date validation", () => {
  it("accepts a real calendar date in YYYY-MM-DD form, leap days included", () => {
    for (const value of ["2026-08-31", "2028-02-29", "2026-12-01"]) assert.equal(parseDate(value, "from"), value);
  });

  it("rejects any other format, naming the field", () => {
    for (const value of ["31/08/2026", "2026-8-31", "2026-08-31T00:00:00Z", " 2026-08-31", "20260831", ""]) {
      assert.throws(() => parseDate(value, "to"), invalid(/^to must be a date in YYYY-MM-DD format, received: /), JSON.stringify(value));
    }
  });

  it("rejects a date that does not exist instead of rolling it over", () => {
    for (const value of ["2026-02-30", "2026-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "2026-08-00"]) {
      assert.throws(() => parseDate(value, "from"), invalid(new RegExp(`^from is not a real calendar date: ${value}$`)), value);
    }
  });

  it("rejects a value that is not a string", () => {
    for (const value of [20260831, null, undefined, new Date("2026-08-31T00:00:00Z")]) {
      assert.throws(() => parseDate(value as unknown as string, "from"), invalid(/^from must be a date in YYYY-MM-DD format/), String(value));
    }
  });

  it("validates each bound of a range and their order", () => {
    assert.deepEqual(parseRange({ from: "2026-08-01", to: "2026-08-31" }), { from: "2026-08-01", to: "2026-08-31" });
    assert.deepEqual(parseRange({ from: "2026-08-15", to: "2026-08-15" }), { from: "2026-08-15", to: "2026-08-15" });
    assert.throws(() => parseRange({ from: "2026-08-31", to: "2026-08-01" }), invalid(/^from \(2026-08-31\) must not be after to \(2026-08-01\)\.$/));
    assert.throws(() => parseRange({ from: "2026-08-01", to: "2026-02-30" }), invalid(/^to is not a real calendar date/));
  });

  it("allows an open range on either side or both", () => {
    assert.deepEqual(parseRange({ from: "2026-08-01" }), { from: "2026-08-01" });
    assert.deepEqual(parseRange({ to: "2026-08-31" }), { to: "2026-08-31" });
    assert.deepEqual(parseRange({}), {});
    assert.throws(() => parseRange({ from: "August" }), invalid(/^from must be a date/));
    assert.throws(() => parseRange({ to: "2026-02-30" }), invalid(/^to is not a real calendar date/));
  });

  it("passes every other property through unchanged", () => {
    const filters = { search: "Invented Bakery", category: ["Food", "Transport"], limit: 25 };
    const range = parseRange({ ...filters, from: "2026-08-01", to: "2026-08-31" });
    assert.deepEqual(range, { ...filters, from: "2026-08-01", to: "2026-08-31" });
    assert.deepEqual(parseRange({ ...filters, to: undefined }), { ...filters, to: undefined });
  });
});

describe("reporting periods", () => {
  it("uses the local day and resolves starts from the selected end month", () => {
    const now = new Date(2026, 9, 31, 22, 30);
    assert.equal(localDay(now), "2026-10-31");
    assert.deepEqual(resolveDates({}, now), { from: "2026-10-01", to: "2026-10-31" });
    assert.deepEqual(resolveDates({ to: "2024-02-29" }, now), { from: "2024-02-01", to: "2024-02-29" });
    assert.deepEqual(resolveDates({ to: "2027-01-01" }, now), { from: "2027-01-01", to: "2027-01-01" });
    assert.deepEqual(resolveDates({ from: "2026-09-30" }, now), { from: "2026-09-30", to: "2026-10-31" });
    assert.throws(() => resolveDates({ from: "2026-11-01" }, now), invalid(/must not be after/));
    assert.throws(() => resolveDates({ from: "" }, now), invalid(/^from must/));
    assert.throws(() => resolveDates({ to: "" }, now), invalid(/^to must/));
  });
});
