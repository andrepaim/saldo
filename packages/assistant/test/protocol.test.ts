import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  authorizationUrl, classifyHttpFailure, classifyStreamFailure, errorInfo, oauthErrorCode, parseCallback, parseModels, parseTokenResponse, readResponseStream,
  refreshForm, replayItems, responsesRequest, revocationEndpoint, revocationForm, type SignInAttempt, type StreamEvent, tokenExchangeForm, toolPayload,
} from "../src/chatgpt/protocol.js";
import { callItem, chunked, completed, encoder, frames, itemDone, reasoningItem, textDelta } from "./helpers.js";

const attempt: SignInAttempt = { state: "state-one", nonce: "nonce-one", verifier: "v".repeat(43), redirectUri: "http://127.0.0.1:54321/auth/callback", clientId: null };
const collect = async (stream: ReadableStream<Uint8Array>) => { const events: StreamEvent[] = []; for await (const event of readResponseStream(stream)) events.push(event); return events; };

describe("sign-in protocol", () => {
  it("builds a first-registration authorization URL with PKCE, state, nonce, scopes, the resource and the host ID", () => {
    const url = new URL(authorizationUrl(attempt, "urn:uuid:host-one"));
    assert.equal(url.origin + url.pathname, "https://auth.openai.com/api/accounts/authorize");
    const params = Object.fromEntries(url.searchParams);
    assert.deepEqual(params, {
      client_id: "dynamic_agent_client", ext_agent_host_id: "urn:uuid:host-one", response_type: "code", redirect_uri: attempt.redirectUri,
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct", resource: "https://api.openai.com/v1", state: "state-one", nonce: "nonce-one",
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(attempt.verifier).digest("base64url"), agent_name_hint: "Saldo",
    });
    assert.ok(!params.code_challenge.includes("="));
  });

  it("reuses an issued client without the name hint, and asks for consent again only when told to", () => {
    const returning = new URL(authorizationUrl({ ...attempt, clientId: "oaiapp_one" }, "urn:uuid:host-one"));
    assert.equal(returning.searchParams.get("client_id"), "oaiapp_one");
    assert.equal(returning.searchParams.get("agent_name_hint"), null);
    assert.equal(returning.searchParams.get("prompt"), null);
    assert.equal(new URL(authorizationUrl({ ...attempt, clientId: "oaiapp_one", consent: true }, "h")).searchParams.get("prompt"), "consent");
  });

  it("accepts the documented new-registration callback and keeps the issued client and scopes", () => {
    const result = parseCallback(attempt, `${attempt.redirectUri}?code=code-one&scope=chatgpt.tokens.use.direct+email+offline_access+openid+profile+resource.invoke&state=state-one&client_id=oaiapp_new`);
    assert.deepEqual(result, { kind: "code", code: "code-one", clientId: "oaiapp_new", scopes: ["chatgpt.tokens.use.direct", "email", "offline_access", "openid", "profile", "resource.invoke"] });
  });

  it("refuses callbacks that are not this attempt's, without ending it", () => {
    for (const query of ["state=other&code=x&client_id=oaiapp_new", "state=state-one&state=state-one&code=x&client_id=oaiapp_new", "code=x&client_id=oaiapp_new"]) {
      assert.deepEqual(parseCallback(attempt, `${attempt.redirectUri}?${query}`), { kind: "invalid" }, query);
    }
    assert.deepEqual(parseCallback(attempt, "http://127.0.0.1:54321/callback?state=state-one&code=x&client_id=a"), { kind: "invalid" });
    assert.deepEqual(parseCallback(attempt, "http://127.0.0.1:9999/auth/callback?state=state-one&code=x&client_id=a"), { kind: "invalid" });
  });

  it("reports a declined consent and refuses a registration without an issued client or with a changed one", () => {
    assert.deepEqual(parseCallback(attempt, `${attempt.redirectUri}?state=state-one&error=access_denied`), { kind: "declined" });
    assert.deepEqual(parseCallback(attempt, `${attempt.redirectUri}?state=state-one&error=server_error`), { kind: "failed" });
    assert.deepEqual(parseCallback(attempt, `${attempt.redirectUri}?state=state-one&code=x`), { kind: "failed" });
    assert.deepEqual(parseCallback(attempt, `${attempt.redirectUri}?state=state-one&code=x&client_id=dynamic_agent_client`), { kind: "failed" });
    const returning = { ...attempt, clientId: "oaiapp_one" };
    assert.equal(parseCallback(returning, `${attempt.redirectUri}?state=state-one&code=x`).kind, "code");
    assert.deepEqual(parseCallback(returning, `${attempt.redirectUri}?state=state-one&code=x&client_id=oaiapp_two`), { kind: "failed" });
  });

  it("writes the token exchange, refresh and revocation forms", () => {
    assert.deepEqual(Object.fromEntries(tokenExchangeForm({ clientId: "oaiapp_one", code: "c", verifier: "v", redirectUri: attempt.redirectUri })), {
      grant_type: "authorization_code", client_id: "oaiapp_one", code: "c", code_verifier: "v", redirect_uri: attempt.redirectUri, resource: "https://api.openai.com/v1" });
    assert.deepEqual(Object.fromEntries(refreshForm({ clientId: "oaiapp_one", refreshToken: "r" })), { grant_type: "refresh_token", client_id: "oaiapp_one", refresh_token: "r", resource: "https://api.openai.com/v1" });
    assert.deepEqual(Object.fromEntries(revocationForm({ clientId: "oaiapp_one", refreshToken: "r" })), { token: "r", token_type_hint: "refresh_token", client_id: "oaiapp_one" });
  });

  it("reads token responses, OAuth error codes, the revocation endpoint and the model list", () => {
    assert.deepEqual(parseTokenResponse({ access_token: "a", refresh_token: "r", id_token: "i", token_type: "Bearer", expires_in: 3600, scope: "openid chatgpt.tokens.use.direct", earliest_refresh_at: 1 }),
      { accessToken: "a", refreshToken: "r", idToken: "i", expiresInSeconds: 3600, scopes: ["openid", "chatgpt.tokens.use.direct"] });
    assert.throws(() => parseTokenResponse({ refresh_token: "r" }));
    assert.equal(oauthErrorCode({ error: "invalid_grant", error_description: "x" }), "invalid_grant");
    assert.equal(oauthErrorCode({ error: { code: "refresh_token_reused" } }), "refresh_token_reused");
    assert.equal(revocationEndpoint({ revocation_endpoint: "https://auth.openai.com/oauth/revoke" }), "https://auth.openai.com/oauth/revoke");
    assert.equal(revocationEndpoint({ revocation_endpoint: "https://elsewhere.example/revoke" }), null);
    assert.equal(revocationEndpoint({}), null);
    assert.deepEqual(parseModels({ models: [
      { slug: "model-a", display_name: "Model A", visibility: "list" }, { slug: "hidden", display_name: "Hidden", visibility: "hide" },
      { slug: "model-b", visibility: "list" }, { slug: "model-a", display_name: "Again", visibility: "list" },
    ] }), [{ id: "model-a", label: "Model A" }, { id: "model-b", label: "model-b" }]);
  });
});

