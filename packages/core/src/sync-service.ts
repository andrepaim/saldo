import { createHash } from "node:crypto";
import type { SqliteDatabase } from "./database.js";
import { SaldoError, validationError } from "./errors.js";
import { authenticate, parsePythonJson, PluggyClient, PluggyError, type PluggyErrorCode } from "./pluggy.js";
import type { SecretStore } from "./secrets.js";
import { credible, DEFAULT_SYNC_SCHEDULE, parseSyncSchedule, syncSchedulePolicy, type SyncFailure } from "./sync-schedule.js";
import { ledgerFile, liveSyncLockHolder, publicSyncError, runSync, storedSyncError, syncTimestamp, type SyncCounts } from "./sync.js";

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

/** Where refusals of keys are remembered between launches, so neither a restart nor going back to keys that were
 * refused retries them: each one's fingerprint and when, never the keys. Each means "Pluggy rejected exactly these
 * keys", so only an answer from Pluggy to those keys sets or clears it: a refusal sets it, an accepted authentication
 * (a sync or a connection test) clears it, and other keys being stored set it aside without clearing it. Time and
 * another process's successful sync, made with keys this service cannot see, change nothing. It sits beside the access
 * in the same store, which a host keeps encrypted; a host's settings store holds only the schedule. */
const REFUSED_SECRET = "pluggy.refused";
const UNREADABLE_STATE = "Saldo could not read its saved sync state. Try again in a moment.";
/** Refusals kept, newest last. Past this many the oldest is forgotten, and those keys are tried once more if stored again. */
const KEPT_REFUSALS = 10;
/** Failures that never reached sync_runs (reaching Pluggy, opening the ledger, the lock), kept between launches so a
 * restart keeps their backoff: each one's time and what the status said, never an error's text. */
const FAILURES_SECRET = "pluggy.failures";
const KEPT_FAILURES = 20;

/** The CLI's default `--lookback-days`. */
const LOOKBACK_DAYS = 7;

/** A failed run as the status shows it. */
interface FailureView { error: string; kind: NonNullable<NonNullable<SyncStatus["lastRun"]>["kind"]> }
interface LocalFailure { at: Date; view: FailureView }
const FAILURE_KINDS = new Set(["item", "network", "busy", "other"]);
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

/** Tells one pair of keys from another without keeping them: only this hash is remembered after a refusal. The Item
 * IDs are not part of it, since /auth never sees them. */
const keysFingerprint = (access: Pick<PluggyAccess, "clientId" | "clientSecret">) => createHash("sha256").update(JSON.stringify([access.clientId, access.clientSecret])).digest("hex");

/** Pluggy refused the credentials: a 401 or 403 from /auth (or none at all to send). Only this stops automatic sync, so
 * a stored code from older builds, which used it for any /auth failure, counts only with one of those statuses. */
const isAuthFailure = (error: unknown) => error instanceof PluggyError && error.code === "PLUGGY_AUTH_FAILED" && (error.status === undefined || error.status === 401 || error.status === 403);

const isMissingItem = (error: PluggyError) => error.endpoint === "/items/:id" && (error.status === 404 || error.status === 403);
const isBusy = (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT";

/** A short sentence for the app. It is built from the error's code and status only, never its text or Pluggy's body. */
function describeFailure(error: unknown, items?: { index: number; total: number }): string {
  if (isAuthFailure(error)) return "Pluggy did not accept the Client ID and Client Secret.";
  if (isBusy(error)) return "Another sync of this ledger was running.";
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
    lastSuccess: isoDate(success?.at), failures, lockHeld: liveSyncLockHolder(ledgerFile(db), db.name) !== null,
  };
}

