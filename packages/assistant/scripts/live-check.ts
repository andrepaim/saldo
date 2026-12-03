// Prove the chat engine end to end against the real ChatGPT plan channel, once, by hand:
//
//   npx tsx --conditions=@saldo/source packages/assistant/scripts/live-check.ts [--model <slug>] [--question <text>]
//   npx tsx --conditions=@saldo/source packages/assistant/scripts/live-check.ts --dry-run [--scenario <name>]
//   npx tsx --conditions=@saldo/source packages/assistant/scripts/live-check.ts --scenario web-search [--model <slug>]
//
// It seeds the invented demo ledger into a temporary directory, signs in through the browser (the account lives in
// memory only and is revoked at the end), lists the models, asks one question that needs a tool, prints every turn
// event and a verdict: which way of echoing tool calls the server accepted, whether that is the one the app ships
// (TOOL_PLACEMENT and REPLAY_MODE), how many tool rounds ran, and whether the answer quoted an amount a tool
// returned. It passes only when the shipped default worked. It never prints a token. --dry-run does all of it against scripted
// responses and touches no network beyond the loopback sign-in listener.
//
// --scenario web-search checks the sealed web lookup instead (web-lookup.ts): after the sign-in it sends the one
// request that carries the hosted web search, for a well-known public brand's name fixed below and nothing from any
// ledger, and prints its shapes only: whether the plan accepted it (or the status, code and parameter of the refusal),
// the output item types, the search action types, how many searches ran and whether citations came back. Never the
// answer's text, a URL or a token. With --dry-run, web-search and web-search-refused script an accepting and a
// refusing server.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { coreCapabilities } from "@saldo/core/mcp/registry";
import { openForReadTool } from "@saldo/core/mcp/server";
import { memorySecretStore } from "@saldo/core/secrets";
import { engineMigrations } from "@saldo/engine/database";
import { engineCapabilities } from "@saldo/engine/mcp";
import { createResponsesClient } from "../src/chatgpt/client.js";
import { createWebSearch, NOT_AVAILABLE, type WebLookupReport } from "../src/web-lookup.js";
import { MODELS_URL, REPLAY_MODE, WEB_SEARCH_TOOL, REPLAY_MODES, type ReplayMode, RESPONSES_URL, TOKEN_URL, TOOL_PLACEMENT, type ToolPlacement } from "../src/chatgpt/protocol.js";
import { type ChatGptSession, createChatGptSession, type IdTokenVerifier } from "../src/chatgpt/session.js";
import { buildInstructions } from "../src/instructions.js";
import { CHATGPT_SECRET } from "../src/service.js";
import { createToolBridge, ledgerCurrency, type ToolBridge } from "../src/tools.js";
import { type RoundReport, runTurn } from "../src/turn.js";
import type { TurnEvent } from "../src/types.js";

class CheckFailed extends Error {}

const say = (line = "") => process.stdout.write(`${line}\n`);
const REPOSITORY = fileURLToPath(new URL("../../../", import.meta.url));
/** A full month of the demo ledger, named outright, so the amounts the answer should quote are always the same. */
const PERIOD = { from: "2026-10-01", to: "2026-10-31" };
const DEFAULT_QUESTION = `How much did I spend in each spending category in October 2026 (${PERIOD.from} to ${PERIOD.to})? Give the total too.`;
const PLACEMENTS: Record<ToolPlacement, string> = { namespace: "one \"saldo\" namespace in tools", additional_tools: "an additional_tools input item" };
const VARIANTS: Record<ReplayMode, string> = {
  output: "every output item replayed as returned (reasoning with encrypted_content, messages, function calls)",
  "output+include": "every output item replayed, and include: [\"reasoning.encrypted_content\"] requested",
  calls: "plain function_call items only, no reasoning items",
};

function seed(home: string) {
  const tsx = fileURLToPath(import.meta.resolve("tsx/cli"));
  const result = spawnSync(process.execPath, [tsx, "--conditions=@saldo/source", path.join(REPOSITORY, "scripts/demo/seed.ts"), "--out", home], { cwd: REPOSITORY, encoding: "utf8" });
  if (result.status !== 0) throw new CheckFailed(`seeding the demo ledger failed: ${(result.stderr || result.stdout).trim().split("\n").at(-1)}`);
}

