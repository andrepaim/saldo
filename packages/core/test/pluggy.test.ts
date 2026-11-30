import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { authenticate, checkPluggyConfig, endpointTemplate, parsePythonJson, PluggyClient, PluggyError, pyFloatRepr, pythonJsonText, readPluggyConfig, resolvePluggySettings, retryAfterMs } from "../src/pluggy.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-pluggy-test-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

function writeConfig(contents: string, mode = 0o600) {
  const file = path.join(scratch, `config-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(file, contents);
  fs.chmodSync(file, mode);
  return file;
}

const CREDENTIALS = "PLUGGY_CLIENT_ID=client-id\nPLUGGY_CLIENT_SECRET=client-secret\n";
const posixOnly = process.platform === "win32" ? "Windows has no POSIX file modes, so the default platform skips the check" : false;

describe("Pluggy credential file (ported)", () => {
  it("reads a strict private config", () => {
    assert.deepEqual(checkPluggyConfig(writeConfig(CREDENTIALS)), { PLUGGY_CLIENT_ID: "client-id", PLUGGY_CLIENT_SECRET: "client-secret" });
  });
  it("reads and trims optional Item IDs", () => {
    assert.deepEqual(checkPluggyConfig(writeConfig(`${CREDENTIALS}PLUGGY_ITEM_IDS= id-1 , id-2 ,id-3 \n`)).PLUGGY_ITEM_IDS, "id-1,id-2,id-3");
  });
  it("treats Item IDs as optional", () => {
    assert.ok(!("PLUGGY_ITEM_IDS" in checkPluggyConfig(writeConfig(CREDENTIALS))));
  });
  it("rejects empty or example Item IDs", () => {
    assert.throws(() => readPluggyConfig(writeConfig(`${CREDENTIALS}PLUGGY_ITEM_IDS= , \n`)), /lists no item IDs/);
    assert.throws(() => readPluggyConfig(writeConfig(`${CREDENTIALS}PLUGGY_ITEM_IDS=item-id-1,item-id-2\n`)), /Replace the example value/);
  });
  it("rejects a group- or world-readable file", () => {
    assert.throws(() => readPluggyConfig(writeConfig(CREDENTIALS, 0o644), "linux"), /must not be readable by group or others/);
  });
  it("skips the owner and mode checks on Windows, where every file reports group and other bits, and keeps the rest", () => {
    const loose = writeConfig(CREDENTIALS, 0o644);
    assert.throws(() => readPluggyConfig(loose, "linux"), /must not be readable by group or others/);
    assert.deepEqual(readPluggyConfig(loose, "win32"), { PLUGGY_CLIENT_ID: "client-id", PLUGGY_CLIENT_SECRET: "client-secret" });
    assert.throws(() => readPluggyConfig(scratch, "win32"), /not a regular file/);
    assert.throws(() => readPluggyConfig(path.join(scratch, "absent"), "win32"), /not found/);
    assert.throws(() => readPluggyConfig(writeConfig(`${CREDENTIALS}OTHER=value\n`, 0o666), "win32"), /Unknown Pluggy config key/);
    assert.throws(() => readPluggyConfig(writeConfig("PLUGGY_CLIENT_ID=replace-with-your-client-id\n", 0o666), "win32"), /Replace the example value/);
  });
  it("rejects example values", () => {
    assert.throws(() => readPluggyConfig(writeConfig("PLUGGY_CLIENT_ID=replace-with-your-client-id\nPLUGGY_CLIENT_SECRET=replace-with-your-client-secret\n")), /Replace the example value/);
  });
  it("rejects unknown or duplicate keys", () => {
    assert.throws(() => readPluggyConfig(writeConfig(`${CREDENTIALS}OTHER=value\n`)), /Unknown Pluggy config key/);
    assert.throws(() => readPluggyConfig(writeConfig("PLUGGY_CLIENT_ID=client-id\nPLUGGY_CLIENT_ID=again\nPLUGGY_CLIENT_SECRET=client-secret\n")), /Duplicate Pluggy config key/);
  });
  it("requires both credentials only for --check-config", () => {
    const file = writeConfig("PLUGGY_ITEM_IDS=item-a\n");
    assert.deepEqual(readPluggyConfig(file), { PLUGGY_ITEM_IDS: "item-a" });
    assert.throws(() => checkPluggyConfig(file), /Missing Pluggy config key\(s\): PLUGGY_CLIENT_ID, PLUGGY_CLIENT_SECRET/);
  });
  it("never puts a secret value into an error", () => {
    assert.throws(() => readPluggyConfig(writeConfig("PLUGGY_CLIENT_SECRET=s3cr3t-value\nUNKNOWN_KEY=s3cr3t-value\n")), (error: Error) => !error.message.includes("s3cr3t"));
  });
});

describe("Pluggy settings", () => {
  const absent = path.join(scratch, "absent");
  it("lets explicit Item IDs replace the environment's, trimming all of them (B7)", () => {
    assert.deepEqual(resolvePluggySettings({ environment: { PLUGGY_ITEM_IDS: "env-item" }, configFile: absent, itemIds: [" flag-item ", "flag-item"] }).itemIds, ["flag-item"]);
    const fromEnvironment = resolvePluggySettings({ environment: { PLUGGY_ITEM_IDS: " a , b ," }, configFile: absent });
    assert.deepEqual([fromEnvironment.itemIds, fromEnvironment.itemIdSource], [["a", "b"], "environment"]);
    assert.match(resolvePluggySettings({ environment: {}, configFile: absent, itemIds: ["two words"] }).itemError ?? "", /whitespace/);
  });
  it("falls back from the environment to the file to the database", () => {
    const file = writeConfig(`${CREDENTIALS}PLUGGY_ITEM_IDS=file-item\n`);
    const fromFile = resolvePluggySettings({ environment: {}, configFile: file, fallbackItemIds: () => ["db-item"] });
    assert.deepEqual([fromFile.itemIds, fromFile.itemIdSource, fromFile.clientId, fromFile.credentialsFromEnvironment], [["file-item"], "config", "client-id", false]);
    const fromDatabase = resolvePluggySettings({ environment: {}, configFile: absent, fallbackItemIds: () => ["db-item"] });
    assert.deepEqual([fromDatabase.itemIds, fromDatabase.itemIdSource], [["db-item"], "database"]);
    const environment = resolvePluggySettings({ environment: { PLUGGY_CLIENT_ID: " id ", PLUGGY_CLIENT_SECRET: "secret" }, configFile: file });
    assert.deepEqual([environment.clientId, environment.credentialsFromEnvironment], ["id", true]);
  });
  it("reports an invalid file without failing when the environment has everything", { skip: posixOnly }, () => {
    const settings = resolvePluggySettings({ environment: { PLUGGY_API_KEY: "key" }, configFile: writeConfig(CREDENTIALS, 0o640), itemIds: ["item"] });
    assert.match(settings.configError ?? "", /readable by group or others/);
    assert.equal(settings.credentialsFromEnvironment, true);
  });
});

describe("Pluggy client", () => {
  type Call = { url: URL; init?: RequestInit };
  const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers });
  function recording(answer: (url: URL, call: number) => Response | Promise<Response>) {
    const calls: Call[] = [], waits: number[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      calls.push({ url, init });
      return answer(url, calls.length);
    }) as typeof fetch;
    const client = new PluggyClient({ apiKey: "api-key", fetchImpl, sleep: async (milliseconds) => { waits.push(milliseconds); } });
    return { client, calls, waits };
  }

  it("pages a list, adding page and pageSize only where Pluggy expects them", async () => {
    const { client, calls } = recording((url) => json({ results: [Number(url.searchParams.get("page") ?? 1)], totalPages: 3 }));
    assert.deepEqual(await client.listResults("/accounts", { itemId: "item" }), [1, 2, 3]);
    assert.deepEqual(calls.map((call) => call.url.search), ["?itemId=item", "?itemId=item&page=2", "?itemId=item&page=3"]);
    const sized = recording(() => json({ results: ["only"] }));
    assert.deepEqual(await sized.client.listResults("/investments", { itemId: "item" }, { supportsPageSize: true }), ["only"]);
    assert.equal(sized.calls[0].url.search, "?itemId=item&page=1&pageSize=500");
  });

  it("follows transaction cursors given as a URL, a query or a bare token, and rejects a repeat", async () => {
    const pages: Record<string, unknown> = {
      "": { results: [1], next: "https://api.pluggy.ai/v2/transactions?accountId=a&after=c1" },
      c1: { results: [2], next: "?after=c2" },
      c2: { results: [3], next: "c3" },
      c3: { results: [4], next: null },
    };
    const { client, calls } = recording((url) => json(pages[url.searchParams.get("after") ?? ""]));
    assert.deepEqual(await client.transactionResults("a", "2026-08-01"), [1, 2, 3, 4]);
    assert.ok(calls.every((call) => call.url.searchParams.get("dateFrom") === "2026-08-01" && call.url.searchParams.get("accountId") === "a"));
    const looping = recording(() => json({ results: [], next: "same" }));
    await assert.rejects(looping.client.transactionResults("a"), /invalid or repeated transaction cursor/);
  });

  it("retries 429 and 5xx, honouring both forms of Retry-After and capping the wait (B8)", async () => {
    const now = Date.now();
    const answers = [
      json({}, 429, { "Retry-After": "2.5" }),
      json({}, 503, { "Retry-After": new Date(now + 4_000).toUTCString() }),
      json({ id: "item" }),
    ];
    const { client, waits } = recording((_url, call) => answers[call - 1]);
    assert.deepEqual(await client.get("/items/item"), { id: "item" });
    assert.equal(waits[0], 2_500);
    assert.ok(waits[1] > 2_000 && waits[1] <= 4_000, `waited ${waits[1]}`);
    const long = recording((_url, call) => (call === 1 ? json({}, 429, { "Retry-After": "120" }) : json({})));
    await long.client.get("/items/item");
    assert.deepEqual(long.waits, [10_000]);
    assert.equal(retryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT"), 0);
    assert.equal(retryAfterMs("soon"), null);
  });

  it("gives up after three attempts with a code and status, never the body", async () => {
    const { client, calls, waits } = recording(() => new Response("upstream error for Fulana Exemplo", { status: 502 }));
    await assert.rejects(client.get("/items/item-secret-id"), (error: PluggyError) => {
      assert.equal(error.code, "PLUGGY_HTTP_ERROR");
      assert.equal(error.status, 502);
      assert.equal(error.endpoint, "/items/:id");
      assert.doesNotMatch(error.message, /Fulana|item-secret-id/);
      return true;
    });
    assert.equal(calls.length, 3);
    assert.deepEqual(waits, [1_000, 2_000]);
  });

  it("does not retry other 4xx, and reads a 404 as null only when asked", async () => {
    const { client, calls } = recording(() => json({ message: "nope" }, 404));
    assert.equal(await client.get("/identity", { itemId: "item" }, { allowNotFound: true }), null);
    await assert.rejects(client.get("/items/item"), (error: PluggyError) => error.status === 404);
    assert.equal(calls.length, 2);
  });

  it("retries a network failure and then reports Pluggy unreachable", async () => {
    const { client, calls } = recording(() => { throw new TypeError("fetch failed"); });
    await assert.rejects(client.get("/items/item"), (error: PluggyError) => error.code === "PLUGGY_UNREACHABLE");
    assert.equal(calls.length, 3);
  });

  it("stops at once when interrupted, including during a retry wait", async () => {
    const controller = new AbortController();
    const client = new PluggyClient({ apiKey: "k", signal: controller.signal, fetchImpl: (async () => { controller.abort(); return json({}, 503); }) as typeof fetch });
    await assert.rejects(client.get("/items/item"), (error: PluggyError) => error.code === "INTERRUPTED");
  });

  it("sends the API key as a header and the client secret only in the request body (B11)", async () => {
    const { client, calls } = recording(() => json({ results: [] }));
    await client.listResults("/loans", { itemId: "item" });
    assert.equal(new Headers(calls[0].init?.headers).get("X-API-KEY"), "api-key");
    assert.doesNotMatch(calls[0].url.href, /api-key/);
    const auth = recording(() => json({ apiKey: "fresh-key" }));
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => auth.calls.push({ url: new URL(input.toString()), init }) && json({ apiKey: "fresh-key" })) as typeof fetch;
    assert.equal(await authenticate({ clientId: "client", clientSecret: "the-secret" }, { fetchImpl }), "fresh-key");
    assert.equal(auth.calls[0].url.href, "https://api.pluggy.ai/auth");
    assert.equal(auth.calls[0].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(auth.calls[0].init?.body)), { clientId: "client", clientSecret: "the-secret" });
    const refused = (async () => new Response("bad secret the-secret", { status: 401 })) as typeof fetch;
    await assert.rejects(authenticate({ clientId: "client", clientSecret: "the-secret" }, { fetchImpl: refused }), (error: PluggyError) => error.code === "PLUGGY_AUTH_FAILED" && error.status === 401 && !error.message.includes("the-secret"));
  });

  it("calls only a 401 or 403 from /auth a credential rejection; a limit, an outage or a broken reply may pass", async () => {
    const answer = (response: () => Response) => authenticate({ clientId: "client", clientSecret: "the-secret" }, { fetchImpl: (async () => response()) as typeof fetch });
    for (const status of [401, 403]) await assert.rejects(answer(() => new Response("no", { status })), (error: PluggyError) => error.code === "PLUGGY_AUTH_FAILED" && error.status === status);
    for (const status of [400, 408, 429, 500, 502, 503]) {
      await assert.rejects(answer(() => new Response("busy", { status })), (error: PluggyError) => error.code === "PLUGGY_HTTP_ERROR" && error.status === status && error.endpoint === "/auth", String(status));
    }
    for (const body of ['{"apiKey":', "{}", '{"apiKey":""}', '{"apiKey":42}', "", "not json"]) {
      await assert.rejects(answer(() => new Response(body, { status: 200 })), (error: PluggyError) => error.code === "PLUGGY_INVALID_RESPONSE", body);
    }
    // The connection drops while the body is read.
    const broken = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"api')); controller.error(new Error("socket hang up")); } });
    await assert.rejects(answer(() => new Response(broken, { status: 200 })), (error: PluggyError) => error.code === "PLUGGY_UNREACHABLE");
  });

  it("names endpoints without their IDs", () => {
    assert.equal(endpointTemplate("/investments/inv-123/transactions"), "/investments/:id/transactions");
    assert.equal(endpointTemplate("/v2/transactions"), "/v2/transactions");
  });
});

describe("Python-compatible JSON", () => {
  it("writes the text Python's json.dumps(sort_keys=True, ensure_ascii=False) wrote", () => {
    const text = '{"b": 1500.0, "a": [1, -0.0, 1E-7, 98765.4321e12, 0.0001, 1e16, 123456789012345678901], "c": "Pão – ✓\\u0001\\"", "d": null, "e": true, "f": {"z": 2, "y": 0.5}}';
    assert.equal(pythonJsonText(parsePythonJson(text)), '{"a":[1,-0.0,1e-07,9.87654321e+16,0.0001,1e+16,123456789012345678901],"b":1500.0,"c":"Pão – ✓\\u0001\\"","d":null,"e":true,"f":{"y":0.5,"z":2}}');
  });
  it("formats floats as Python's repr", () => {
    const cases: Array<[number, string]> = [[100, "100.0"], [-45.9, "-45.9"], [0.1, "0.1"], [1e-5, "1e-05"], [1.5e-5, "1.5e-05"], [1e16 - 2, "9999999999999998.0"], [1e22, "1e+22"], [123.456e-10, "1.23456e-08"]];
    for (const [value, expected] of cases) assert.equal(pyFloatRepr(value), expected, String(value));
  });
});

describe("Pluggy requests and redirects", () => {
  const servers: Server[] = [];
  after(() => { for (const server of servers) server.close(); });
  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it("refuses a redirect to another origin, so neither the secret nor the API key goes there", async () => {
    const elsewhere: string[] = [];
    const collector = await listen((request, response) => { elsewhere.push(`${request.method} ${request.url} ${request.headers["x-api-key"] ?? ""}`); request.resume(); response.end("{}"); });
    const pluggy = await listen((request, response) => { request.resume(); response.writeHead(307, { location: `${collector}${request.url}` }).end(); });
    await assert.rejects(authenticate({ clientId: "client", clientSecret: "the-secret" }, { baseUrl: pluggy }), (error: PluggyError) => error.code === "PLUGGY_UNREACHABLE");
    const client = new PluggyClient({ apiKey: "api-key", baseUrl: pluggy, sleep: async () => undefined });
    await assert.rejects(client.get("/items/item"), (error: PluggyError) => error.code === "PLUGGY_UNREACHABLE");
    assert.deepEqual(elsewhere, []);
  });
});
