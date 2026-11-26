/** Offline reference calendar. National legal sources were verified on 2026-10-20.
 * It describes the owner's configured home reference, never a transaction's location.
 * The repository ships only the Brazilian national calendar. State, municipal and
 * institutional observances come from an optional private file
 * (`${SALDO_HOME}/holiday_calendar.json`, see HolidayCalendarFileSchema).
 * Deliberately partial: extraordinary, election and unverified annual closures
 * are not inferred, and a missing entry is not proof that a day was ordinary. */
import fs from "node:fs";
import { z } from "zod";
import { engineConfig } from "./config.js";
import { validationError } from "@saldo/core/errors";

export type HolidayKind = "public_holiday" | "optional_observance" | "calendar_observance";
export type HolidayScope = "state" | "municipal" | "institutional";
export type HolidaySource = { title: string; url: string; publisher: string; document?: string; verifiedAt: string };
export type ReferenceHoliday = {
  name: string; kind: HolidayKind;
  /** "BR" for national holidays; otherwise the configured state, municipality or institution label. */
  jurisdiction: string;
  source: HolidaySource;
  /** Free-text limit on who observes the date (for example one public administration). */
  scope?: string;
};
export type HolidayReference = {
  country: "BR"; state: string | null; municipality: string | null; label: string; locationAssumption: "home_reference";
};
export type ReferenceHolidayLookup = {
  date: string | null;
  reference: HolidayReference;
  status: HolidayKind | "none" | "unknown";
  coverage: "complete" | "partial" | "unavailable";
  holidays: ReferenceHoliday[];
  notes: string[];
};

export const REFERENCE_HOLIDAY_YEARS = { first: 2007, last: 2026 } as const;
export const NATIONAL_REFERENCE_LABEL = "Brazil, national holidays only";
const verifiedAt = "2026-10-20";
const sources = {
  national: {
    title: "National holidays — Lei nº 662/1949, consolidated text",
    url: "https://www.planalto.gov.br/ccivil_03/leis/l0662.htm", publisher: "Presidência da República",
    document: "Lei nº 662/1949, as amended", verifiedAt,
  },
  october: {
    title: "Nossa Senhora Aparecida — Lei nº 6.802/1980",
    url: "https://www.planalto.gov.br/ccivil_03/leis/l6802.htm", publisher: "Presidência da República",
    document: "Lei nº 6.802/1980", verifiedAt,
  },
  november: {
    title: "National Black Consciousness Day — Lei nº 14.759/2023",
    url: "https://normas.leg.br/?urn=urn%3Alex%3Abr%3Afederal%3Alei%3A2023-12-21%3B14759", publisher: "Senado Federal",
    document: "Lei nº 14.759, de 21 de dezembro de 2023", verifiedAt,
  },
} satisfies Record<string, HolidaySource>;

const nationalFixed: Array<{ day: string; name: string; source?: HolidaySource; firstYear?: number }> = [
  { day: "01-01", name: "Confraternização Universal" },
  { day: "04-21", name: "Tiradentes" },
  { day: "05-01", name: "Dia do Trabalho" },
  { day: "09-07", name: "Independência do Brasil" },
  { day: "10-12", name: "Nossa Senhora Aparecida", source: sources.october },
  { day: "11-02", name: "Finados" },
  { day: "11-15", name: "Proclamação da República" },
  // The law was enacted after 20 November 2023: its first annual occurrence is 2024.
  { day: "11-20", name: "Dia Nacional de Zumbi e da Consciência Negra", source: sources.november, firstYear: 2024 },
  { day: "12-25", name: "Natal" },
];

// --- Private calendar file --------------------------------------------------

