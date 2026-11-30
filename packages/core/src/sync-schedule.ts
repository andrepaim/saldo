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

/** How far ahead of this clock another writer's timestamp may be and still count as drift. */
const CLOCK_DRIFT_MS = 10 * 60 * 1000;
/** A time recorded under a clock that has since been corrected backwards cannot schedule anything: it is taken as null,
 * never as a date to wait for. */
export const credible = (date: Date | null, now: Date): Date | null => date && date.valueOf() > now.valueOf() + CLOCK_DRIFT_MS ? null : date;

/** Due when the last success is older than the interval, or there has never been one (or it lies in the future). After a failure the first retry
 * waits an hour and later ones the normal interval, never earlier than the success-based time; an authentication
 * failure stops automatic runs whatever came after it (the caller drops it once those keys change or are accepted);
 * `off` never runs on its own.
 * A failure stamped implausibly far ahead says nothing about when it happened, so it delays nothing: taking it as now
 * would move the retry an hour ahead on every poll, forever. If the run it lets through fails too, that failure,
 * stamped by this clock, sets the backoff. */
export function syncSchedulePolicy(input: SchedulePolicyInput): { due: boolean; nextRunAt: Date | null } {
  const { schedule, now } = input, lastSuccessAt = credible(input.lastSuccessAt, now);
  if (schedule.kind === "off") return { due: false, nextRunAt: null };
  const interval = schedule.hours * HOUR_MS;
  // Refused credentials are refused until the caller says otherwise, whenever they were refused and whatever succeeded
  // since (another process's sync used its own keys).
  if (input.lastFailure?.auth) return { due: false, nextRunAt: null };
  const lastFailure = input.lastFailure && credible(input.lastFailure.at, now) ? input.lastFailure : null;
  // A failure older than the last success no longer says anything about the next run.
  const failure = lastFailure && (!lastSuccessAt || lastFailure.at > lastSuccessAt) ? lastFailure : null;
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
