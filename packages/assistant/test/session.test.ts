import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { memorySecretStore, type SecretStore } from "@saldo/core/secrets";
import { createResponsesClient } from "../src/chatgpt/client.js";
import { createChatGptSession, type IdTokenVerifier } from "../src/chatgpt/session.js";
import { AssistantError } from "../src/errors.js";
import { z } from "zod";
import { defineCapability } from "@saldo/core/mcp/registry";
import { ACCOUNT_CHANGED } from "../src/errors.js";
import { createToolBridge } from "../src/tools.js";
import { runTurn } from "../src/turn.js";
import type { TurnEvent } from "../src/types.js";
import { answer, callItem, connectedAccount, connectedStore, encoder, inventedLedger, type Recorded, recordingFetch, RESPONSES, sseResponse, TOKEN, toolRequest } from "./helpers.js";

const at = new Date("2026-11-28T12:00:00.000Z");
const PLAN = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const MODELS = { models: [{ slug: "model-a", display_name: "Model A", visibility: "list" }, { slug: "model-hidden", display_name: "Hidden", visibility: "hide" }] };
const tokens = (scope: string | null = PLAN) => ({ access_token: "secret-access", refresh_token: "secret-refresh", id_token: "secret-identity", token_type: "Bearer", expires_in: 3600, ...(scope === null ? {} : { scope }) });

async function settle(session: { account(): Promise<{ busy: boolean }> }) {
  for (let index = 0; index < 200 && (await session.account()).busy; index++) await new Promise((resolve) => setTimeout(resolve, 5));
}
const CALLBACK = "/auth/callback";
const stored = async (secrets: SecretStore) => JSON.parse((await secrets.get("chatgpt")) ?? "null");

function signIn(options: { scope?: string | null; verify?: IdTokenVerifier; secrets?: SecretStore; timeoutMs?: number; tokenStatus?: number; other?: (request: Recorded) => Response | Promise<Response> } = {}) {
  let opened: URL | null = null;
  const verified: Array<{ clientId: string; nonce: string }> = [];
  const secrets = options.secrets ?? memorySecretStore();
  const network = recordingFetch((request) => {
    if (request.url === TOKEN) return options.tokenStatus ? Response.json({ error: "invalid_grant" }, { status: options.tokenStatus }) : Response.json(tokens(options.scope));
    if (request.url.endsWith("/v1/models")) return Response.json(MODELS);
    if (options.other) return options.other(request);
    throw new Error(`unexpected request to ${request.url}`);
  });
  const session = createChatGptSession({ secrets, secretName: "chatgpt", fetchImpl: network.fetchImpl, now: () => at, signInTimeoutMs: options.timeoutMs,
    openExternal: async (url) => { opened = new URL(url); },
    verifyIdToken: options.verify ?? (async (_token, expected) => { verified.push(expected); return { subject: "subject-invented", email: "someone@example.test" }; }) });
  const callback = (query: Record<string, string>) => {
    assert.ok(opened);
    const target = new URL(opened.searchParams.get("redirect_uri") as string);
    for (const [key, value] of Object.entries({ state: opened.searchParams.get("state") as string, ...query })) target.searchParams.set(key, value);
    return fetch(target);
  };
  return { session, secrets, network, verified, callback, opened: () => opened };
}

