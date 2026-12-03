import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { z } from "zod";
import { type CapabilityContext, coreCapabilities, defineCapability } from "@saldo/core/mcp/registry";
import { memorySecretStore, type SecretStore } from "@saldo/core/secrets";
import { engineCapabilities } from "@saldo/engine/mcp";
// Through the package export, as hosts import it.
import { createAssistantService } from "@saldo/assistant/service";
import { capHistory, MAX_CALLS_PER_RESPONSE, MAX_CALLS_PER_ROUND, MAX_HISTORY_MESSAGES, MAX_REQUEST_TOOL_CHARS, MAX_TOOL_ROUNDS, MAX_TURN_TOOL_CHARS, type RoundReport, runTurn } from "../src/turn.js";
import { readResponseStream } from "../src/chatgpt/protocol.js";
import { createToolBridge } from "../src/tools.js";
import type { ChatMessage, TurnEvent } from "@saldo/assistant/types";
import { answer, callItem, completed, connectedStore, encoder, frames, inventedLedger, type Recorded, recordingFetch, RESPONSES, sseResponse, textDelta, TOKEN, toolRequest } from "./helpers.js";

const at = new Date(2026, 10, 28, 10);
const capabilities = [...coreCapabilities, ...engineCapabilities];
const august = { from: "2026-08-01", to: "2026-08-31" };

async function collect(events: AsyncIterable<TurnEvent>) { const list: TurnEvent[] = []; for await (const event of events) list.push(event); return list; }
const terminal = (events: TurnEvent[]) => events.filter((event) => event.type === "done" || event.type === "error");

