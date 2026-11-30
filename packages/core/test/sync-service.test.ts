import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { connectDatabase, openDatabase } from "../src/database.js";
import { SaldoError } from "../src/errors.js";
import { memorySecretStore, type SecretStore } from "../src/secrets.js";
import { createSyncService, PLUGGY_SECRET, type PluggyAccess, type SyncSchedule, type SyncServiceOptions, type SyncStatus } from "../src/sync-service.js";
import { liveSyncLockHolder } from "../src/sync.js";
import { encodeResponses, runTypeScript, stubFetch, type RecordedRequest } from "./fixtures/sync-harness.js";
import { lockProcess } from "./fixtures/sync-lock.js";
import { SYNC_SCENARIOS, type RecordedResponse, type SyncRunSpec } from "./fixtures/sync-scenarios.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-sync-service-test-"));
// Windows cannot remove a file while a handle is open, and a child process that held the sync lock lets go of
// its handles a moment after it exits, so the removal retries briefly.
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const ledgerPath = () => path.join(fs.mkdtempSync(path.join(scratch, "case-")), "finance.db");

// Distinctive invented values, so a leak anywhere is easy to find.
const CLIENT_ID = "client-id-fake-7f3a";
const CLIENT_SECRET = "client-secret-fake-91bd";
const API_KEY = "api-key-fake-c42e";
const access = (itemIds: string[], secret = CLIENT_SECRET): PluggyAccess => ({ clientId: CLIENT_ID, clientSecret: secret, itemIds });
const stored = (value: PluggyAccess) => memorySecretStore({ [PLUGGY_SECRET]: JSON.stringify(value) });

type Responses = SyncRunSpec["responses"];
const HOUR = 60 * 60 * 1000;
const [scenario] = SYNC_SCENARIOS;
// The scenario's first run, without the one retry that would wait for a real second.
const firstRun: Responses = { ...scenario.runs[0].responses, "/consents?itemId=item-beta": { body: { results: [], totalPages: 0 } } };
const secondRun: Responses = scenario.runs[1].responses;

/** One Item with one account and one transaction. */
function oneItem(itemId = "item"): Record<string, RecordedResponse> {
  return {
    [`/items/${itemId}`]: { body: { id: itemId, status: "UPDATED", executionStatus: "SUCCESS" } },
    [`/consents?itemId=${itemId}`]: { body: { results: [] } },
    [`/identity?itemId=${itemId}`]: { status: 404 },
    [`/accounts?itemId=${itemId}`]: { body: { results: [{ id: "account" }] } },
    "/accounts/account": { body: { id: "account", type: "BANK", name: "Checking", balance: 10 } },
    "/v2/transactions?accountId=account": { body: { results: [{ id: "tx-1", date: "2026-08-12T10:00:00.000Z", description: "Mercado Fictício", amount: -12.5, type: "DEBIT", status: "POSTED" }], next: null } },
    [`/investments?itemId=${itemId}&page=1&pageSize=500`]: { body: { results: [] } },
    [`/loans?itemId=${itemId}`]: { body: { results: [] } },
  };
}

/** The recorded-response stub, behind a /auth that accepts one secret and answers anything else with a 401 whose body
 * quotes what it was sent (so a test can prove that text never reaches the app). */
function fakePluggy(responses: Responses) {
  const state = { secret: CLIENT_SECRET, down: false, authCalls: 0, requests: [] as RecordedRequest[] };
  let recorded = stubFetch(encodeResponses(responses), state.requests);
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (state.down) throw new TypeError("fetch failed");
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname !== "/auth") return recorded(input, init);
    state.authCalls += 1;
    const body = JSON.parse(String(init?.body)) as { clientId: string; clientSecret: string };
    return body.clientSecret === state.secret ? Response.json({ apiKey: API_KEY }) : new Response(JSON.stringify({ message: `bad secret ${body.clientSecret} for ${body.clientId}` }), { status: 401 });
  }) as typeof fetch;
  return { state, fetchImpl, answer(next: Responses) { recorded = stubFetch(encodeResponses(next), state.requests); } };
}

function harness(options: { responses?: Responses; secrets?: SecretStore; file?: string; schedule?: SyncSchedule | null } = {}) {
  const pluggy = fakePluggy(options.responses ?? oneItem());
  const file = options.file ?? ledgerPath();
  const clock = { now: new Date("2026-08-17T12:00:00.000Z") };
  const changes: SyncStatus[] = [];
  let schedule = options.schedule ?? null;
  const secrets = options.secrets ?? stored(access(["item"]));
  const settings: SyncServiceOptions["settings"] = { read: async () => schedule, write: async (value) => { schedule = value; } };
  const service = createSyncService({ secrets, openDatabase: () => openDatabase(file), settings, fetchImpl: pluggy.fetchImpl, now: () => clock.now, onChange: (status) => changes.push(status) });
  const advance = (milliseconds: number) => { clock.now = new Date(clock.now.valueOf() + milliseconds); };
  const rows = <T>(sql: string) => { const db = connectDatabase(file); try { return db.prepare(sql).all() as T[]; } finally { db.close(); } };
  return { service, pluggy, file, clock, changes, secrets, advance, rows, schedule: () => schedule };
}

const rejection = async (promise: Promise<unknown>) => { try { await promise; } catch (error) { return error; } assert.fail("expected a rejection"); };