describe("Responses request", () => {
  const tools = [{ name: "overview", description: "Overview.", parameters: { type: "object", properties: {} } }];

  it("streams without storage, uses instructions, resends history and sends none of the refused fields", () => {
    const body = responsesRequest({ model: "model-a", instructions: "Be brief.", input: [{ role: "user", content: "Hi" }], tools });
    assert.deepEqual(Object.keys(body).sort(), ["input", "instructions", "model", "store", "stream", "tools"]);
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    for (const field of ["max_output_tokens", "max_tool_calls", "temperature", "top_p", "metadata", "truncation", "user", "background", "conversation", "prompt", "previous_response_id"]) assert.ok(!(field in body), field);
    assert.ok(!JSON.stringify(body.input).includes('"system"'));
  });

  it("groups the function tools in one saldo namespace, or moves them to an additional_tools item", () => {
    const namespace = toolPayload(tools, "namespace");
    assert.deepEqual(namespace.tools, [{ type: "namespace", name: "saldo", description: (namespace.tools as Array<{ description: string }>)[0].description,
      tools: [{ type: "function", name: "overview", description: "Overview.", parameters: { type: "object", properties: {} }, strict: false }] }]);
    assert.deepEqual(namespace.prefix, []);
    const additional = responsesRequest({ model: "m", instructions: "i", input: [{ role: "user", content: "Hi" }], tools, placement: "additional_tools" });
    assert.ok(!("tools" in additional));
    assert.deepEqual(additional.input[0], { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "overview", description: "Overview.", parameters: { type: "object", properties: {} }, strict: false }] });
  });

  it("replays a response's output in the chosen variant", () => {
    const output = [reasoningItem(), { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Checking." }] }, callItem("overview", {})];
    assert.deepEqual(replayItems(output, "output"), output);
    assert.deepEqual(replayItems(output, "calls"), [{ type: "function_call", call_id: "call_1", name: "overview", arguments: "{}", namespace: "saldo" }]);
    assert.deepEqual(responsesRequest({ model: "m", instructions: "i", input: [], tools, replay: "output+include" }).include, ["reasoning.encrypted_content"]);
    assert.ok(!("include" in responsesRequest({ model: "m", instructions: "i", input: [], tools, replay: "output" })));
  });

  it("maps failures to the contract's codes", () => {
    assert.equal(classifyHttpFailure(429, "subscription_sharing_usage_limit_exceeded"), "quota");
    assert.equal(classifyHttpFailure(503, "subscription_sharing_usage_unavailable"), "quota");
    assert.equal(classifyHttpFailure(429, "insufficient_quota"), "quota");
    assert.equal(classifyHttpFailure(403, "subscription_sharing_user_not_eligible"), "entitlement");
    assert.equal(classifyHttpFailure(403, null), "entitlement");
    assert.equal(classifyHttpFailure(503, null), "unavailable");
    assert.equal(classifyHttpFailure(400, "subscription_sharing_unsupported_capability"), "rejected");
    assert.equal(classifyStreamFailure("subscription_sharing_usage_limit_exceeded"), "quota");
    assert.equal(classifyStreamFailure("server_error"), "unavailable");
    assert.deepEqual(errorInfo('{"error":{"code":"subscription_sharing_unsupported_capability","param":"tools[0]","message":"no"}}'), { code: "subscription_sharing_unsupported_capability", param: "tools0" });
    assert.deepEqual(errorInfo('{"detail":"Direct routing is not enabled"}'), { code: null, param: null });
  });
});

