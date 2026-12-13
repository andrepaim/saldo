import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyReply, type FastifyRequest, LogController } from "fastify";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { z } from "zod";
import { config } from "@saldo/core/config";
import { engineConfig } from "@saldo/engine/config";
import { webConfig } from "./config.js";
import type { HostServices } from "./host.js";
import { registerHostRoutes } from "./host-routes.js";
import { type SqliteDatabase } from "@saldo/core/database";
import { engineMigrations, openEngineDatabase } from "@saldo/engine/database";
import { ACTIVITY_SORT_FIELDS, FLOW_CATEGORY_MAX, FLOW_DIRECTIONS, FLOW_MERCHANT_MAX, FLOW_SORT_FIELDS, FLOW_SOURCE_PATTERN, getActivity, getCardDetail, getCards, getCardSpending, getFlows, getFlowTransactions, getTransaction } from "@saldo/core/analytics";
import { createCategory, listCategories } from "@saldo/core/categories";
import { applyChangeBatch, applySingleChange, CLASSIFICATIONS, createChangeBatch, discardChangeBatch, getChangeBatch, listChangeBatches, resetTransaction, undoChangeBatch } from "@saldo/core/changes";
import { parseRange } from "@saldo/core/dates";
import { SaldoError } from "@saldo/core/errors";
import { getFlexibleSpending } from "@saldo/engine/flexible";
import { assignPlanProject, assignPlanTransaction, createPlanLine, deletePlanLine, getPlan, ignorePlanTransaction, removePlanAssignment, removePlanProjectAssignment, restorePlanTransaction, updatePlanLine } from "@saldo/engine/plan";
import { createClassificationWorker, enqueueClassification, getClassificationReview, reviewClassification, undoClassificationReview, type ReviewInput } from "@saldo/engine/classification";
import { loadClassificationProvider } from "@saldo/engine/classification-config";
import type { ClassificationProvider } from "@saldo/engine/classification-provider";
import { createJevContextSource } from "@saldo/engine/classification-jev-context";

const dateFields = { from: z.string().optional(), to: z.string().optional() };
const dateQuery = z.object(dateFields).transform(parseRange);
const classification = z.enum(CLASSIFICATIONS);
// Spending or income narrowed by source, category and merchant. A repeated `source` is a union; one source arrives as a string.
const flowFields = {
  ...dateFields, direction: z.enum(FLOW_DIRECTIONS),
  source: z.union([z.string(), z.array(z.string())]).optional().transform((value) => value === undefined ? undefined : [value].flat())
    .pipe(z.array(z.string().regex(FLOW_SOURCE_PATTERN)).max(50).optional()),
  category: z.string().min(1).max(FLOW_CATEGORY_MAX).optional(), merchant: z.string().min(1).max(FLOW_MERCHANT_MAX).optional(),
};
const patchSchema = z.object({
  classification: classification.nullable().optional(),
  category: z.string().max(80).nullable().optional(),
  excludeFromSpending: z.boolean().nullable().optional(),
  note: z.string().max(500).nullable().optional(),
});
const batchSchema = z.object({
  title: z.string().trim().min(1).max(120),
  summary: z.string().max(500).optional(),
  createCategories: z.array(z.string().max(80)).max(50).optional(),
  changes: z.array(patchSchema.extend({ transactionId: z.string().trim().min(1) })).min(1).max(500),
});
const planMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const matchRule = z.object({
  category: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().min(1).max(120).optional(),
}).refine((rule) => Object.values(rule).some(Boolean), "A matching rule cannot be empty");
const planLineSchema = z.object({
  name: z.string().trim().min(1).max(100), direction: z.enum(["income", "expense"]),
  scope: z.enum(["household", "project"]).optional(), mode: z.enum(["fixed", "variable", "reserve"]).optional(),
  amount: z.number().finite().min(0), dueDay: z.number().int().min(1).max(31).nullable().optional(),
  cadence: z.enum(["monthly", "quarterly", "annual"]).optional(),
  cadenceMonths: z.array(z.number().int().min(1).max(12)).max(12).optional(), matchRules: z.array(matchRule).max(20).optional(),
  budgetCategory: z.string().trim().min(1).max(80).nullable().optional(),
  sortOrder: z.number().int().optional(), recurring: z.boolean().optional(),
});

