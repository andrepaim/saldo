// Shared number and date formatters for every page. Each export keeps the exact output of the copy it replaces.

export const brl = new Intl.NumberFormat("en-US", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
export const brlPrecise = new Intl.NumberFormat("en-US", { style: "currency", currency: "BRL" });
export const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

const currencyFormats = new Map<string, Intl.NumberFormat>();
export const inCurrency = (code: string, value: number) => {
  if (!currencyFormats.has(code)) currencyFormats.set(code, new Intl.NumberFormat("en-US", { style: "currency", currency: code, maximumFractionDigits: 0 }));
  return currencyFormats.get(code)!.format(value);
};

// Review queue amount: two decimals in the item's own currency, falling back to a plain "CODE 0.00" for unknown codes.
export const moneyLabel = (amount: number, currency: string) => {
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "BRL" }).format(amount); }
  catch { return `${currency} ${amount.toFixed(2)}`; }
};

// "03 Jan 2025". Accepts a date or a full timestamp.
export const day = (value: string) => new Intl.DateTimeFormat("en-US", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(value));

// "3 Jan 2025". Accepts a date or a timestamp; returns the input unchanged when it is not a date (Review).
export const dayLoose = (value: string) => {
  const parsed = new Date(value);
  return Number.isFinite(parsed.valueOf()) ? new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(parsed) : value;
};

const shortDay = new Intl.DateTimeFormat("en-US", { day: "2-digit", month: "short", timeZone: "UTC" });
// "03 Jan". Accepts a date or a full timestamp (Flexible spending).
export const dayShort = (value: string) => shortDay.format(new Date(value));
// "03 Jan". Accepts a YYYY-MM-DD date only; a timestamp makes this throw (Plan).
export const dayShortDateOnly = (value: string) => shortDay.format(new Date(`${value}T12:00:00Z`));

// "Jan 25" from "2025-01".
export const monthShort = (value: string) => new Intl.DateTimeFormat("en-US", { month: "short", year: "2-digit", timeZone: "UTC" }).format(new Date(`${value}-01T12:00:00Z`));
// "January 2025" from "2025-01".
export const monthLong = (value: string) => new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${value}-01T12:00:00Z`));