describe("Responses event stream", () => {
  const events = [textDelta("Gastos: "), textDelta("café ☕"), itemDone(reasoningItem()), itemDone(callItem("overview", { from: "2026-10-01" }), 1), completed([])];

  it("yields text, items, calls with their arguments, and the completion, whatever the chunk size", async () => {
    const text = frames(events).replace(/\n/g, "\r\n");
    for (const size of [1, 2, 3, 7, 64, Number.POSITIVE_INFINITY]) {
      const parsed = await collect(chunked(text, size));
      assert.deepEqual(parsed.map((event) => event.type), ["text", "text", "item", "call", "completed"], String(size));
      assert.equal(parsed.filter((event) => event.type === "text").map((event) => event.delta).join(""), "Gastos: café ☕");
      const call = parsed.find((event) => event.type === "call");
      assert.deepEqual(call?.type === "call" && call.call, { callId: "call_1", name: "overview", namespace: "saldo", arguments: '{"from":"2026-10-01"}' });
    }
  });

  it("stops at response.failed mid-stream with its code", async () => {
    const parsed = await collect(chunked(frames([textDelta("Part"), { type: "response.failed", response: { status: "failed", error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } }, textDelta("never")]), 5));
    assert.deepEqual(parsed, [{ type: "text", delta: "Part" }, { type: "failed", code: "subscription_sharing_usage_limit_exceeded" }]);
  });

  it("reports a stream that ends without a terminal event, and one with a broken frame", async () => {
    assert.deepEqual(await collect(chunked(frames([textDelta("partial")]))), [{ type: "text", delta: "partial" }, { type: "interrupted" }]);
    assert.deepEqual(await collect(chunked("data: {not json\n\n")), [{ type: "failed", code: "malformed_stream" }]);
    assert.deepEqual(await collect(chunked(`data: ${JSON.stringify({ type: "error", code: "server_error" })}\n\n`)), [{ type: "failed", code: "server_error" }]);
    assert.deepEqual(await collect(chunked(frames([{ type: "response.incomplete", response: { incomplete_details: { reason: "content_filter" } } }]))), [{ type: "incomplete", reason: "content_filter" }]);
  });

  it("refuses a frame over 4 MiB before parsing it, even when the chunk that brings it also ends it, and a response over its byte budget", async () => {
    const huge = frames([textDelta("x".repeat(4 * 1024 * 1024 + 10)), completed()]);
    for (const size of [Number.POSITIVE_INFINITY, 1024 * 1024]) assert.deepEqual(await collect(chunked(huge, size)), [{ type: "failed", code: "stream_frame_too_large" }], String(size));
    const text = frames(events);
    const budget = async (maxBytes: number, size: number) => { const list: StreamEvent[] = []; for await (const event of readResponseStream(chunked(text, size), { maxBytes })) list.push(event); return list; };
    assert.deepEqual((await budget(encoder.encode(text).length, 7)).map((event) => event.type), ["text", "text", "item", "call", "completed"]);
    for (const size of [1, 7, Number.POSITIVE_INFINITY]) assert.deepEqual((await budget(encoder.encode(text).length - 1, size)).at(-1), { type: "failed", code: "stream_too_large" }, String(size));
    assert.deepEqual(await budget(10, Number.POSITIVE_INFINITY), [{ type: "failed", code: "stream_too_large" }], "nothing of a chunk over the budget is parsed");
  });

  it("measures a frame in bytes without its blank line, the same however the stream is cut, and parses a frame of exactly 4 MiB", async () => {
    const MAX = 4 * 1024 * 1024;
    // A text frame of `bytes` bytes, its blank line left out: ASCII only, or with two-byte characters.
    const frame = (bytes: number, wide: boolean) => {
      const head = (fill: string) => `data: ${JSON.stringify(textDelta(`${wide ? "é".repeat(1000) : ""}${fill}`))}`;
      return head("x".repeat(bytes - encoder.encode(head("")).length));
    };
    // Cut points: none, before the blank line, inside it, inside a CRLF one, and pseudo-random ones.
    let seed = 7;
    const random = () => { seed = (seed * 48271) % 2147483647; return seed; };
    const deliveries = (head: string, tail: string) => {
      const whole = `${head}${tail}`, crlf = `${head}${tail.replace(/\n/g, "\r\n")}`;
      const cuts = Array.from({ length: 12 }, () => random() % whole.length).sort((a, b) => a - b);
      return [[whole], [head, tail], [`${head}\n`, tail.slice(1)], [`${head}\r`, crlf.slice(head.length + 1)], cuts.map((cut, index) => whole.slice(index ? cuts[index - 1] : 0, cut)).concat(whole.slice(cuts.at(-1)))];
    };
    const stream = (parts: string[]) => new ReadableStream<Uint8Array>({ start(controller) { for (const part of parts) controller.enqueue(encoder.encode(part)); controller.close(); } });
    for (const wide of [false, true]) {
      const tail = `\n\n${frames([completed()])}`;
      for (const [index, parts] of deliveries(frame(MAX, wide), tail).entries()) {
        assert.deepEqual((await collect(stream(parts))).map((event) => event.type), ["text", "completed"], `${MAX} bytes, wide ${wide}, delivery ${index}`);
      }
      for (const [index, parts] of deliveries(frame(MAX + 1, wide), tail).entries()) {
        assert.deepEqual(await collect(stream(parts)), [{ type: "failed", code: "stream_frame_too_large" }], `${MAX + 1} bytes, wide ${wide}, delivery ${index}`);
      }
    }
  });

  it("takes a last frame that has no blank line after it", async () => {
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoder.encode(`data: ${JSON.stringify(completed())}`)); controller.close(); } });
    assert.deepEqual(await collect(stream), [{ type: "completed", output: [] }]);
  });
});
