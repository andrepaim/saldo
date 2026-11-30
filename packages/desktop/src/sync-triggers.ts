// When the backend asks the sync service whether a run is due. The policy (how old the last success may be, backoff
// after a failure) belongs to the service; this only decides the moments to ask: once the server is up, on a fixed
// tick, and shortly after the machine wakes or the network comes back.

export const TICK_MS = 15 * 60_000;
/** A machine that just woke often has no network yet; asking a little later avoids a failed run and its notice. */
export const WAKE_DELAY_MS = 10_000;

export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const realTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface SyncTriggers {
  /** Asks once now, then on every tick. */
  start(): void;
  /** The machine woke or the network came back: ask again after a short delay (repeated wakes collapse into one). */
  wake(): void;
  stop(): void;
}

export function createSyncTriggers(options: { runIfDue: () => Promise<void>; onError?: (error: unknown) => void; timers?: Timers; tickMs?: number; wakeDelayMs?: number }): SyncTriggers {
  const timers = options.timers ?? realTimers;
  let tick: unknown;
  let wakeTimer: unknown;
  let inFlight = false;
  let stopped = true;

  // One question at a time: a trigger that arrives while one is being answered is dropped, since that answer
  // already reflects the moment it fired.
  function ask() {
    if (stopped || inFlight) return;
    inFlight = true;
    let pending: Promise<void>;
    try { pending = Promise.resolve(options.runIfDue()); } catch (error) { pending = Promise.reject(error); }
    pending.catch((error) => options.onError?.(error)).finally(() => { inFlight = false; });
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      ask();
      tick = timers.setInterval(ask, options.tickMs ?? TICK_MS);
    },
    wake() {
      if (stopped) return;
      if (wakeTimer !== undefined) timers.clearTimeout(wakeTimer);
      wakeTimer = timers.setTimeout(() => { wakeTimer = undefined; ask(); }, options.wakeDelayMs ?? WAKE_DELAY_MS);
    },
    stop() {
      stopped = true;
      if (tick !== undefined) timers.clearInterval(tick);
      if (wakeTimer !== undefined) timers.clearTimeout(wakeTimer);
      tick = wakeTimer = undefined;
    },
  };
}
