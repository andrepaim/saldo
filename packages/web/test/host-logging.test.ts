import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { openEngineDatabase } from "@saldo/engine/database";
import { INVENTED_SECRET, INVENTED_TOKEN, LOG_MARKERS } from "./host-fakes.js";

// The Pluggy secret must never leave the secret store through the API: not in a response body or header, and not in
// a log line, whatever the route and however the request fails. Chat questions and answers must not reach the log
// either. The server logs only when it owns its database file, so it runs in a child process whose stdout is read.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { QUESTION, ANSWER, THROWN, EVENT_ERROR, HISTORY } = LOG_MARKERS;

describe("host routes: secrets and logging", () => {
  it("keeps the Pluggy secret out of every response and log line, and chat text out of the log", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-host-log-"));
    try {
      const databasePath = path.join(dir, "finance.db");
      openEngineDatabase(databasePath).close();
      const script = fileURLToPath(new URL("./host-logging-child.mjs", import.meta.url));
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