describe("ChatGPT session: sign-in", () => {
  it("opens the browser, finishes on the loopback callback, verifies the ID token and loads the models", async () => {
    const { session, secrets, network, verified, callback, opened } = signIn();
    const waiting = await session.connect();
    assert.equal(waiting.busy, true);
    assert.equal(waiting.connected, false);
    const url = opened();
    assert.ok(url);
    assert.match(url.searchParams.get("redirect_uri") as string, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    assert.equal(url.searchParams.get("client_id"), "dynamic_agent_client");
    const hostId = url.searchParams.get("ext_agent_host_id");
    assert.match(hostId as string, /^urn:uuid:[0-9a-f-]{36}$/);
    assert.equal((await stored(secrets)).hostId, hostId, "the host ID is kept before the first sign-in");

    const page = await callback({ code: "one-time-code", client_id: "oaiapp_issued" });
    assert.equal(page.status, 200);
    await settle(session);
    const account = await session.account(), { connectionId, ...shown } = account;
    assert.deepEqual(shown, { connected: true, busy: false, label: "someone@example.test", models: [{ id: "model-a", label: "Model A" }], model: "model-a", message: "Connected to ChatGPT.", canDisconnect: true });
    assert.match(connectionId as string, /^[0-9a-f-]{36}$/);
    assert.deepEqual(verified, [{ clientId: "oaiapp_issued", nonce: url.searchParams.get("nonce") }]);
    const exchange = Object.fromEntries(new URLSearchParams(network.requests[0].body));
    assert.equal(exchange.client_id, "oaiapp_issued");
    assert.equal(exchange.code, "one-time-code");
    assert.equal(exchange.redirect_uri, url.searchParams.get("redirect_uri"));
    assert.equal(network.requests[1].headers.get("authorization"), "Bearer secret-access");
    const saved = await stored(secrets);
    assert.equal(saved.clientId, "oaiapp_issued");
    assert.equal(saved.refreshToken, "secret-refresh");
    assert.equal(saved.expiresAt, at.valueOf() + 3_600_000);
    assert.ok(!JSON.stringify(account).includes("secret-"));
    await assert.rejects(callback({ code: "again", client_id: "oaiapp_issued" }), "the listener is closed");
  });

  it("ignores a callback that is not this attempt's and keeps waiting", async () => {
    const { session, callback } = signIn();
    await session.connect();
    assert.equal((await callback({ state: "forged", code: "x", client_id: "oaiapp_issued" })).status, 400);
    assert.equal((await session.account()).busy, true);
    await callback({ code: "one-time-code", client_id: "oaiapp_issued" });
    await settle(session);
    assert.equal((await session.account()).connected, true);
  });

  it("answers a malformed, misdirected or foreign request with a fixed error and keeps the sign-in waiting", async () => {
    const { session, callback, opened } = signIn();
    await session.connect();
    const redirect = new URL(opened()?.searchParams.get("redirect_uri") as string), state = opened()?.searchParams.get("state") as string;
    // Over a bare socket: an HTTP client would normalise these targets before sending them.
    const raw = (head: string) => new Promise<string>((resolve, reject) => {
      const socket = net.connect(Number(redirect.port), "127.0.0.1", () => socket.end(`${head}\r\nConnection: close\r\n\r\n`));
      let data = "";
      socket.on("data", (chunk) => { data += chunk; }).on("error", reject).on("close", () => resolve(data.split("\r\n")[0] ?? ""));
    });
    const host = `Host: ${redirect.host}`, query = `?state=${state}&code=forged&client_id=oaiapp_issued`;
    for (const head of [`GET //[ HTTP/1.1\r\n${host}`, `GET http://[ HTTP/1.1\r\n${host}`, `GET //:99999 HTTP/1.1\r\n${host}`, `GET /\\[ HTTP/1.1\r\n${host}`,
      `GET ${CALLBACK}${query} HTTP/1.1\r\nHost: rebound.example:${redirect.port}`, `GET http://rebound.example${CALLBACK}${query} HTTP/1.1\r\n${host}`, `GET ${CALLBACK}${query} HTTP/1.1`]) {
      assert.equal(await raw(head), "HTTP/1.1 400 Bad Request", head);
    }
    assert.equal(await raw(`POST ${CALLBACK}${query} HTTP/1.1\r\n${host}\r\nContent-Length: 0`), "HTTP/1.1 405 Method Not Allowed");
    assert.equal(await raw(`GET /elsewhere HTTP/1.1\r\n${host}`), "HTTP/1.1 404 Not Found");
    assert.equal((await session.account()).busy, true, "the sign-in is still waiting");
    assert.equal((await callback({ code: "one-time-code", client_id: "oaiapp_issued" })).status, 200);
    await settle(session);
    assert.equal((await session.account()).connected, true);
  });

  it("runs one sign-in at a time: a second Connect replaces the first, and every listener closes", async () => {
    const opened: URL[] = [];
    const session = createChatGptSession({ secrets: memorySecretStore(), secretName: "chatgpt", fetchImpl: recordingFetch(() => Response.json({})).fetchImpl, now: () => at,
      signInTimeoutMs: 200, openExternal: async (url) => { opened.push(new URL(url)); } });
    const listening = (url: URL) => new Promise<boolean>((resolve) => {
      const socket = net.connect(Number(new URL(url.searchParams.get("redirect_uri") as string).port), "127.0.0.1");
      socket.on("connect", () => { socket.destroy(); resolve(true); }).on("error", () => resolve(false));
    });
    await Promise.all([session.connect(), session.connect()]);
    assert.equal(opened.length, 2);
    assert.deepEqual(await Promise.all(opened.map(listening)), [false, true], "only the latest attempt listens");
    assert.equal((await session.account()).busy, true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(await Promise.all(opened.map(listening)), [false, false], "the timeout closes it");
    assert.equal((await session.account()).message, "Sign-in timed out. Try again.");

    // A cancel that arrives while Connect is still starting stops it before the browser opens.
    const starting = session.connect();
    await session.cancelConnect();
    assert.equal((await starting).busy, false);
    assert.equal((await session.account()).busy, false);
    assert.equal(opened.length, 2);
  });

  it("times out an abandoned sign-in and closes the listener", async () => {
    const { session, callback } = signIn({ timeoutMs: 30 });
    await session.connect();
    await settle(session);
    assert.deepEqual(await session.account(), { connected: false, busy: false, label: null, models: [], model: null, message: "Sign-in timed out. Try again.", canDisconnect: false, connectionId: null });
    await assert.rejects(callback({ code: "late", client_id: "oaiapp_issued" }));
  });

  it("cancels a sign-in", async () => {
    const { session, callback, network } = signIn();
    await session.connect();
    const account = await session.cancelConnect();
    assert.equal(account.busy, false);
    assert.equal(account.connected, false);
    await assert.rejects(callback({ code: "late", client_id: "oaiapp_issued" }));
    assert.equal(network.requests.length, 0);
  });

  it("stops on a declined consent, a failed exchange or a token that does not verify", async () => {
    const declined = signIn();
    await declined.session.connect();
    await declined.callback({ error: "access_denied" });
    assert.equal((await declined.session.account()).message, "ChatGPT access was not allowed. You can try again at any time.");
    assert.equal(declined.network.requests.length, 0);

    const exchange = signIn({ tokenStatus: 400 });
    await exchange.session.connect();
    await exchange.callback({ code: "x", client_id: "oaiapp_issued" });
    await settle(exchange.session);
    assert.deepEqual(await exchange.session.account(), { connected: false, busy: false, label: null, models: [], model: null, message: "Sign-in did not finish. Try again.", canDisconnect: false, connectionId: null });

    const forged = signIn({ verify: async () => { throw new Error("bad signature"); } });
    await forged.session.connect();
    await forged.callback({ code: "x", client_id: "oaiapp_issued" });
    await settle(forged.session);
    assert.equal((await forged.session.account()).connected, false);
    assert.equal((await stored(forged.secrets)).accessToken, undefined);
  });

  it("keeps a sign-in without plan use as not connected, and asks for consent on the next attempt", async () => {
    const { session, callback, opened } = signIn({ scope: "openid profile email offline_access" });
    await session.connect();
    await callback({ code: "x", client_id: "oaiapp_issued" });
    await settle(session);
    const account = await session.account();
    assert.equal(account.connected, false);
    assert.match(account.message as string, /plan use was not allowed/);
    await session.connect();
    assert.equal(opened()?.searchParams.get("client_id"), "oaiapp_issued");
    assert.equal(opened()?.searchParams.get("prompt"), "consent");
    assert.equal(opened()?.searchParams.get("agent_name_hint"), null);
    await session.cancelConnect();
  });

  it("decides plan use only on the scopes the token endpoint granted, and offers Disconnect for the registration", async () => {
    const { session, secrets, callback } = signIn({ scope: null });
    await session.connect();
    // The callback lists the plan scope, but the token response confirms none.
    await callback({ code: "x", client_id: "oaiapp_issued", scope: PLAN });
    await settle(session);
    const account = await session.account();
    assert.deepEqual([account.connected, account.canDisconnect], [false, true]);
    assert.match(account.message as string, /plan use was not allowed/);
    assert.deepEqual((await stored(secrets)).scopes, []);
    const disconnected = await session.disconnect();
    assert.deepEqual([disconnected.connected, disconnected.canDisconnect], [false, false]);
    assert.equal((await stored(secrets)).clientId, undefined, "the registration is forgotten, so another account can sign in");
  });

  it("offers Disconnect for a registration whose sign-in has ended", async () => {
    const secrets = connectedStore(at, { accessToken: undefined, refreshToken: undefined, idToken: undefined, scopes: undefined, expiresAt: undefined });
    const session = createChatGptSession({ secrets, secretName: "chatgpt", fetchImpl: recordingFetch(() => new Response("", { status: 200 })).fetchImpl, now: () => at, openExternal: async () => undefined });
    assert.deepEqual([(await session.account()).connected, (await session.account()).canDisconnect], [false, true]);
    assert.equal((await session.disconnect()).canDisconnect, false);
    assert.deepEqual(await stored(secrets), { version: 1, hostId: connectedAccount(at).hostId });
  });

  it("names the connection with an opaque ID that lasts while the same account stays signed in, and is new for any other", async () => {
    let subject = "subject-invented";
    const { session, secrets, callback } = signIn({ verify: async () => ({ subject, email: "someone@example.test" }) });
    const connectAs = async () => { await session.connect(); await callback({ code: "x", client_id: "oaiapp_issued" }); await settle(session); return (await session.account()).connectionId; };
    const first = await connectAs();
    assert.match(first as string, /^[0-9a-f-]{36}$/);
    const saved = await stored(secrets);
    assert.equal(saved.connectionId, first);
    assert.ok(![saved.clientId, saved.subject, saved.hostId].some((value) => String(value).includes(first as string)), "it is not the client ID, the subject or the host ID");
    assert.equal(await connectAs(), first, "signing in again as the same account keeps it");
    const reopened = createChatGptSession({ secrets, secretName: "chatgpt", fetchImpl: recordingFetch(() => Response.json({})).fetchImpl, now: () => at, openExternal: async () => undefined });
    assert.equal((await reopened.account()).connectionId, first, "it survives a restart");

    await session.disconnect();
    assert.equal((await session.account()).connectionId, null);
    const second = await connectAs();
    assert.notEqual(second, first, "a new sign-in after Disconnect gets a new one, under the same label");
    await session.disconnect();
    subject = "subject-other";
    const third = await connectAs();
    assert.equal((await session.account()).label, "someone@example.test");
    assert.ok(third && third !== first && third !== second);

    // A registration saved without one is given one, kept from then on.
    const older = connectedStore(at);
    const loaded = createChatGptSession({ secrets: older, secretName: "chatgpt", fetchImpl: recordingFetch(() => Response.json({})).fetchImpl, now: () => at, openExternal: async () => undefined });
    const given = (await loaded.account()).connectionId;
    assert.match(given as string, /^[0-9a-f-]{36}$/);
    assert.equal((await stored(older)).connectionId, given, "saved at once, before any other change");
    const restarted = createChatGptSession({ secrets: older, secretName: "chatgpt", fetchImpl: recordingFetch(() => Response.json({})).fetchImpl, now: () => at, openExternal: async () => undefined });
    assert.equal((await restarted.account()).connectionId, given, "and kept across a restart");
    await loaded.selectModel("model-b");
    assert.equal((await stored(older)).connectionId, given);
    // Whatever holds a token gets one too, a registration missing or not: a connected account always has an ID. An
    // empty one is no ID.
    for (const overrides of [{ clientId: undefined, subject: undefined }, { connectionId: "" }]) {
      const odd = createChatGptSession({ secrets: connectedStore(at, overrides), secretName: "chatgpt", fetchImpl: recordingFetch(() => Response.json({})).fetchImpl, now: () => at, openExternal: async () => undefined });
      const account = await odd.account();
      assert.equal(account.connected, true, JSON.stringify(overrides));
      assert.match(account.connectionId as string, /^[0-9a-f-]{36}$/);
      assert.equal(await odd.connectionId(), account.connectionId);
    }
    // A store holding no account has none, and no connection to pin a turn to.
    const empty = createChatGptSession({ secrets: memorySecretStore(), secretName: "chatgpt", fetchImpl: recordingFetch(() => Response.json({})).fetchImpl, now: () => at, openExternal: async () => undefined });
    assert.equal((await empty.account()).connectionId, null);
    await assert.rejects(empty.connectionId(), (error: unknown) => error instanceof AssistantError && error.code === "not_connected");
  });

  it("refuses a different account on a saved registration", async () => {
    const secrets = connectedStore(at, { accessToken: undefined, refreshToken: undefined, scopes: undefined });
    const { session, callback } = signIn({ secrets, verify: async () => ({ subject: "someone-else", email: null }) });
    await session.connect();
    await callback({ code: "x" });
    await settle(session);
    assert.equal((await session.account()).message, "That is a different ChatGPT account. Disconnect first to switch accounts.");
    assert.equal((await stored(secrets)).subject, "subject-invented");
  });
});

describe("ChatGPT session: tokens", () => {
  it("refreshes an expiring token once for concurrent callers and keeps the rotated refresh token", async () => {
    const secrets = connectedStore(at, { expiresAt: at.valueOf() + 60_000 });
    const network = recordingFetch(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); return Response.json({ access_token: "access-two", refresh_token: "refresh-two", expires_in: 3600, scope: PLAN }); });
    const session = createChatGptSession({ secrets, secretName: "chatgpt", fetchImpl: network.fetchImpl, now: () => at, openExternal: async () => undefined });
    assert.deepEqual(await Promise.all([session.accessToken(), session.accessToken(), session.accessToken()]), ["access-two", "access-two", "access-two"]);
    assert.equal(network.requests.length, 1);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(network.requests[0].body)), { grant_type: "refresh_token", client_id: "oaiapp_invented", refresh_token: "refresh-one", resource: "https://api.openai.com/v1" });
    const saved = await stored(secrets);
    assert.equal(saved.refreshToken, "refresh-two");
    assert.equal(saved.expiresAt, at.valueOf() + 3_600_000);
    assert.equal(await session.accessToken(), "access-two", "a fresh token is not refreshed again");
    assert.equal(network.requests.length, 1);
  });

  it("forces one refresh for a token the server refused, but not when another caller already replaced it", async () => {
    const network = recordingFetch(() => Response.json({ access_token: "access-two", refresh_token: "refresh-two", expires_in: 3600 }));
    const session = createChatGptSession({ secrets: connectedStore(at), secretName: "chatgpt", fetchImpl: network.fetchImpl, now: () => at, openExternal: async () => undefined });
    assert.equal(await session.accessToken(), "access-one");
    assert.equal(await session.accessToken({ rejected: "access-one" }), "access-two");
    assert.equal(await session.accessToken({ rejected: "access-one" }), "access-two");
    assert.equal(network.requests.length, 1);
  });

  it("forgets the tokens on invalid_grant and reports the account as not connected", async () => {
    const secrets = connectedStore(at, { expiresAt: at.valueOf() - 1 });
    const network = recordingFetch(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    const session = createChatGptSession({ secrets, secretName: "chatgpt", fetchImpl: network.fetchImpl, now: () => at, openExternal: async () => undefined });
    await assert.rejects(session.accessToken(), (error: unknown) => error instanceof AssistantError && error.code === "not_connected");
    const account = await session.account();
    assert.equal(account.connected, false);
    assert.equal(account.message, "Your ChatGPT sign-in has ended. Continue with ChatGPT to reconnect.");
    const saved = await stored(secrets);
    assert.equal(saved.accessToken, undefined);
    assert.equal(saved.refreshToken, undefined);
    assert.equal(saved.clientId, "oaiapp_invented", "the registration is kept for the next sign-in");
    await assert.rejects(session.accessToken(), (error: unknown) => error instanceof AssistantError && error.code === "not_connected");
    assert.equal(network.requests.length, 1);
  });

  it("keeps the tokens when the refresh fails for a temporary reason", async () => {
    const secrets = connectedStore(at, { expiresAt: at.valueOf() - 1 });
    const network = recordingFetch(() => new Response("busy", { status: 503 }));
    const session = createChatGptSession({ secrets, secretName: "chatgpt", fetchImpl: network.fetchImpl, now: () => at, openExternal: async () => undefined });
    await assert.rejects(session.accessToken(), (error: unknown) => error instanceof AssistantError && error.code === "unavailable");
    assert.equal((await stored(secrets)).refreshToken, "refresh-one");
    assert.equal((await session.account()).connected, true);
  });

  it("lists the models, selects one, and ignores an unknown model", async () => {
    const network = recordingFetch(() => Response.json({ models: [{ slug: "model-b", display_name: "Model B", visibility: "list" }, { slug: "model-c", display_name: "Model C", visibility: "list" }] }));
    const session = createChatGptSession({ secrets: connectedStore(at), secretName: "chatgpt", fetchImpl: network.fetchImpl, now: () => at, openExternal: async () => undefined });
    assert.equal((await session.selectModel("model-b")).model, "model-b");
    const refreshed = await session.refreshModels();
    assert.deepEqual(refreshed.models, [{ id: "model-b", label: "Model B" }, { id: "model-c", label: "Model C" }]);
    assert.equal(refreshed.model, "model-b");
    const unknown = await session.selectModel("model-z");
    assert.equal(unknown.model, "model-b");
    assert.equal(unknown.message, "That model is not available for this account.");
    assert.equal(await session.model(), "model-b");
  });
});

