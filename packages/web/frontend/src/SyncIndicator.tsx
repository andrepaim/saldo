import { useEffect, useRef, useState } from "react";
import { exactTime, friendlyTime, getSyncStatus, runSyncAndWait, sentence, type SyncFailureKind, type SyncStatus } from "./host";

const IDLE_POLL_MS = 30_000;
const RUNNING_POLL_MS = 2_000;

/** The desktop sync state for the whole shell: polled slowly when idle, quickly while a run is going, and at once
 * after an action. `runNow` resolves with the final status and, when the run failed or could not start, why (`kind` only for a run that
 * started and failed). */
export function useSync(enabled: boolean) {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const running = Boolean(status?.running);
  useEffect(() => {
    if (!enabled) return;
    let timer = 0;
    let current = true;
    const tick = () => {
      if (busyRef.current) { timer = window.setTimeout(tick, RUNNING_POLL_MS); return; }
      getSyncStatus().then((next) => { if (current) setStatus(next); }).catch(() => undefined)
        .finally(() => { if (current) timer = window.setTimeout(tick, running ? RUNNING_POLL_MS : IDLE_POLL_MS); });
    };
    timer = window.setTimeout(tick, running ? RUNNING_POLL_MS : IDLE_POLL_MS);
    const onFocus = () => { if (!busyRef.current) getSyncStatus().then((next) => { if (current) setStatus(next); }).catch(() => undefined); };
    window.addEventListener("focus", onFocus);
    return () => { current = false; window.clearTimeout(timer); window.removeEventListener("focus", onFocus); };
  }, [enabled, running, status?.configured]);
  // A run that starts later (scheduled, or from another button) supersedes an earlier refusal to start.
  useEffect(() => { if (running) setActionError(""); }, [running]);
  const runNow = async (): Promise<{ status: SyncStatus | null; error: string; kind?: SyncFailureKind }> => {
    if (busyRef.current) return { status: null, error: "A sync is already running." };
    busyRef.current = true; setBusy(true); setActionError("");
    try {
      const final = await runSyncAndWait(setStatus);
      const failed = final.lastRun && !final.lastRun.ok ? final.lastRun : null;
      return { status: final, error: failed ? failed.error ?? "Something went wrong while reading your banks." : "", ...(failed?.kind ? { kind: failed.kind } : {}) };
    } catch (error) {
      const message = error instanceof Error ? error.message : "The sync could not start.";
      setActionError(message);
      const latest = await getSyncStatus().catch(() => null);
      if (latest) setStatus(latest);
      return { status: latest, error: message };
    } finally { busyRef.current = false; setBusy(false); }
  };
  return { status, setStatus, runNow, busy, actionError };
}

/** The line in the top bar: when the ledger was last updated, a running state and Sync now. */
export function SyncIndicator({ status, busy, onSync }: { status: SyncStatus; busy: boolean; onSync: () => void }) {
  const running = status.running || busy;
  const unconfigured = !status.configured;
  const failed = !running && !unconfigured && status.lastRun !== null && !status.lastRun.ok;
  const tone = running ? "running" : failed ? "failed" : unconfigured ? "never" : status.lastSuccessAt ? "ok" : "never";
  const text = running ? "Updating from your banks…"
    : unconfigured ? status.lastSuccessAt ? `Not syncing, no keys. Updated ${friendlyTime(status.lastSuccessAt)}` : "Not syncing, no keys"
    : failed ? "Last update failed"
    : status.lastSuccessAt ? `Updated ${friendlyTime(status.lastSuccessAt)}` : "Not updated yet";
  return <div className={`sync-indicator ${tone}`}>
    <span className="sync-dot" aria-hidden="true" />
    <span role="status" title={status.lastSuccessAt ? `Last successful update: ${exactTime(status.lastSuccessAt)}` : undefined}>{text}</span>
    <button type="button" className="secondary sync-now" onClick={onSync} disabled={running || unconfigured} aria-busy={running}>{running ? "Syncing…" : "Sync now"}</button>
  </div>;
}

/** A failed run, said plainly under the top bar, with the way to fix it when the cause is the stored keys or Item IDs. */
export function SyncProblem({ status, actionError, onSettings }: { status: SyncStatus; actionError: string; onSettings?: () => void }) {
  if (status.running || !status.configured) return null;
  const failedRun = status.lastRun && !status.lastRun.ok ? status.lastRun : null;
  const error = actionError || failedRun?.error || (failedRun ? "Something went wrong while reading your banks." : "");
  if (!error) return null;
  const cause = actionError ? undefined : failedRun?.kind;
  const where = onSettings ? "in Settings" : "under Pluggy connection below";
  const retry = status.schedule.kind === "off" ? "Automatic sync is off. Choose Sync now to retry."
    : status.nextRunAt ? `Next sync ${friendlyTime(status.nextRunAt)}. You can also choose Sync now.`
    : "No automatic retry is scheduled. Choose Sync now to retry.";
  const lastUpdated = status.lastSuccessAt ? ` Your data was last updated ${friendlyTime(status.lastSuccessAt)}.` : "";
  return <div className="sync-banner" role="alert">
    <div>
      <strong>Saldo could not update your data{failedRun && !actionError ? ` ${friendlyTime(failedRun.at)}` : ""}.</strong>
      <p>{sentence(error)}</p>
      <p>{cause === "credentials" ? `Your Pluggy Client ID or Client Secret may have changed. Check them ${where}.`
        : cause === "item" ? `An Item ID may be wrong, or a bank connection may have ended. Check your Item IDs ${where}.`
        : `${retry}${lastUpdated}`}</p>
    </div>
    {(cause === "credentials" || cause === "item") && onSettings && <button type="button" className="secondary" onClick={onSettings}>Open Settings</button>}
  </div>;
}