/** Header every state-changing API call must carry. A cross-site page cannot
 * add a custom header without a CORS preflight, and this server never answers
 * one, so the header proves the request came from a same-origin script (the
 * dashboard) or a local non-browser client. */
export const REQUEST_MARKER_HEADER = "x-saldo-request";
/** Header that carries the host's per-launch token (HostServices.apiToken) on every /api request. */
export const API_TOKEN_HEADER = "x-saldo-token";
const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const LOOPBACK_HOSTNAMES = ["127.0.0.1", "localhost", "[::1]"];

/** Lower-case hostname, without port, of a Host header or Origin URL; undefined
 * when it cannot be parsed (which is then treated as foreign). */
function hostnameOf(value: string, kind: "host" | "origin"): string | undefined {
  try {
    return new URL(kind === "host" ? `http://${value}` : value).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

/** Whether a request is for the API, judged both by the route Fastify matched and by the path as sent: the router
 * decodes percent escapes, so `/%61pi/health` reaches `/api/health`, and a request no route matches still needs the
 * token, so it learns nothing about which API paths exist. */
function isApiRequest(request: { url: string; routeOptions: { url?: string } }) {
  if (request.routeOptions.url?.startsWith("/api/")) return true;
  let target = request.url.split("?")[0];
  // An absolute-form target (`http://host/path`) names the path after the authority. When there is no path to read, the
  // request is treated as an API request: the token is the answer that reveals nothing.
  if (!target.startsWith("/")) {
    const authority = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/i.exec(request.url);
    if (!authority) return true;
    target = authority[1] ?? "/";
  }
  // A path that does not decode as a whole, such as `/%61pi/x/%zz`, is decoded escape by escape: enough to read its start.
  try { target = decodeURIComponent(target); } catch { target = target.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))); }
  return /^[/\\]+api(?:[/\\;]|$)/i.test(target);
}

function allowedHostnames(extra: Array<string | undefined>) {
  const names = new Set(LOOPBACK_HOSTNAMES);
  for (const host of extra) {
    if (!host) continue;
    // A bare IPv6 bind address (HOST=::1) needs brackets to parse as a Host.
    const name = hostnameOf(host.includes(":") && !host.startsWith("[") ? `[${host}]` : host, "host");
    if (name) names.add(name);
  }
  return names;
}

