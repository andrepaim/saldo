import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { openEngineDatabase } from "@saldo/engine/database";
import { INVENTED_SECRET, INVENTED_TOKEN } from "./host-fakes.js";

// The Pluggy secret must never leave the secret store through the API: not in a response body or header, and not in
// a log line, whatever the route and however the request fails. Chat questions and answers must not reach the log
// either. The server logs only when it owns its database file, so it runs in a child process whose stdout is read.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The child scripts import by file URL: in a bare Windows path the drive letter would be read as a URL scheme.
const QUESTION = "InventedQuestionQx", ANSWER = "InventedAnswerQx", THROWN = "InventedThrownQx", EVENT_ERROR = "InventedEventErrorQx", HISTORY = "InventedHistoryQx";

describe("host routes: secrets and logging", () => {
  it("keeps the Pluggy secret out of every response and log line, and chat text out of the log", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-host-log-"));
    try {
      const databasePath = path.join(dir, "finance.db");
      openEngineDatabase(databasePath).close();
      const script = path.join(dir, "run.mts");
      fs.writeFileSync(script, `
import http from "node:http";
const { createApp } = await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "src", "app.ts")).href)});
const { fakeHost, INVENTED_CLIENT_ID, INVENTED_SECRET, INVENTED_TOKEN } = await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "test", "host-fakes.ts")).href)});
const fakes = fakeHost();
let aborted;
const cancelled = new Promise((resolve) => { aborted = resolve; });
fakes.assistant.state.script = async function* ({ question, history, signal }) {
  const said = question + " " + history.map((message) => message.text).join(" ");
  if (question.includes("throw")) throw new Error(${JSON.stringify(THROWN)} + " " + said);
  if (question.includes("fail")) { yield { type: "text", delta: ${JSON.stringify(ANSWER)} }; yield { type: "error", code: "rejected", message: ${JSON.stringify(EVENT_ERROR)} + " " + said }; return; }
  if (question.includes("leave")) { signal.addEventListener("abort", () => aborted()); yield { type: "text", delta: ${JSON.stringify(ANSWER)} }; await new Promise((resolve) => signal.addEventListener("abort", resolve)); throw new Error(${JSON.stringify(THROWN)} + " " + said); }
  yield { type: "tool", name: "invented_tool", status: "started" };
  yield { type: "text", delta: ${JSON.stringify(ANSWER)} + " " + said };
  yield { type: "done" };
};
const app = await createApp({ databasePath: ${JSON.stringify(databasePath)}, frontend: false, host: fakes.host });
const auth = { "x-saldo-token": INVENTED_TOKEN, "x-saldo-request": "1" };
const secret = INVENTED_SECRET;
const responses = [];
const send = async (method, url, payload, headers = auth) => {
  const response = await app.inject({ method, url, headers, ...(payload === undefined ? {} : typeof payload === "string" ? { payload, headers: { ...headers, "content-type": "application/json" } } : { payload }) });
  responses.push({ method, url, statusCode: response.statusCode, headers: response.headers, body: response.body });
  return response;
};
const question = (text) => ({ question: ${JSON.stringify(QUESTION)} + " " + text, history: [{ role: "user", text: ${JSON.stringify(HISTORY)} }], connectionId: "invented-connection-1" });

await send("PUT", "/api/settings/pluggy", { clientId: INVENTED_CLIENT_ID, clientSecret: secret, itemIds: "item-a\\nitem-b" });
await send("GET", "/api/settings/pluggy");
await send("GET", "/api/host");
await send("GET", "/api/sync");
await send("POST", "/api/settings/pluggy/test", {});
await send("POST", "/api/settings/pluggy/test", { clientSecret: secret });
await send("POST", "/api/settings/pluggy/test", { clientSecret: "invented-wrong-secret" });
await send("PUT", "/api/settings/pluggy", { clientId: INVENTED_CLIENT_ID, itemIds: ["item-c"] });
await send("PUT", "/api/settings/pluggy", { clientId: INVENTED_CLIENT_ID, clientSecret: secret, itemIds: "item a" });
await send("PUT", "/api/settings/pluggy", { clientId: INVENTED_CLIENT_ID, clientSecret: secret.repeat(40), itemIds: ["item-a"] });
await send("PUT", "/api/settings/pluggy", { clientId: secret, clientSecret: 5, itemIds: ["item-a"] });
await send("PUT", "/api/settings/pluggy", '{"clientId":"' + INVENTED_CLIENT_ID + '","clientSecret":"' + secret + '",');
await send("POST", "/api/settings/pluggy/test", { clientSecret: secret, itemIds: ["your-" + secret] });
await send("PUT", "/api/settings/pluggy", { clientId: INVENTED_CLIENT_ID, clientSecret: secret, itemIds: ["item-a"] }, { "x-saldo-request": "1" });
await send("PUT", "/api/settings/pluggy", { clientId: INVENTED_CLIENT_ID, clientSecret: secret, itemIds: ["item-a"] }, { "x-saldo-token": INVENTED_TOKEN });
await send("PUT", "/api/settings/start-at-login", { on: true });
await send("PUT", "/api/sync/schedule", { kind: "interval", hours: 12 });
await send("PUT", "/api/sync/schedule", { kind: "interval", hours: 5 });
await send("POST", "/api/sync/run");
fakes.sync.end("Pluggy refused " + secret);
await new Promise((resolve) => setImmediate(resolve));
await send("GET", "/api/sync");
await send("GET", "/api/assistant");
await send("POST", "/api/assistant/connect");
await send("POST", "/api/assistant/cancel-connect");
await send("POST", "/api/assistant/model", { id: "invented-model-a" });
await send("POST", "/api/assistant/model", { id: "invented-model-z" });
await send("POST", "/api/assistant/disconnect");
await send("POST", "/api/assistant/turns", question("answer"));
await send("POST", "/api/assistant/turns", question("fail"));
await send("POST", "/api/assistant/turns", question("throw"));
await send("POST", "/api/assistant/turns", { question: ${JSON.stringify(QUESTION)}.repeat(500) });
await send("POST", "/api/assistant/turns", { question: ${JSON.stringify(QUESTION)}, history: [{ role: "system", text: ${JSON.stringify(HISTORY)} }] });
await send("POST", "/api/assistant/turns", '{"question":"' + ${JSON.stringify(QUESTION)} + '"');
// A stored value that does not parse is never quoted back.
await fakes.secrets.set("pluggy", '{"clientId":"x","clientSecret":"' + secret + '"');
await send("GET", "/api/settings/pluggy");
await send("POST", "/api/settings/pluggy/test", { clientId: INVENTED_CLIENT_ID, clientSecret: secret, itemIds: [] });
await send("DELETE", "/api/settings/pluggy");

// A client that leaves mid-answer.
await app.listen({ host: "127.0.0.1", port: 0 });
const port = app.server.address().port;
await new Promise((resolve, reject) => {
  const client = http.request({ host: "127.0.0.1", port, method: "POST", path: "/api/assistant/turns", headers: { ...auth, host: "127.0.0.1:" + port, "content-type": "application/json" } }, (response) => {
    response.once("data", () => { client.destroy(); resolve(); });
  });
  client.on("error", (error) => { if (!client.destroyed) reject(error); });
  client.end(JSON.stringify(question("leave")));
});
await cancelled;
await new Promise((resolve) => setTimeout(resolve, 50));
await app.close();
process.stderr.write("RESPONSES " + JSON.stringify(responses) + "\\n");
`);
      const result = spawnSync(process.execPath, ["--import", "tsx", script], { cwd: repoRoot, encoding: "utf8", timeout: 60_000, env: { ...process.env, SALDO_HOME: dir } });
      assert.equal(result.status, 0, result.stderr);
      const line = result.stderr.split("\n").find((entry) => entry.startsWith("RESPONSES "));
      assert.ok(line, result.stderr);
      const responses = JSON.parse(line.slice("RESPONSES ".length)) as Array<{ method: string; url: string; statusCode: number; headers: Record<string, unknown>; body: string }>;
      assert.deepEqual(responses.map((response) => response.statusCode),
        [200, 200, 200, 200, 200, 200, 200, 200, 400, 400, 400, 400, 400, 401, 403, 200, 200, 400, 202, 200, 200, 200, 200, 200, 400, 200, 200, 200, 200, 400, 400, 400, 200, 200, 200]);

      // The secret appears in no response, no header and no log line.
      for (const response of responses) {
        assert.ok(!JSON.stringify(response).includes(INVENTED_SECRET), `${response.method} ${response.url} returned the secret`);
      }
      // Nor the token, the question, the history or anything the model said: not on stdout, where the log goes, and not
      // on stderr, apart from the line this test reads the responses from.
      const streams = { stdout: result.stdout, stderr: result.stderr.split("\n").filter((entry) => !entry.startsWith("RESPONSES ")).join("\n") };
      for (const value of [INVENTED_SECRET, INVENTED_TOKEN, QUESTION, HISTORY, ANSWER, THROWN, EVENT_ERROR]) {
        for (const [name, text] of Object.entries(streams)) assert.ok(!text.includes(value), `${value} reached ${name}`);
      }
      // The chat text did reach the client, so its absence from the log means something.
      assert.ok(responses.some((response) => response.body.includes(ANSWER) && response.body.includes(QUESTION)));

      const entries = result.stdout.split("\n").filter(Boolean).map((entry) => JSON.parse(entry) as Record<string, unknown>);
      const pick = ({ level, msg, route, code, statusCode }: Record<string, unknown>) => ({ level, msg, route, code, statusCode });
      assert.deepEqual(entries.filter((entry) => Number(entry.level) >= 40).map(pick), [
        { level: 40, msg: "Request rejected", route: "/api/settings/pluggy", code: "VALIDATION_ERROR", statusCode: 400 },
        { level: 40, msg: "Request rejected", route: "/api/settings/pluggy", code: "ZodError", statusCode: 400 },
        { level: 40, msg: "Request rejected", route: "/api/settings/pluggy", code: "ZodError", statusCode: 400 },
        { level: 40, msg: "Request rejected", route: "/api/settings/pluggy", code: "FST_ERR_CTP_INVALID_JSON_BODY", statusCode: 400 },
        { level: 40, msg: "Request rejected", route: "/api/settings/pluggy/test", code: "VALIDATION_ERROR", statusCode: 400 },
        { level: 40, msg: "Rejected request", route: undefined, code: "UNAUTHORIZED", statusCode: undefined },
        { level: 40, msg: "Rejected request", route: undefined, code: undefined, statusCode: undefined },
        { level: 40, msg: "Request rejected", route: "/api/sync/schedule", code: "ZodError", statusCode: 400 },
        { level: 40, msg: "Sync run failed", route: "/api/sync/run", code: "UNEXPECTED_ERROR", statusCode: undefined },
        { level: 40, msg: "Request rejected", route: "/api/assistant/model", code: "VALIDATION_ERROR", statusCode: 400 },
        { level: 50, msg: "Assistant turn failed", route: "/api/assistant/turns", code: "TURN_FAILED", statusCode: 200 },
        { level: 40, msg: "Request rejected", route: "/api/assistant/turns", code: "ZodError", statusCode: 400 },
        { level: 40, msg: "Request rejected", route: "/api/assistant/turns", code: "ZodError", statusCode: 400 },
        { level: 40, msg: "Request rejected", route: "/api/assistant/turns", code: "FST_ERR_CTP_INVALID_JSON_BODY", statusCode: 400 },
      ], result.stdout);
      // Nothing is logged with an error object, a URL or a body; a client that left is not a failure.
      assert.ok(entries.every((entry) => entry.err === undefined && entry.url === undefined && entry.req === undefined && entry.body === undefined), result.stdout);
      assert.doesNotMatch(result.stdout + result.stderr, /already sent|premature|ERR_STREAM/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
