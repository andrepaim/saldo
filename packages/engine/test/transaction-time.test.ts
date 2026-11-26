import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeTransactionTime } from "../src/transaction-time.js";

describe("transaction timing presentation", () => {
  it("converts explicit-offset instants across a São Paulo calendar-day boundary", () => {
    const result = describeTransactionTime({ purchaseDate: "2026-10-20T01:30:00Z", postingDate: "2026-10-21T14:15:00Z" });
    assert.equal(result.timeZone, "America/Sao_Paulo");
    assert.equal(result.primarySource, "purchase");
    assert.equal(result.primaryDate, "2026-10-19");
    assert.equal(result.purchase.date, "2026-10-19");
    assert.equal(result.purchase.displayDate, "19 Oct 2026");
    assert.equal(result.purchase.weekday, "Monday");
    assert.equal(result.purchase.time, "22:30");
    assert.equal(result.purchase.timeZone, "America/Sao_Paulo");
    assert.equal(result.purchase.precision, "timestamp");
    assert.equal(result.posting.date, "2026-10-21");
    assert.equal(result.posting.time, "11:15");
    assert.match(result.posting.sourceLabel, /posting/i);
    assert.match(result.posting.availabilityLabel, /not necessarily.*purchase or payment/i);
  });

  it("honors an explicit source offset instead of assuming that its clock was UTC", () => {
    const result = describeTransactionTime({ purchaseDate: "2026-10-20T00:30:00+02:00", postingDate: null });
    assert.equal(result.primaryDate, "2026-10-19");
    assert.equal(result.purchase.weekday, "Monday");
    assert.equal(result.purchase.time, "19:30");
    assert.equal(result.posting.precision, "missing");
  });

  it("keeps date-only weekdays without shifting UTC midnight to the preceding day", () => {
    const result = describeTransactionTime({ purchaseDate: "2026-10-20", postingDate: "2026-10-21" });
    assert.equal(result.primaryDate, "2026-10-20");
    assert.equal(result.purchase.weekday, "Tuesday");
    assert.equal(result.purchase.time, null);
    assert.equal(result.purchase.timeZone, null);
    assert.equal(result.purchase.precision, "date_only");
    assert.equal(result.posting.date, "2026-10-21");
    assert.equal(result.posting.weekday, "Wednesday");
    assert.equal(result.posting.time, null);
    assert.ok(result.notes.some((note) => /no hour was supplied/i.test(note)));
  });

  it("prefers a source-reported purchase calendar date over a more precise posting timestamp", () => {
    const result = describeTransactionTime({ purchaseDate: "2026-10-20", postingDate: "2026-10-21T15:45:00Z" });
    assert.equal(result.primarySource, "purchase");
    assert.equal(result.primaryDate, "2026-10-20");
    assert.equal(result.purchase.time, null);
    assert.equal(result.posting.time, "12:45");
    assert.match(result.purchase.sourceLabel, /source-reported/i);
    assert.ok(result.notes.some((note) => /may differ from the actual purchase time/i.test(note)));
  });

  it("retains a naive datetime's calendar and weekday but does not interpret its hour", () => {
    const result = describeTransactionTime({ purchaseDate: "2026-10-20T23:59:59.123", postingDate: "2026-10-21T12:00:00Z" });
    assert.equal(result.primarySource, "purchase");
    assert.equal(result.purchase.date, "2026-10-20");
    assert.equal(result.purchase.weekday, "Tuesday");
    assert.equal(result.purchase.precision, "timezone_missing");
    assert.equal(result.purchase.time, null);
    assert.equal(result.purchase.timeZone, null);
    assert.match(result.purchase.availabilityLabel, /timezone missing/i);
    assert.ok(result.notes.some((note) => /hour is intentionally unavailable/i.test(note)));
  });

  it("falls back to clearly labeled posting evidence when purchase timing is missing or invalid", () => {
    for (const purchaseDate of [null, "", "2026-02-30", "not-an-ISO-date"]) {
      const result = describeTransactionTime({ purchaseDate, postingDate: "2026-10-20T13:00:00-03:00" });
      assert.equal(result.primarySource, "posting");
      assert.equal(result.primaryDate, "2026-10-20");
      assert.equal(result.posting.time, "13:00");
      assert.match(result.posting.sourceLabel, /bank posting/i);
      assert.ok(result.notes.some((note) => /posting timing is shown instead/i.test(note)));
    }
  });

  it("does not guess that an explicit midnight timestamp is a fabricated placeholder", () => {
    const result = describeTransactionTime({ purchaseDate: "2026-10-20T00:00:00-03:00", postingDate: null });
    assert.equal(result.purchase.precision, "timestamp");
    assert.equal(result.purchase.date, "2026-10-20");
    assert.equal(result.purchase.time, "00:00");
    assert.match(result.purchase.availabilityLabel, /source-reported purchase timestamp/i);
  });

  it("uses IANA historical daylight-saving rules rather than a fixed UTC-minus-three offset", () => {
    const summer2018 = describeTransactionTime({ purchaseDate: "2018-12-01T15:00:00Z", postingDate: null });
    const summer2026 = describeTransactionTime({ purchaseDate: "2026-12-01T15:00:00Z", postingDate: null });
    assert.equal(summer2018.purchase.time, "13:00");
    assert.equal(summer2026.purchase.time, "12:00");
    const beforeTransition = describeTransactionTime({ purchaseDate: "2018-11-04T02:30:00Z", postingDate: null });
    const afterTransition = describeTransactionTime({ purchaseDate: "2018-11-04T03:30:00Z", postingDate: null });
    assert.equal(beforeTransition.purchase.date, "2018-11-03");
    assert.equal(beforeTransition.purchase.time, "23:30");
    assert.equal(afterTransition.purchase.date, "2018-11-04");
    assert.equal(afterTransition.purchase.time, "01:30");
  });

  it("strictly rejects invalid ISO calendars, times and offsets without normalizing them", () => {
    for (const purchaseDate of ["2026-02-29", "2024-02-30", "2026-04-31", "2026-13-01", "2026-00-01", "2026-01-00",
      "2026-10-20T24:00:00Z", "2026-10-20T12:60:00Z", "2026-10-20T12:00:60Z", "2026-10-20T12:00:00+24:00",
      "2026-10-20T12:00:00+03:60", "20/10/2026", "2026-10-20 12:00:00Z", "2026-10-20T12:00:00Z trailing"]) {
      const result = describeTransactionTime({ purchaseDate, postingDate: null });
      assert.equal(result.purchase.precision, "invalid", purchaseDate);
      assert.equal(result.purchase.date, null);
      assert.equal(result.purchase.weekday, null);
      assert.equal(result.purchase.time, null);
      assert.equal(result.primarySource, null);
      assert.equal(result.primaryDate, null);
    }
    assert.equal(describeTransactionTime({ purchaseDate: "2024-02-29", postingDate: null }).purchase.weekday, "Thursday");
  });

  it("reports unavailable observations safely and supports ISO minute precision", () => {
    const missing = describeTransactionTime({ purchaseDate: null, postingDate: " " });
    assert.equal(missing.primarySource, null);
    assert.equal(missing.purchase.precision, "missing");
    assert.equal(missing.posting.precision, "missing");
    assert.ok(missing.notes.some((note) => /No valid purchase or posting date/i.test(note)));
    const minute = describeTransactionTime({ purchaseDate: "2026-10-20T15:42Z", postingDate: null });
    assert.equal(minute.purchase.time, "12:42");
    assert.equal(minute.purchase.precision, "timestamp");
  });
});
