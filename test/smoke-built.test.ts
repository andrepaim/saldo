import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

// The smoke script runs in a copy of the repository layout whose dist/ is the
// real build (npm test builds it first) and whose dashboard is a placeholder,
// so these cases do not need the frontend build.
describe("built-artifact smoke script", () => {
  let root: string;
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-smoke-script-"));
    fs.mkdirSync(path.join(root, "scripts/dev"), { recursive: true });
    fs.copyFileSync(path.resolve("scripts/dev/smoke-built.mjs"), path.join(root, "scripts/dev/smoke-built.mjs"));
    // A junction on Windows, which needs no privilege; the type is ignored elsewhere.
    fs.symlinkSync(path.resolve("dist"), path.join(root, "dist"), "junction");
    fs.mkdirSync(path.join(root, "packages/web/frontend/dist"), { recursive: true });
    fs.writeFileSync(path.join(root, "packages/web/frontend/dist/index.html"), '<div id="root"></div>\n');
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  /** Runs the script; `onOutput` sees stdout as it arrives. Killed after `limitMs`. */
  const smoke = (env: Record<string, string>, limitMs: number, onOutput?: (stdout: string, child: ReturnType<typeof spawn>) => void) => new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [path.join(root, "scripts/dev/smoke-built.mjs")], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), limitMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; onOutput?.(stdout, child); });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
  /** A server on a free loopback port that answers every connection with `answer`; `close` drops its connections too. */
  const occupy = (answer: (socket: net.Socket) => void) => new Promise<{ port: string; close: () => Promise<void> }>((resolve) => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => { sockets.add(socket); answer(socket); });
    const close = () => new Promise<void>((done) => { for (const socket of sockets) socket.destroy(); server.close(() => done()); });
    server.listen(0, "127.0.0.1", () => resolve({ port: String((server.address() as net.AddressInfo).port), close }));
  });

  it("refuses an answer from another Saldo that owns the port", async () => {
    // Another instance on its default finance.db, serving its own dashboard.
    const other = await occupy((socket) => socket.once("data", (request) => {
      const body = request.toString().startsWith("GET /api/health") ? JSON.stringify({ ok: true, database: "finance.db" }) : '<div id="root"></div>';
      socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    }));
    try {
      const result = await smoke({ SALDO_SMOKE_PORT: other.port }, 60_000);
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /GET \/api\/health answered 200 \{"ok":true,"database":"finance\.db"\}, not this server's smoke-[0-9a-f-]+\.db/);
    } finally { await other.close(); }
  });

  it("gives up on a stalled response or body at the HTTP deadline", async () => {
    for (const [stall, answer] of [["response", () => {}], ["body", (socket: net.Socket) => socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"ok":')]] as const) {
      const requests: string[] = [];
      const stalled = await occupy((socket) => {
        // Aborting the deliberately stalled fetch can reset the peer on Windows.
        // The assertions below still require a health request and the exact timeout.
        socket.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "ECONNRESET") throw error;
        });
        socket.once("data", (request) => {
          requests.push(request.toString().split("\r\n")[0] ?? "");
          answer(socket);
        });
      });
      try {
        const started = Date.now();
        const result = await smoke({ SALDO_SMOKE_PORT: stalled.port, SALDO_SMOKE_HTTP_TIMEOUT_MS: "1500" }, 30_000);
        assert.equal(result.code, 1, `${stall}: ${result.signal ?? ""} ${result.stdout}${result.stderr}`);
        assert.ok(Date.now() - started < 20_000, stall);
        // Only the HTTP deadline is shortened, so slow CLI steps cannot trip it.
        assert.ok(requests.includes("GET /api/health HTTP/1.1"), `${stall}: ${JSON.stringify(requests)}`);
        assert.match(result.stderr, /Smoke test failed: GET \/api\/health on http:\/\/127\.0\.0\.1:\d+ did not finish within 1500 ms/, stall);
      } finally { await stalled.close(); }
    }
  });

  it("stops the server and exits non-zero on SIGTERM", { skip: process.platform !== "linux" && "finds the server through /proc" }, async () => {
    let serverPid: number | undefined, poll: NodeJS.Timeout | undefined;
    /** The pid of the `saldo serve` the script started in `temp`, if it is running. */
    const findServer = (temp: string) => fs.readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).find((pid) => {
      try { const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8"); return command.includes(temp) && command.includes("\0serve\0"); } catch { return false; }
    });
    try {
      const result = await smoke({}, 60_000, (stdout, child) => {
        const temp = /, in (\S+)\n/.exec(stdout)?.[1];
        if (!temp || poll || !stdout.includes("- saldo serve ... ")) return;
        poll = setInterval(() => {
          const pid = findServer(temp);
          if (pid === undefined) return;
          clearInterval(poll);
          serverPid = Number(pid);
          child.kill("SIGTERM");
        }, 20);
      });
      assert.ok(serverPid, `the server never started: ${result.stdout}${result.stderr}`);
      assert.deepEqual([result.code, result.signal], [143, null], result.stdout + result.stderr);
      assert.match(result.stderr, /interrupted by SIGTERM/);
      assert.throws(() => process.kill(serverPid as number, 0), { code: "ESRCH" }, "the server outlived the script");
      const temp = /, in (\S+)\n/.exec(result.stdout)?.[1] as string;
      assert.ok(!fs.existsSync(temp), "the temporary directory was left behind");
    } finally {
      // An assertion failing before the server was found must not leave this running.
      clearInterval(poll);
      if (serverPid) try { process.kill(serverPid, "SIGKILL"); } catch { /* already gone */ }
    }
  });
});
