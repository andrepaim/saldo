import { api } from "./api";

// The desktop app's host routes, as the dashboard sees them. These mirror the server's types: the frontend is built
// on its own and imports nothing from the workspace packages.
export type SyncSchedule = { kind: "off" } | { kind: "interval"; hours: 6 | 12 | 24 };
export type SyncFailureKind = "credentials" | "item" | "network" | "busy" | "other";
export type SyncStatus = {
  configured: boolean;
  running: boolean;
  lastRun: { at: string; ok: boolean; error?: string; kind?: SyncFailureKind; counts?: Record<string, number> } | null;
  lastSuccessAt: string | null;
  nextRunAt: string | null;
  schedule: SyncSchedule;
};
export type HostInfo = { desktop: true; version: string; features: { assistant: boolean }; sync: SyncStatus; startAtLogin: boolean | null };
export type PluggySettings = { configured: boolean; clientIdHint: string | null; itemIds: string[] };
export type ConnectionTest = { ok: true; items: number } | { ok: false; error: string };
/** `canDisconnect`: Saldo still holds a sign-in for an account, connected or not. `connectionId`: an opaque ID for the
 * connected account, new for any other account (two can share a label). An older host may send neither. */
export type AssistantAccount = {
  connected: boolean; busy: boolean; label: string | null; models: Array<{ id: string; label: string }>; model: string | null; message: string | null;
  canDisconnect?: boolean; connectionId?: string | null;
};
export type TurnErrorCode = "not_connected" | "quota" | "entitlement" | "unavailable" | "cancelled" | "rejected" | "internal";
/** `proposal`: the assistant drafted a change batch with this ID. The page reads the batch from the ledger itself.
 * `sources`: the web pages a company web lookup cited, which the page lists under the answer. */
export type TurnEvent =
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; status: "started" | "done" | "failed" | "declined"; about?: "person" }
  | { type: "proposal"; batchId: string }
  | { type: "sources"; sources: Array<{ title: string; url: string }> }
  | { type: "done" }
  | { type: "error"; code: TurnErrorCode; message: string };
export type ChatMessage = { role: "user" | "assistant"; text: string };

/** The host description, or null when this is plain `saldo serve` (which has no such route). */
export async function loadHost(): Promise<HostInfo | null> {
  const response = await fetch("/api/host", { cache: "no-store" });
  if (response.status === 404) return null;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error ?? `Request failed (${response.status})`);
  return body?.desktop === true ? body as HostInfo : null;
}

export const getSyncStatus = () => api<SyncStatus>("/api/sync");

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts a sync and follows it to the end, reporting each status seen on the way. The run request may answer at
 * once or only when the run ends, so the status is polled meanwhile and the run is over only when both agree. */
export async function runSyncAndWait(onStatus: (status: SyncStatus) => void, intervalMs = 1000): Promise<SyncStatus> {
  const run: { settled: boolean; failure: Error | null } = { settled: false, failure: null };
  const request = api<SyncStatus>("/api/sync/run", { method: "POST" }).then(
    (status) => { if (status && typeof status.running === "boolean") onStatus(status); },
    (error: Error) => { run.failure = error; },
  ).finally(() => { run.settled = true; });
  for (;;) {
    // Until the run request answers, its answer ends the wait early; after that, poll at the interval.
    await (run.settled ? wait(intervalMs) : Promise.race([request, wait(intervalMs)]));
    const status = await getSyncStatus();
    onStatus(status);
    if (run.settled && !status.running) {
      if (run.failure) throw run.failure;
      return status;
    }
  }
}

/** Ends a message from the server with a full stop, so a next step can follow it. */
export const sentence = (text: string) => /[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;

/** Splits what the user pasted into Item IDs: one per line, or separated by commas, semicolons or spaces. */
export const parseItemIds = (text: string) => [...new Set(text.split(/[\s,;]+/).map((id) => id.trim()).filter(Boolean))];

/** Whether a connection test or a save error points at the keys or Item IDs. Those answers carry only public text,
 * so this reads that text; a failed sync says its cause in `lastRun.kind` instead. */
export function credentialProblem(error: string): "credentials" | "items" | null {
  if (/item/i.test(error) && /\b40[034]\b|not found|invalid|unknown|missing|no item/i.test(error)) return "items";
  if (/credential|authenticat|client ?(id|secret)|secret|unauthori[sz]ed|forbidden|\b40[13]\b|api key/i.test(error)) return "credentials";
  return null;
}

const relativeFormat = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });
const absoluteFormat = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
/** "just now", "5 minutes ago", "yesterday", "in 3 hours"; past a week, the date. */
export function friendlyTime(iso: string, now = Date.now()) {
  const ms = new Date(iso).valueOf() - now;
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.round(ms / 60_000);
  if (Math.abs(minutes) < 1) return "just now";
  if (Math.abs(minutes) < 60) return relativeFormat.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return relativeFormat.format(hours, "hour");
  const days = Math.round(hours / 24);
  if (Math.abs(days) < 7) return relativeFormat.format(days, "day");
  return `on ${absoluteFormat.format(new Date(iso))}`;
}
export const exactTime = (iso: string) => absoluteFormat.format(new Date(iso));
