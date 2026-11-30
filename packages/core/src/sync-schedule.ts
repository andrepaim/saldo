import type { SyncSchedule } from "./sync-service.js";

/** When a host's scheduled sync runs next. Pure, so the host only owns the timer and the wake events. */

export const DEFAULT_SYNC_SCHEDULE: SyncSchedule = { kind: "interval", hours: 24 };
const HOUR_MS = 60 * 60 * 1000;
/** After a failure that is not an authentication failure, the next automatic attempt waits this long. */
export const FAILURE_RETRY_MS = HOUR_MS;

/** The most recent failed attempt after the last success. */
export interface SyncFailure {
  at: Date;
  /** Pluggy refused the credentials: retrying cannot help until they change. */
  auth: boolean;
  /** Failures since the last success, this one included. */
  count: number;
}

export interface SchedulePolicyInput { lastSuccessAt: Date | null; lastFailure: SyncFailure | null; schedule: SyncSchedule; now: Date }

/** Due when the last success is older than the interval, or there has never been one. After a failure the first retry
 * waits an hour and later ones the normal interval, never earlier than the success-based time; an authentication
 * failure stops automatic runs (the caller drops it once the access changes); `off` never runs on its own. */
export function syncSchedulePolicy(input: SchedulePolicyInput): { due: boolean; nextRunAt: Date | null } {
  const { lastSuccessAt, schedule, now } = input;
  if (schedule.kind === "off") return { due: false, nextRunAt: null };
  const interval = schedule.hours * HOUR_MS;
  // A failure older than the last success no longer says anything about the next run.
  const failure = input.lastFailure && (!lastSuccessAt || input.lastFailure.at > lastSuccessAt) ? input.lastFailure : null;
  if (failure?.auth) return { due: false, nextRunAt: null };
  let next = lastSuccessAt ? lastSuccessAt.valueOf() + interval : now.valueOf();
  if (failure) next = Math.max(next, failure.at.valueOf() + (failure.count > 1 ? interval : FAILURE_RETRY_MS));
  return { due: next <= now.valueOf(), nextRunAt: new Date(next) };
}

/** A schedule as the contract allows it, rebuilt without extra fields; null for anything else. */
export function parseSyncSchedule(value: unknown): SyncSchedule | null {
  if (!value || typeof value !== "object") return null;
  const { kind, hours } = value as { kind?: unknown; hours?: unknown };
  if (kind === "off") return { kind: "off" };
  if (kind === "interval" && (hours === 6 || hours === 12 || hours === 24)) return { kind: "interval", hours };
  return null;
}
