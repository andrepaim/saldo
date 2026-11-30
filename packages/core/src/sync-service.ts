import { createHash } from "node:crypto";
import type { SqliteDatabase } from "./database.js";
import { SaldoError, validationError } from "./errors.js";
import { authenticate, parsePythonJson, PluggyClient, PluggyError, type PluggyErrorCode } from "./pluggy.js";
import type { SecretStore } from "./secrets.js";
import { credible, DEFAULT_SYNC_SCHEDULE, parseSyncSchedule, syncSchedulePolicy, type SyncFailure } from "./sync-schedule.js";
import { liveSyncLockHolder, publicSyncError, runSync, storedSyncError, syncTimestamp, type SyncCounts } from "./sync.js";

/** What Pluggy sync needs: the application's credentials and the item IDs to read. Passed as arguments, never read
 * from the environment or a file. */
export interface PluggyAccess { clientId: string; clientSecret: string; itemIds: string[] }

/** How often a host syncs on its own. */
export type SyncSchedule = { kind: "off" } | { kind: "interval"; hours: 6 | 12 | 24 };

/** A snapshot of the sync state, as shown in the app and the tray. Timestamps are ISO 8601. */
export interface SyncStatus {
  /** True once Pluggy access is stored. */
  configured: boolean;
  running: boolean;
  /** The most recent run, whether it succeeded or failed. A failed run carries a sentence for the user (`error`) and
   * its cause (`kind`): the stored keys, an Item ID, the network, another sync holding the ledger, or anything else. */
  lastRun: { at: string; ok: boolean; error?: string; kind?: "credentials" | "item" | "network" | "busy" | "other"; counts?: Record<string, number> } | null;
  lastSuccessAt: string | null;
  /** When the schedule runs next; null when nothing is scheduled. */
  nextRunAt: string | null;
  schedule: SyncSchedule;
}

/** Sync as a long-lived service a host drives (the desktop backend), over the same `runSync` the CLI uses. */
export interface SyncService {
  status(): Promise<SyncStatus>;
  /** Resolves when the run ends; rejects with a SaldoError. A second call while running joins the first. */
  runNow(): Promise<SyncStatus>;
  /** Checks the given access against Pluggy without syncing or storing anything. */
  testConnection(access: PluggyAccess): Promise<{ ok: true; items: number } | { ok: false; error: string }>;
  setSchedule(schedule: SyncSchedule): Promise<SyncStatus>;
  /** Called on start and on wake: runs when the last success is older than the schedule allows. */
  runIfDue(): Promise<void>;
}

/** The name the Pluggy access is stored under in a SecretStore, as the JSON of a PluggyAccess. */
export const PLUGGY_SECRET = "pluggy";

/** What a host supplies to run sync as a service. */
export interface SyncServiceOptions {
  /** Where the Pluggy access lives (under PLUGGY_SECRET). */
  secrets: SecretStore;
  /** Opens the ledger read-write with the host's migrations applied. The service closes what it opens. */
  openDatabase: () => SqliteDatabase;
  /** Where the schedule is kept between launches. */
  settings: { read(): Promise<SyncSchedule | null>; write(schedule: SyncSchedule): Promise<void> };
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Called whenever the status changes (a run starts or ends, the schedule or the access changes). */
  onChange?: (status: SyncStatus) => void;
}

/** Where a refusal of the stored access is remembered between launches, so a restart does not retry it: the access's
 * fingerprint and when, never the access. It sits beside the access in the same store, which a host keeps encrypted;
 * a host's settings store holds only the schedule. */
const REFUSED_SECRET = "pluggy.refused";

/** The CLI's default `--lookback-days`. */
const LOOKBACK_DAYS = 7;

/** A failed run as the status shows it. */
interface FailureView { error: string; kind: NonNullable<NonNullable<SyncStatus["lastRun"]>["kind"]> }
interface LocalFailure { at: Date; view: FailureView; auth: boolean; fingerprint: string }
interface LedgerRuns {
  lastRun: { id: number; at: string; date: Date | null; ok: boolean; error: string | null } | null;
  lastSuccess: Date | null;
  /** Failed runs after the last completed one. */
  failures: Date[];
  lockHeld: boolean;
}

const isoDate = (value: unknown): Date | null => {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : date;
};

/** The stored access, or null when it is missing or not a usable PluggyAccess. Item IDs are trimmed and de-duplicated. */
function parseAccess(value: unknown): PluggyAccess | null {
  if (!value || typeof value !== "object") return null;
  const { clientId, clientSecret, itemIds } = value as Partial<Record<keyof PluggyAccess, unknown>>;
  if (typeof clientId !== "string" || !clientId.trim() || typeof clientSecret !== "string" || !clientSecret.trim() || !Array.isArray(itemIds)) return null;
  if (!itemIds.every((id) => typeof id === "string" && id.trim() && !/\s/.test(id.trim()))) return null;
  const ids = [...new Set((itemIds as string[]).map((id) => id.trim()))];
  return ids.length ? { clientId: clientId.trim(), clientSecret: clientSecret.trim(), itemIds: ids } : null;
}

