import type { SyncStatus } from "@saldo/core/sync-service";

// How the sync state reads in the tray and in notifications. Pure functions of the status, so the wording and the
// enabled states are tested without Electron.

/** What main knows about the backend: starting (no status yet), running (with the last status), or stopped. */
export type BackendState = { kind: "starting" } | { kind: "ready"; status: SyncStatus | null } | { kind: "stopped" };

export interface TrayModel {
  tooltip: string;
  /** The disabled line under "Sync now". */
  statusLine: string;
  canSync: boolean;
  /** Picks the icon with the warning mark. */
  attention: boolean;
}

/** "just now", "5 minutes ago", "2 hours ago", "3 days ago". */
export function timeAgo(at: string, now: Date): string {
  const seconds = Math.max(0, (now.getTime() - new Date(at).getTime()) / 1000);
  if (!Number.isFinite(seconds) || seconds < 60) return "just now";
  const [count, unit] = seconds < 3600 ? [Math.floor(seconds / 60), "minute"] : seconds < 86_400 ? [Math.floor(seconds / 3600), "hour"] : [Math.floor(seconds / 86_400), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

// A run in progress keeps the failed state of the one before it, so a retry that fails again is not a new failure.
const failed = (status: SyncStatus | null | undefined) => !!status?.lastRun && !status.lastRun.ok;

export function trayModel(state: BackendState, now: Date): TrayModel {
  const line = (statusLine: string, extra: Partial<TrayModel> = {}): TrayModel => ({ tooltip: `Saldo: ${statusLine}`, statusLine, canSync: false, attention: false, ...extra });
  if (state.kind === "starting") return line("Starting…");
  if (state.kind === "stopped") return line("Stopped working", { attention: true });
  const status = state.status;
  if (!status) return line("Starting…");
  // Keys removed (or a ledger filled by the command line): the data is still there to open, but nothing will update it.
  if (!status.configured) return line(status.lastSuccessAt ? `Not syncing, no keys (updated ${timeAgo(status.lastSuccessAt, now)})` : "Not set up yet");
  if (status.running) return line("Syncing…");
  if (failed(status)) return line("Sync failed", { canSync: true, attention: true });
  if (status.lastSuccessAt) return line(`Updated ${timeAgo(status.lastSuccessAt, now)}`, { canSync: true });
  return line("Not synced yet", { canSync: true });
}

export type TrayMenuItem = { label: string; enabled: boolean; action: "open" | "sync" | "quit" | null } | { separator: true };

/** The tray menu: Open Saldo, Sync now (off while a run is going or nothing is set up), the status line, Quit. */
export function trayMenu(model: TrayModel): TrayMenuItem[] {
  return [
    { label: "Open Saldo", enabled: true, action: "open" },
    { label: "Sync now", enabled: model.canSync, action: "sync" },
    { label: model.statusLine, enabled: false, action: null },
    { separator: true },
    { label: "Quit", enabled: true, action: "quit" },
  ];
}

const FIX_IN_SETTINGS: Partial<Record<NonNullable<NonNullable<SyncStatus["lastRun"]>["kind"]>, string>> = {
  credentials: "Open Saldo and check the keys in Settings.",
  item: "Open Saldo and check the Item IDs in Settings.",
};

/** A notification only when sync moves into failure, so a run that keeps failing on retry does not repeat it. A run
 * that found another sync (the command line) already updating the ledger is not worth one. */
export function failureNotice(previous: SyncStatus | null, next: SyncStatus): { title: string; body: string } | null {
  if (!next.configured || next.running || !failed(next) || failed(previous) || next.lastRun?.kind === "busy") return null;
  const fix = next.lastRun?.kind ? FIX_IN_SETTINGS[next.lastRun.kind] : undefined;
  const body = next.lastRun?.error || "The last sync did not finish.";
  const retry = next.schedule.kind === "off" ? "Automatic sync is off. Choose Sync now to retry."
    : next.nextRunAt ? `Next sync on ${new Date(next.nextRunAt).toLocaleString()}. You can also choose Sync now.`
    : "No automatic retry is scheduled. Choose Sync now to retry.";
  return { title: "Saldo could not update your accounts", body: `${body} ${fix ?? retry}` };
}
