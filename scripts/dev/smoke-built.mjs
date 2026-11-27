#!/usr/bin/env node
// Smoke test of the built artifacts, the way a user runs Saldo after
// `npm ci && npm run build`: plain Node on dist/ and frontend/dist, no tsx and
// no TypeScript sources. CI runs it on the oldest Node that engines allows.
//
//   node scripts/dev/smoke-built.mjs
//
// Every step uses a new empty temporary HOME, SALDO_HOME and database, removed
// at the end, so it can never reach a real ledger. Exit 1 when a step fails;
// on SIGINT or SIGTERM the server is stopped and the exit code is 130 or 143.
// SALDO_SMOKE_PORT serves on that port instead of a free one,
// SALDO_SMOKE_TIMEOUT_MS replaces the 60 s limit of each CLI step, and
// SALDO_SMOKE_HTTP_TIMEOUT_MS the limit of the serve step's HTTP requests,
// which is the CLI step limit when unset.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "dist/src/cli/index.js");
const DASHBOARD = path.join(ROOT, "packages/web/frontend/dist/index.html");
const STEP_TIMEOUT_MS = Number(process.env.SALDO_SMOKE_TIMEOUT_MS) || 60_000;
const HTTP_TIMEOUT_MS = Number(process.env.SALDO_SMOKE_HTTP_TIMEOUT_MS) || STEP_TIMEOUT_MS;

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-smoke-built-"));
// /api/health reports the database's file name, so a name no other Saldo uses
// proves the server that answers is the one this script started.
const home = path.join(temp, "home"), saldoHome = path.join(temp, "saldo-home"), database = path.join(saldoHome, `smoke-${crypto.randomUUID()}.db`);
fs.mkdirSync(home, { mode: 0o700 });
// Nothing from the caller's environment may point the CLI at another ledger,
// switch modes, or load a TypeScript loader into Node.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SALDO_|FINANCE_|PLUGGY_|NODE_OPTIONS$|HOST$|PORT$)/.test(key)));
Object.assign(env, { HOME: home, USERPROFILE: home, SALDO_HOME: saldoHome, FINANCE_DB_PATH: database });

class StepError extends Error {}
const fail = (message) => { throw new StepError(message); };
const step = async (name, action) => {
  process.stdout.write(`- ${name} ... `);
  const detail = await action();
  console.log(detail ? `ok (${detail})` : "ok");
};

/** Runs the built CLI to completion; returns stdout, or fails with its stderr. */
function saldo(args, input) {
  const result = spawnSync(process.execPath, [CLI, "--database", database, ...args], { cwd: temp, env, input, encoding: "utf8", timeout: STEP_TIMEOUT_MS });
  if (result.error) fail(`saldo ${args.join(" ")}: ${result.error.message}`);
  if (result.status !== 0) fail(`saldo ${args.join(" ")} exited with ${result.status ?? result.signal}\n${result.stderr}${result.stdout}`);
  return result.stdout;
}
const json = (args, input) => {
  const out = saldo(["--json", ...args], input);
  try { return JSON.parse(out); } catch { return fail(`saldo --json ${args.join(" ")} did not print JSON:\n${out}`); }
};

/** A port nothing listens on right now. */
const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer().once("error", reject);
  probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

/** Stops the running `saldo serve`, if any; a signal handler calls it too. */
let stopServer = async () => {};