describe("sync service", () => {
  it("runs a first sync into an empty ledger and reports it", async () => {
    const run = harness({ responses: firstRun, secrets: stored(access(["item-alpha", "item-beta"])) });
    const before = await run.service.status();
    assert.deepEqual(before, { configured: true, running: false, lastRun: null, lastSuccessAt: null, nextRunAt: "2026-08-17T12:00:00.000Z", schedule: { kind: "interval", hours: 24 } });
    const status = await run.service.runNow();
    assert.equal(status.running, false);
    assert.deepEqual([status.lastRun?.at, status.lastRun?.ok, status.lastRun?.error], ["2026-08-17T12:00:00.000Z", true, undefined]);
    assert.equal(status.lastRun?.counts?.items, 2);
    assert.equal(status.lastRun?.counts?.transactions, 5);
    assert.equal(status.lastSuccessAt, "2026-08-17T12:00:00.000Z");
    assert.equal(status.nextRunAt, "2026-08-18T12:00:00.000Z");
    assert.deepEqual(run.changes.map((change) => change.running), [true, false]);
    assert.deepEqual(run.changes.at(-1), status);
    assert.equal(run.rows<{ n: number }>("SELECT COUNT(*) AS n FROM transactions")[0].n, 5);
    // A first sync of an Item asks for everything Pluggy serves.
    assert.ok(run.pluggy.state.requests.filter((request) => request.key.startsWith("/v2/transactions")).every((request) => request.dateFrom === null));
    assert.equal(liveSyncLockHolder(run.file), null, "the lock is released");
  });

  it("runs the next sync incrementally once it is due, and not before", async () => {
    const run = harness({ responses: firstRun, secrets: stored(access(["item-alpha", "item-beta"])) });
    await run.service.runNow();
    run.pluggy.answer(secondRun);
    const sent = run.pluggy.state.requests.length;
    run.advance(23 * HOUR);
    await run.service.runIfDue();
    assert.equal(run.pluggy.state.requests.length, sent, "not due yet");
    run.advance(HOUR);
    await run.service.runIfDue();
    const status = await run.service.status();
    assert.equal(status.lastSuccessAt, "2026-08-18T12:00:00.000Z");
    // tx-odd is inside the window and gone; tx-pix is older than the window and kept.
    assert.equal(status.lastRun?.counts?.transactions_deleted, 1);
    // The CLI's default window: the last success minus seven days, asked from the day before.
    const windows = run.pluggy.state.requests.slice(sent).filter((request) => request.key.startsWith("/v2/transactions")).map((request) => request.dateFrom);
    assert.ok(windows.length > 0 && windows.every((dateFrom) => dateFrom === "2026-08-09"), String(windows));
    assert.deepEqual(run.rows<{ status: string }>("SELECT status FROM sync_runs ORDER BY id").map((row) => row.status), ["completed", "completed"]);
  });

  it("joins a run that is already going instead of starting another", async () => {
    const run = harness();
    const first = run.service.runNow(), second = run.service.runNow();
    assert.equal(first, second);
    const [one, two] = await Promise.all([first, second, run.service.runIfDue()]);
    assert.deepEqual(one, two);
    assert.equal(run.pluggy.state.authCalls, 1);
    assert.equal(run.rows("SELECT id FROM sync_runs").length, 1);
    await run.service.runNow();
    assert.equal(run.pluggy.state.authCalls, 2, "a call after the run ended starts a new one");
  });

  it("refuses to run without stored access, and treats malformed access the same way", async () => {
    for (const secrets of [memorySecretStore(), memorySecretStore({ [PLUGGY_SECRET]: "{not json" }), memorySecretStore({ [PLUGGY_SECRET]: JSON.stringify({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, itemIds: [] }) }), memorySecretStore({ [PLUGGY_SECRET]: JSON.stringify({ clientId: CLIENT_ID, itemIds: ["item"] }) })]) {
      const run = harness({ secrets });
      const error = await rejection(run.service.runNow());
      assert.ok(error instanceof SaldoError);
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.deepEqual(error.details, { code: "NOT_CONFIGURED" });
      assert.match(error.message, /not set up yet/);
      await run.service.runIfDue();
      const status = await run.service.status();
      assert.deepEqual([status.configured, status.running, status.lastRun, status.nextRunAt], [false, false, null, null]);
      assert.equal(run.pluggy.state.authCalls + run.pluggy.state.requests.length, 0);
      assert.deepEqual(run.changes, []);
    }
  });

  it("stops the schedule after wrong credentials until the stored access changes, and never shows a credential", async () => {
    const run = harness();
    run.pluggy.state.secret = "the-real-secret";
    const seen: unknown[] = [];
    const error = await rejection(run.service.runNow());
    seen.push(error, (error as Error).message, (error as SaldoError).details, String(error), (error as Error).stack);
    assert.ok(error instanceof SaldoError);
    assert.equal(error.message, "Pluggy did not accept the Client ID and Client Secret.");
    assert.deepEqual(error.details, { code: "PLUGGY_AUTH_FAILED (HTTP 401)", status: 401 });
    let status = await run.service.status();
    assert.deepEqual([status.lastRun, status.lastSuccessAt, status.nextRunAt], [{ at: "2026-08-17T12:00:00.000Z", ok: false, error: "Pluggy did not accept the Client ID and Client Secret.", kind: "credentials" }, null, null]);
    assert.equal(run.rows("SELECT id FROM sync_runs").length, 0, "authentication fails before a run is recorded");

    run.advance(3 * 24 * HOUR);
    await run.service.runIfDue();
    assert.equal(run.pluggy.state.authCalls, 1, "no automatic attempt with the access that was refused");
    seen.push(await run.service.status());

    await run.secrets.set(PLUGGY_SECRET, JSON.stringify(access(["item"], "the-real-secret")));
    status = await run.service.status();
    assert.equal(status.nextRunAt, "2026-08-20T12:00:00.000Z", "new access is tried at once");
    await run.service.runIfDue();
    status = await run.service.status();
    assert.equal(run.pluggy.state.authCalls, 2);
    assert.deepEqual([status.lastRun?.ok, status.lastSuccessAt], [true, "2026-08-20T12:00:00.000Z"]);
    seen.push(...run.changes, status);

    const text = seen.map((value) => (typeof value === "string" ? value : JSON.stringify(value))).join("\n");
    for (const secret of [CLIENT_ID, CLIENT_SECRET, "the-real-secret", API_KEY, "bad secret"]) assert.ok(!text.includes(secret), `${secret} leaked`);
  });

  it("retries with the normal backoff when /auth fails for any reason but refused credentials", async () => {
    const answers: Array<[string, () => Response, string]> = [
      ["timeout", () => new Response("", { status: 408 }), "Pluggy is not responding properly right now (HTTP 408). Try again later."],
      ["limit", () => new Response("", { status: 429 }), "Pluggy is not responding properly right now (HTTP 429). Try again later."],
      ["outage", () => new Response("", { status: 503 }), "Pluggy is not responding properly right now (HTTP 503). Try again later."],
      ["truncated", () => new Response('{"apiKey":', { status: 200 }), "Pluggy sent a reply Saldo could not read. Try again later."],
      ["no key", () => Response.json({ message: "ok" }), "Pluggy sent a reply Saldo could not read. Try again later."],
    ];
    for (const [label, response, message] of answers) {
      const run = harness();
      let failing = true;
      const fetchImpl = run.pluggy.fetchImpl;
      const service = createSyncService({ secrets: run.secrets, openDatabase: () => openDatabase(run.file), settings: { read: async () => null, write: async () => undefined },
        now: () => run.clock.now, fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => failing && String(input).endsWith("/auth") ? response() : fetchImpl(input, init)) as typeof fetch });
      await service.runIfDue();
      let status = await service.status();
      assert.deepEqual([status.lastRun?.ok, status.lastRun?.kind, status.lastRun?.error, status.nextRunAt], [false, "other", message, "2026-08-17T13:00:00.000Z"], label);
      failing = false;
      run.advance(HOUR);
      await service.runIfDue();
      status = await service.status();
      assert.deepEqual([status.lastRun?.ok, status.lastSuccessAt], [true, "2026-08-17T13:00:00.000Z"], label);
    }
  });

  it("keeps the schedule stopped across a restart after wrong credentials, keyed by the access and not holding it", async () => {
    const run = harness();
    run.pluggy.state.secret = "the-real-secret";
    await run.service.runIfDue();
    const restart = () => createSyncService({ secrets: run.secrets, openDatabase: () => openDatabase(run.file), settings: { read: async () => null, write: async () => undefined },
      fetchImpl: run.pluggy.fetchImpl, now: () => run.clock.now });
    run.advance(2 * 24 * HOUR);
    const again = restart();
    const status = await again.status();
    assert.deepEqual([status.lastRun?.kind, status.lastRun?.error, status.lastRun?.at, status.nextRunAt], ["credentials", "Pluggy did not accept the Client ID and Client Secret.", "2026-08-17T12:00:00.000Z", null]);
    await again.runIfDue();
    assert.equal(run.pluggy.state.authCalls, 1, "no attempt with the access that was refused");
    const kept = String(await run.secrets.get("pluggy.refused"));
    assert.match(kept, /^\[\{"fingerprint":"[0-9a-f]{64}","at":"2026-08-17T12:00:00.000Z"\}\]$/);
    for (const value of [CLIENT_ID, CLIENT_SECRET]) assert.ok(!kept.includes(value), `${value} is kept`);

    // New keys are tried at once, and once they work nothing is suspended after the next restart either. The refusal
    // of the old keys stays on record: nothing has shown them to work.
    await run.secrets.set(PLUGGY_SECRET, JSON.stringify(access(["item"], "the-real-secret")));
    await restart().runIfDue();
    assert.equal(run.pluggy.state.authCalls, 2);
    assert.equal(await run.secrets.get("pluggy.refused"), kept);
    run.advance(25 * HOUR);
    assert.equal((await restart().status()).nextRunAt, "2026-08-20T12:00:00.000Z");
    // Back to the refused keys: stopped again, without trying them.
    await run.secrets.set(PLUGGY_SECRET, JSON.stringify(access(["item"])));
    const back = restart();
    await back.runIfDue();
    assert.deepEqual([(await back.status()).nextRunAt, (await back.status()).lastRun?.kind, run.pluggy.state.authCalls], [null, "credentials", 2]);
  });

  it("decides a refusal only on Pluggy's answers about those exact keys", async () => {
    const run = harness();
    run.pluggy.state.secret = "the-real-secret";
    await rejection(run.service.runNow());
    const refusal = await run.secrets.get("pluggy.refused");
    assert.ok(refusal);
    const stopped = async () => { const status = await run.service.status(); return [status.nextRunAt, status.lastRun?.kind]; };
    assert.deepEqual(await stopped(), [null, "credentials"]);

    // Another process syncs later with its own keys: the refusal of these still stands, and is still what is shown.
    const outside = await runTypeScript(run.file, { ...scenario.runs[0], responses: firstRun });
    assert.ok(outside.ok);
    run.advance(3 * 24 * HOUR);
    assert.equal((await run.service.status()).lastSuccessAt, "2026-08-17T12:00:05.500Z");
    assert.deepEqual(await stopped(), [null, "credentials"]);
    await run.service.runIfDue();
    assert.equal(run.pluggy.state.authCalls, 1);
    // The same keys with other Item IDs are the same keys.
    await run.secrets.set(PLUGGY_SECRET, JSON.stringify(access(["item", "item-two"])));
    assert.deepEqual(await stopped(), [null, "credentials"]);
    await run.secrets.set(PLUGGY_SECRET, JSON.stringify(access(["item"])));

    // Testing other keys, refused or accepted, says nothing about these.
    assert.equal((await run.service.testConnection(access(["item"], "a-third-secret"))).ok, false);
    assert.equal(await run.secrets.get("pluggy.refused"), refusal);
    assert.equal((await run.service.testConnection(access(["item"], "the-real-secret"))).ok, true);
    assert.equal(await run.secrets.get("pluggy.refused"), refusal);
    assert.deepEqual(await stopped(), [null, "credentials"]);

    // Pluggy now accepts these very keys, and a test proves it: the refusal is over and the schedule resumes.
    run.pluggy.state.secret = CLIENT_SECRET;
    const changes = run.changes.length;
    assert.deepEqual(await run.service.testConnection(access(["item"])), { ok: true, items: 1 });
    assert.equal(await run.secrets.get("pluggy.refused"), null);
    assert.equal(run.changes.length, changes + 1, "the app hears of it");
    let status = await run.service.status();
    // Due since a day after the other process's sync.
    assert.deepEqual([status.nextRunAt, status.lastRun?.ok], ["2026-08-18T12:00:05.500Z", true]);

    // And a test that the stored keys fail sets it, as a sync would.
    run.pluggy.state.secret = "rotated-again";
    assert.equal((await run.service.testConnection(access(["item"]))).ok, false);
    assert.match(String(await run.secrets.get("pluggy.refused")), /"at":"2026-08-20T12:00:00.000Z"/);
    status = await run.service.status();
    assert.deepEqual([status.nextRunAt, status.lastRun?.kind], [null, "credentials"]);
  });

  it("remembers each pair of keys Pluggy refused, and clears one only on evidence about that pair", async () => {
    const run = harness();
    const restart = () => createSyncService({ secrets: run.secrets, openDatabase: () => openDatabase(run.file), settings: { read: async () => null, write: async () => undefined },
      fetchImpl: run.pluggy.fetchImpl, now: () => run.clock.now });
    const use = (secret: string) => run.secrets.set(PLUGGY_SECRET, JSON.stringify(access(["item"], secret)));
    const stopped = async (service = run.service) => { const status = await service.status(); return [status.nextRunAt, status.lastRun?.kind]; };
    run.pluggy.state.secret = "the-real-secret";
    // Keys A refused, then keys B refused.
    await rejection(run.service.runNow());
    await use("secret-b");
    await rejection(run.service.runNow());
    assert.equal(run.pluggy.state.authCalls, 2);
    // Back to A, which nothing has shown to work: still stopped, and not tried. Then B again.
    await use(CLIENT_SECRET);
    run.advance(3 * 24 * HOUR);
    assert.deepEqual(await stopped(), [null, "credentials"]);
    await run.service.runIfDue();
    await use("secret-b");
    await run.service.runIfDue();
    assert.equal(run.pluggy.state.authCalls, 2, "neither pair is tried again on its own");
    // Both survive a restart.
    const again = restart();
    await again.runIfDue();
    await use(CLIENT_SECRET);
    await again.runIfDue();
    assert.equal(run.pluggy.state.authCalls, 2);
    assert.equal(JSON.parse(String(await run.secrets.get("pluggy.refused"))).length, 2);
    // Pluggy now accepts A, and a test proves it: A runs again, and B stays refused.
    run.pluggy.state.secret = CLIENT_SECRET;
    assert.deepEqual(await again.testConnection(access(["item"])), { ok: true, items: 1 });
    assert.equal(JSON.parse(String(await run.secrets.get("pluggy.refused"))).length, 1);
    await again.runIfDue();
    assert.equal((await again.status()).lastRun?.ok, true);
    await use("secret-b");
    assert.deepEqual(await stopped(again), [null, "credentials"]);
    // Only so many are kept: past that, the oldest refusal is forgotten and those keys are tried once more.
    run.pluggy.state.secret = "the-real-secret";
    for (let index = 0; index < 10; index++) { await use(`secret-${index}`); await rejection(again.runNow()); }
    const kept = JSON.parse(String(await run.secrets.get("pluggy.refused"))) as unknown[];
    assert.equal(kept.length, 10);
    await use("secret-b");
    const calls = run.pluggy.state.authCalls;
    run.advance(25 * HOUR);
    await again.runIfDue();
    assert.equal(run.pluggy.state.authCalls, calls + 1, "the oldest refusal, B's, was forgotten");
    // Refused again, B is now the newest, which leaves the then oldest out instead; the rest still stand.
    await use("secret-9");
    await again.runIfDue();
    assert.equal(run.pluggy.state.authCalls, calls + 1, "a newer one still stands");
    assert.equal(JSON.parse(String(await run.secrets.get("pluggy.refused"))).length, 10);
  });

  it("does not try refused keys that replaced the stored ones after a scheduled run was found due", async () => {
    const run = harness();
    run.pluggy.state.secret = "the-real-secret";
    // Keys B are refused; then keys A are stored, never tried, and due.
    await run.secrets.set(PLUGGY_SECRET, JSON.stringify(access(["item"], "secret-b")));
    await rejection(run.service.runNow());
    assert.equal(run.pluggy.state.authCalls, 1);
    const keysA = JSON.stringify(access(["item"])), keysB = JSON.stringify(access(["item"], "secret-b"));
    // Settings saves B again between the scheduler's look at the stored keys and the run reading them.
    let reads = 0;
    const secrets: SecretStore = { ...run.secrets, get: async (name) => name === PLUGGY_SECRET ? (reads++ === 0 ? keysA : keysB) : run.secrets.get(name) };
    const service = createSyncService({ secrets, openDatabase: () => openDatabase(run.file), settings: { read: async () => null, write: async () => undefined },
      fetchImpl: run.pluggy.fetchImpl, now: () => run.clock.now });
    await service.runIfDue();
    assert.ok(reads >= 2, "the run read the keys again");
    assert.equal(run.pluggy.state.authCalls, 1, "the refused keys were not sent to Pluggy");
  });

  it("gives someone who asks their try when the scheduled run they joined left refused keys untried", async () => {
    const run = harness();
    run.pluggy.state.secret = "the-real-secret";
    await run.secrets.set(PLUGGY_SECRET, JSON.stringify(access(["item"], "secret-b")));
    await rejection(run.service.runNow());
    const keysA = JSON.stringify(access(["item"])), keysB = JSON.stringify(access(["item"], "secret-b"));
    // The scheduled run finds A due, then waits on its own read of the keys, which by then are B again.
    let reads = 0, reading: () => void = () => undefined, release: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { reading = resolve; }), gate = new Promise<void>((resolve) => { release = resolve; });
    const secrets: SecretStore = { ...run.secrets, get: async (name) => {
      if (name !== PLUGGY_SECRET) return run.secrets.get(name);
      if (reads++ === 0) return keysA;
      if (reads === 2) { reading(); await gate; }
      return keysB;
    } };
    const service = createSyncService({ secrets, openDatabase: () => openDatabase(run.file), settings: { read: async () => null, write: async () => undefined },
      fetchImpl: run.pluggy.fetchImpl, now: () => run.clock.now });
    const scheduled = service.runIfDue();
    await started;
    const asked = service.runNow();
    release();
    await scheduled;
    await rejection(asked);
    assert.equal(run.pluggy.state.authCalls, 2, "the request tried the keys once; the scheduled run did not");
  });

  it("reads a refusal kept on its own, as before there could be several", async () => {
    const run = harness();
    run.pluggy.state.secret = "the-real-secret";
    await rejection(run.service.runNow());
    const [refusal] = JSON.parse(String(await run.secrets.get("pluggy.refused"))) as unknown[];
    await run.secrets.set("pluggy.refused", JSON.stringify(refusal));
    const restarted = createSyncService({ secrets: run.secrets, openDatabase: () => openDatabase(run.file), settings: { read: async () => null, write: async () => undefined }, fetchImpl: run.pluggy.fetchImpl, now: () => run.clock.now });
    run.advance(3 * 24 * HOUR);
    await restarted.runIfDue();
    assert.equal(run.pluggy.state.authCalls, 1);
    assert.equal((await restarted.status()).lastRun?.kind, "credentials");
  });

  it("does not take a store that failed to answer for one that holds nothing, and asks it again", async () => {
    const run = harness();
    run.pluggy.state.secret = "the-real-secret";
    await rejection(run.service.runNow());
    run.pluggy.state.down = true;
    run.advance(HOUR);
    await rejection(run.service.runNow());
    run.pluggy.state.down = false;
    const before = { refused: await run.secrets.get("pluggy.refused"), failures: await run.secrets.get("pluggy.failures") };
    assert.ok(before.refused && before.failures);
    // The store fails to answer for what was kept, as a vault can for a moment after launch.
    let failing = true;
    const secrets: SecretStore = {
      get: async (name) => { if (failing && name !== PLUGGY_SECRET) throw new Error("the store did not answer"); return run.secrets.get(name); },
      set: (name, value) => run.secrets.set(name, value), delete: (name) => run.secrets.delete(name),
    };
    const service = createSyncService({ secrets, openDatabase: () => openDatabase(run.file), settings: { read: async () => null, write: async () => undefined }, fetchImpl: run.pluggy.fetchImpl, now: () => run.clock.now });
    run.advance(30 * 24 * HOUR);
    const calls = run.pluggy.state.authCalls;
    await service.runIfDue();
    assert.equal((await service.status()).configured, true);
    assert.equal(run.pluggy.state.authCalls, calls, "not knowing what was refused, nothing runs on its own");
    const refusedNow = await rejection(service.runNow());
    assert.ok(refusedNow instanceof SaldoError);
    assert.equal(refusedNow.message, "Saldo could not read its saved sync state. Try again in a moment.");
    assert.equal(run.pluggy.state.authCalls, calls, "nor when asked to");
    assert.equal((await service.testConnection(access(["item"]))).ok, false, "a test still answers");
    assert.deepEqual({ refused: await run.secrets.get("pluggy.refused"), failures: await run.secrets.get("pluggy.failures") }, before, "and nothing kept is written over");
    // Once the store answers, what it holds counts: the keys are still refused.
    failing = false;
    const status = await service.status();
    assert.deepEqual([status.nextRunAt, status.lastRun?.kind], [null, "credentials"]);
    await service.runIfDue();
    assert.equal(run.pluggy.state.authCalls, calls + 1, "only the test reached Pluggy");
  });

  it("keeps the backoff of a failure that never reached the ledger across a restart, holding no error text", async () => {
    const run = harness();
    const restart = () => createSyncService({ secrets: run.secrets, openDatabase: () => openDatabase(run.file), settings: { read: async () => null, write: async () => undefined },
      fetchImpl: run.pluggy.fetchImpl, now: () => run.clock.now });
    let attempts = 0;
    const fetchImpl = run.pluggy.fetchImpl;
    const counting = (async (input: string | URL | Request, init?: RequestInit) => { attempts++; return fetchImpl(input, init); }) as typeof fetch;
    const restartCounting = () => createSyncService({ secrets: run.secrets, openDatabase: () => openDatabase(run.file), settings: { read: async () => null, write: async () => undefined }, fetchImpl: counting, now: () => run.clock.now });
    run.pluggy.state.down = true;
    await run.service.runIfDue();
    assert.equal(run.rows("SELECT id FROM sync_runs").length, 0, "it never reached the ledger");
    const kept = String(await run.secrets.get("pluggy.failures"));
    assert.deepEqual(JSON.parse(kept), [{ at: "2026-08-17T12:00:00.000Z", error: "Could not reach Pluggy. Check the internet connection and try again.", kind: "network" }]);
    for (const value of [CLIENT_ID, CLIENT_SECRET, "fetch failed"]) assert.ok(!kept.includes(value), `${value} is kept`);

    run.advance(HOUR / 2);
    let again = restartCounting();
    let status = await again.status();
    assert.deepEqual([status.lastRun?.kind, status.lastRun?.at, status.nextRunAt], ["network", "2026-08-17T12:00:00.000Z", "2026-08-17T13:00:00.000Z"]);
    await again.runIfDue();
    assert.equal(attempts, 0, "no attempt inside the hour, restart or not");
    run.advance(HOUR / 2);
    again = restartCounting();
    await again.runIfDue();
    assert.equal(attempts, 1, "the retry after an hour");
    // Two failures in a row: the normal interval, also after a restart.
    assert.equal((await restart().status()).nextRunAt, "2026-08-18T13:00:00.000Z");

    run.pluggy.state.down = false;
    run.advance(24 * HOUR);
    await restart().runIfDue();
    status = await restart().status();
    assert.deepEqual([status.lastRun?.ok, status.lastSuccessAt], [true, "2026-08-18T13:00:00.000Z"]);
    assert.equal(await run.secrets.get("pluggy.failures"), null, "a success clears them");
  });

  it("syncs at once when the last success is in the future, as after a clock correction, and backs off after a failure", async () => {
    const run = harness();
    const db = openDatabase(run.file);
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES (?, ?, 'completed', '[\"item\"]')").run("2030-01-01T00:00:00+00:00", "2030-01-01T00:00:05+00:00");
    db.close();
    assert.equal((await run.service.status()).nextRunAt, "2026-08-17T12:00:00.000Z");
    run.pluggy.state.down = true;
    await run.service.runIfDue();
    assert.equal(run.pluggy.state.authCalls, 0, "the network was down before /auth answered");
    assert.equal((await run.service.status()).nextRunAt, "2026-08-17T13:00:00.000Z", "a failure since still backs off");
    run.pluggy.state.down = false;
    run.advance(HOUR);
    await run.service.runIfDue();
    assert.equal((await run.service.status()).lastRun?.ok, true);
  });

  it("retries after a failure stamped in the future, and backs off from the failures that follow, across days of polls", async () => {
    const run = harness();
    let attempts = 0;
    const down = run.pluggy.fetchImpl;
    const service = createSyncService({ secrets: run.secrets, openDatabase: () => openDatabase(run.file), settings: { read: async () => null, write: async () => undefined }, now: () => run.clock.now,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => { if (String(input).endsWith("/auth")) attempts++; return down(input, init); }) as typeof fetch });
    const db = openDatabase(run.file);
    // Another writer's failure under a clock nine days ahead.
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json, error) VALUES (?, ?, 'failed', '[\"item\"]', 'PLUGGY_UNREACHABLE')").run("2026-08-26T00:00:00+00:00", "2026-08-26T00:00:01+00:00");
    db.close();
    run.pluggy.state.down = true;
    const deadlines: Array<string | null> = [];
    for (let hour = 0; hour < 72; hour += 1) {
      await service.runIfDue();
      deadlines.push((await service.status()).nextRunAt);
      run.advance(HOUR);
    }
    // At once, then a day after each failure that followed: never a deadline that moves with the clock.
    assert.equal(attempts, 3);
    assert.deepEqual([...new Set(deadlines)], ["2026-08-18T12:00:00.000Z", "2026-08-19T12:00:00.000Z", "2026-08-20T12:00:00.000Z"]);
    const status = await service.status();
    assert.deepEqual([status.lastRun?.at, status.lastRun?.kind], ["2026-08-19T12:00:00.000Z", "network"], "the latest failure shown is this clock's");
  });

  it("waits an hour after an HTTP failure, then the normal interval", async () => {
    const run = harness();
    await run.service.runNow();
    const failing = { ...oneItem(), "/items/item": { status: 503, headers: { "Retry-After": "0" }, body: { message: "upstream trouble for Fulana Exemplo" } } };
    run.pluggy.answer(failing);
    run.advance(24 * HOUR);
    await run.service.runIfDue();
    let status = await run.service.status();
    assert.deepEqual(status.lastRun, { at: "2026-08-18T12:00:00.000Z", ok: false, error: "Pluggy is not responding properly right now (HTTP 503). Try again later.", kind: "other" });
    assert.equal(status.lastSuccessAt, "2026-08-17T12:00:00.000Z");
    assert.equal(status.nextRunAt, "2026-08-18T13:00:00.000Z");
    assert.deepEqual(run.changes.slice(-2).map((change) => [change.running, change.lastRun?.ok]), [[true, true], [false, false]]);

    const auths = run.pluggy.state.authCalls;
    run.advance(HOUR / 2);
    await run.service.runIfDue();
    assert.equal(run.pluggy.state.authCalls, auths, "still inside the hour");
    run.advance(HOUR / 2);
    await run.service.runIfDue();
    assert.equal(run.pluggy.state.authCalls, auths + 1, "the one retry after an hour");
    status = await run.service.status();
    assert.equal(status.nextRunAt, "2026-08-19T13:00:00.000Z", "a repeated failure waits the normal interval");

    const error = await rejection(run.service.runNow());
    assert.ok(error instanceof SaldoError);
    assert.equal(error.message, "Pluggy is not responding properly right now (HTTP 503). Try again later.");
    assert.ok(!JSON.stringify([error.message, error.details, run.changes]).includes("Fulana"));

    run.pluggy.answer(oneItem());
    run.advance(24 * HOUR);
    await run.service.runIfDue();
    status = await run.service.status();
    assert.deepEqual([status.lastRun?.ok, status.lastSuccessAt, status.nextRunAt], [true, "2026-08-19T13:00:00.000Z", "2026-08-20T13:00:00.000Z"]);
  });

  it("records a failure to reach Pluggy and backs off without throwing from runIfDue", async () => {
    const run = harness();
    run.pluggy.state.down = true;
    await run.service.runIfDue();
    const status = await run.service.status();
    assert.deepEqual([status.lastRun?.error, status.lastRun?.kind, status.nextRunAt], ["Could not reach Pluggy. Check the internet connection and try again.", "network", "2026-08-17T13:00:00.000Z"]);
  });

  it("reports status on a ledger that does not exist yet", async () => {
    const file = path.join(scratch, "not-yet", "nested", "finance.db");
    const run = harness({ file, secrets: memorySecretStore() });
    assert.deepEqual(await run.service.status(), { configured: false, running: false, lastRun: null, lastSuccessAt: null, nextRunAt: null, schedule: { kind: "interval", hours: 24 } });
  });

  it("reflects runs made outside the service, a sync another process holds, and hides legacy error text", async () => {
    const run = harness({ responses: firstRun, secrets: stored(access(["item-alpha", "item-beta"])) });
    const outside = await runTypeScript(run.file, { ...scenario.runs[0], responses: firstRun });
    assert.ok(outside.ok);
    let status = await run.service.status();
    assert.deepEqual(status.lastRun, { at: "2026-08-17T12:00:05.500Z", ok: true });
    assert.equal(status.lastSuccessAt, "2026-08-17T12:00:05.500Z");
    assert.equal(status.nextRunAt, "2026-08-18T12:00:05.500Z");

    const db = connectDatabase(run.file);
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json, error) VALUES (?, ?, 'failed', '[]', ?)").run("2026-08-17T13:00:00+00:00", "2026-08-17T13:00:01+00:00", "HTTP 500: {\"message\": \"error for Fulana Exemplo\"}");
    db.close();
    status = await run.service.status();
    assert.deepEqual(status.lastRun, { at: "2026-08-17T13:00:01.000Z", ok: false, error: "The sync failed; nothing was imported.", kind: "other" });
    assert.equal(status.nextRunAt, "2026-08-18T12:00:05.500Z");

    const other = await lockProcess(run.file);
    assert.equal(other.first, "held");
    run.advance(2 * 24 * HOUR);
    status = await run.service.status();
    assert.equal(status.running, true);
    await run.service.runIfDue();
    assert.equal(run.pluggy.state.authCalls, 0, "the other process's sync counts as this one's turn");
    await assert.rejects(run.service.runNow(), (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT" && error.message === `Another sync of this database is running (process ${other.pid}).`);
    assert.equal(run.rows("SELECT id FROM sync_runs WHERE status='running'").length, 0, "the refused run marked nothing");
    assert.equal(liveSyncLockHolder(run.file)?.pid, other.pid, "and left the other process's lock alone");
    await other.kill();
    status = await run.service.status();
    assert.equal(status.running, false, "a holder that died holds nothing");
    assert.deepEqual([status.lastRun?.ok, status.lastRun?.kind, status.lastRun?.error], [false, "busy", "Another sync of this ledger was running. Saldo will try again later."]);
    await run.service.runNow();
    assert.equal((await run.service.status()).lastRun?.ok, true);
    // Its own run released the lock as it ended.
    const next = await lockProcess(run.file);
    assert.equal(next.first, "held");
    await next.kill();
  });

  it("says why a run failed, and maps what a run recorded outside the service still tells", async () => {
    const run = harness({ responses: { ...oneItem(), "/items/item": { status: 404, body: { message: "no item for Fulana Exemplo" } } } });
    await rejection(run.service.runNow());
    let status = await run.service.status();
    assert.deepEqual(status.lastRun, { at: "2026-08-17T12:00:00.000Z", ok: false, error: "Pluggy could not find the Item ID. Check that it was copied in full.", kind: "item" });
    assert.deepEqual(run.rows<{ error: string }>("SELECT error FROM sync_runs").map((row) => row.error), ["PLUGGY_HTTP_ERROR (HTTP 404)"]);

    const recorded = (error: string) => {
      run.advance(HOUR);
      const db = connectDatabase(run.file);
      try { db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json, error) VALUES (?, ?, 'failed', '[]', ?)").run(run.clock.now.toISOString(), run.clock.now.toISOString(), error); } finally { db.close(); }
      return run.service.status();
    };
    const seen: unknown[] = [];
    for (const error of ["PLUGGY_AUTH_FAILED (HTTP 401)", "PLUGGY_AUTH_FAILED (HTTP 503)", "PLUGGY_UNREACHABLE", "PLUGGY_HTTP_ERROR (HTTP 404)", "SQLITE_BUSY", "LEGACY_ERROR_TEXT_HIDDEN"]) {
      status = await recorded(error);
      seen.push([status.lastRun?.kind, status.lastRun?.error]);
    }
    assert.deepEqual(seen, [
      ["credentials", "Pluggy did not accept the Client ID and Client Secret."],
      ["other", "Pluggy is not responding properly right now (HTTP 503). Try again later."],
      ["network", "Could not reach Pluggy. Check the internet connection and try again."],
      // Without the endpoint, a 404 cannot be pinned on an Item ID.
      ["other", "Pluggy refused a request (HTTP 404). Try again later."],
      ["other", "The sync failed; nothing was imported."],
      ["other", "The sync failed; nothing was imported."],
    ]);
    run.pluggy.answer(oneItem());
    assert.equal((await run.service.runNow()).lastRun?.kind, undefined, "a run that succeeds carries no failure");
  });

  it("persists a valid schedule, refuses anything else, and runs nothing when off", async () => {
    const run = harness();
    await assert.rejects(run.service.setSchedule({ kind: "interval", hours: 1 } as unknown as SyncSchedule), (error: unknown) => error instanceof SaldoError && error.code === "VALIDATION_ERROR");
    assert.equal(run.schedule(), null);
    let status = await run.service.setSchedule({ kind: "interval", hours: 6 });
    assert.deepEqual([status.schedule, run.schedule(), run.changes.at(-1)?.schedule], [{ kind: "interval", hours: 6 }, { kind: "interval", hours: 6 }, { kind: "interval", hours: 6 }]);
    status = await run.service.setSchedule({ kind: "off" });
    assert.equal(status.nextRunAt, null);
    await run.service.runIfDue();
    assert.equal(run.pluggy.state.authCalls, 0);
    status = await run.service.runNow();
    assert.equal(status.lastRun?.ok, true, "a manual run still works when the schedule is off");
  });

  it("falls back to the daily default when the stored schedule is unreadable", async () => {
    const run = harness({ schedule: { kind: "interval", hours: 48 } as unknown as SyncSchedule });
    assert.deepEqual((await run.service.status()).schedule, { kind: "interval", hours: 24 });
  });
});