function openInBrowser(url: string) {
  const [command, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try { const child = spawn(command, args as string[], { detached: true, stdio: "ignore" }); child.on("error", () => undefined); child.unref(); } catch { /* the printed URL is enough */ }
}

// ---------------------------------------------------------------------------
// Dry run: a scripted ChatGPT that checks the requests it gets
// ---------------------------------------------------------------------------

const sse = (events: unknown[]) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

/** What the scripted server refuses: nothing, replayed reasoning items, the tools namespace, or every follow-up; or it
 * answers with no amount, only a year and a count; or it searches transactions and quotes only how many it found. */
const SCENARIOS = ["accept", "reject-reasoning", "reject-namespace", "reject-replay", "no-amount", "count-only", "web-search", "web-search-refused"];
/** What the web-search check searches for: a globally known public brand, the same every run. */
const WEB_SAMPLE = "STARBUCKS";

/** The scripted answer to a sealed lookup: refused, or two searches, a cited message and events the app does not know. */
function dryRunWebSearch(body: Record<string, unknown>, scenario: string): Response {
  const keys = Object.keys(body).sort().join(","), input = body.input as Array<Record<string, unknown>>;
  const sealed = keys === "input,instructions,model,store,stream,tools" && Array.isArray(input) && input.length === 1 && input[0]?.role === "user"
    && JSON.stringify(body.tools) === JSON.stringify([WEB_SEARCH_TOOL]) && String(input[0]?.content).includes(JSON.stringify(WEB_SAMPLE));
  if (!sealed) return Response.json({ error: { code: "invalid_request_error", param: "tools", message: "not the sealed shape" } }, { status: 400 });
  if (scenario === "web-search-refused") return Response.json({ error: { code: "subscription_sharing_unsupported_capability", param: "tools", message: "refused by the dry run" } }, { status: 400 });
  const search = { type: "web_search_call", id: "ws_dry", status: "completed", action: { type: "search", query: "dry run", sources: [{ type: "url", url: "https://brand.example/about" }] } };
  const open = { type: "web_search_call", id: "ws_dry_2", status: "completed", action: { type: "open_page", url: "https://brand.example/about" } };
  const text = "A coffee shop chain (dry run). Fairly sure.";
  const message = { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [{ type: "url_citation", url: "https://brand.example/about", title: "About (dry run)", start_index: 0, end_index: 5 }] }] };
  return sse([{ type: "response.created", response: { status: "in_progress" } }, { type: "response.web_search_call.searching", item_id: "ws_dry" },
    { type: "response.output_item.done", output_index: 0, item: search }, { type: "response.output_item.done", output_index: 1, item: open },
    { type: "response.output_text.delta", delta: text }, { type: "response.output_item.done", output_index: 2, item: message },
    { type: "response.completed", response: { status: "completed", output: [search, open, message] } }]);
}