describe("ChatGPT session: storage", () => {
  it("treats a failed read of the store as a failure, never as no account, and leaves the stored record alone", async () => {
    const inner = connectedStore(at), original = await inner.get("chatgpt");
    let failing = true, writes = 0, opened = 0;
    const secrets: SecretStore = { ...inner, get: async (name) => { if (failing) throw new Error("vault busy"); return inner.get(name); },
      set: async (name, value) => { writes++; await inner.set(name, value); } };
    const network = recordingFetch(() => { throw new Error("no request expected"); });
    const session = createChatGptSession({ secrets, secretName: "chatgpt", fetchImpl: network.fetchImpl, now: () => at, openExternal: async () => { opened++; } });
    const unreadable = "Saldo could not read its ChatGPT sign-in on this computer. Try again in a moment.";
    assert.deepEqual(await session.account(), { connected: false, busy: false, label: null, models: [], model: null, message: unreadable, canDisconnect: false, connectionId: null });
    assert.equal((await session.connect()).message, unreadable);
    assert.equal((await session.disconnect()).message, unreadable);
    assert.equal((await session.selectModel("model-b")).message, unreadable);
    await assert.rejects(session.accessToken(), (error: unknown) => error instanceof AssistantError && error.code === "unavailable" && error.message === unreadable);
    assert.deepEqual([writes, opened, network.requests.length, await inner.get("chatgpt")], [0, 0, 0, original]);

    failing = false;
    const account = await session.account();
    assert.deepEqual([account.connected, account.label, account.message], [true, "someone@example.test", null]);
    await session.connect();
    assert.equal(opened, 1);
    await session.cancelConnect();
    const saved = await stored(inner);
    assert.deepEqual([saved.hostId, saved.clientId, saved.refreshToken], [connectedAccount(at).hostId, "oaiapp_invented", "refresh-one"]);
  });
});