export const HOLIDAY_CALENDAR_MAX_BYTES = 64 * 1024;
const label = (max: number) => z.string().trim().min(1).max(max);
const year = z.number().int().min(1900).max(2100);
const monthDay = z.string().regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/).refine((value) => {
  const [month, day] = value.split("-").map(Number);
  return day <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
});
const httpsUrl = z.string().max(500).refine((value) => {
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password; } catch { return false; }
});
const entryFields = {
  firstYear: year.optional(),
  lastYear: year.optional(),
  scope: z.enum(["state", "municipal", "institutional"]),
  kind: z.enum(["public_holiday", "optional_observance", "calendar_observance"]),
  name: label(200),
  /** Optional display label; defaults to the reference state or municipality. */
  jurisdiction: label(120).optional(),
  /** Optional limit on who observes the date, shown with the holiday. */
  note: label(300).optional(),
  source: z.strictObject({
    url: httpsUrl,
    title: label(300).optional(),
    publisher: label(200).optional(),
    document: label(300).optional(),
    verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).optional(),
};
const yearsInOrder = (entry: { firstYear?: number; lastYear?: number }) =>
  entry.firstYear === undefined || entry.lastYear === undefined || entry.firstYear <= entry.lastYear;
const fixedEntry = z.strictObject({ date: monthDay, ...entryFields }).refine(yearsInOrder);
const easterEntry = z.strictObject({ easterOffset: z.number().int().min(-70).max(70), ...entryFields }).refine(yearsInOrder);

/** Schema of `${SALDO_HOME}/holiday_calendar.json`. Entries are either a fixed
 * month-day (`"date": "MM-DD"`) or an offset in days from Easter Sunday
 * (`"easterOffset": 60` is Corpus Christi), optionally limited to a year range. */
export const HolidayCalendarFileSchema = z.strictObject({
  version: z.literal(1),
  reference: z.strictObject({
    label: label(120),
    state: label(60).optional(),
    municipality: label(120).optional(),
  }),
  holidays: z.array(z.union([fixedEntry, easterEntry])).max(500),
});
export type HolidayCalendar = z.infer<typeof HolidayCalendarFileSchema>;

const invalidCalendar = (file: string, problem: string) =>
  validationError(`The holiday calendar file ${file} is invalid (${problem}). Fix or remove it; no holidays were inferred from it.`);

/** Validates calendar JSON text. Errors name the failing field paths only, never values. */
export function parseHolidayCalendar(text: string, file = "holiday_calendar.json"): HolidayCalendar {
  if (Buffer.byteLength(text, "utf8") > HOLIDAY_CALENDAR_MAX_BYTES) throw invalidCalendar(file, `larger than ${HOLIDAY_CALENDAR_MAX_BYTES} bytes`);
  let json: unknown;
  try { json = JSON.parse(text); } catch { throw invalidCalendar(file, "not valid JSON"); }
  const parsed = HolidayCalendarFileSchema.safeParse(json);
  if (!parsed.success) {
    const paths = [...new Set(parsed.error.issues.map((issue) => issue.path.map(String).join(".") || "(root)"))].slice(0, 5);
    throw invalidCalendar(file, `check ${paths.join(", ")}`);
  }
  return parsed.data;
}

let fileOverride: string | undefined;
/** Points lookups at another calendar file (tests); undefined restores the configured path. */
export function setHolidayCalendarFile(file: string | undefined) { fileOverride = file; cache = undefined; }
export function holidayCalendarFile() { return fileOverride ?? engineConfig.holidayCalendarFile; }

let cache: { file: string; stamp: string; calendar: HolidayCalendar } | undefined;
/** Reads the optional private calendar. A missing file means national holidays
 * only; an unreadable, oversized or invalid file fails closed with an error. */
export function loadHolidayCalendar(file = holidayCalendarFile()): HolidayCalendar | null {
  let fd: number;
  try { fd = fs.openSync(file, "r"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { if (cache?.file === file) cache = undefined; return null; }
    throw invalidCalendar(file, "cannot be read");
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw invalidCalendar(file, "not a regular file");
    if (stat.size > HOLIDAY_CALENDAR_MAX_BYTES) throw invalidCalendar(file, `larger than ${HOLIDAY_CALENDAR_MAX_BYTES} bytes`);
    const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (cache?.file === file && cache.stamp === stamp) return cache.calendar;
    const buffer = Buffer.alloc(HOLIDAY_CALENDAR_MAX_BYTES + 1);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const calendar = parseHolidayCalendar(buffer.subarray(0, length).toString("utf8"), file);
    cache = { file, stamp, calendar };
    return calendar;
  } finally { fs.closeSync(fd); }
}

// --- Lookup -----------------------------------------------------------------

function validDate(raw: string | null): { value: string; year: number } | null {
  if (typeof raw !== "string" || !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(raw)) return null;
  const date = new Date(`${raw}T00:00:00Z`);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== raw) return null;
  return { value: raw, year: Number(raw.slice(0, 4)) };
}

// Gregorian Meeus/Jones/Butcher computus; dates are UTC date arithmetic only.
// The lookup constrains years to verified statutory scope before calling it.
function easterSunday(year: number) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = (h + l - 7 * m + 114) % 31 + 1;
  return new Date(Date.UTC(year, month - 1, day));
}
function easterOffsetDate(year: number, offset: number) {
  const date = easterSunday(year); date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function referenceFor(calendar: HolidayCalendar | null): HolidayReference {
  return {
    country: "BR", state: calendar?.reference.state ?? null, municipality: calendar?.reference.municipality ?? null,
    label: calendar?.reference.label ?? NATIONAL_REFERENCE_LABEL, locationAssumption: "home_reference",
  };
}

const scopeLabels: Record<HolidayScope, string> = { state: "State", municipal: "Municipal", institutional: "Institutional" };

export function lookupReferenceHolidays(date: string | null, calendar: HolidayCalendar | null = loadHolidayCalendar()): ReferenceHolidayLookup {
  const reference = referenceFor(calendar);
  const parsed = validDate(date);
  const result: ReferenceHolidayLookup = {
    date: parsed?.value ?? null, reference, status: "unknown", coverage: "unavailable", holidays: [], notes: [],
  };
  if (!parsed) {
    result.notes.push("A valid calendar date is unavailable; no holiday was inferred.");
    return result;
  }
  if (parsed.year < REFERENCE_HOLIDAY_YEARS.first || parsed.year > REFERENCE_HOLIDAY_YEARS.last) {
    result.notes.push(`Verified reference-calendar scope is ${REFERENCE_HOLIDAY_YEARS.first}–${REFERENCE_HOLIDAY_YEARS.last}; this year is unavailable.`);
    return result;
  }
  result.coverage = "partial";
  const day = parsed.value.slice(5);
  for (const holiday of nationalFixed) {
    if (day === holiday.day && parsed.year >= (holiday.firstYear ?? REFERENCE_HOLIDAY_YEARS.first)) {
      result.holidays.push({ name: holiday.name, kind: "public_holiday", jurisdiction: "BR", source: { ...(holiday.source ?? sources.national) } });
    }
  }
  for (const entry of calendar?.holidays ?? []) {
    if (parsed.year < (entry.firstYear ?? -Infinity) || parsed.year > (entry.lastYear ?? Infinity)) continue;
    const matches = "date" in entry ? day === entry.date : parsed.value === easterOffsetDate(parsed.year, entry.easterOffset);
    if (!matches) continue;
    const jurisdiction = entry.jurisdiction
      ?? (entry.scope === "state" ? reference.state : reference.municipality) ?? scopeLabels[entry.scope];
    result.holidays.push({
      name: entry.name, kind: entry.kind, jurisdiction,
      ...(entry.note ? { scope: entry.note } : {}),
      source: {
        title: entry.source?.title ?? `${reference.label} calendar`, url: entry.source?.url ?? "",
        publisher: entry.source?.publisher ?? "Local configuration",
        ...(entry.source?.document ? { document: entry.source.document } : {}),
        verifiedAt: entry.source?.verifiedAt ?? "not recorded",
      },
    });
  }
  if (result.holidays.some((holiday) => holiday.kind === "public_holiday")) result.status = "public_holiday";
  else if (result.holidays.some((holiday) => holiday.kind === "optional_observance")) result.status = "optional_observance";
  else if (result.holidays.some((holiday) => holiday.kind === "calendar_observance")) result.status = "calendar_observance";
  if (!result.holidays.length) result.notes.push("No listed holiday in the verified reference rules. Partial coverage does not establish an ordinary working day.");
  result.notes.push("This is the owner's home-reference calendar; it does not establish transaction location.");
  result.notes.push("Coverage omits unverified annual, extraordinary and election-related observances. Optional and court calendars have limited institutional scope.");
  if (!calendar) result.notes.push("No state or municipal calendar is configured; only national holidays are listed.");
  return result;
}