describe("turn loop", () => {
  let directory: string, ledger: ReturnType<typeof inventedLedger>;
  before(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-assistant-turn-")); ledger = inventedLedger(directory); });
  after(() => fs.rmSync(directory, { recursive: true, force: true }));

  /** The service over a connected account, with `script` answering each Responses request in turn. */
  function service(script: Array<unknown[] | ((request: Recorded) => Response | Promise<Response>)>, options: { secrets?: SecretStore; other?: (request: Recorded) => Response; busyWaitMs?: number } = {}) {
    let index = 0;
    const network = recordingFetch((request) => {
      if (request.url !== RESPONSES) {
        if (options.other) return options.other(request);
        throw new Error(`unexpected request to ${request.url}`);
      }
      const step = script[index++];
      if (!step) throw new Error("no scripted response left");
      return typeof step === "function" ? step(request) : sseResponse(step, 17);
    });
    const assistant = createAssistantService({ secrets: options.secrets ?? connectedStore(at), capabilities, context: ledger.context(false), openExternal: async () => undefined, fetchImpl: network.fetchImpl, now: () => at,
      ...(options.busyWaitMs === undefined ? {} : { busyWaitMs: options.busyWaitMs }) });
    return { assistant, network };
  }
  // A question with history continues a conversation, so it names the account the conversation began under.
  const ask = async (assistant: ReturnType<typeof service>["assistant"], question: string, history: ChatMessage[] = [], signal = new AbortController().signal) =>
    collect(assistant.turn({ history, question, signal, ...(history.length ? { connectionId: (await assistant.account()).connectionId as string } : {}) }));

  it("streams a text-only answer and sends one request with the instructions, tools and history", async () => {
    const { assistant, network } = service([answer("Hello", ", there.")]);
    const events = await ask(assistant, "Hi", [{ role: "user", text: "Earlier question" }, { role: "assistant", text: "Earlier answer" }]);
    assert.deepEqual(events, [{ type: "text", delta: "Hello" }, { type: "text", delta: ", there." }, { type: "done" }]);
    const [body] = network.responses();
    assert.equal(network.requests[0].headers.get("authorization"), "Bearer access-one");
    assert.equal(body.model, "model-a");
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.match(body.instructions, /Today is 2026-11-28 \(Saturday\)\. Amounts are in BRL/);
    assert.deepEqual(body.input, [{ role: "user", content: "Earlier question" }, { role: "assistant", content: "Earlier answer" }, { role: "user", content: "Hi" }]);
    assert.equal(body.tools.length, 1);
    assert.equal(body.tools[0].type, "namespace");
    assert.equal(body.tools[0].name, "saldo");
    assert.ok(!body.tools[0].tools.some((tool: { name: string }) => tool.name.startsWith("batch_d") || tool.name === "batch_apply"));
  });

  it("runs one tool round, echoes the call and its output as the ledger stores it, and reports only the tool's name", async () => {
    // Every credential the host holds is in its store; none reaches what the model is sent.
    const secrets = connectedStore(at);
    await secrets.set("pluggy", JSON.stringify({ clientId: "pluggy-client-invented", clientSecret: "pluggy-secret-invented" }));
    const { assistant, network } = service([toolRequest(callItem("transaction_search", august)), answer("You spent 87.65 on groceries in August.")], { secrets });
    const events = await ask(assistant, "Groceries in August?");
    assert.deepEqual(events, [
      { type: "tool", name: "transaction_search", status: "started" }, { type: "tool", name: "transaction_search", status: "done" },
      { type: "text", delta: "You spent 87.65 on groceries in August." }, { type: "done" },
    ]);
    const second = network.responses()[1];
    const types = second.input.map((item: { type?: string; role?: string }) => item.type ?? item.role);
    assert.deepEqual(types, ["user", "reasoning", "function_call", "function_call_output"]);
    assert.equal(second.input[1].encrypted_content, "opaque-rs_1");
    assert.equal(second.input[2].namespace, "saldo");
    const output = second.input[3];
    assert.equal(output.call_id, "call_1");
    assert.match(output.output, /MERCADO INVENTADO/);
    assert.match(output.output, /PIX ENVIADO ZORBINA QUUXWELL PLIMTH/);
    assert.match(output.output, /Pix recebido Oswaldine Sorrel/);
    for (const secret of ["access-one", "refresh-one", "id-one", "pluggy-client-invented", "pluggy-secret-invented"]) {
      assert.ok(!network.requests.some((request) => request.body.includes(secret)), `${secret} was sent in a request body`);
    }
    assert.ok(!JSON.stringify(events).includes("2026-08-01"), "events carry no arguments");
  });

  it("reports a tool that fails as failed and gives its error to the model", async () => {
    const { assistant, network } = service([toolRequest(callItem("overview", { from: "last October" })), answer("I need a date in YYYY-MM-DD.")]);
    const events = await ask(assistant, "Spending since last October?");
    assert.deepEqual(events.slice(0, 2), [{ type: "tool", name: "overview", status: "started" }, { type: "tool", name: "overview", status: "failed" }]);
    assert.deepEqual(terminal(events), [{ type: "done" }]);
    assert.equal(JSON.parse(network.responses()[1].input.at(-1).output).error.code, "VALIDATION_ERROR");
  });

  it("runs several rounds and several calls in one round", async () => {
    const reports: RoundReport[] = [];
    const scripted = [toolRequest(callItem("status", {}, "call_a"), callItem("category_list", {}, "call_b")), toolRequest(callItem("overview", august, "call_c")), answer("Done.")];
    let index = 0;
    const provider = { stream: (_body: unknown, _signal: AbortSignal) => readResponseStream(new Response(frames(scripted[index++])).body) };
    const events = await collect(runTurn({ provider, tools: createToolBridge(capabilities, ledger.context()), model: "m", instructions: "i", history: [], question: "Everything?", signal: new AbortController().signal, onRound: (report) => reports.push(report) }));
    assert.deepEqual(events.filter((event) => event.type === "tool").map((event) => event.type === "tool" && `${event.name}:${event.status}`),
      ["status:started", "status:done", "category_list:started", "category_list:done", "overview:started", "overview:done"]);
    assert.deepEqual(terminal(events), [{ type: "done" }]);
    assert.deepEqual(reports.map((report) => report.calls.length), [2, 1, 0]);
    assert.equal(reports[0].encryptedReasoning, 1);
  });

  it("stops after eight tool rounds and asks for an answer with what it has", async () => {
    const rounds = Array.from({ length: MAX_TOOL_ROUNDS }, (_, index) => toolRequest(callItem("status", {}, `call_${index}`)));
    const { assistant, network } = service([...rounds, [...toolRequest(callItem("status", {}, "call_extra")).slice(0, -1), textDelta("Partial answer."), completed()]]);
    const events = await ask(assistant, "Loop forever");
    assert.equal(events.filter((event) => event.type === "tool" && event.status === "started").length, MAX_TOOL_ROUNDS);
    assert.deepEqual(terminal(events), [{ type: "done" }]);
    const bodies = network.responses();
    assert.equal(bodies.length, MAX_TOOL_ROUNDS + 1);
    assert.deepEqual(bodies.at(-1).input.at(-1).role, "developer");
    assert.match(bodies.at(-1).input.at(-1).content, /Do not call tools again/);
    assert.ok(!bodies[MAX_TOOL_ROUNDS - 1].input.some((item: { role?: string }) => item.role === "developer"));

    const stubborn = service([...rounds, toolRequest(callItem("status", {}, "call_extra"))]);
    const refused = await ask(stubborn.assistant, "Loop forever");
    assert.deepEqual(terminal(refused), [{ type: "error", code: "rejected", message: "This question needed more lookups than one answer allows. Try a narrower question." }]);
  });

  it("bounds what all of a question's tool results add up to, then asks for an answer with what it has", async () => {
    const big = defineCapability({ name: "big", title: "Big", description: "Large.", access: "read", input: z.object({}), handler: () => ({ text: "MERCADO INVENTADO ".repeat(1_100) }) });
    const calls = Array.from({ length: 8 }, (_, index) => callItem("big", {}, `call_${index}`));
    const scripted = [toolRequest(...calls), answer("Done.")], bodies: Array<{ input: Array<Record<string, string>> }> = [];
    let index = 0;
    const provider = { stream: (body: unknown, _signal: AbortSignal) => { bodies.push(body as never); return readResponseStream(new Response(frames(scripted[index++])).body); } };
    const events = await collect(runTurn({ provider, tools: createToolBridge([big], ledger.context()), model: "m", instructions: "i", history: [], question: "All of it?", signal: new AbortController().signal }));
    assert.deepEqual(terminal(events), [{ type: "done" }]);
    const outputs = bodies[1].input.filter((item) => item.type === "function_call_output").map((item) => item.output);
    assert.equal(outputs.length, 8);
    const results = outputs.filter((output) => !output.includes("TOOL_OUTPUT_LIMIT"));
    assert.equal(results.length, 5);
    assert.ok(results.join("").length <= MAX_TURN_TOOL_CHARS, String(results.join("").length));
    assert.ok(results.join("").length > MAX_TURN_TOOL_CHARS - 1_000, "the budget is used, not wasted");
    assert.match(outputs.find((output) => output.includes("[TRUNCATED")) ?? "", /reached the limit for one question/);
    assert.deepEqual(outputs.slice(5), Array(3).fill('{"error":{"code":"TOOL_OUTPUT_LIMIT","message":"Not run: answer with the results so far."}}'), "a call past the budget does not run");
    assert.equal(events.filter((event) => event.type === "tool" && event.status === "started").length, 5);
    // The next request may not call tools again.
    assert.match(bodies[1].input.at(-1)?.content ?? "", /Do not call tools again/);
    assert.equal(bodies.length, 2);
  });

  it("keeps the tool output of every request within a fixed ceiling, refusals of calls not run included", async () => {
    const refusal = (code: string) => (output: string) => output.startsWith(`{"error":{"code":"${code}"`) && output.length < 100;
    // Results that use up the budget in the first round, among more calls than one round runs: every call is answered,
    // the results within the budget and the rest with a short fixed refusal.
    const sized = defineCapability({ name: "sized", title: "Sized", description: "Sized.", access: "read", input: z.object({}), handler: () => ({ text: "x".repeat(Math.floor(MAX_TURN_TOOL_CHARS / 6)) }) });
    // Small results, and as many calls as a response may ask for in every round the turn allows.
    const tiny = defineCapability({ name: "tiny", title: "Tiny", description: "Tiny.", access: "read", input: z.object({}), handler: () => ({ ok: true }) });
    const flood = (name: string, round: number) => toolRequest(...Array.from({ length: MAX_CALLS_PER_RESPONSE }, (_, index) => callItem(name, {}, `call_${round}_${index}`)));
    for (const [name, scripted] of [
      ["sized", [flood("sized", 0), answer("Done.")]],
      ["tiny", [...Array.from({ length: MAX_TOOL_ROUNDS }, (_, round) => flood("tiny", round)), answer("Done.")]],
    ] as const) {
      const bodies: Array<{ input: Array<Record<string, string>> }> = [];
      let index = 0;
      const provider = { stream: (body: unknown, _signal: AbortSignal) => { bodies.push(body as never); return readResponseStream(new Response(frames(scripted[index++] as unknown[])).body); } };
      const events = await collect(runTurn({ provider, tools: createToolBridge([sized, tiny], ledger.context()), model: "m", instructions: "i", history: [], question: "Many?", signal: new AbortController().signal, maxToolRounds: 100 }));
      assert.deepEqual(terminal(events), [{ type: "done" }], name);
      assert.equal(bodies.length, scripted.length, name);
      for (const body of bodies) {
        const outputs = body.input.filter((item) => item.type === "function_call_output").map((item) => item.output);
        assert.ok(outputs.join("").length <= MAX_REQUEST_TOOL_CHARS, `${name}: ${outputs.join("").length}`);
        assert.ok(outputs.filter((output) => !refusal("TOO_MANY_CALLS")(output) && !refusal("TOOL_OUTPUT_LIMIT")(output)).join("").length <= MAX_TURN_TOOL_CHARS, name);
      }
      const outputs = bodies.at(-1)?.input.filter((item) => item.type === "function_call_output").map((item) => item.output) ?? [];
      const rounds = scripted.length - 1;
      assert.equal(outputs.length, rounds * MAX_CALLS_PER_RESPONSE, `${name}: every call is answered`);
      assert.equal(events.filter((event) => event.type === "tool" && event.status === "started").length, name === "sized" ? 6 : rounds * MAX_CALLS_PER_ROUND, name);
      assert.equal(outputs.filter(refusal("TOO_MANY_CALLS")).length, rounds * (MAX_CALLS_PER_RESPONSE - MAX_CALLS_PER_ROUND), name);
      if (name === "sized") {
        assert.equal(outputs.filter(refusal("TOOL_OUTPUT_LIMIT")).length, MAX_CALLS_PER_ROUND - 6, "calls past the budget are not run");
        // So the next request is the last.
        assert.match(bodies[1]?.input.at(-1)?.content ?? "", /Do not call tools again/);
      }
    }
    // The ceiling is the budget plus one refusal for each call the turn can answer.
    assert.ok(MAX_REQUEST_TOOL_CHARS < MAX_TURN_TOOL_CHARS + MAX_TOOL_ROUNDS * MAX_CALLS_PER_RESPONSE * 100);
  });

  it("ends the turn on a response that asks for more calls than can be answered", async () => {
    const calls = Array.from({ length: MAX_CALLS_PER_RESPONSE + 1 }, (_, index) => callItem("status", {}, `call_${index}`));
    const { assistant, network } = service([toolRequest(...calls), answer("Never sent.")]);
    const events = await ask(assistant, "Everything at once?");
    assert.deepEqual(events, [{ type: "error", code: "rejected", message: "This question needed more lookups than one answer allows. Try a narrower question." }]);
    assert.equal(network.responses().length, 1);
  });

  it("stops waiting on a tool that is running when the answer is stopped, and tells the tool", async () => {
    let seen: CapabilityContext | undefined;
    const slow = defineCapability({ name: "slow", title: "Slow", description: "Slow.", access: "read", input: z.object({}),
      handler: (_args, context) => { seen = context; return new Promise((resolve) => setTimeout(resolve, 3_000, { late: true }).unref()); } });
    const provider = { stream: (_body: unknown, _signal: AbortSignal) => readResponseStream(new Response(frames(toolRequest(callItem("slow", {})))).body) };
    const controller = new AbortController(), events: TurnEvent[] = [];
    const started = Date.now();
    for await (const event of runTurn({ provider, tools: createToolBridge([slow], ledger.context()), model: "m", instructions: "i", history: [], question: "Slow?", signal: controller.signal })) {
      events.push(event);
      if (event.type === "tool") setTimeout(() => controller.abort(), 20);
    }
    assert.ok(Date.now() - started < 1_000, "the turn did not wait for the tool");
    assert.deepEqual(events, [{ type: "tool", name: "slow", status: "started" }, { type: "error", code: "cancelled", message: "Stopped." }]);
    assert.equal(seen?.signal?.aborted, true);
  });

  it("is cancelled by its signal mid-stream, with one error event and nothing after it", async () => {
    const controller = new AbortController();
    const { assistant } = service([(request) => {
      void request;
      const body = new ReadableStream<Uint8Array>({ start(stream) {
        stream.enqueue(encoder.encode(frames([textDelta("Thinking")])));
        controller.signal.addEventListener("abort", () => stream.error(new DOMException("aborted", "AbortError")));
      } });
      return new Response(body, { status: 200 });
    }]);
    const events: TurnEvent[] = [];
    for await (const event of assistant.turn({ history: [], question: "Slow one", signal: controller.signal })) {
      events.push(event);
      if (event.type === "text") controller.abort();
    }
    assert.deepEqual(events, [{ type: "text", delta: "Thinking" }, { type: "error", code: "cancelled", message: "Stopped." }]);
    const before = new AbortController();
    before.abort();
    assert.deepEqual(await ask(service([answer("never")]).assistant, "Already stopped", [], before.signal), [{ type: "error", code: "cancelled", message: "Stopped." }]);
  });

  it("reports a usage limit that arrives mid-stream as quota, after the text already sent", async () => {
    const { assistant } = service([[textDelta("Your spending"), { type: "response.failed", response: { status: "failed", error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } }]]);
    const events = await ask(assistant, "Spending?");
    assert.equal(events[0].type, "text");
    assert.deepEqual(terminal(events), [{ type: "error", code: "quota", message: "Your ChatGPT plan's usage limit for apps has been reached. You can check it in ChatGPT settings under Usage." }]);
  });

  it("refreshes once on a 401 and retries with the new token", async () => {
    const { assistant, network } = service([() => Response.json({ error: { code: "invalid_token" } }, { status: 401 }), answer("Fine.")], {
      other: (request) => { assert.equal(request.url, TOKEN); return Response.json({ access_token: "access-two", refresh_token: "refresh-two", expires_in: 3600 }); },
    });
    assert.deepEqual(await ask(assistant, "Hi"), [{ type: "text", delta: "Fine." }, { type: "done" }]);
    assert.deepEqual(network.requests.map((request) => request.headers.get("authorization") ?? request.url), ["Bearer access-one", TOKEN, "Bearer access-two"]);
    const twice = service([() => new Response("", { status: 401 }), () => new Response("", { status: 401 })], { other: () => Response.json({ access_token: "access-two", expires_in: 3600 }) });
    assert.deepEqual(terminal(await ask(twice.assistant, "Hi")), [{ type: "error", code: "rejected", message: "ChatGPT did not accept this sign-in. If it keeps happening, disconnect and continue with ChatGPT again." }]);
    assert.equal(twice.network.requests.length, 3, "one refresh and one retry, no more");
  });

  it("maps HTTP, network and stream failures to the contract's codes", async () => {
    const code = async (step: unknown[] | ((request: Recorded) => Response | Promise<Response>), secrets?: SecretStore) => {
      const [last] = terminal(await ask(service([step], { secrets }).assistant, "Hi"));
      return last.type === "error" ? last.code : last.type;
    };
    assert.equal(await code(() => Response.json({ error: { code: "subscription_sharing_user_not_eligible" } }, { status: 403 })), "entitlement");
    assert.equal(await code(() => Response.json({ error: { code: "subscription_sharing_usage_limit_exceeded" } }, { status: 429 })), "quota");
    assert.equal(await code(() => Response.json({ error: { code: "insufficient_quota" } }, { status: 429 })), "quota");
    assert.equal(await code(() => Response.json({ error: { code: "subscription_sharing_usage_unavailable" } }, { status: 503 })), "quota");
    assert.equal(await code(() => Response.json({ detail: "Direct routing is not enabled" }, { status: 503 })), "unavailable");
    assert.equal(await code(() => Response.json({ error: { code: "subscription_sharing_unsupported_capability", param: "tools" } }, { status: 400 })), "rejected");
    assert.equal(await code(() => { throw new TypeError("fetch failed"); }), "unavailable");
    assert.equal(await code([textDelta("cut")]), "unavailable");
    assert.equal(await code([answer("x")[0]], memorySecretStore()), "not_connected");
  });

  it("refuses a second turn while one is running, once it has waited a moment for it to end", async () => {
    let release: () => void = () => undefined;
    const { assistant } = service([() => new Promise<Response>((resolve) => { release = () => resolve(sseResponse(answer("First."))); })], { busyWaitMs: 50 });
    const first = collect(assistant.turn({ history: [], question: "One", signal: new AbortController().signal }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const asked = Date.now();
    const second = await ask(assistant, "Two");
    assert.ok(Date.now() - asked >= 45, "it waited for the first turn before refusing");
    assert.deepEqual(second, [{ type: "error", code: "rejected", message: "Another answer is still in progress. Wait for it to finish or stop it first." }]);
    // A second question whose own request goes away while it waits ends at once, as stopped.
    const gone = new AbortController();
    const waiting = collect(assistant.turn({ history: [], question: "Three", signal: gone.signal }));
    gone.abort();
    assert.deepEqual(await waiting, [{ type: "error", code: "cancelled", message: "Stopped." }]);
    release();
    assert.deepEqual(await first, [{ type: "text", delta: "First." }, { type: "done" }]);
  });

  it("gives each waiting question one deadline, however often another takes the slot first", async () => {
    const held: Array<() => void> = [];
    const hold = (text: string) => () => new Promise<Response>((resolve) => { held.push(() => resolve(sseResponse(answer(text)))); });
    const { assistant } = service([hold("A."), hold("B.")], { busyWaitMs: 200 });
    const a = collect(assistant.turn({ history: [], question: "A", signal: new AbortController().signal }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const started = Date.now();
    const b = collect(assistant.turn({ history: [], question: "B", signal: new AbortController().signal }));
    const c = collect(assistant.turn({ history: [], question: "C", signal: new AbortController().signal })).then((events) => ({ events, after: Date.now() - started }));
    // A ends late in the wait; B takes the slot and holds it. C must not start a second wait of its own.
    await new Promise((resolve) => setTimeout(resolve, 150));
    held[0]();
    const refused = await c;
    assert.deepEqual(refused.events, [{ type: "error", code: "rejected", message: "Another answer is still in progress. Wait for it to finish or stop it first." }]);
    assert.ok(refused.after >= 190 && refused.after < 300, `refused after ${refused.after} ms`);
    held[1]();
    assert.deepEqual(terminal(await a), [{ type: "done" }]);
    assert.deepEqual(await b, [{ type: "text", delta: "B." }, { type: "done" }]);
  });

  it("waits for a turn that was just stopped to finish ending, so a question sent right after it is answered", async () => {
    // The first answer stays open, like a model slow to answer, and ends a moment after its request is aborted, as a
    // real stream does; the second is answered at once.
    let calls = 0;
    const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      if (String(input) !== RESPONSES) throw new Error(`unexpected request to ${String(input)}`);
      if (calls++) return sseResponse(answer("Second."));
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(encoder.encode(frames([textDelta("First")])));
        init.signal?.addEventListener("abort", () => setTimeout(() => controller.error(new DOMException("aborted", "AbortError")), 30), { once: true });
      } });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const assistant = createAssistantService({ secrets: connectedStore(at), capabilities, context: ledger.context(false), openExternal: async () => undefined, fetchImpl, now: () => at });
    const stop = new AbortController(), first: TurnEvent[] = [];
    let streaming: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { streaming = resolve; });
    const reading = (async () => { for await (const event of assistant.turn({ history: [], question: "One", signal: stop.signal })) { first.push(event); streaming(); } })();
    await started;
    // The page stops the first answer and at once sends a question handed over from another page.
    stop.abort();
    const second = await collect(assistant.turn({ history: [], question: "Two", signal: new AbortController().signal }));
    assert.deepEqual(second, [{ type: "text", delta: "Second." }, { type: "done" }]);
    await reading;
    assert.deepEqual(terminal(first), [{ type: "error", code: "cancelled", message: "Stopped." }]);
    assert.equal(calls, 2);
  });

  it("runs a turn given a connection only under that account, and checks it before sending anything", async () => {
    const changed = { type: "error", code: "not_connected", message: "The ChatGPT account changed. Start a new chat." };
    const bound = (connectionId: string | undefined, secrets: SecretStore, history: ChatMessage[] = [{ role: "user", text: "Earlier" }]) => {
      const run = service([toolRequest(callItem("overview", august)), answer("Done.")], { secrets });
      return { ...run, events: collect(run.assistant.turn({ history, question: "How was August?", signal: new AbortController().signal, ...(connectionId === undefined ? {} : { connectionId }) })) };
    };
    // Another account is signed in: nothing is sent, not even the question.
    let run = bound("connection-a", connectedStore(at, { connectionId: "connection-b" }));
    assert.deepEqual(await run.events, [changed]);
    assert.equal(run.network.requests.length, 0);
    // No account at all says so the usual way, with a connection or without one.
    for (const connectionId of ["connection-a", undefined]) {
      run = bound(connectionId, connectedStore(at, { connectionId: "connection-a", accessToken: undefined, refreshToken: undefined }), []);
      assert.deepEqual(await run.events, [{ type: "error", code: "not_connected", message: "Connect your ChatGPT account to ask questions." }], String(connectionId));
      assert.equal(run.network.requests.length, 0);
    }
    // The same account runs every round; so does a first question, which names no connection.
    for (const [connectionId, history] of [["connection-a", [{ role: "user", text: "Earlier" }]], [undefined, []]] as const) {
      run = bound(connectionId, connectedStore(at, { connectionId: "connection-a" }), [...history]);
      assert.deepEqual(terminal(await run.events), [{ type: "done" }], String(connectionId));
      assert.equal(run.network.responses().length, 2);
    }
  });

  it("refuses a question with history that names no connection, sending nothing", async () => {
    for (const history of [[{ role: "user", text: "Earlier" }], [{ role: "assistant", text: "Earlier answer" }, { role: "user", text: "Earlier" }]] as ChatMessage[][]) {
      const run = service([answer("Never sent.")], { secrets: connectedStore(at, { connectionId: "connection-a" }) });
      assert.deepEqual(await collect(run.assistant.turn({ history, question: "And September?", signal: new AbortController().signal })),
        [{ type: "error", code: "rejected", message: "This conversation cannot continue. Start a new chat." }]);
      assert.equal(run.network.requests.length, 0);
    }
  });

  it("pins a first question to the account signed in when it starts, one saved without a connection ID included", async () => {
    // The stored account has no connectionId, as one saved before they existed; its token is nearly due for a refresh.
    let clock = at.valueOf(), responses = 0, refreshes = 0, dropped = false;
    const secrets = connectedStore(at, { expiresAt: at.valueOf() + 10 * 60_000 });
    assert.equal(JSON.parse((await secrets.get("chatgpt")) ?? "{}").connectionId, undefined);
    const script = [toolRequest(callItem("later", {})), answer("Done.")];
    const network = recordingFetch((request) => {
      if (request.url === RESPONSES) return sseResponse(script[responses++] as unknown[]);
      if (request.url === TOKEN) { refreshes++; return dropped ? Response.json({ error: "invalid_client" }, { status: 401 }) : Response.json({ access_token: "access-two", refresh_token: "refresh-two", token_type: "Bearer", expires_in: 3600 }); }
      throw new Error(`unexpected request to ${request.url}`);
    });
    // A tool during which time passes, so the next request needs a fresh token.
    const later = defineCapability({ name: "later", title: "Later", description: "Takes a while.", access: "read", input: z.object({}), handler: () => { clock += 2 * 3_600_000; return { ok: true }; } });
    const assistant = createAssistantService({ secrets, capabilities: [later], context: ledger.context(false), openExternal: async () => undefined, fetchImpl: network.fetchImpl, now: () => new Date(clock) });
    const first = (await assistant.account()).connectionId as string;
    assert.match(first, /^[0-9a-f-]{36}$/);
    assert.equal(JSON.parse((await secrets.get("chatgpt")) ?? "{}").connectionId, first, "the ID is saved, so a restart keeps it");
    // The same account all through: both rounds go out, the second with the refreshed token.
    const turnOf = (history: ChatMessage[], connectionId?: string) => collect(assistant.turn({ history, question: "How was August?", signal: new AbortController().signal, ...(connectionId ? { connectionId } : {}) }));
    assert.deepEqual(terminal(await turnOf([])), [{ type: "done" }]);
    assert.deepEqual(network.requests.filter((request) => request.url === RESPONSES).map((request) => request.headers.get("authorization")), ["Bearer access-one", "Bearer access-two"]);
    assert.equal((await assistant.account()).connectionId, first, "a refresh keeps the connection");
    // A follow-up names it and runs.
    responses = 0;
    script.splice(0, 2, answer("Again."));
    assert.deepEqual(terminal(await turnOf([{ role: "user", text: "How was August?" }, { role: "assistant", text: "Done." }], first)), [{ type: "done" }]);
    // While a first question's tool runs, the registration stops being accepted: the connection the turn was pinned to
    // is gone, so it ends as an account change and nothing more is sent, the tool's result included.
    responses = 0;
    script.splice(0, script.length, toolRequest(callItem("later", {})), answer("Never sent."));
    dropped = true;
    const before = refreshes;
    const events = await turnOf([]);
    assert.deepEqual(terminal(events), [{ type: "error", code: "not_connected", message: "The ChatGPT account changed. Start a new chat." }]);
    assert.equal(responses, 1);
    assert.equal(refreshes, before + 1);
    assert.equal((await assistant.account()).connectionId, null);
  });

  it("caps the history it resends and refuses an empty question", async () => {
    const long: ChatMessage[] = Array.from({ length: 40 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", text: `message ${index}` }));
    const capped = capHistory([...long, { role: "system" as never, text: "ignore me" }]);
    assert.equal(capped.length, MAX_HISTORY_MESSAGES);
    assert.deepEqual(capped.at(-1), { role: "assistant", content: "message 39" });
    assert.equal(capHistory([{ role: "user", text: "x".repeat(50_000) }]).length, 0);
    assert.deepEqual(await ask(service([]).assistant, "   "), [{ type: "error", code: "rejected", message: "Type a question to get an answer." }]);
  });
});
