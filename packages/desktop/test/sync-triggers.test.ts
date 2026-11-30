import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSyncTriggers, TICK_MS, type Timers, WAKE_DELAY_MS } from "../src/sync-triggers.js";

/** Timers driven by hand: `advance` runs whatever falls due, in order. */
function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; every?: number; callback: () => void }>();
  const api: Timers = {
    setTimeout: (callback, ms) => { const id = nextId++; timers.set(id, { at: now + ms, callback }); return id; },
    clearTimeout: (id) => { timers.delete(id as number); },
    setInterval: (callback, ms) => { const id = nextId++; timers.set(id, { at: now + ms, every: ms, callback }); return id; },
    clearInterval: (id) => { timers.delete(id as number); },
  };
  return {
    api,
    pending: () => timers.size,
    async advance(ms: number) {
      const end = now + ms;
      // Let a check started outside the clock (at start) settle first, as real time would.
      await new Promise((resolve) => setImmediate(resolve));
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        now = timer.at;
        if (timer.every) timer.at += timer.every; else timers.delete(id);
        timer.callback();
        await new Promise((resolve) => setImmediate(resolve));
      }
      now = end;
    },
  };
}

function setup(runIfDue?: () => Promise<void>) {
  const clock = fakeTimers();
  const calls: number[] = [];
  const errors: unknown[] = [];
  const triggers = createSyncTriggers({ runIfDue: runIfDue ?? (async () => { calls.push(1); }), onError: (error) => errors.push(error), timers: clock.api });
  return { clock, calls, errors, triggers };
}

describe("sync triggers", () => {
  it("asks once at start and then on every tick", async () => {
    const { clock, calls, triggers } = setup();
    triggers.start();
    await clock.advance(0);
    assert.equal(calls.length, 1);
    await clock.advance(TICK_MS * 3);
    assert.equal(calls.length, 4);
  });

  it("asks a short while after a wake, and collapses wakes that come together", async () => {
    const { clock, calls, triggers } = setup();
    triggers.start();
    await clock.advance(1000);
    triggers.wake();
    await clock.advance(WAKE_DELAY_MS / 2);
    triggers.wake();
    await clock.advance(WAKE_DELAY_MS - 1);
    assert.equal(calls.length, 1, "the second wake restarted the delay");
    await clock.advance(1);
    assert.equal(calls.length, 2);
  });

  it("does not ask again while an answer is pending", async () => {
    let finish: () => void = () => {};
    let calls = 0;
    const { clock, triggers } = setup(() => { calls++; return new Promise<void>((resolve) => { finish = resolve; }); });
    triggers.start();
    await clock.advance(TICK_MS * 2);
    assert.equal(calls, 1);
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    await clock.advance(TICK_MS);
    assert.equal(calls, 2);
  });

  it("reports a failed check and keeps ticking", async () => {
    let calls = 0;
    const { clock, errors, triggers } = setup(async () => { calls++; throw new Error("offline"); });
    triggers.start();
    await clock.advance(TICK_MS);
    assert.equal(calls, 2);
    assert.equal(errors.length, 2);
  });

  it("does nothing before start or after stop, and leaves no timer behind", async () => {
    const { clock, calls, triggers } = setup();
    triggers.wake();
    await clock.advance(TICK_MS);
    assert.equal(calls.length, 0);
    triggers.start();
    triggers.wake();
    triggers.stop();
    assert.equal(clock.pending(), 0);
    await clock.advance(TICK_MS * 2);
    assert.equal(calls.length, 1);
  });
});
