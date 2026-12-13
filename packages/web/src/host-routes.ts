import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { SaldoError, validationError } from "@saldo/core/errors";
import { parseItemIds, PluggyConfigError } from "@saldo/core/pluggy";
import type { SecretStore } from "@saldo/core/secrets";
import { PLUGGY_SECRET, type PluggyAccess, type SyncSchedule } from "@saldo/core/sync-service";
import type { HostServices } from "./host.js";
import { registerTurnRoute } from "./host-turns.js";

const MAX_ITEM_IDS = 100;
// Item IDs arrive as a list or as the text of a field, one per line or separated by commas.
const itemIdsInput = z.union([z.array(z.string().max(200)).max(MAX_ITEM_IDS), z.string().max(20_000)]);
const pluggyInput = z.object({ clientId: z.string().trim().max(200).optional(), clientSecret: z.string().trim().max(500).optional(), itemIds: itemIdsInput });
const pluggyTestInput = z.object({ clientId: z.string().trim().max(200).optional(), clientSecret: z.string().trim().max(500).optional(), itemIds: itemIdsInput.optional() });
const storedAccess = z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1), itemIds: z.array(z.string()) });
const scheduleInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("off") }).strict(),
  z.object({ kind: z.literal("interval"), hours: z.union([z.literal(6), z.literal(12), z.literal(24)]) }).strict(),
]) satisfies z.ZodType<SyncSchedule>;

function cleanItemIds(value: string | string[]) {
  let ids: string[];
  try {
    ids = parseItemIds((Array.isArray(value) ? value : [value]).flatMap((entry) => entry.split(/[\r\n]+/)), "Item IDs");
  } catch (error) {
    // Its messages name the problem, never the value.
    if (error instanceof PluggyConfigError) throw validationError(error.message);
    throw error;
  }
  if (ids.length > MAX_ITEM_IDS) throw validationError(`Enter at most ${MAX_ITEM_IDS} Item IDs.`);
  return ids;
}

/** The stored access, or null when there is none or it cannot be read. A value that does not parse is never echoed:
 * JSON.parse quotes the text it rejects, and that text holds the secret. */
async function readAccess(secrets: SecretStore): Promise<PluggyAccess | null> {
  const raw = await secrets.get(PLUGGY_SECRET);
  if (!raw) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  const parsed = storedAccess.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** What the settings screen may show of the access: never the secret, and only the end of the client ID. */
const pluggyView = (access: PluggyAccess | null) =>
  ({ configured: access !== null, clientIdHint: access ? access.clientId.slice(-4) : null, itemIds: access?.itemIds ?? [] });

/** The settings, sync and chat routes a host adds to the API. Registered only when `createApp` is given a host. */
export function registerHostRoutes(app: FastifyInstance, host: HostServices): void {
  const { secrets, sync, shell, assistant } = host;
  // Host discovery calls the OS, and testing credentials contacts Pluggy. Limit
  // each separately after the launch-token guard, without slowing sync polling.
  app.get("/api/host", { onRequest: app.rateLimit({ max: 30, timeWindow: "1 minute" }) }, async () => ({
    desktop: true, version: shell?.version ?? "unknown", features: { assistant: Boolean(assistant) },
    sync: await sync.status(), startAtLogin: shell ? await shell.startAtLogin() : null,
  }));

  app.get("/api/settings/pluggy", async () => pluggyView(await readAccess(secrets)));
  app.put("/api/settings/pluggy", async (request) => {
    const input = pluggyInput.parse(request.body);
    const itemIds = cleanItemIds(input.itemIds);
    if (!itemIds.length) throw validationError("Enter at least one Item ID.");
    // An empty field means "keep the one already saved", so the screen never has to show the secret or the client ID.
    const stored = input.clientId && input.clientSecret ? null : await readAccess(secrets);
    const clientId = input.clientId || stored?.clientId, clientSecret = input.clientSecret || stored?.clientSecret;
    if (!clientId) throw validationError("Enter the Client ID.");
    if (!clientSecret) throw validationError("Enter the Client Secret.");
    const access: PluggyAccess = { clientId, clientSecret, itemIds };
    await secrets.set(PLUGGY_SECRET, JSON.stringify(access));
    return pluggyView(access);
  });
  app.delete("/api/settings/pluggy", async () => {
    await secrets.delete(PLUGGY_SECRET);
    return pluggyView(null);
  });
  app.post("/api/settings/pluggy/test", { onRequest: app.rateLimit({ max: 10, timeWindow: "1 minute" }) }, async (request) => {
    const input = pluggyTestInput.parse(request.body ?? {});
    const stored = await readAccess(secrets);
    const clientId = input.clientId || stored?.clientId, clientSecret = input.clientSecret || stored?.clientSecret;
    if (!clientId || !clientSecret) throw validationError("Enter the Client ID and Client Secret first.");
    const itemIds = input.itemIds === undefined ? stored?.itemIds ?? [] : cleanItemIds(input.itemIds);
    return sync.testConnection({ clientId, clientSecret, itemIds });
  });

  app.put("/api/settings/start-at-login", async (request) => {
    if (!shell) throw new SaldoError("NOT_FOUND", "Starting at login is not available here.");
    const { on } = z.object({ on: z.boolean() }).parse(request.body);
    return { startAtLogin: await shell.setStartAtLogin(on) };
  });

  app.get("/api/sync", async () => sync.status());
  app.post("/api/sync/run", async (request, reply) => {
    // The run can take minutes; the dashboard follows it through GET /api/sync, where a failure shows as lastRun.
    let run: Promise<unknown>;
    try { run = sync.runNow(); } catch (error) { run = Promise.reject(error); }
    run.catch((error: unknown) => {
      // The status carries the failure for the user; the log keeps only its code.
      request.log.warn({ method: request.method, route: request.routeOptions.url, code: error instanceof SaldoError ? error.code : "SYNC_FAILED" }, "Sync run failed");
    });
    return reply.code(202).send(await sync.status());
  });
  app.put("/api/sync/schedule", async (request) => sync.setSchedule(scheduleInput.parse(request.body)));

  if (!assistant) return;
  app.get("/api/assistant", async () => assistant.account());
  app.post("/api/assistant/connect", async () => assistant.connect());
  app.post("/api/assistant/cancel-connect", async () => assistant.cancelConnect());
  app.post("/api/assistant/disconnect", async () => assistant.disconnect());
  app.post("/api/assistant/model", async (request) => assistant.selectModel(z.object({ id: z.string().trim().min(1).max(200) }).parse(request.body).id));
  registerTurnRoute(app, assistant);
}
