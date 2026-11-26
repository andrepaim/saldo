/**
 * Narrowing of what the hosted Jev provider receives (L3).
 *
 * Owner names are already masked by JevRedactor. Other people's names are not:
 * PIX and transfer descriptions, `counterparty` and `enrichedCounterparty` can
 * carry them. This module offers an opt-in payload scope that drops both
 * counterparty fields and masks person-name-like runs in descriptions.
 *
 * The detection is core's person-name heuristic (`@saldo/core/redaction`), a
 * heuristic over free text, not a name database. The scope reduces exposure;
 * it does not guarantee its absence.
 */
import { maskPersonNames } from "@saldo/core/redaction";

export { containsPersonName, looksLikePersonName, maskPersonNames, PERSON_PLACEHOLDER } from "@saldo/core/redaction";

export type JevPayloadScope = "full" | "narrow";
export const JEV_PAYLOAD_SCOPES: readonly JevPayloadScope[] = ["full", "narrow"];

export function parseJevPayloadScope(value: string | undefined): JevPayloadScope {
  if (value === undefined || value === "") return "full";
  if ((JEV_PAYLOAD_SCOPES as readonly string[]).includes(value)) return value as JevPayloadScope;
  throw new Error("Jev payload scope must be full or narrow.");
}

/** Source-evidence fields that identify the other party and are dropped in the narrow scope. */
export const JEV_COUNTERPARTY_FIELDS = ["counterparty", "enrichedCounterparty"] as const;

/**
 * Apply a payload scope to one transaction's source evidence and description.
 * `full` returns the inputs unchanged.
 */
export function narrowJevText(scope: JevPayloadScope, value: string): string {
  return scope === "narrow" ? maskPersonNames(value) : value;
}

export function narrowJevEvidence(scope: JevPayloadScope, evidence: Record<string, unknown>): Record<string, unknown> {
  if (scope === "full") return evidence;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(evidence)) {
    if ((JEV_COUNTERPARTY_FIELDS as readonly string[]).includes(key)) continue;
    result[key] = typeof value === "string" ? maskPersonNames(value) : value;
  }
  return result;
}
