import { memorySecretStore } from "@saldo/core/secrets";
import { SaldoError } from "@saldo/core/errors";
import type { PluggyAccess, SyncSchedule, SyncService, SyncStatus } from "@saldo/core/sync-service";
import type { AssistantAccount, AssistantService, ChatMessage, TurnEvent } from "@saldo/assistant/types";
import type { HostServices } from "../src/host.js";

// Small stand-ins for the services a desktop host lends the web app. Every value is invented.

export const INVENTED_TOKEN = "invented-launch-token-5d1c9e";
export const INVENTED_CLIENT_ID = "invented-client-0000-7b2e";
export const INVENTED_SECRET = "InventedPluggySecretWq7Zr3";

export const LOG_MARKERS = {
  QUESTION: "InventedQuestionQx", ANSWER: "InventedAnswerQx", THROWN: "InventedThrownQx",
  EVENT_ERROR: "InventedEventErrorQx", HISTORY: "InventedHistoryQx",
};

export function fakeSync() {
  let status: SyncStatus = { configured: false, running: false, lastRun: null, lastSuccessAt: null, nextRunAt: "2026-09-02T09:00:00.000Z", schedule: { kind: "interval", hours: 24 } };
  const calls = { runs: 0, tests: [] as PluggyAccess[], schedules: [] as SyncSchedule[] };
  let finish: ((error?: Error) => void) | undefined;
  const service: SyncService = {
    status: async () => structuredClone(status),
    runNow() {
      calls.runs += 1;
      status = { ...status, running: true };
      return new Promise<SyncStatus>((resolve, reject) => {
        finish = (error) => {
          status = { ...status, running: false, lastRun: { at: "2026-09-01T09:00:00.000Z", ok: !error, ...(error ? { error: "Could not reach Pluggy. Check the internet connection and try again.", kind: "network" as const } : { counts: { transactions: 3 } }) } };
          if (error) reject(error); else resolve(structuredClone(status));
        };
      });
    },
    async testConnection(access) {
      calls.tests.push(access);
      return access.clientSecret === "invented-wrong-secret" ? { ok: false, error: "Pluggy did not accept these keys." } : { ok: true, items: access.itemIds.length };
    },
    async setSchedule(schedule) { calls.schedules.push(schedule); status = { ...status, schedule }; return structuredClone(status); },
    async runIfDue() {},
  };
  /** Ends the pending run, failing it when given an error (a message stands for a SaldoError). */
  const end = (error?: Error | string) => { finish?.(typeof error === "string" ? new SaldoError("UNEXPECTED_ERROR", error) : error); finish = undefined; };
  return { service, calls, end };
}

export type TurnInput = { history: ChatMessage[]; question: string; signal: AbortSignal; connectionId?: string; turn?: number; openProposals?: string[] };
export type TurnScript = (input: TurnInput) => AsyncIterable<TurnEvent>;

export function fakeAssistant(script: TurnScript = async function* () { yield { type: "text", delta: "Invented answer." }; yield { type: "done" }; }) {
  let account: AssistantAccount = { connected: false, busy: false, label: null, models: [{ id: "invented-model-a", label: "Model A" }, { id: "invented-model-b", label: "Model B" }], model: null, message: null,
    canDisconnect: false, connectionId: null };
  const turns: TurnInput[] = [], sweeps: Array<{ openProposals: string[]; through: number }> = [];
  const state = { script };
  const update = (patch: Partial<AssistantAccount>) => { account = { ...account, ...patch }; return structuredClone(account); };
  const service: AssistantService = {
    account: async () => structuredClone(account),
    connect: async () => update({ busy: true, message: "Finish signing in in your browser." }),
    cancelConnect: async () => update({ busy: false, message: null }),
    disconnect: async () => update({ connected: false, label: null, model: null, canDisconnect: false, connectionId: null }),
    async selectModel(id) {
      if (!account.models.some((model) => model.id === id)) throw new SaldoError("VALIDATION_ERROR", "That model is not available.");
      return update({ model: id });
    },
    turn(input) { turns.push(input); return state.script(input); },
    async sweepProposals(openProposals, through) { sweeps.push({ openProposals, through }); },
  };
  return { service, turns, sweeps, state, setAccount: update };
}

export function fakeHost(overrides: Partial<HostServices> = {}) {
  const sync = fakeSync(), assistant = fakeAssistant();
  const secrets = memorySecretStore();
  let startAtLogin = false;
  const host: HostServices = {
    secrets, sync: sync.service, assistant: assistant.service, apiToken: INVENTED_TOKEN,
    shell: { version: "0.1.0-invented", startAtLogin: async () => startAtLogin, setStartAtLogin: async (on) => { startAtLogin = on; return startAtLogin; } },
    ...overrides,
  };
  return { host, secrets, sync, assistant };
}

/** Splits a text/event-stream body into its events and its comment lines. */
export function readEvents(body: string) {
  const blocks = body.split("\n\n").filter(Boolean);
  return {
    events: blocks.filter((block) => block.startsWith("data: ")).map((block) => JSON.parse(block.slice("data: ".length)) as TurnEvent),
    comments: blocks.filter((block) => block.startsWith(":")),
    rest: blocks.filter((block) => !block.startsWith("data: ") && !block.startsWith(":")),
  };
}

/** Every route a host adds, as "METHOD /pattern". */
export const HOST_ROUTES = ["GET /api/host", "GET /api/settings/pluggy", "PUT /api/settings/pluggy", "DELETE /api/settings/pluggy", "POST /api/settings/pluggy/test",
  "PUT /api/settings/start-at-login", "GET /api/sync", "POST /api/sync/run", "PUT /api/sync/schedule"];
export const ASSISTANT_ROUTES = ["GET /api/assistant", "POST /api/assistant/connect", "POST /api/assistant/cancel-connect", "POST /api/assistant/disconnect",
  "POST /api/assistant/model", "POST /api/assistant/proposals/sweep", "POST /api/assistant/turns"];

/** The routes an app registers, read from Fastify's printed route tree (HEAD routes, added for every GET, left out). */
export function registeredRoutes(printed: string) {
  const registered: string[] = [], parents: string[] = [];
  for (const line of printed.split("\n")) {
    const match = /^([│ ]*)[├└]── (\S+)(?: \(([^)]+)\))?$/.exec(line);
    if (!match) continue;
    const depth = match[1].length / 4, route = (depth ? parents[depth - 1] : "") + match[2];
    parents[depth] = route;
    for (const method of match[3]?.split(", ") ?? []) if (method !== "HEAD") registered.push(`${method} ${route}`);
  }
  return registered.sort();
}
