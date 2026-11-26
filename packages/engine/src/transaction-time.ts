export type TemporalObservation = {
  source: "purchase" | "posting";
  sourceLabel: string;
  date: string | null;
  displayDate: string | null;
  weekday: string | null;
  time: string | null;
  timeZone: "America/Sao_Paulo" | null;
  precision: "timestamp" | "date_only" | "timezone_missing" | "invalid" | "missing";
  availabilityLabel: string;
};

export type TransactionTimeDescription = {
  timeZone: "America/Sao_Paulo";
  primarySource: "purchase" | "posting" | null;
  primaryDate: string | null;
  purchase: TemporalObservation;
  posting: TemporalObservation;
  notes: string[];
};

const TIME_ZONE = "America/Sao_Paulo" as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const localTimestamp = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE, calendar: "iso8601", numberingSystem: "latn",
  year: "numeric", month: "2-digit", day: "2-digit", weekday: "long",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const calendarWeekday = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", calendar: "iso8601", weekday: "long" });
const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/;
const dateTime = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})?$/;

function calendarDate(year: number, month: number, day: number): Date | null {
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  // Date.UTC treats years 0..99 as 1900..1999, so use the explicit full-year
  // setter before checking for calendar rollover (for example February 30).
  const value = new Date(0);
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCFullYear(year, month - 1, day);
  return value.getUTCFullYear() === year && value.getUTCMonth() === month - 1 && value.getUTCDate() === day ? value : null;
}

function presentation(date: string, weekday: string) {
  const [year, month, day] = date.split("-");
  return { date, displayDate: `${day} ${MONTHS[Number(month) - 1]} ${year}`, weekday };
}

function observe(source: "purchase" | "posting", raw: string | null): TemporalObservation {
  const noun = source === "purchase" ? "Purchase" : "Posting";
  const observation: TemporalObservation = {
    source, sourceLabel: source === "purchase" ? "Source-reported purchase" : "Bank posting",
    date: null, displayDate: null, weekday: null, time: null, timeZone: null,
    precision: "missing", availabilityLabel: `${noun} date unavailable.`,
  };
  if (raw == null || (typeof raw === "string" && !raw.trim())) return observation;
  const invalid = (): TemporalObservation => ({ ...observation, precision: "invalid", availabilityLabel: `${noun} date is invalid or unsupported.` });
  if (typeof raw !== "string" || raw.length > 80) return invalid();
  const text = raw.trim(), plain = dateOnly.exec(text), timestamp = dateTime.exec(text);
  const match = plain ?? timestamp;
  if (!match) return invalid();
  const day = calendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
  if (!day) return invalid();
  if (plain) {
    return { ...observation, ...presentation(text, calendarWeekday.format(day)), precision: "date_only",
      availabilityLabel: source === "purchase" ? "Source-reported purchase date only; purchase time unavailable."
        : "Bank posting date only; purchase and payment time unavailable." };
  }
  const hour = Number(timestamp![4]), minute = Number(timestamp![5]), second = Number(timestamp![6] ?? 0);
  if (hour > 23 || minute > 59 || second > 59) return invalid();
  const offset = timestamp![8];
  if (!offset) {
    return { ...observation, ...presentation(text.slice(0, 10), calendarWeekday.format(day)), precision: "timezone_missing",
      availabilityLabel: source === "purchase" ? "Source-reported purchase date; timezone missing, so its hour is unavailable."
        : "Bank posting date; timezone missing, so its hour is unavailable and is not a payment time." };
  }
  let offsetMinutes = 0;
  if (offset !== "Z") {
    const offsetHour = Number(offset.slice(1, 3)), offsetMinute = Number(offset.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return invalid();
    offsetMinutes = (offsetHour * 60 + offsetMinute) * (offset[0] === "+" ? 1 : -1);
  }
  const milliseconds = Number((timestamp![7] ?? "").slice(0, 3).padEnd(3, "0"));
  day.setUTCHours(hour, minute, second, milliseconds);
  const instant = new Date(day.getTime() - offsetMinutes * 60_000);
  if (!Number.isFinite(instant.getTime())) return invalid();
  try {
    const parts = Object.fromEntries(localTimestamp.formatToParts(instant).map((part) => [part.type, part.value]));
    const localDate = `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}`;
    if (!dateOnly.test(localDate)) return invalid();
    return { ...observation, ...presentation(localDate, parts.weekday), time: `${parts.hour}:${parts.minute}`,
      timeZone: TIME_ZONE, precision: "timestamp",
      availabilityLabel: source === "purchase" ? "Source-reported purchase timestamp, shown in São Paulo time."
        : "Bank posting timestamp, shown in São Paulo time; not necessarily the purchase or payment time." };
  } catch { return invalid(); }
}

/** Presentation only: this does not rewrite transaction dates or create model
 * features. Explicit-offset instants use IANA rules, including historical DST.
 * Date-only and timezone-unknown values never acquire a fabricated hour. */
export function describeTransactionTime(input: { postingDate: string | null; purchaseDate: string | null }): TransactionTimeDescription {
  const purchase = observe("purchase", input.purchaseDate), posting = observe("posting", input.postingDate);
  const primary = purchase.date !== null ? purchase : posting.date !== null ? posting : null;
  const notes: string[] = [];
  if (purchase.date) notes.push("Purchase timing comes from source-reported metadata and may differ from the actual purchase time.");
  if (posting.date) notes.push("Posting timing describes the bank record, not necessarily when the purchase or payment occurred.");
  if (primary?.source === "posting") notes.push("No usable purchase date was supplied; posting timing is shown instead.");
  if (primary?.precision === "date_only") notes.push("The primary source supplies a calendar date only; no hour was supplied.");
  if (primary?.precision === "timezone_missing") notes.push("The primary source has no timezone; its hour is intentionally unavailable.");
  if (!primary) notes.push("No valid purchase or posting date is available.");
  return { timeZone: TIME_ZONE, primarySource: primary?.source ?? null, primaryDate: primary?.date ?? null, purchase, posting, notes };
}