export async function createApp(options: { db?: SqliteDatabase; databasePath?: string; frontend?: boolean; closeDatabase?: boolean; classificationProvider?: ClassificationProvider; allowedHosts?: string[]; host?: HostServices } = {}) {
  const databasePath = options.db
    ? ((options.db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>).find((row) => row.name === "main")?.file || ":memory:")
    : options.databasePath ?? config.databasePath;
  // Loading performs no network or context reads. Overrides still bypass Jev.
  const provider = options.classificationProvider ?? loadClassificationProvider({ modelFile: engineConfig.classificationModelFile,
    calibrationFile: engineConfig.classificationCalibrationFile, mode: engineConfig.classificationProvider, jevConfigFile: engineConfig.jevConfigFile,
    jevSource: createJevContextSource(() => db) });
  const ownedDatabase = !options.db;
  const db = options.db ?? openEngineDatabase(databasePath);
  // Per-request logging would write every URL, with search terms and IDs, to
  // stdout (L6). Only failures are logged, by the error handler below.
  const app = Fastify({ logger: ownedDatabase, logController: new LogController({ disableRequestLogging: true }), bodyLimit: 15 * 1024 * 1024,
    // The router answers a path it cannot decode (400) or with an overlong parameter (414) before any hook runs. Those go
    // through the same checks as every other request, so the token, the Host and Origin rules and no-store hold for them
    // too, and the answer does not echo the path.
    frameworkErrors: (error, request, reply) => void refuseUnroutable(error, request, reply) });
  const hostnames = allowedHostnames(options.allowedHosts ?? [webConfig.host]);
  const apiToken = options.host?.apiToken;
  if (apiToken !== undefined && apiToken.length < 16) throw new Error("The API token must be at least 16 characters long");
  // The per-launch token is random and already in memory. Compare its bytes directly.
  const expectedToken = apiToken === undefined ? undefined : Buffer.from(apiToken);
  const classificationWorker = createClassificationWorker(db, provider);
  app.addHook("onReady", async () => classificationWorker.start());
  app.addHook("onClose", async () => {
    await classificationWorker.close();
    if (ownedDatabase || options.closeDatabase) db.close();
  });

  // The API is unauthenticated by design, so it refuses what a browser could
  // send on behalf of another site (L1):
  // - a Host that is not this machine: DNS rebinding points a hostile domain at
  //   127.0.0.1 and would otherwise read every response as same-origin;
  // - an Origin from any other site;
  // - a state-changing request without the marker header, which a cross-site
  //   page cannot add without a preflight this server never answers.
  // The Host and Origin checks cover static files too. They hold nothing
  // private, but a dashboard loaded under a foreign name could not use the API
  // anyway, and one rule for every path leaves nothing to forget.
  const guard = async (request: FastifyRequest, reply: FastifyReply) => {
    const reject = (reason: string) => {
      request.log.warn({ method: request.method, reason }, "Rejected request");
      return reply.code(403).send({ error: `Forbidden: ${reason}`, code: "FORBIDDEN" });
    };
    const host = request.headers.host;
    if (!host || !hostnames.has(hostnameOf(host, "host") ?? "")) return reject("this server only answers to its local address");
    const origin = request.headers.origin;
    if (origin !== undefined && !hostnames.has(hostnameOf(origin, "origin") ?? "")) return reject("cross-origin requests are not allowed");
    // A host that sets a token is reachable by every local user and process through the loopback port; only the
    // window it launched knows the token. A missing and a wrong token get the same answer.
    if (expectedToken && isApiRequest(request)) {
      const sent = request.headers[API_TOKEN_HEADER];
      const provided = typeof sent === "string" ? Buffer.from(sent) : undefined;
      if (!provided || provided.length !== expectedToken.length || !timingSafeEqual(provided, expectedToken)) {
        request.log.warn({ method: request.method, code: "UNAUTHORIZED", reason: "the API token is missing or wrong" }, "Rejected request");
        return reply.code(401).send({ error: "Unauthorized" });
      }
    }
    if (MUTATING_METHODS.has(request.method) && request.headers[REQUEST_MARKER_HEADER] !== "1") {
      return reject(`state-changing requests must send the ${REQUEST_MARKER_HEADER} header`);
    }
  };
  app.addHook("onRequest", guard);
  async function refuseUnroutable(error: Error & { code?: string; statusCode?: number }, request: FastifyRequest, reply: FastifyReply) {
    if (isApiRequest(request)) reply.header("Cache-Control", "no-store");
    await guard(request, reply);
    if (reply.sent) return;
    const status = error.statusCode === 414 ? 414 : 400;
    request.log.warn({ method: request.method, route: "unmatched", statusCode: status, code: error.code }, "Request rejected");
    return reply.code(status).send({ error: "Invalid request" });
  }
  // Fastify routes, reads, parses and validates a request before its preHandler
  // hooks run, so an error raised before this mark is the framework refusing
  // the request. From here on one of our /api handlers is running, and an error
  // that is not ours is a server failure whatever status it carries. Static
  // files never get the mark: no code of ours runs there.
  const handlerStarted = new WeakSet<object>();
  app.addHook("preHandler", async (request) => { if (request.routeOptions.url?.startsWith("/api/")) handlerStarted.add(request); });
  app.addHook("onSend", async (request, reply, payload) => {
    // The same rule as the token check: the route reached, or the decoded path, so `/%61pi/...` is covered too.
    if (isApiRequest(request)) reply.header("Cache-Control", "no-store");
    return payload;
  });
  app.get("/api/health", async () => {
    const main = (db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>).find((row) => row.name === "main");
    return { ok: true, database: main?.file ? path.basename(main.file) : ":memory:" };
  });
  app.get("/api/meta", async () => {
    const row = db.prepare(`SELECT MAX(synced_at) AS lastSyncedAt FROM (SELECT synced_at FROM accounts UNION ALL SELECT synced_at FROM transactions UNION ALL SELECT synced_at FROM investments)`).get();
    return { ...row as object, itemCount: (db.prepare("SELECT COUNT(*) AS count FROM items").get() as { count: number }).count };
  });
  app.get("/api/activity", async (request) => {
    const multi = z.union([z.string(), z.array(z.string())]).optional();
    const query = z.object({
      ...dateFields,
      accountId: multi, category: multi, classification: multi, rail: multi, search: z.string().optional(),
      includeForecast: z.enum(["false", "0", "true", "1"]).optional().transform((flag) => flag === "true" || flag === "1"),
      limit: z.coerce.number().int().min(1).max(500).optional(), offset: z.coerce.number().int().min(0).optional(),
      sort: z.enum(ACTIVITY_SORT_FIELDS).optional(), dir: z.enum(["asc", "desc"]).optional(),
    }).strict().transform(parseRange).parse(request.query);
    return getActivity(db, query);
  });
  app.get("/api/transactions/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    return getTransaction(db, id) ?? reply.code(404).send({ error: "Transaction not found" });
  });
  app.patch("/api/transactions/:id", async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const batch = applySingleChange(db, id, patchSchema.parse(request.body), "dashboard");
    return { ok: true, batchId: batch.id };
  });
  app.delete("/api/transactions/:id/override", async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const batch = resetTransaction(db, id, "dashboard");
    return { ok: true, batchId: batch.id };
  });

  app.get("/api/categories", async () => listCategories(db));
  const classificationRange = z.object({ from: z.string(), to: z.string(), month: planMonth.optional(),
    page: z.coerce.number().int().min(1).optional(), pageSize: z.coerce.number().int().min(1).max(200).optional() }).strict();
  app.get("/api/classification/review", async (request) => {
    const range = classificationRange.parse(request.query);
    return getClassificationReview(db, range, provider);
  });
  app.post("/api/classification/jobs", async (request) => {
    const input = z.object({ from: z.string(), to: z.string(), month: planMonth.optional(), limit: z.number().int().min(1).max(500).optional() }).strict().parse(request.body);
    const queued = enqueueClassification(db, input, provider);
    classificationWorker.wake();
    return queued;
  });
  app.post("/api/classification/proposals/:id/review", async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    return reviewClassification(db, id, request.body as ReviewInput, provider);
  });
  app.post("/api/classification/reviews/:id/undo", async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    return undoClassificationReview(db, id);
  });
  app.post("/api/categories", async (request) => createCategory(db, z.object({ name: z.string().max(80) }).parse(request.body).name));
  app.get("/api/change-batches", async (request) => {
    const query = z.object({ status: z.string().optional(), source: z.string().optional(), limit: z.coerce.number().int().optional() }).parse(request.query);
    return listChangeBatches(db, query);
  });
  app.get("/api/change-batches/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    return getChangeBatch(db, id) ?? reply.code(404).send({ error: "Change batch not found" });
  });
  app.post("/api/change-batches", async (request) => createChangeBatch(db, { ...batchSchema.parse(request.body), source: "dashboard" }));
  // Apply takes the `revision` of the draft the person checked: a draft with rules is applied only while its preview is
  // still that one (see core's applyChangeBatch).
  app.post("/api/change-batches/:id/apply", async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { revision } = z.object({ revision: z.string().min(1).max(200).optional() }).strict().parse(request.body ?? {});
    return applyChangeBatch(db, id, { revision });
  });
  // Undo checks the plan too before it deletes a category the batch created (see the engine's migrations).
  for (const [action, handler] of Object.entries({ undo: (id: string) => undoChangeBatch(db, id, { migrations: [engineMigrations] }), discard: (id: string) => discardChangeBatch(db, id) })) {
    app.post(`/api/change-batches/:id/${action}`, async (request) => {
      const { id } = z.object({ id: z.string() }).parse(request.params);
      return handler(id);
    });
  }

  app.get("/api/plan", async (request) => {
    const { month } = z.object({ month: planMonth }).parse(request.query);
    return getPlan(db, month);
  });
  app.get("/api/flexible-spending", async (request) => {
    const { month } = z.object({ month: planMonth }).parse(request.query);
    return getFlexibleSpending(db, month);
  });
  app.post("/api/plan/lines", async (request) => {
    const input = planLineSchema.extend({ month: planMonth }).parse(request.body);
    const { month, ...line } = input;
    if (line.scope === "project" && line.budgetCategory) throw new SaldoError("VALIDATION_ERROR", "Projects do not use a budget category.");
    return createPlanLine(db, month, line);
  });
  app.patch("/api/plan/lines/:id", async (request) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const input = planLineSchema.partial().extend({ propagation: z.enum(["month", "future"]) }).parse(request.body);
    const { propagation, ...patch } = input;
    const current = db.prepare(`SELECT l.scope, l.budget_category AS budgetCategory
      FROM plan_month_lines l JOIN plan_months m ON m.month=l.month WHERE l.id=?`).get(id) as { scope: "household" | "project"; budgetCategory: string | null } | undefined;
    if (!current) throw new SaldoError("NOT_FOUND", "Plan item not found.");
    const nextScope = patch.scope ?? current.scope, nextCategory = patch.budgetCategory === undefined ? current.budgetCategory : patch.budgetCategory;
    if (nextScope === "project" && nextCategory) throw new SaldoError("VALIDATION_ERROR", "Projects do not use a budget category.");
    return updatePlanLine(db, id, patch, propagation);
  });
  app.delete("/api/plan/lines/:id", async (request) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const { propagation } = z.object({ propagation: z.enum(["month", "future"]).default("month") }).parse(request.query);
    return deletePlanLine(db, id, propagation);
  });
  app.post("/api/plan/assignments", async (request) => {
    const input = z.object({ month: planMonth, transactionId: z.string().min(1), lineId: z.string().min(1) }).parse(request.body);
    return assignPlanTransaction(db, input.month, input.transactionId, input.lineId);
  });
  app.post("/api/plan/project-assignments", async (request) => {
    const input = z.object({ month: planMonth, transactionId: z.string().min(1), lineId: z.string().min(1) }).parse(request.body);
    return assignPlanProject(db, input.month, input.transactionId, input.lineId);
  });
  app.delete("/api/plan/project-assignments/:transactionId", async (request) => {
    const { transactionId } = z.object({ transactionId: z.string().min(1) }).parse(request.params);
    return removePlanProjectAssignment(db, transactionId);
  });
  app.delete("/api/plan/assignments/:transactionId", async (request) => {
    const { transactionId } = z.object({ transactionId: z.string().min(1) }).parse(request.params);
    return removePlanAssignment(db, transactionId);
  });
  app.post("/api/plan/ignored", async (request) => {
    const input = z.object({ month: planMonth, transactionId: z.string().min(1) }).parse(request.body);
    return ignorePlanTransaction(db, input.month, input.transactionId);
  });
  app.delete("/api/plan/ignored/:transactionId", async (request) => {
    const { transactionId } = z.object({ transactionId: z.string().min(1) }).parse(request.params);
    return restorePlanTransaction(db, transactionId);
  });
  app.get("/api/flows", async (request) => getFlows(db, z.object(flowFields).strict().transform(parseRange).parse(request.query)));
  app.get("/api/flows/transactions", async (request) => getFlowTransactions(db, z.object({
    ...flowFields, limit: z.coerce.number().int().min(1).max(500).optional(), offset: z.coerce.number().int().min(0).optional(),
    sort: z.enum(FLOW_SORT_FIELDS).optional(), dir: z.enum(["asc", "desc"]).optional(),
  }).strict().transform(parseRange).parse(request.query)));
  app.get("/api/cards", async () => getCards(db));
  app.get("/api/cards/spending", async (request) => getCardSpending(db, dateQuery.parse(request.query)));
  app.get("/api/cards/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const result = getCardDetail(db, id, dateQuery.parse(request.query));
    return result ?? reply.code(404).send({ error: "Card not found" });
  });

  app.setErrorHandler((error, request, reply) => {
    // Log the route pattern, never the URL: URLs carry search terms and IDs.
    // Client errors keep only a code, because their messages can echo request
    // values; server failures keep the full error for debugging.
    // A 4xx raised before our handler started (a malformed body, a missing
    // Content-Type, a failed If-Match on a static file) is a client error. Any
    // other error that is not ours, such as a dependency's upstream 401 inside a
    // handler, is a server failure.
    const { statusCode: tagged, code: taggedCode } = error as { statusCode?: unknown; code?: unknown };
    const refused = !handlerStarted.has(request) && typeof tagged === "number" && Number.isInteger(tagged) && tagged >= 400 && tagged < 500;
    const status = error instanceof SaldoError ? error.statusCode : error instanceof z.ZodError ? 400 : refused ? tagged : 500;
    const where = { method: request.method, route: request.routeOptions.url ?? "unmatched", statusCode: status };
    // Fastify's own codes are fixed names; any other refusal is logged by its status alone.
    const refusalCode = typeof taggedCode === "string" && /^FST_ERR_[A-Z0-9_]+$/.test(taggedCode) ? taggedCode : `HTTP_${status}`;
    if (status >= 500) request.log.error({ ...where, err: error }, "Request failed");
    else request.log.warn({ ...where, code: error instanceof SaldoError ? error.code : error instanceof z.ZodError ? error.name : refusalCode }, "Request rejected");
    if (error instanceof SaldoError) return reply.code(error.statusCode).send({ error: error.message, code: error.code, details: error.details });
    // A 416 must say how long the file is. The static plugin's error carries that
    // header; no other header from a refusal is passed on.
    const contentRange = (error as { headers?: Record<string, unknown> }).headers?.["Content-Range"];
    if (refused && status === 416 && typeof contentRange === "string" && /^bytes \*\/\d+$/.test(contentRange)) reply.header("Content-Range", contentRange);
    return reply.code(status).send({ error: status < 500 ? "Invalid request" : error instanceof Error ? error.message : "Unexpected error" });
  });

  if (options.host) {
    await app.register(rateLimit, { global: false });
    registerHostRoutes(app, options.host);
  }

  if (options.frontend !== false && fs.existsSync(webConfig.frontendPath)) {
    await app.register(fastifyStatic, { root: webConfig.frontendPath, wildcard: false });
    app.setNotFoundHandler((request, reply) => {
      if (request.raw.url?.startsWith("/api/")) return reply.code(404).send({ error: "Not found" });
      return reply.sendFile("index.html");
    });
  }
  return app;
}

export async function startServer(options: { host?: string; port?: number; database?: string } = {}) {
  const host = options.host ?? webConfig.host;
  const app = await createApp({ ...(options.database ? { databasePath: options.database } : {}), allowedHosts: [host] });
  await app.listen({ host, port: options.port ?? webConfig.port });
  return app;
}
