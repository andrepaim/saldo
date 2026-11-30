import type { SyncSchedule, SyncStatus } from "@saldo/core/sync-service";

// The messages main and the backend exchange (see rpc.ts for the envelope). Main owns everything Electron and the
// files in userData; the backend owns the ledger, the web app and the sync triggers.

export interface InitParams {
  /** This backend's API token, new for every start; the window's requests carry it in X-Saldo-Token. */
  token: string;
  version: string;
  /** Smoke runs only: enables the `smoke.query` method. */
  smoke: boolean;
  /** The port to try first (the one used last time); null for any free port. */
  port: number | null;
}

/** What the backend asks of main. */
export type MainMethods = {
  "secrets.get": { params: { name: string }; result: string | null };
  "secrets.set": { params: { name: string; value: string }; result: null };
  "secrets.delete": { params: { name: string }; result: null };
  "schedule.get": { params: null; result: SyncSchedule | null };
  "schedule.set": { params: { schedule: SyncSchedule }; result: null };
  "shell.openExternal": { params: { url: string }; result: null };
  "shell.startAtLogin": { params: null; result: boolean };
  "shell.setStartAtLogin": { params: { on: boolean }; result: boolean };
  "shell.notify": { params: { title: string; body: string }; result: null };
};

/** What main asks of the backend. */
export type BackendMethods = {
  /** Builds the host services and the web app, listens on 127.0.0.1, and answers with the port. */
  init: { params: InitParams; result: { port: number } };
  /** Starts a sync and answers at once; the outcome arrives as `sync.status` events. */
  "sync.runNow": { params: null; result: null };
  /** Closes the server and the ledger; the backend exits after answering. */
  stop: { params: null; result: null };
  /** Smoke runs only: one trivial safe query, which runs in its own worker thread. */
  "smoke.query": { params: null; result: { rows: number } };
};

export type BackendEvents = { "sync.status": SyncStatus };
export type MainEvents = { wake: { reason: "resume" | "online" } };

export const MAIN_TIMEOUTS: Partial<Record<keyof BackendMethods, number>> = { init: 120_000, stop: 10_000, "smoke.query": 35_000 };
export const BACKEND_TIMEOUTS: Partial<Record<keyof MainMethods, number>> = { "shell.notify": 5_000 };