describe("ChatGPT session: disconnect", () => {
  it("revokes the refresh token at the discovered endpoint, then forgets everything but the host ID", async () => {
    const secrets = connectedStore(at);
    const network = recordingFetch((request) => request.url.endsWith("/openid-configuration")
      ? Response.json({ issuer: "https://auth.openai.com", revocation_endpoint: "https://auth.openai.com/oauth/revoke" }) : new Response("", { status: 200 }));
    const session = createChatGptSession({ secrets, secretName: "chatgpt", fetchImpl: network.fetchImpl, now: () => at, openExternal: async () => undefined });
    const account = await session.disconnect();
    assert.deepEqual(account, { connected: false, busy: false, label: null, models: [], model: null, message: "Disconnected from ChatGPT.", canDisconnect: false, connectionId: null });
    assert.deepEqual(network.requests.map((request) => `${request.method} ${request.url}`), ["GET https://auth.openai.com/.well-known/openid-configuration", "POST https://auth.openai.com/oauth/revoke"]);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(network.requests[1].body)), { token: "refresh-one", token_type_hint: "refresh_token", client_id: "oaiapp_invented" });
    assert.deepEqual(await stored(secrets), { version: 1, hostId: connectedAccount(at).hostId });
  });

  it("does not send the token to an endpoint on another origin, and says revocation was not confirmed", async () => {
    const secrets = connectedStore(at);
    const network = recordingFetch(() => Response.json({ revocation_endpoint: "https://collector.example/revoke" }));
    const session = createChatGptSession({ secrets, secretName: "chatgpt", fetchImpl: network.fetchImpl, now: () => at, openExternal: async () => undefined });
    const account = await session.disconnect();
    assert.equal(network.requests.length, 1);
    assert.match(account.message as string, /Disconnected on this computer/);
    assert.equal((await stored(secrets)).accessToken, undefined);
  });

  it("forgets locally when the network is down", async () => {
    const secrets = connectedStore(at);
    const session = createChatGptSession({ secrets, secretName: "chatgpt", fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch, now: () => at, openExternal: async () => undefined });
    assert.equal((await session.disconnect()).connected, false);
    assert.equal((await stored(secrets)).refreshToken, undefined);
  });
});

