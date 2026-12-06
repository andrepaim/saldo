import type { AddressInfo } from "node:net";
import type { SecretStore } from "@saldo/core/secrets";
import { PLUGGY_SECRET, type SyncStatus } from "@saldo/core/sync-service";
import { remoteOpenExternal, remoteSchedule, remoteSecrets, remoteShell } from "./host-adapters.js";
import { BACKEND_TIMEOUTS, type BackendEvents, type BackendMethods, type InitParams, type MainEvents, type MainMethods } from "./protocol.js";
import { chatLedger, discardLeftoverDrafts } from "./read-context.js";
import { listenOnRememberedPort } from "./stable-port.js";
import { createPeer } from "./rpc.js";
import { createSyncTriggers, type SyncTriggers } from "./sync-triggers.js";
import { failureNotice } from "./sync-view.js";

// The backend, run by main with utilityProcess.fork. Importing it opens nothing: the ledger, the host services and
// the server exist only once main sends `init`, so a failure there is reported to main instead of crashing the fork.

const port = process.parentPort;
type Server = { close(): Promise<unknown>; server: { address(): AddressInfo | string | null } };
let server: Server | undefined;
let triggers: SyncTriggers | undefined;
let runNow: (() => Promise<unknown>) | undefined;
let databasePath: string | undefined;
let smoke = false;

const peer = createPeer<BackendMethods, MainMethods, BackendEvents, MainEvents>({
  send: (message) => port.postMessage(message),
  timeouts: BACKEND_TIMEOUTS,
  onHandlerError: (method, error) => console.error(`saldo backend: ${method} failed:`, error),
  handlers: {
    init: (params) => init(params),
    "sync.runNow": () => {
      // The outcome reaches the tray through the status events, so main does not wait for the run.
      void runNow?.().catch(() => {});
      return null;
    },
    stop: async () => {
      triggers?.stop();
      await server?.close();
      server = undefined;
      setImmediate(() => process.exit(0));
      return null;
    },
    "smoke.query": async () => {
      if (!smoke || !databasePath) throw new Error("smoke.query is only available in a smoke run");
      const { runSafeQuery } = await import("@saldo/core/query");
      const result = await runSafeQuery({ databasePath, sql: "SELECT 1 AS one", redact: true });
      if (result.rows[0]?.one !== 1) throw new Error("the safe query returned an unexpected row");
      return { rows: result.rowCount };
    },
  },
});
port.on("message", (event: { data: unknown }) => peer.receive(event.data));
peer.on("wake", () => triggers?.wake());

async function init(params: InitParams): Promise<{ port: number }> {
  if (server) throw new Error("the backend is already initialised");
  const [{ config }, { openEngineDatabase, engineMigrations }, { createSyncService }, { createAssistantService }, { coreCapabilities }, { engineCapabilities }, { openForReadTool }, { createApp }, { readOnlyFromEnvironment }, { openLedgerForWriting, openExistingLedger }, { discardAdvisorDrafts }] = await Promise.all([
    import("@saldo/core/config"), import("@saldo/engine/database"), import("@saldo/core/sync-service"), import("@saldo/assistant/service"),
    import("@saldo/core/mcp/registry"), import("@saldo/engine/mcp"), import("@saldo/core/mcp/server"), import("@saldo/web/app"), import("@saldo/core/cli/open-mode"),
    import("@saldo/core/database"), import("@saldo/core/changes"),
  ]);
  const ledger = databasePath = config.databasePath;
  smoke = params.smoke;
  const call = peer.call.bind(peer);
  const secrets = remoteSecrets(call);

  // Status changes go to main for the tray; a move into failure also raises one notification.
  let previous: SyncStatus | null = null;
  let seeded = false;
  const onChange = (status: SyncStatus) => {
    peer.emit("sync.status", status);
    const notice = seeded ? failureNotice(previous, status) : null;
    previous = status;
    if (notice) void call("shell.notify", notice).catch(() => {});
  };
  const sync = createSyncService({ secrets, openDatabase: () => openEngineDatabase(ledger), settings: remoteSchedule(call), onChange });
  runNow = () => sync.runNow();
  const capabilities = [...coreCapabilities, ...engineCapabilities.filter((capability) => !coreCapabilities.includes(capability))];
  // Chat may draft proposals for the person to apply, unless the ledger is in read-only mode (SALDO_READ_ONLY).
  const { companyCache, ...chat } = chatLedger(ledger, { openForReadTool, openLedgerForWriting, openExistingLedger, engineMigrations }, readOnlyFromEnvironment());
  // company_lookup's requests go out from here, the backend's Node process, with Node's own fetch: no window, and so
  // none of the renderer's request filters, sees them. Its cache is saved only outside read-only mode.
  const companies = { fetch: (url: string, init: RequestInit) => fetch(url, init), version: params.version, ...(companyCache ? { cache: companyCache } : {}) };
  // company_web_lookup sends one merchant or company name to a sealed web search on the same ChatGPT plan, nothing else from the
  // ledger (packages/assistant/src/web-lookup.ts); it needs no other host and works in read-only mode too.
  const assistant = createAssistantService({ secrets, capabilities, openExternal: remoteOpenExternal(call), ...chat, companies, webLookup: true });
  // The status from before this launch is the baseline, taken before anything can start a run: a failure left over
  // from last time is not a new one.
  previous = await sync.status().catch(() => null);
  seeded = true;
  // Saving or removing the keys changes what the tray should say, and nothing else would tell it before the next run.
  const settingsSecrets: SecretStore = {
    get: (name) => secrets.get(name),
    set: async (name, value) => { await secrets.set(name, value); if (name === PLUGGY_SECRET) void sync.status().then(onChange, () => {}); },
    delete: async (name) => { await secrets.delete(name); if (name === PLUGGY_SECRET) void sync.status().then(onChange, () => {}); },
  };
  const app = await createApp({ databasePath: ledger, host: { secrets: settingsSecrets, sync, assistant, shell: remoteShell(call, params.version), apiToken: params.token }, allowedHosts: ["127.0.0.1"] });
  // The app has opened (and so created) the ledger, and nothing can ask a question before it listens: drafts left by
  // an earlier run's chat go now.
  if (discardLeftoverDrafts(ledger, { openExistingLedger, discardAdvisorDrafts }, readOnlyFromEnvironment()) === null) console.error("saldo backend: could not discard the chat's leftover drafts");
  const listening = await listenOnRememberedPort(async (port) => {
    await app.listen({ host: "127.0.0.1", port });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("the server has no TCP address");
    return address.port;
  }, params.port);
  server = app;
  if (previous) peer.emit("sync.status", previous);
  triggers = createSyncTriggers({ runIfDue: () => sync.runIfDue(), onError: (error) => console.error("saldo backend: scheduled sync check failed:", error) });
  if (!smoke) triggers.start();
  return { port: listening };
}