function dryRunFetch(scenario: string): typeof fetch {
  return (async (target: string | URL | Request, init: RequestInit = {}) => {
    const url = String(target);
    if (url === TOKEN_URL) return Response.json({ access_token: "dry-run-access-token", refresh_token: "dry-run-refresh-token", id_token: "dry-run-id-token", token_type: "Bearer", expires_in: 3600,
      scope: "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke" });
    if (url === MODELS_URL) return Response.json({ models: [{ slug: "dry-run-model", display_name: "Dry-run model", visibility: "list" }, { slug: "dry-run-hidden", visibility: "hide" }] });
    if (url.endsWith("/.well-known/openid-configuration")) return Response.json({ revocation_endpoint: "https://auth.openai.com/oauth/revoke" });
    if (url === "https://auth.openai.com/oauth/revoke") return new Response("", { status: 200 });
    if (url !== RESPONSES_URL) throw new Error(`dry run: unexpected request to ${new URL(url).host}`);
    const body = JSON.parse(String(init.body));
    const refused = ["max_output_tokens", "temperature", "top_p", "metadata", "previous_response_id", "truncation", "user"].filter((field) => field in body);
    if (body.store !== false || body.stream !== true || refused.length) return Response.json({ error: { code: "invalid_request_error", param: refused[0] ?? "store" } }, { status: 400 });
    if (Array.isArray(body.tools) && body.tools.some((tool: { type?: string }) => tool.type === "web_search")) return dryRunWebSearch(body, scenario);
    const input = body.input as Array<Record<string, unknown>>, namespaced = Array.isArray(body.tools) && body.tools.some((tool: { type?: string }) => tool.type === "namespace");
    const refuse = (param: string) => Response.json({ error: { code: "subscription_sharing_unsupported_capability", param, message: "refused by the dry run" } }, { status: 400 });
    if (scenario === "reject-namespace" && namespaced) return refuse("tools");
    const outputs = input.filter((item) => item.type === "function_call_output");
    if (!outputs.length) {
      const reasoning = { type: "reasoning", id: "rs_dry", summary: [], encrypted_content: "dry-run-encrypted" };
      const call = { type: "function_call", id: "fc_dry", call_id: "call_dry", name: scenario === "count-only" ? "transaction_search" : "category_summary", ...(namespaced ? { namespace: "saldo" } : {}), arguments: JSON.stringify(PERIOD), status: "completed" };
      return sse([{ type: "response.output_item.done", output_index: 0, item: reasoning }, { type: "response.output_item.done", output_index: 1, item: call },
        { type: "response.completed", response: { status: "completed", output: [reasoning, call] } }]);
    }
    if (scenario === "reject-replay" || (scenario === "reject-reasoning" && input.some((item) => item.type === "reasoning"))) return refuse("input");
    const figure = String(outputs[0].output).match(/"spendingAmount":\s*(\d+(?:\.\d+)?)/g)?.map((match) => Number(match.split(":")[1])).find((value) => value > 0);
    const found = String(outputs[0].output).match(/"total":\s*(\d+)/)?.[1];
    const text = scenario === "no-amount" ? "In October 2026 you had 13 grocery purchases (dry run)."
      : scenario === "count-only" ? `In October 2026 you made ${found ?? 0} transactions (dry run).`
      : figure ? `In October 2026 you spent R$ ${figure.toFixed(2)} in your largest category (dry run).` : "I found no spending in October 2026 (dry run).";
    return sse([{ type: "response.output_text.delta", delta: text.slice(0, 20) }, { type: "response.output_text.delta", delta: text.slice(20) },
      { type: "response.completed", response: { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] } }]);
  }) as typeof fetch;
}

/** The browser in a dry run: follow the authorization URL straight back to the loopback callback. */
const dryRunBrowser = async (url: string) => {
  const authorize = new URL(url), callback = new URL(authorize.searchParams.get("redirect_uri") as string);
  callback.searchParams.set("code", "dry-run-code");
  callback.searchParams.set("state", authorize.searchParams.get("state") as string);
  callback.searchParams.set("client_id", "oaiapp_dry_run");
  setTimeout(() => { fetch(callback).catch(() => undefined); }, 10);
};
const dryRunVerifier: IdTokenVerifier = async () => ({ subject: "dry-run-subject", email: "someone@example.test" });

// ---------------------------------------------------------------------------
// The verdict's figure check
// ---------------------------------------------------------------------------

/** The fields that hold money in each read tool a spending question reaches, taken from the result shapes in core's
 * analytics and categories. A field's name alone cannot tell: transaction_search's `total` counts rows, while a card
 * statement's `total` is money. query_run is left out, since its columns are whatever the SQL calls them, and so is
 * every tool that returns no money. */
const MONEY_FIELDS: Record<string, ReadonlySet<string>> = Object.fromEntries(Object.entries({
  overview: ["spending", "income", "netCashFlow", "netWorth", "amount", "previousAmount", "balance"],
  category_summary: ["amount", "spendingAmount", "excludedAmount"],
  merchant_list: ["amount", "averageAmount", "spendingAmount", "excludedAmount"],
  transaction_search: ["amount", "rawAmount"],
  card_spending: ["spending", "avgPurchase", "monthlyAverage", "previousSpending", "statements", "fees", "interest", "total", "amount"],
  pix_summary: ["sent", "received", "net", "externalSent", "amount"],
  spending_audit: ["amount"],
}).map(([tool, fields]) => [tool, new Set(fields)]));