async function serve() {
  const port = Number(process.env.SALDO_SMOKE_PORT) || await freePort(), base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [CLI, "--database", database, "serve", "--host", "127.0.0.1", "--port", String(port)], { cwd: temp, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", exited = null;
  server.stdout.on("data", (chunk) => { output += chunk; });
  server.stderr.on("data", (chunk) => { output += chunk; });
  const done = new Promise((resolve) => server.once("exit", (code, signal) => resolve(exited = code ?? signal)));
  stopServer = async () => {
    if (exited !== null) return;
    server.kill("SIGTERM");
    const timer = setTimeout(() => server.kill("SIGKILL"), 10_000);
    await done;
    clearTimeout(timer);
  };
  // A stalled response or body would otherwise wait past the deadline, so each
  // request, body read included, is aborted when the HTTP time is up.
  const deadline = Date.now() + HTTP_TIMEOUT_MS;
  const until = () => AbortSignal.timeout(Math.max(1, deadline - Date.now()));
  const timedOut = (what) => fail(`${what} on ${base} did not finish within ${HTTP_TIMEOUT_MS} ms\n${output}`);
  try {
    let health, signal;
    while (!health) {
      if (exited !== null) fail(`saldo serve exited with ${exited} before answering\n${output}`);
      if (Date.now() > deadline) fail(`saldo serve did not answer on ${base} within ${HTTP_TIMEOUT_MS} ms\n${output}`);
      signal = until();
      // A refused connection is retried; one held open until the deadline is a stall.
      health = await fetch(`${base}/api/health`, { signal }).catch(() => (signal.aborted ? timedOut("GET /api/health") : new Promise((resolve) => setTimeout(resolve, 200))));
    }
    const body = await health.json().catch(() => (signal.aborted ? timedOut("GET /api/health") : null));
    if (health.status !== 200 || body?.ok !== true || body.database !== path.basename(database)) fail(`GET /api/health answered ${health.status} ${JSON.stringify(body)}, not this server's ${path.basename(database)}`);
    signal = until();
    const page = await fetch(`${base}/`, { signal }).then(async (root) => ({ status: root.status, text: await root.text() })).catch((error) => (signal.aborted ? timedOut("GET /") : fail(`GET / failed: ${error.message}`)));
    if (page.status !== 200 || !page.text.includes('<div id="root">')) fail(`GET / answered ${page.status} without the dashboard page:\n${page.text.slice(0, 300)}`);
    return `port ${port}: /api/health ok, / serves the dashboard`;
  } finally {
    await stopServer();
  }
}

// A signal would end the process without running the finally below, leaving
// the server running: stop it and clean up here, and keep the steps, which
// fail once the server is gone, from exiting first.
let interrupted = false;
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, async () => {
    interrupted = true;
    console.error(`\nSmoke test interrupted by ${signal}`);
    await stopServer().catch(() => {});
    fs.rmSync(temp, { recursive: true, force: true });
    process.exit(code);
  });
}

let failed = false;
try {
  console.log(`Smoke test of the built Saldo on Node ${process.version}, in ${temp}`);
  for (const file of [CLI, DASHBOARD]) if (!fs.existsSync(file)) fail(`${path.relative(ROOT, file)} is missing; run npm run build first`);
  await step("saldo --help", () => { if (!/Usage: saldo /.test(saldo(["--help"]))) fail("saldo --help printed no usage"); });
  await step("saldo migrate (new empty ledger)", () => {
    const result = json(["migrate"]);
    if (!result.applied?.length || !fs.existsSync(database)) fail(`saldo migrate created no ledger: ${JSON.stringify(result)}`);
    return `${result.applied.length} migrations applied`;
  });
  await step("saldo status (read-only)", () => {
    const result = json(["status"]);
    if (result.transactions !== 0) fail(`saldo status on an empty ledger reported ${JSON.stringify(result)}`);
    return "0 transactions";
  });
  // query run executes the SQL in a worker thread started from the compiled module.
  await step("saldo query run (safe-query worker)", () => {
    const out = JSON.stringify(json(["query", "run"], "SELECT 41 + 1 AS answer"));
    if (!out.includes('"answer":42')) fail(`saldo query run returned ${out}`);
    return "SELECT 41 + 1 returned 42";
  });
  await step("saldo serve", serve);
  console.log("Smoke test passed.");
} catch (error) {
  failed = true;
  if (!interrupted) {
    console.log("FAILED");
    console.error(`\nSmoke test failed: ${error instanceof StepError ? error.message : error?.stack ?? error}`);
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
if (!interrupted) process.exit(failed ? 1 : 0);