/** The failed run runSync recorded for this attempt (it does once it has taken the lock and inserted the run), if any. */
const recordedFailure = (db: SqliteDatabase, afterId: number) => (db.prepare("SELECT MAX(id) AS id FROM sync_runs WHERE id > ? AND status='failed'").get(afterId) as { id: number | null }).id;
const latestRunId = (db: SqliteDatabase) => Number((db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM sync_runs").get() as { id: number }).id);

export function createSyncService(options: SyncServiceOptions): SyncService {
  const now = options.now ?? (() => new Date());
  const fetchImpl = options.fetchImpl;
  // Failures that never reached sync_runs, newest last, also kept under FAILURES_SECRET; and the refused keys, by
  // fingerprint, oldest first.
  const localFailures: LocalFailure[] = [];
  const refused = new Map<string, Date>();
  let restored: Promise<void> | null = null;
  // A store that fails to answer is not one that holds nothing: the read throws, and is tried again on the next use.
  const read = async (name: string): Promise<unknown> => { const text = await options.secrets.get(name); try { return JSON.parse(text ?? "null"); } catch { return null; } };
  const restore = () => restored ??= (async () => {
    const [refusals, failures] = await Promise.all([read(REFUSED_SECRET), read(FAILURES_SECRET)]);
    // One refusal on its own is how it was kept before there could be several.
    for (const entry of (Array.isArray(refusals) ? refusals : [refusals]).slice(-KEPT_REFUSALS) as Array<{ fingerprint?: unknown; at?: unknown } | null>) {
      const at = isoDate(entry?.at), fingerprint = entry?.fingerprint;
      if (at && typeof fingerprint === "string" && /^[0-9a-f]{64}$/.test(fingerprint)) { refused.delete(fingerprint); refused.set(fingerprint, at); }
    }
    for (const entry of Array.isArray(failures) ? failures.slice(-KEPT_FAILURES) as Array<{ at?: unknown; error?: unknown; kind?: unknown }> : []) {
      const when = isoDate(entry?.at);
      if (when && typeof entry.error === "string" && entry.error.length <= 200 && typeof entry.kind === "string" && FAILURE_KINDS.has(entry.kind)) localFailures.push({ at: when, view: { error: entry.kind === "busy" ? "Another sync of this ledger was running." : entry.error, kind: entry.kind as FailureView["kind"] } });
    }
  })().catch((error) => { restored = null; throw error; });
  /** Whether what was kept is known. Until it is, nothing runs on its own and nothing kept is written over. */
  const restoredOk = () => restore().then(() => true, () => false);
  // Writes to the store go out in order, and a failed write only costs the state after a restart.
  let writes: Promise<unknown> = Promise.resolve();
  const write = (action: () => Promise<void>) => writes = writes.then(action).catch(() => undefined);
  const keepFailures = () => write(() => localFailures.length
    ? options.secrets.set(FAILURES_SECRET, JSON.stringify(localFailures.map((failure) => ({ at: failure.at.toISOString(), ...failure.view }))))
    : options.secrets.delete(FAILURES_SECRET));
  const keepRefusals = () => write(() => refused.size
    ? options.secrets.set(REFUSED_SECRET, JSON.stringify([...refused].map(([fingerprint, at]) => ({ fingerprint, at: at.toISOString() }))))
    : options.secrets.delete(REFUSED_SECRET));
  const refuse = (fingerprint: string) => {
    refused.delete(fingerprint);
    refused.set(fingerprint, now());
    for (const oldest of [...refused.keys()].slice(0, Math.max(0, refused.size - KEPT_REFUSALS))) refused.delete(oldest);
    return keepRefusals();
  };
  /** Pluggy accepted these keys: a refusal of exactly these is over, and of no others. */
  const accepted = (fingerprint: string) => {
    if (!refused.delete(fingerprint)) return;
    return keepRefusals();
  };
  let ownRun: { runId: number; counts: SyncCounts } | null = null;
  // The cause of this service's last recorded failure, which the ledger row alone cannot always tell.
  let ownFailure: { runId: number; view: FailureView } | null = null;
  let active = false;
  let current: Promise<SyncStatus> | null = null, currentScheduled = false;
  /** Scheduled runs that ended without trying the keys, because Pluggy had refused them. */
  const untried = new WeakSet<Promise<SyncStatus>>();

  const readAccess = async (): Promise<PluggyAccess | null> => {
    let text: string | null;
    try { text = await options.secrets.get(PLUGGY_SECRET); } catch { return null; }
    if (!text) return null;
    try { return parseAccess(JSON.parse(text)); } catch { return null; }
  };
  const readSchedule = async () => parseSyncSchedule(await options.settings.read()) ?? DEFAULT_SYNC_SCHEDULE;

  async function snapshot(): Promise<{ status: SyncStatus; due: boolean }> {
    const [access, schedule, known] = await Promise.all([readAccess(), readSchedule(), restoredOk()]);
    const db = options.openDatabase();
    let ledger: LedgerRuns;
    try { ledger = readLedger(db); } finally { db.close(); }
    // A success stamped in the future (the clock was corrected since) is not one that later failures come after.
    const lastSuccess = credible(ledger.lastSuccess, now());
    const local = localFailures.filter((failure) => !lastSuccess || failure.at > lastSuccess).slice(-KEPT_FAILURES);
    if (known && local.length !== localFailures.length) { localFailures.splice(0, localFailures.length, ...local); void keepFailures(); }
    // The stored keys are ones Pluggy refused: nothing runs on its own until they change or are accepted.
    const refusedAt = access ? refused.get(keysFingerprint(access)) : undefined, refusal = refusedAt ? { at: refusedAt } : null;
    const latestLedgerFailure = ledger.failures.at(-1) ?? null, latestLocal = local.at(-1) ?? null;
    // Another writer's time from implausibly far ahead ranks below this clock's, or it would hide every failure since.
    const rank = (date: Date) => credible(date, now()) ? date.valueOf() : Number.NEGATIVE_INFINITY;
    const localIsLatest = latestLocal !== null && (!latestLedgerFailure || rank(latestLocal.at) >= rank(latestLedgerFailure));
    const count = local.length + ledger.failures.length;
    const lastFailure: SyncFailure | null = refusal ? { at: refusal.at, auth: true, count }
      : localIsLatest ? { at: latestLocal.at, auth: false, count } : latestLedgerFailure ? { at: latestLedgerFailure, auth: false, count } : null;
    const policy = access ? syncSchedulePolicy({ lastSuccessAt: lastSuccess, lastFailure, schedule, now: now() }) : { due: false, nextRunAt: null };

    let lastRun: SyncStatus["lastRun"] = null;
    // While it stands, the refusal is what the app must show, being why nothing runs: even after a later sync by
    // another process with its own keys.
    if (refusal) lastRun = { at: refusal.at.toISOString(), ok: false, ...viewFailure(new PluggyError("PLUGGY_AUTH_FAILED", "PLUGGY_AUTH_FAILED", 401)) };
    else if (latestLocal && (!ledger.lastRun?.date || rank(latestLocal.at) >= rank(ledger.lastRun.date))) lastRun = { at: latestLocal.at.toISOString(), ok: false, ...latestLocal.view };
    else if (ledger.lastRun) {
      const { at, ok, error, id } = ledger.lastRun;
      const failure = ok ? null : ownFailure?.runId === id ? ownFailure.view : viewStoredFailure(error ?? "");
      lastRun = { at, ok, ...failure, ...(ownRun?.runId === id ? { counts: { ...ownRun.counts } } : {}) };
    }
    return {
      status: { configured: access !== null, running: active || ledger.lockHeld, lastRun, lastSuccessAt: ledger.lastSuccess?.toISOString() ?? null, nextRunAt: policy.nextRunAt?.toISOString() ?? null, schedule },
      // Not knowing which keys were refused, nothing runs on its own.
      due: known && policy.due,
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
    try { await restore(); } catch { throw new SaldoError("UNEXPECTED_ERROR", UNREADABLE_STATE); }
    const fingerprint = keysFingerprint(access);
    const remember = (error: unknown) => {
      if (isAuthFailure(error)) return refuse(fingerprint);
      localFailures.push({ at: now(), view: viewFailure(error) });
      return keepFailures();
    };
    let apiKey: string;
    try { apiKey = await authenticate({ clientId: access.clientId, clientSecret: access.clientSecret }, { fetchImpl }); } catch (error) { await remember(error); throw error; }
    await accepted(fingerprint);
    let db: SqliteDatabase;
    try { db = options.openDatabase(); } catch (error) { await remember(error); throw error; }
    try {
      const before = latestRunId(db);
      try {
        const client = new PluggyClient({ apiKey, fetchImpl, parseJson: parsePythonJson });
        const result = await runSync({ db, client, itemIds: access.itemIds, incremental: true, lookbackDays: LOOKBACK_DAYS, timestamp: () => syncTimestamp(now()) });
        ownRun = { runId: result.runId, counts: result.counts };
        if (localFailures.length) { localFailures.length = 0; void keepFailures(); }
      } catch (error) {
        const runId = recordedFailure(db, before);
        if (runId === null) await remember(error);
        else ownFailure = { runId, view: viewFailure(error) };
        throw error;
      }
    } finally { db.close(); }
  }

  /** `scheduled` is a run nobody asked for: it was found due for the keys stored a moment ago, and keys saved since that
   * Pluggy has already refused are not tried on its account. */
  function runNow(scheduled = false): Promise<SyncStatus> {
    if (current) {
      // A request joins the run in progress. When that is a scheduled one that turns out to have left refused keys
      // untried, someone who asks still gets their try.
      const joined = current;
      return scheduled || !currentScheduled ? joined : joined.then((result) => untried.has(joined) ? runNow() : result);
    }
    let skipped = false;
    const run = (async () => {
      const access = await readAccess();
      if (!access) throw new SaldoError("VALIDATION_ERROR", "Pluggy is not set up yet. Add the Client ID, Client Secret and Item IDs in Settings.", 2, 400, { code: "NOT_CONFIGURED" });
      if (scheduled && refused.has(keysFingerprint(access))) { skipped = true; return status(); }
      active = true;
      await notify();
      let failure: { error: unknown } | null = null;
      try { await syncOnce(access); } catch (error) { failure = { error }; } finally { active = false; }
      const after = await notify();
      if (failure) throw syncError(failure.error);
      return after ?? status();
    })();
    const settled: Promise<SyncStatus> = run.finally(() => { current = null; if (skipped) untried.add(settled); });
    current = settled;
    currentScheduled = scheduled;
    return settled;
  }

  return {
    status,
    runNow: () => runNow(),
    async testConnection(given) {
      const access = parseAccess(given);
      if (!access) return { ok: false, error: "Enter the Client ID, the Client Secret and at least one Item ID." };
      // An answer about the stored keys is evidence about them, the same as a sync's; it is recorded only over what was
      // kept, so not while that cannot be read.
      const known = await restoredOk();
      const fingerprint = keysFingerprint(access), stored = await readAccess();
      let apiKey: string;
      try { apiKey = await authenticate({ clientId: access.clientId, clientSecret: access.clientSecret }, { fetchImpl }); } catch (error) {
        if (known && isAuthFailure(error) && stored && keysFingerprint(stored) === fingerprint && !refused.has(fingerprint)) { await refuse(fingerprint); await notify(); }
        return { ok: false, error: describeFailure(error) };
      }
      if (known && refused.has(fingerprint)) { await accepted(fingerprint); await notify(); }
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
        await runNow(true);
      } catch { /* recorded, and reported through status() and onChange */ }
    },
  };
}