/** Every amount a successful tool result held in one of its tool's money fields, as cents and as whole units. Read
 * field by field from the JSON text, so a result cut short still counts up to the cut. */
function toolAmounts(results: Array<{ ok: boolean; output: string; tool: string | null }>): Set<string> {
  const amounts = new Set<string>();
  for (const result of results.filter((entry) => entry.ok)) {
    const money = MONEY_FIELDS[result.tool ?? ""];
    if (!money) continue;
    for (const [, field, number] of result.output.matchAll(/"([A-Za-z_]+)":\s*(-?\d+(?:\.\d+)?)/g)) {
      const value = Math.abs(Number(number));
      if (!money.has(field) || value < 1 || value >= 1e9) continue;
      amounts.add(value.toFixed(2));
      if (Number.isInteger(value)) amounts.add(String(value));
    }
  }
  return amounts;
}

/** Amounts written in the answer, in either 1,234.56 or 1.234,56 style. */
function answerFigures(text: string): Array<{ written: string; value: string }> {
  return [...text.matchAll(/\d{1,3}(?:[.,  ]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?/g)].map((match) => {
    const written = match[0], decimal = written.match(/[.,](\d{1,2})$/);
    const whole = (decimal ? written.slice(0, -decimal[0].length) : written).replace(/[.,  ]/g, "");
    return { written, value: decimal ? `${whole}.${decimal[1].padEnd(2, "0")}` : whole };
  });
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

async function ask(variant: ReplayMode, placement: ToolPlacement, options: { tools: ToolBridge; provider: ReturnType<typeof createResponsesClient>; model: string; instructions: string; question: string }) {
  const reports: RoundReport[] = [], events: TurnEvent[] = [];
  const turn = runTurn({ ...options, history: [], signal: AbortSignal.timeout(10 * 60_000), replay: variant, placement, onRound: (report) => reports.push(report) });
  for await (const event of turn) { events.push(event); say(`  event ${JSON.stringify(event)}`); }
  return { reports, events, last: events.at(-1) };
}

/** Signs in through the browser (the account lives in memory only) and picks the model. */
async function signIn(session: ChatGptSession, options: { dryRun: boolean; model?: string }): Promise<string> {
  await session.connect();
  let account = await session.account();
  for (const started = Date.now(); account.busy && Date.now() - started < 6 * 60_000; account = await session.account()) await new Promise((resolve) => setTimeout(resolve, 250));
  if (!account.connected) throw new CheckFailed(`sign-in did not complete: ${account.message ?? "no reason given"}`);
  say(`Signed in as ${options.dryRun ? account.label : "the selected ChatGPT account"}. ${account.message ?? ""}`);
  if (!account.models.length) throw new CheckFailed("the account lists no models with visibility \"list\"");
  say(`Models: ${account.models.map((model) => `${model.label} (${model.id})`).join(", ")}`);
  if (options.model) {
    account = await session.selectModel(options.model);
    if (account.model !== options.model) throw new CheckFailed(`model ${options.model} is not offered to this account`);
  }
  const model = await session.model();
  say(`Using ${model}.`);
  return model;
}

function openSession(options: { dryRun: boolean; scenario: string }) {
  const fetchImpl = options.dryRun ? dryRunFetch(options.scenario) : fetch;
  const session = createChatGptSession({ secrets: memorySecretStore(), secretName: CHATGPT_SECRET, fetchImpl, verifyIdToken: options.dryRun ? dryRunVerifier : undefined,
    openExternal: async (url) => {
      say("Sign in with ChatGPT at this address (it is also being opened in your browser):");
      say(`  ${url}`);
      if (options.dryRun) return dryRunBrowser(url);
      openInBrowser(url);
    } });
  return { session, fetchImpl };
}

/** The sealed web lookup, once, for WEB_SAMPLE: shapes and counts only. */
async function checkWebSearch(options: { dryRun: boolean; scenario: string; model?: string }): Promise<void> {
  const { session, fetchImpl } = openSession(options);
  try {
    const model = await signIn(session, options);
    const reports: WebLookupReport[] = [];
    const search = createWebSearch({ provider: createResponsesClient({ session, fetchImpl }), model, connectionId: await session.connectionId(), onReport: (report) => reports.push(report) });
    say(`Sending the sealed web lookup for a fixed public brand name: instructions, one user item and tools [web_search, external_web_access ${WEB_SEARCH_TOOL.external_web_access}, search_context_size ${WEB_SEARCH_TOOL.search_context_size}]`);
    const outcome = await search(WEB_SAMPLE, AbortSignal.timeout(2 * 60_000));
    const report = reports[0];
    if (!report) throw new CheckFailed("the lookup reported nothing");
    const failure = report.failure ? `${report.failure.kind}: status ${report.failure.status ?? "-"}, code ${report.failure.code ?? "-"}, param ${report.failure.param ?? "-"}` : "";
    say();
    say("Web search verdict");
    say(`  accepted by the plan: ${report.accepted ? "yes" : `no (${failure || "no detail"})`}`);
    say(`  output item types: [${report.outputTypes.join(", ")}]`);
    say(`  search action types: [${report.actionTypes.join(", ")}]`);
    say(`  searches: ${report.searches}`);
    say(`  url_citation annotations: ${report.citations ? `yes (${report.citations})` : "no"}`);
    say(`  https sources kept: ${report.sources}`);
    say(`  stopped by Saldo's limits: ${report.stopped ?? "no"}`);
    // The app's own fixed sentence, never text from the server.
    if (!outcome.ok) say(`  the app would say: ${outcome.error}${outcome.unsupported ? " It stops offering the web lookup until Saldo restarts." : ""}`);
    if (!outcome.ok) {
      if (!report.accepted) throw new CheckFailed(outcome.error === NOT_AVAILABLE ? `the plan refused web search (${failure})` : `the sealed request failed (${failure || outcome.error})`);
      throw new CheckFailed(`the lookup was accepted but not usable: ${outcome.error}`);
    }
    if (!report.searches) say("  note: the model answered without searching");
    say("RESULT: PASS");
  } finally {
    say(`Signed out: ${(await session.disconnect().catch(() => null))?.message ?? "sign-out failed"}`);
  }
}

async function check(options: { dryRun: boolean; scenario: string; model?: string; question: string }): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-live-check-")), home = path.join(directory, "home");
  let session: ChatGptSession | null = null;
  try {
    say(`Seeding the invented demo ledger in ${home}`);
    seed(home);
    const databasePath = path.join(home, "finance.db");
    const context = () => ({ databasePath, redact: false, readOnly: null, db: () => openForReadTool(databasePath, [engineMigrations]) });
    const opened = openSession(options), fetchImpl = opened.fetchImpl;
    session = opened.session;
    const model = await signIn(session, options);

    const outputs: Array<{ ok: boolean; output: string; tool: string | null }> = [];
    const tools = createToolBridge([...coreCapabilities, ...engineCapabilities], context);
    const bridge: ToolBridge = { ...tools, run: async (call, signal) => { const result = await tools.run(call, signal); outputs.push({ ...result, tool: tools.resolve(call) }); return result; } };
    const instructions = buildInstructions({ now: new Date(), currency: await ledgerCurrency(context) });
    const provider = createResponsesClient({ session, fetchImpl });
    say(`Question: ${options.question}`);

    let accepted: { variant: ReplayMode; placement: ToolPlacement; reports: RoundReport[]; events: TurnEvent[] } | null = null;
    const refusals: string[] = [];
    placements: for (const placement of [TOOL_PLACEMENT, TOOL_PLACEMENT === "namespace" ? "additional_tools" : "namespace"] as ToolPlacement[]) {
      for (const variant of REPLAY_MODES) {
        say(`Asking with tools offered as ${PLACEMENTS[placement]} and request variant "${variant}": ${VARIANTS[variant]}`);
        outputs.length = 0;
        const run = await ask(variant, placement, { tools: bridge, provider, model, instructions, question: options.question });
        if (run.last?.type === "done") { accepted = { variant, placement, ...run }; break placements; }
        const failed = run.reports.find((report) => report.failure), round = failed?.round ?? 0, failure = failed?.failure;
        const detail = failure ? `status ${failure.status ?? "-"}, code ${failure.code ?? "-"}, param ${failure.param ?? "-"}` : "no detail";
        if (run.last?.type !== "error" || run.last.code !== "rejected") throw new CheckFailed(`the turn ended with ${run.last?.type === "error" ? `${run.last.code}: ${run.last.message}` : "no terminal event"} (request ${round + 1}, ${detail})`);
        refusals.push(`${placement}/${variant}: request ${round + 1} refused (${detail})`);
        say(`  request ${round + 1} refused: ${detail}`);
        // A refused first request is about the tools themselves; a refused follow-up is about how the calls were echoed.
        if (round === 0) continue placements;
      }
    }
    if (!accepted) throw new CheckFailed(`the server refused every way of offering tools and echoing calls: ${refusals.join("; ")}`);

    const answer = accepted.events.map((event) => event.type === "text" ? event.delta : "").join("");
    const toolRounds = accepted.reports.filter((report) => report.calls.length).length;
    const calls = accepted.reports.flatMap((report) => report.calls);
    const reasoning = accepted.reports.reduce((sum, report) => sum + report.reasoningItems, 0), encrypted = accepted.reports.reduce((sum, report) => sum + report.encryptedReasoning, 0);
    const known = toolAmounts(outputs), quoted = answerFigures(answer).filter((figure) => known.has(figure.value));
    const shipped = accepted.placement === TOOL_PLACEMENT && accepted.variant === REPLAY_MODE;
    say();
    say("Verdict");
    say(`  request variant accepted: ${accepted.variant} (${VARIANTS[accepted.variant]})`);
    say(`  tools accepted as: ${PLACEMENTS[accepted.placement]}`);
    say(`  shipped default (TOOL_PLACEMENT ${TOOL_PLACEMENT}, REPLAY_MODE ${REPLAY_MODE}): ${shipped ? "accepted" : "refused"}`);
    if (refusals.length) say(`  refused first: ${refusals.join("; ")}`);
    say(`  tool rounds: ${toolRounds} (${calls.map((call) => call.name).join(", ") || "none"})`);
    say(`  function calls named: ${[...new Set(calls.map((call) => `name "${call.name}", namespace ${call.namespace ? `"${call.namespace}"` : "absent"}`))].join("; ") || "-"}`);
    say(`  reasoning items in the output: ${reasoning}, with encrypted_content: ${encrypted}`);
    say(`  output item types per request: ${accepted.reports.map((report) => `[${report.outputTypes.join(", ")}]`).join(" ")}`);
    say(`  answer quotes an amount from a tool: ${quoted.length ? `yes (${quoted.map((figure) => figure.written).join(", ")})` : "no"}`);
    if (!toolRounds) throw new CheckFailed("the model answered without calling a tool, so tool calling is not proven");
    if (!quoted.length) throw new CheckFailed("the answer quotes no amount that a successful tool result contained");
    if (!shipped) {
      throw new CheckFailed(`only a fallback worked, which the app does not use: set TOOL_PLACEMENT to "${accepted.placement}" and REPLAY_MODE to "${accepted.variant}" in packages/assistant/src/chatgpt/protocol.ts, then run this check again`);
    }
    say("RESULT: PASS");
  } finally {
    // The account lived in memory only; ending the renewable session leaves nothing usable behind.
    if (session) say(`Signed out: ${(await session.disconnect().catch(() => null))?.message ?? "sign-out failed"}`);
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean" }, scenario: { type: "string" }, model: { type: "string" }, question: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help) { say(`Usage: live-check.ts [--model <slug>] [--question <text>] [--scenario web-search] [--dry-run [--scenario ${SCENARIOS.join("|")}]]`); return; }
  const scenario = values.scenario ?? "accept";
  if (!SCENARIOS.includes(scenario)) throw new CheckFailed(`unknown scenario ${scenario}; use one of ${SCENARIOS.join(", ")}`);
  if (scenario.startsWith("web-search")) {
    if (scenario !== "web-search" && !values["dry-run"]) throw new CheckFailed(`scenario ${scenario} is for --dry-run only`);
    return checkWebSearch({ dryRun: !!values["dry-run"], scenario, model: values.model });
  }
  await check({ dryRun: !!values["dry-run"], scenario, model: values.model, question: values.question ?? DEFAULT_QUESTION });
}

try {
  await main();
  process.exit(0);
} catch (error) {
  say(`RESULT: FAIL: ${error instanceof CheckFailed ? error.message : error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
  process.exit(1);
}