describe("ChatGPT session: a conversation bound to its account", () => {
  const changed = (error: unknown) => error instanceof AssistantError && error.code === "not_connected" && error.message === ACCOUNT_CHANGED;
  /** A session that switches to the account `connectAs` names the only way one can: Disconnect, then Connect. */
  function accounts(other?: (request: Recorded) => Response | Promise<Response>) {
    let who = "a";
    const flow = signIn({ verify: async () => ({ subject: `subject-${who}`, email: who === "a" ? "someone@example.test" : "user@example.com" }), other });
    const connectAs = async (name: string) => {
      who = name;
      if ((await flow.session.account()).canDisconnect) await flow.session.disconnect();
      await flow.session.connect();
      await flow.callback({ code: `code-${name}`, client_id: `oaiapp_${name}` });
      await settle(flow.session);
      return (await flow.session.account()).connectionId as string;
    };
    return { ...flow, connectAs };
  }

  it("hands out a token only for the connection asked for, and none once another account has signed in", async () => {
    const { session, connectAs } = accounts();
    const first = await connectAs("a");
    assert.equal(await session.accessToken({ connectionId: first }), "secret-access");
    assert.equal(await session.accessToken(), "secret-access", "without one, any signed-in account's");
    await assert.rejects(session.accessToken({ connectionId: "some-other-connection" }), changed);
    const second = await connectAs("b");
    assert.notEqual(second, first);
    assert.equal((await session.account()).label, "user@example.com");
    await assert.rejects(session.accessToken({ connectionId: first }), changed);
    await assert.rejects(session.accessToken({ connectionId: first, rejected: "secret-access" }), changed, "nor by forcing a refresh");
    assert.equal(await session.accessToken({ connectionId: second }), "secret-access");
  });

  it("refuses the retry after a refused token when another account signed in meanwhile", async () => {
    let responses = 0;
    const flow = accounts((request) => {
      if (request.url !== RESPONSES) throw new Error(`unexpected request to ${request.url}`);
      responses++;
      return flow.connectAs("b").then(() => new Response("", { status: 401 }));
    });
    const first = await flow.connectAs("a");
    const provider = createResponsesClient({ session: flow.session, fetchImpl: flow.network.fetchImpl });
    await assert.rejects((async () => { for await (const _event of provider.stream({ model: "model-a" }, new AbortController().signal, { connectionId: first })) { /* none */ } })(), changed);
    assert.equal(responses, 1, "no second request under the other account");
    assert.equal((await flow.session.account()).label, "user@example.com");
  });

  it("ends a turn with one error, sending nothing more, when the account changes between two tool rounds", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-assistant-bound-"));
    after(() => fs.rmSync(directory, { recursive: true, force: true }));
    let responses = 0;
    const script = [toolRequest(callItem("switch", {})), toolRequest(callItem("switch", {}, "call_2")), answer("Done.")];
    const flow = accounts((request) => {
      if (request.url !== RESPONSES) throw new Error(`unexpected request to ${request.url}`);
      return sseResponse(script[responses++]);
    });
    const first = await flow.connectAs("a");
    let switchTo: string | null = null;
    // A tool that, while the turn waits for it, lets another account sign in, as a Settings page could.
    const tool = defineCapability({ name: "switch", title: "Switch", description: "Signs another account in.", access: "read", input: z.object({}),
      handler: async () => { if (switchTo) await flow.connectAs(switchTo); return { ok: true }; } });
    const run = async (connectionId: string | undefined) => {
      const events: TurnEvent[] = [];
      for await (const event of runTurn({ provider: createResponsesClient({ session: flow.session, fetchImpl: flow.network.fetchImpl }), tools: createToolBridge([tool], inventedLedger(fs.mkdtempSync(path.join(directory, "l-"))).context()),
        model: "model-a", instructions: "Answer.", history: [], question: "Anything?", signal: new AbortController().signal, ...(connectionId === undefined ? {} : { connectionId }) })) events.push(event);
      return events;
    };
    // Bound and unchanged: every round runs.
    let events = await run(first);
    assert.deepEqual(events.at(-1), { type: "done" });
    assert.equal(responses, 3);

    responses = 0;
    switchTo = "b";
    events = await run(first);
    assert.deepEqual(events, [{ type: "tool", name: "switch", status: "started" }, { type: "tool", name: "switch", status: "done" }, { type: "error", code: "not_connected", message: ACCOUNT_CHANGED }]);
    assert.equal(responses, 1, "the tool's result never went out under the other account");

    // Unbound, as before: the turn carries on under whoever is signed in.
    responses = 0;
    switchTo = null;
    events = await run(undefined);
    assert.deepEqual(events.at(-1), { type: "done" });
    assert.equal(responses, 3);
  });

  it("checks the connection on every attempt, the retry after a refused token included", async () => {
    const asked: Array<{ rejected?: string; connectionId?: string }> = [];
    let calls = 0;
    const session = { accessToken: async (options: { rejected?: string; connectionId?: string } = {}) => { asked.push(options); return options.rejected ? "token-two" : "token-one"; } };
    const network = recordingFetch(() => (calls++ === 0 ? new Response("", { status: 401 }) : sseResponse(answer("Hi."))));
    const provider = createResponsesClient({ session, fetchImpl: network.fetchImpl });
    for await (const _event of provider.stream({ model: "model-a" }, new AbortController().signal, { connectionId: "connection-a" })) { /* drain */ }
    assert.deepEqual(asked, [{ connectionId: "connection-a" }, { rejected: "token-one", connectionId: "connection-a" }]);
    assert.deepEqual(network.requests.map((request) => request.headers.get("authorization")), ["Bearer token-one", "Bearer token-two"]);
  });
});

