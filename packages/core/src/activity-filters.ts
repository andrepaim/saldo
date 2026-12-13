import { validationError } from "./errors.js";

export const CLASSIFICATIONS = ["expense", "income", "internal_transfer", "investment", "debt_payment", "other"] as const;
export const ACTIVITY_RAILS = ["PIX", "TED", "BOLETO", "DOC"] as const;

function values(value?: string | string[]) {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

export function textFilters(label: string, value?: string | string[]) {
  const result = values(value);
  if (result.some((entry) => !entry.trim())) throw validationError(`${label} cannot be blank.`);
  return result;
}

export function activityRails(value?: string | string[]) {
  return values(value).map((entry) => {
    const rail = entry.trim().toUpperCase();
    if (!ACTIVITY_RAILS.some((choice) => choice === rail)) {
      throw validationError(`Choose a payment rail from ${ACTIVITY_RAILS.join(", ")}. For a card account, use --account <card-id>.`);
    }
    return rail;
  });
}

export function activityClassifications(value?: string | string[]) {
  return values(value).map((entry) => {
    const classification = entry.trim().toLowerCase();
    if (!CLASSIFICATIONS.some((choice) => choice === classification)) {
      throw validationError(`Choose a classification from ${CLASSIFICATIONS.join(", ")}.`);
    }
    return classification;
  });
}