describe("sync service connection test", () => {
  const responses = { ...oneItem("item-one"), "/items/item-missing": { status: 404, body: { message: "no item item-missing for Fulana Exemplo" } } };

  it("accepts working access without syncing or storing anything", async () => {
    const secrets = memorySecretStore();
    const run = harness({ responses, secrets });
    assert.deepEqual(await run.service.testConnection(access(["item-one", " item-one "])), { ok: true, items: 1 });
    assert.equal(await secrets.get(PLUGGY_SECRET), null);
    assert.deepEqual(run.pluggy.state.requests.map((request) => request.key), ["/items/item-one"]);
    assert.ok(!fs.existsSync(run.file), "the ledger is not touched");
    assert.deepEqual(run.changes, []);
  });

  it("tells wrong credentials, an unknown Item and an unreachable Pluggy apart, without echoing either", async () => {
    const run = harness({ responses });
    run.pluggy.state.secret = "the-real-secret";
    const wrong = await run.service.testConnection(access(["item-one"]));
    run.pluggy.state.secret = CLIENT_SECRET;
    const unknownOfTwo = await run.service.testConnection(access(["item-one", "item-missing"]));
    const unknownAlone = await run.service.testConnection(access(["item-missing"]));
    run.pluggy.state.down = true;
    const unreachable = await run.service.testConnection(access(["item-one"]));
    const incomplete = await run.service.testConnection({ clientId: CLIENT_ID, clientSecret: " ", itemIds: ["item-one"] });
    assert.deepEqual([wrong, unknownOfTwo, unknownAlone, unreachable, incomplete], [
      { ok: false, error: "Pluggy did not accept the Client ID and Client Secret." },
      { ok: false, error: "Pluggy could not find Item ID 2 of 2. Check that it was copied in full." },
      { ok: false, error: "Pluggy could not find the Item ID. Check that it was copied in full." },
      { ok: false, error: "Could not reach Pluggy. Check the internet connection and try again." },
      { ok: false, error: "Enter the Client ID, the Client Secret and at least one Item ID." },
    ]);
    const text = JSON.stringify([wrong, unknownOfTwo, unknownAlone, unreachable]);
    for (const value of [CLIENT_ID, CLIENT_SECRET, "item-missing", "Fulana"]) assert.ok(!text.includes(value), `${value} leaked`);
  });
});