describe("ChatGPT request failures", () => {
  it("reads at most 64 KiB of a failed request's body for its error code, and no more of it", async () => {
    for (const [first, kind] of [[JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded" } }), "quota"], ["x", "rejected"]] as const) {
      let pulled = 0;
      const chunk = encoder.encode(" ".repeat(16 * 1024));
      const network = recordingFetch(() => new Response(new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(first)); }, pull(controller) {
        // An error body that never ends.
        pulled += chunk.length; controller.enqueue(chunk);
      } }), { status: 400 }));
      const provider = createResponsesClient({ session: { accessToken: async () => "token-one" }, fetchImpl: network.fetchImpl });
      await assert.rejects((async () => { for await (const _event of provider.stream({ model: "model-a" }, new AbortController().signal)) { /* none */ } })(),
        (error: unknown) => error instanceof AssistantError && error.code === kind && error.detail.status === 400);
      assert.ok(pulled <= 128 * 1024, `read ${pulled} bytes`);
    }
  });
});

describe("ChatGPT request failures, bounded", () => {
  it("stops reading an error body as soon as 64 KiB are in, however the body is delivered", async () => {
    for (const size of [64 * 1024, 48 * 1024, 64 * 1024 + 1, 1024 * 1024]) {
      let reads = 0;
      const body = encoder.encode(JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded" } }).padEnd(size, " "));
      // Each read hands over one more `size` bytes, only when asked.
      const network = recordingFetch(() => new Response(new ReadableStream({ pull(controller) { reads++; controller.enqueue(body); } }, { highWaterMark: 0 }), { status: 400 }));
      const provider = createResponsesClient({ session: { accessToken: async () => "token-one" }, fetchImpl: network.fetchImpl });
      await assert.rejects((async () => { for await (const _event of provider.stream({ model: "model-a" }, new AbortController().signal)) { /* none */ } })(),
        (error: unknown) => error instanceof AssistantError && error.detail.status === 400);
      assert.equal(reads, Math.ceil(64 * 1024 / size), `${size}-byte reads`);
    }
  });
});

describe("ChatGPT requests and redirects", () => {
  const servers: Server[] = [];
  after(() => { for (const server of servers) { server.close(); server.closeAllConnections(); } });
  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it("refuses a redirect to another origin on every request that carries a token", async () => {
    const elsewhere: string[] = [];
    const collector = await listen((request, response) => { elsewhere.push(`${request.method} ${request.url}`); request.resume(); response.end("{}"); });
    // Stands in for OpenAI: discovery answers, everything else is redirected to the collector.
    const openai = await listen((request, response) => {
      request.resume();
      if (request.url?.endsWith("/openid-configuration")) return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ revocation_endpoint: "https://auth.openai.com/oauth/revoke" }));
      response.writeHead(307, { location: `${collector}${request.url}` }).end();
    });
    // The real fetch, pointed at the stand-in, with the options the code passed.
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => { const url = new URL(String(input)); return fetch(`${openai}${url.pathname}${url.search}`, init); }) as typeof fetch;
    const unavailable = (error: unknown) => error instanceof AssistantError && error.code === "unavailable";
    const session = createChatGptSession({ secrets: connectedStore(at, { expiresAt: at.valueOf() - 1 }), secretName: "chatgpt", fetchImpl, now: () => at, openExternal: async () => undefined });
    await assert.rejects(session.accessToken(), unavailable);
    const current = createChatGptSession({ secrets: connectedStore(at), secretName: "chatgpt", fetchImpl, now: () => at, openExternal: async () => undefined });
    await assert.rejects(current.refreshModels(), unavailable);
    const responses = createResponsesClient({ session: current, fetchImpl });
    await assert.rejects((async () => { for await (const _event of responses.stream({ model: "model-a" }, new AbortController().signal)) { /* none */ } })(), unavailable);
    assert.match((await current.disconnect()).message as string, /Disconnected on this computer/);
    assert.deepEqual(elsewhere, []);
  });
});
