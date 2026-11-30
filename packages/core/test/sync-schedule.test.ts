import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_SYNC_SCHEDULE, parseSyncSchedule, syncSchedulePolicy, type SchedulePolicyInput } from "../src/sync-schedule.js";

const at = (text: string) => new Date(`2026-08-${text}Z`);
const daily = { kind: "interval", hours: 24 } as const;
const policy = (input: Partial<SchedulePolicyInput>) => {
  const result = syncSchedulePolicy({ lastSuccessAt: null, lastFailure: null, schedule: daily, now: at("20T12:00:00"), ...input });
  return { due: result.due, nextRunAt: result.nextRunAt?.toISOString() ?? null };
};

describe("sync schedule policy", () => {
  it("is due at once when nothing has ever succeeded", () => {
    assert.deepEqual(policy({}), { due: true, nextRunAt: "2026-08-20T12:00:00.000Z" });
  });

  it("is due once the last success is older than the interval, for each interval", () => {
    assert.deepEqual(policy({ lastSuccessAt: at("20T01:00:00") }), { due: false, nextRunAt: "2026-08-21T01:00:00.000Z" });
    assert.deepEqual(policy({ lastSuccessAt: at("19T12:00:00") }), { due: true, nextRunAt: "2026-08-20T12:00:00.000Z" });
    assert.deepEqual(policy({ lastSuccessAt: at("20T05:00:00"), schedule: { kind: "interval", hours: 6 } }), { due: true, nextRunAt: "2026-08-20T11:00:00.000Z" });
    assert.deepEqual(policy({ lastSuccessAt: at("20T05:00:00"), schedule: { kind: "interval", hours: 12 } }), { due: false, nextRunAt: "2026-08-20T17:00:00.000Z" });
  });

  it("is due at once when the last success lies implausibly in the future, as after a clock correction", () => {
    assert.deepEqual(policy({ lastSuccessAt: at("27T09:00:00") }), { due: true, nextRunAt: "2026-08-20T12:00:00.000Z" });
    // A failure since then still backs off.
    assert.deepEqual(policy({ lastSuccessAt: at("27T09:00:00"), lastFailure: { at: at("20T11:30:00"), auth: false, count: 1 } }), { due: false, nextRunAt: "2026-08-20T12:30:00.000Z" });
    // A few minutes ahead is ordinary clock drift between two writers.
    assert.deepEqual(policy({ lastSuccessAt: at("20T12:03:00") }), { due: false, nextRunAt: "2026-08-21T12:03:00.000Z" });
  });

  it("lets a failure stamped in the future delay nothing, however often it is polled", () => {
    const future = { at: at("29T00:00:00"), auth: false, count: 1 };
    // Polled hourly across three days: due every time, never a deadline that moves with the clock.
    for (let hour = 0; hour < 72; hour += 1) {
      const now = new Date(at("20T12:00:00").valueOf() + hour * 3_600_000);
      assert.deepEqual(policy({ lastFailure: future, now }), { due: true, nextRunAt: now.toISOString() }, `hour ${hour}`);
    }
    // With a success, the normal interval from it, as if the failure were not there.
    assert.deepEqual(policy({ lastSuccessAt: at("19T11:00:00"), lastFailure: future }), { due: true, nextRunAt: "2026-08-20T11:00:00.000Z" });
    assert.deepEqual(policy({ lastSuccessAt: at("20T10:00:00"), lastFailure: { ...future, count: 3 } }), { due: false, nextRunAt: "2026-08-21T10:00:00.000Z" });
    // A failure a few minutes ahead is drift: its deadline stays where it is on every poll.
    const drift = { at: at("20T12:05:00"), auth: false, count: 1 };
    for (const now of [at("20T12:00:00"), at("20T12:30:00"), at("20T13:00:00")]) assert.deepEqual(policy({ lastFailure: drift, now }), { due: false, nextRunAt: "2026-08-20T13:05:00.000Z" });
    assert.deepEqual(policy({ lastFailure: drift, now: at("20T13:05:00") }), { due: true, nextRunAt: "2026-08-20T13:05:00.000Z" });
    // Refused credentials stay refused, whatever the clock said when they were.
    assert.deepEqual(policy({ lastFailure: { ...future, auth: true } }), { due: false, nextRunAt: null });
  });

  it("never runs on its own when the schedule is off", () => {
    assert.deepEqual(policy({ schedule: { kind: "off" } }), { due: false, nextRunAt: null });
    assert.deepEqual(policy({ schedule: { kind: "off" }, lastSuccessAt: at("01T00:00:00") }), { due: false, nextRunAt: null });
  });

  it("waits an hour after a first failure, then the normal interval after a repeated one", () => {
    const success = at("19T11:00:00");
    assert.deepEqual(policy({ lastSuccessAt: success, lastFailure: { at: at("20T11:30:00"), auth: false, count: 1 } }), { due: false, nextRunAt: "2026-08-20T12:30:00.000Z" });
    assert.deepEqual(policy({ lastSuccessAt: success, lastFailure: { at: at("20T11:00:00"), auth: false, count: 1 } }), { due: true, nextRunAt: "2026-08-20T12:00:00.000Z" });
    assert.deepEqual(policy({ lastSuccessAt: success, lastFailure: { at: at("20T11:30:00"), auth: false, count: 2 } }), { due: false, nextRunAt: "2026-08-21T11:30:00.000Z" });
    assert.deepEqual(policy({ lastFailure: { at: at("20T11:30:00"), auth: false, count: 1 } }), { due: false, nextRunAt: "2026-08-20T12:30:00.000Z" });
  });

  it("does not bring a run forward because a manual one failed soon after a success", () => {
    assert.deepEqual(policy({ lastSuccessAt: at("20T10:00:00"), lastFailure: { at: at("20T10:05:00"), auth: false, count: 1 } }), { due: false, nextRunAt: "2026-08-21T10:00:00.000Z" });
  });

  it("stops after an authentication failure, whatever the interval says", () => {
    assert.deepEqual(policy({ lastSuccessAt: at("01T00:00:00"), lastFailure: { at: at("02T00:00:00"), auth: true, count: 1 } }), { due: false, nextRunAt: null });
    assert.deepEqual(policy({ lastFailure: { at: at("02T00:00:00"), auth: true, count: 3 } }), { due: false, nextRunAt: null });
  });

  it("ignores a failure older than the last success, but not a refusal of the credentials", () => {
    assert.deepEqual(policy({ lastSuccessAt: at("20T01:00:00"), lastFailure: { at: at("19T00:00:00"), auth: false, count: 1 } }), { due: false, nextRunAt: "2026-08-21T01:00:00.000Z" });
    assert.deepEqual(policy({ lastSuccessAt: at("19T11:00:00"), lastFailure: { at: at("19T00:00:00"), auth: false, count: 2 } }), { due: true, nextRunAt: "2026-08-20T11:00:00.000Z" });
    // Another process's later success used its own keys; it says nothing about the ones that were refused.
    assert.deepEqual(policy({ lastSuccessAt: at("20T01:00:00"), lastFailure: { at: at("19T00:00:00"), auth: true, count: 1 } }), { due: false, nextRunAt: null });
  });
});

describe("sync schedule values", () => {
  it("accepts only what the contract allows, rebuilt without extra fields", () => {
    assert.deepEqual(parseSyncSchedule({ kind: "off", hours: 6 }), { kind: "off" });
    assert.deepEqual(parseSyncSchedule({ kind: "interval", hours: 12, extra: true }), { kind: "interval", hours: 12 });
    for (const value of [null, "daily", { kind: "interval", hours: 1 }, { kind: "interval", hours: "24" }, { kind: "weekly" }]) assert.equal(parseSyncSchedule(value), null);
    assert.deepEqual(DEFAULT_SYNC_SCHEDULE, { kind: "interval", hours: 24 });
  });
});
