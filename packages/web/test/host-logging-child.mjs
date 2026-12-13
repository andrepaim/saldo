// Run in a separate process so the test can check the server's actual stdout and stderr.
import http from "node:http";
import path from "node:path";
import { createApp } from "../src/app.ts";
import { fakeHost, INVENTED_CLIENT_ID, INVENTED_SECRET, INVENTED_TOKEN, LOG_MARKERS } from "./host-fakes.ts";

const { QUESTION, ANSWER, THROWN, EVENT_ERROR, HISTORY } = LOG_MARKERS;
const databasePath = path.join(process.env.SALDO_HOME, "finance.db");
const fakes = fakeHost();
let aborted;
const cancelled = new Promise((resolve) => { aborted = resolve; });
fakes.assistant.state.script = async function* ({ question, history, signal }) {
  const said = question + " " + history.map((message) => message.text).join(" ");
  if (question.includes("throw")) throw new Error(THROWN + " " + said);
  if (question.includes("fail")) { yield { type: "text", delta: ANSWER }; yield { type: "error", code: "rejected", message: EVENT_ERROR + " " + said }; return; }
  if (question.includes("leave")) { signal.addEventListener("abort", () => aborted()); yield { type: "text", delta: ANSWER }; await new Promise((resolve) => signal.addEventListener("abort", resolve)); throw new Error(THROWN + " " + said); }
  yield { type: "tool", name: "invented_tool", status: "started" };
  yield { type: "text", delta: ANSWER + " " + said };
  yield { type: "done" };
};
const app = await createApp({ databasePath, frontend: false, host: fakes.host });
const auth = { "x-saldo-token": INVENTED_TOKEN, "x-saldo-request": "1" };
const secret = INVENTED_SECRET;
const responses = [];
const send = async (method, url, payload, headers = auth) => {
  const response = await app.inject({ method, url, headers, ...(payload === undefined ? {} : typeof payload === "string" ? { payload, headers: { ...headers, "content-type": "application/json" } } : { payload }) });
  responses.push({ method, url, statusCode: response.statusCode, headers: response.headers, body: response.body });
  return response;
};
const question = (text) => ({ question: QUESTION + " " + text, history: [{ role: "user", text: HISTORY }], connectionId: "invented-connection-1" });

await send("PUT", "/api/settings/pluggy", { clientId: INVENTED_CLIENT_ID, clientSecret: secret, itemIds: "item-a\nitem-b" });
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
await send("POST", "/api/assistant/turns", { question: QUESTION.repeat(500) });
await send("POST", "/api/assistant/turns", { question: QUESTION, history: [{ role: "system", text: HISTORY }] });
await send("POST", "/api/assistant/turns", '{"question":"' + QUESTION + '"');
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
process.stderr.write("RESPONSES " + JSON.stringify(responses) + "\n");