/** Tells one access from another without keeping it: only this hash is remembered after an authentication failure. */
const fingerprintOf = (access: PluggyAccess) => createHash("sha256").update(JSON.stringify([access.clientId, access.clientSecret, [...access.itemIds].sort()])).digest("hex");

/** Pluggy refused the credentials: a 401 or 403 from /auth (or none at all to send). Only this stops automatic sync, so
 * a stored code from older builds, which used it for any /auth failure, counts only with one of those statuses. */
const isAuthFailure = (error: unknown) => error instanceof PluggyError && error.code === "PLUGGY_AUTH_FAILED" && (error.status === undefined || error.status === 401 || error.status === 403);

const isMissingItem = (error: PluggyError) => error.endpoint === "/items/:id" && (error.status === 404 || error.status === 403);
const isBusy = (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT";

/** A short sentence for the app. It is built from the error's code and status only, never its text or Pluggy's body. */
function describeFailure(error: unknown, items?: { index: number; total: number }): string {
  if (isAuthFailure(error)) return "Pluggy did not accept the Client ID and Client Secret.";
  if (isBusy(error)) return "Another sync of this ledger was running. Saldo will try again later.";
  if (!(error instanceof PluggyError)) return "The sync failed; nothing was imported.";
  if (error.code === "PLUGGY_UNREACHABLE") return "Could not reach Pluggy. Check the internet connection and try again.";
  if (error.code === "INTERRUPTED") return "The sync was stopped before anything was written.";
  if (error.code === "PLUGGY_INVALID_RESPONSE") return "Pluggy sent a reply Saldo could not read. Try again later.";
  if (error.status === 408 || error.status === 429 || (error.status ?? 0) >= 500 || error.code === "PLUGGY_AUTH_FAILED") return `Pluggy is not responding properly right now (HTTP ${error.status}). Try again later.`;
  if (isMissingItem(error)) {
    // By position, not by value: whatever was typed into the field is never echoed.
    if (!items || items.total === 1) return "Pluggy could not find the Item ID. Check that it was copied in full.";
    return `Pluggy could not find Item ID ${items.index + 1} of ${items.total}. Check that it was copied in full.`;
  }
  return `Pluggy refused a request (HTTP ${error.status}). Try again later.`;
}

function viewFailure(error: unknown): FailureView {
  const kind = isAuthFailure(error) ? "credentials" : isBusy(error) ? "busy"
    : !(error instanceof PluggyError) ? "other" : error.code === "PLUGGY_UNREACHABLE" ? "network" : isMissingItem(error) ? "item" : "other";
  return { error: describeFailure(error), kind };
}

/** A run another process recorded: sync_runs keeps only the public code and HTTP status, so a missing Item ID, which
 * needs the endpoint, reads as any other refused request. */
function viewStoredFailure(stored: string): FailureView {
  const match = /^(PLUGGY_[A-Z_]+|INTERRUPTED)(?: \(HTTP (\d{3})\))?$/.exec(stored);
  return viewFailure(match ? new PluggyError(match[1] as PluggyErrorCode, match[1], match[2] ? Number(match[2]) : undefined) : null);
}

function syncError(error: unknown): SaldoError {
  if (error instanceof SaldoError) return error;
  return new SaldoError("UNEXPECTED_ERROR", describeFailure(error), 1, 500, { code: storedSyncError(error), ...(error instanceof PluggyError && error.status ? { status: error.status } : {}) });
}

function readLedger(db: SqliteDatabase): LedgerRuns {
  const last = db.prepare("SELECT id, status, started_at AS startedAt, completed_at AS completedAt, error FROM sync_runs WHERE status IN ('completed', 'failed') ORDER BY id DESC LIMIT 1").get() as
    { id: number; status: string; startedAt: string; completedAt: string | null; error: unknown } | undefined;
  const success = db.prepare("SELECT id, COALESCE(completed_at, started_at) AS at FROM sync_runs WHERE status='completed' ORDER BY id DESC LIMIT 1").get() as { id: number; at: string } | undefined;
  const failures = (db.prepare("SELECT COALESCE(completed_at, started_at) AS at FROM sync_runs WHERE status='failed' AND id > ? ORDER BY id").all(success?.id ?? 0) as Array<{ at: string }>)
    .map((row) => isoDate(row.at)).filter((date): date is Date => date !== null);
  const lastAt = last ? last.completedAt ?? last.startedAt : null, lastDate = isoDate(lastAt);
  return {
    lastRun: last ? { id: last.id, at: lastDate?.toISOString() ?? String(lastAt), date: lastDate, ok: last.status === "completed", error: last.status === "failed" ? publicSyncError(last.error) ?? "SYNC_FAILED" : null } : null,
    lastSuccess: isoDate(success?.at), failures, lockHeld: liveSyncLockHolder(db.name) !== null,
  };
}

/** The failed run runSync recorded for this attempt (it does once it has taken the lock and inserted the run), if any. */
const recordedFailure = (db: SqliteDatabase, afterId: number) => (db.prepare("SELECT MAX(id) AS id FROM sync_runs WHERE id > ? AND status='failed'").get(afterId) as { id: number | null }).id;
const latestRunId = (db: SqliteDatabase) => Number((db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM sync_runs").get() as { id: number }).id);

export function createSyncService(options: SyncServiceOptions): SyncService {
  const now = options.now ?? (() => new Date());
  const fetchImpl = options.fetchImpl;
  // Failures that never reached sync_runs (authentication, opening the ledger, the lock), newest last. In memory,
  // except a refusal of the credentials, which is also stored under REFUSED_SECRET.
  const localFailures: LocalFailure[] = [];
  let refused: string | null = null, restored: Promise<void> | null = null;
  const restore = () => restored ??= (async () => {
    let value: { fingerprint?: unknown; at?: unknown } | null;
    try { value = JSON.parse((await options.secrets.get(REFUSED_SECRET)) ?? "null"); } catch { return; }
    const at = isoDate(value?.at), fingerprint = value?.fingerprint;
    if (!at || typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)) return;
    refused = fingerprint;
    localFailures.push({ at, view: viewFailure(new PluggyError("PLUGGY_AUTH_FAILED", "PLUGGY_AUTH_FAILED", 401)), auth: true, fingerprint });
  })();
  let ownRun: { runId: number; counts: SyncCounts } | null = null;
  // The cause of this service's last recorded failure, which the ledger row alone cannot always tell.
  let ownFailure: { runId: number; view: FailureView } | null = null;
  let active = false;
  let current: Promise<SyncStatus> | null = null;

  const readAccess = async (): Promise<PluggyAccess | null> => {
    let text: string | null;
    try { text = await options.secrets.get(PLUGGY_SECRET); } catch { return null; }
    if (!text) return null;
    try { return parseAccess(JSON.parse(text)); } catch { return null; }
  };
  const readSchedule = async () => parseSyncSchedule(await options.settings.read()) ?? DEFAULT_SYNC_SCHEDULE;

  async function snapshot(): Promise<{ status: SyncStatus; due: boolean }> {
    const [access, schedule] = await Promise.all([readAccess(), readSchedule(), restore()]);
    const db = options.openDatabase();
    let ledger: LedgerRuns;
    try { ledger = readLedger(db); } finally { db.close(); }
    // A success stamped in the future (the clock was corrected since) is not one that later failures come after.
    const lastSuccess = credible(ledger.lastSuccess, now());
    const local = localFailures.filter((failure) => !lastSuccess || failure.at > lastSuccess);
    localFailures.splice(0, localFailures.length, ...local.slice(-20));
    const latestLedgerFailure = ledger.failures.at(-1) ?? null, latestLocal = local.at(-1) ?? null;
    // Another writer's time from implausibly far ahead ranks below this clock's, or it would hide every failure since.
    const rank = (date: Date) => credible(date, now()) ? date.valueOf() : Number.NEGATIVE_INFINITY;
    const localIsLatest = latestLocal !== null && (!latestLedgerFailure || rank(latestLocal.at) >= rank(latestLedgerFailure));
    let lastFailure: SyncFailure | null = null;
    if (localIsLatest) {
      // A refused access stops the schedule only while it is still the stored one.
      const stale = latestLocal.auth && (!access || fingerprintOf(access) !== latestLocal.fingerprint);
      if (!stale) lastFailure = { at: latestLocal.at, auth: latestLocal.auth, count: local.length + ledger.failures.length };
    } else if (latestLedgerFailure) lastFailure = { at: latestLedgerFailure, auth: false, count: local.length + ledger.failures.length };
    const policy = access ? syncSchedulePolicy({ lastSuccessAt: lastSuccess, lastFailure, schedule, now: now() }) : { due: false, nextRunAt: null };

    let lastRun: SyncStatus["lastRun"] = null;
    if (latestLocal && (!ledger.lastRun?.date || rank(latestLocal.at) >= rank(ledger.lastRun.date))) lastRun = { at: latestLocal.at.toISOString(), ok: false, ...latestLocal.view };
    else if (ledger.lastRun) {
      const { at, ok, error, id } = ledger.lastRun;
      const failure = ok ? null : ownFailure?.runId === id ? ownFailure.view : viewStoredFailure(error ?? "");
      lastRun = { at, ok, ...failure, ...(ownRun?.runId === id ? { counts: { ...ownRun.counts } } : {}) };
    }
    return {
      status: { configured: access !== null, running: active || ledger.lockHeld, lastRun, lastSuccessAt: ledger.lastSuccess?.toISOString() ?? null, nextRunAt: policy.nextRunAt?.toISOString() ?? null, schedule },
      due: policy.due,
    };
  }
  const status = async () => (await snapshot()).status;

  /** Reports a change to the host; a failing listener or status read never breaks the run that caused it. */
  async function notify(): Promise<SyncStatus | null> {
    let next: SyncStatus;
    try { next = await status(); } catch { return null; }
    try { options.onChange?.(next); } catch { /* the host's listener is its own concern */ }
    return next;
  }

  async function syncOnce(access: PluggyAccess) {
    await restore();
    const fingerprint = fingerprintOf(access);
    const remember = (error: unknown) => {
      const at = now(), auth = isAuthFailure(error);
      localFailures.push({ at, view: viewFailure(error), auth, fingerprint });
      if (!auth) return;
      refused = fingerprint;
      return options.secrets.set(REFUSED_SECRET, JSON.stringify({ fingerprint, at: at.toISOString() })).catch(() => undefined);
    };
    let apiKey: string;
    try { apiKey = await authenticate({ clientId: access.clientId, clientSecret: access.clientSecret }, { fetchImpl }); } catch (error) { await remember(error); throw error; }
    // Pluggy took this access, so no refusal stands any more.
    if (refused !== null) { refused = null; await options.secrets.delete(REFUSED_SECRET).catch(() => undefined); }
    let db: SqliteDatabase;
    try { db = options.openDatabase(); } catch (error) { remember(error); throw error; }
    try {
      const before = latestRunId(db);
      try {
        const client = new PluggyClient({ apiKey, fetchImpl, parseJson: parsePythonJson });
        const result = await runSync({ db, client, itemIds: access.itemIds, incremental: true, lookbackDays: LOOKBACK_DAYS, timestamp: () => syncTimestamp(now()) });
        ownRun = { runId: result.runId, counts: result.counts };
        localFailures.length = 0;
      } catch (error) {
        const runId = recordedFailure(db, before);
        if (runId === null) remember(error);
        else ownFailure = { runId, view: viewFailure(error) };
        throw error;
      }
    } finally { db.close(); }
  }

  function runNow(): Promise<SyncStatus> {
    if (current) return current;
    const run = (async () => {
      const access = await readAccess();
      if (!access) throw new SaldoError("VALIDATION_ERROR", "Pluggy is not set up yet. Add the Client ID, Client Secret and Item IDs in Settings.", 2, 400, { code: "NOT_CONFIGURED" });
      active = true;
      await notify();
      let failure: { error: unknown } | null = null;
      try { await syncOnce(access); } catch (error) { failure = { error }; } finally { active = false; }
      const after = await notify();
      if (failure) throw syncError(failure.error);
      return after ?? status();
    })();
    current = run.finally(() => { current = null; });
    return current;
  }

  return {
    status,
    runNow,
    async testConnection(given) {
      const access = parseAccess(given);
      if (!access) return { ok: false, error: "Enter the Client ID, the Client Secret and at least one Item ID." };
      let apiKey: string;
      try { apiKey = await authenticate({ clientId: access.clientId, clientSecret: access.clientSecret }, { fetchImpl }); } catch (error) { return { ok: false, error: describeFailure(error) }; }
      const client = new PluggyClient({ apiKey, fetchImpl });
      for (const [index, itemId] of access.itemIds.entries()) {
        try { await client.get(`/items/${encodeURIComponent(itemId)}`); } catch (error) { return { ok: false, error: describeFailure(error, { index, total: access.itemIds.length }) }; }
      }
      return { ok: true, items: access.itemIds.length };
    },
    async setSchedule(schedule) {
      const parsed = parseSyncSchedule(schedule);
      if (!parsed) throw validationError("Choose a schedule: off, or every 6, 12 or 24 hours.");
      await options.settings.write(parsed);
      return (await notify()) ?? status();
    },
    async runIfDue() {
      try {
        if (current) return;
        const state = await snapshot();
        // A sync another process holds (the CLI) counts as this one's turn.
        if (!state.status.configured || state.status.running || !state.due) return;
        await runNow();
      } catch { /* recorded, and reported through status() and onChange */ }
    },
  };
}
