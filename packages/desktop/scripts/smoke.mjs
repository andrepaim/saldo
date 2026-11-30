#!/usr/bin/env node
// Runs the shell's self-test (`--smoke`, see src/smoke.ts) and exits with its result.
//
//   node scripts/smoke.mjs              Electron on the built shell in this checkout (after npm run build)
//   node scripts/smoke.mjs --packaged   the unpacked app scripts/dist.mjs left in out/
//   node scripts/smoke.mjs --app <exe>  an app installed elsewhere, run where it is (CI's installer check)
//
// The packaged app runs from a copy in a temporary directory: inside the checkout, a package missing from the app
// would still be found in the repository's node_modules, and the test would pass for the wrong reason.
// Linux needs a display: without one, the test runs under `xvfb-run -a` when that is installed.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DESKTOP, platformEntry } from "./layout.mjs";

const TIMEOUT_MS = 180_000;
const packaged = process.argv.includes("--packaged");
const installed = process.argv.includes("--app") ? process.argv[process.argv.indexOf("--app") + 1] : undefined;
let command, args, copy;
if (installed) {
  if (!fs.existsSync(installed)) { console.error(`no app at ${installed}`); process.exit(1); }
  [command, args] = [installed, ["--smoke"]];
} else if (packaged) {
  const { unpacked } = platformEntry();
  if (!fs.existsSync(unpacked)) { console.error(`no packaged app at ${unpacked}; run node scripts/dist.mjs first`); process.exit(1); }
  copy = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-packaged-"));
  const folder = path.join(copy, path.basename(path.dirname(unpacked)));
  fs.cpSync(path.dirname(unpacked), folder, { recursive: true, verbatimSymlinks: true });
  [command, args] = [path.join(folder, path.basename(unpacked)), ["--smoke"]];
} else {
  // The electron package exports the path of its binary, and fetches the binary on first use.
  [command, args] = [createRequire(import.meta.url)("electron"), [DESKTOP, "--smoke"]];
}
const onPath = (name) => (process.env.PATH ?? "").split(path.delimiter).some((dir) => { try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); return true; } catch { return false; } });
if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && onPath("xvfb-run")) [command, args] = ["xvfb-run", ["-a", command, ...args]];

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
console.log(`self-test: ${installed ? "installed app" : packaged ? "packaged app" : "checkout"} (${command} ${args.join(" ")})`);
// Piped rather than inherited: a Windows GUI executable writes nothing to a console it did not open.
const child = spawn(command, args, { cwd: DESKTOP, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
// The result is the app's exit code, taken when the app exits: a process it started may hold on to the app's output
// (on Windows, by inheriting its handles), and waiting for the output to close would wait for that process instead.
let lastLine = "";
child.stdout.on("data", (chunk) => { lastLine = String(chunk).trim().split(/\r?\n/).pop() || lastLine; });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const timer = setTimeout(() => {
  const state = child.pid !== undefined && alive(child.pid) ? `process ${child.pid} is still running` : "its process is gone, but no exit was reported";
  console.error(`self-test: no result within ${TIMEOUT_MS / 1000} s: ${state}; its last line was ${JSON.stringify(lastLine)}`);
  child.kill();
}, TIMEOUT_MS);
const code = await new Promise((resolve) => {
  child.on("error", (error) => { console.error(`self-test: could not start ${command}: ${error.message}`); resolve(1); });
  child.on("exit", (status, signal) => {
    if (status !== 0) console.error(`self-test: the app exited with ${status ?? signal}`);
    resolve(status ?? 1);
  });
});
clearTimeout(timer);
// What the app wrote last is still in the pipes for a moment after it exits.
await new Promise((resolve) => { if (child.stdout.readableEnded && child.stderr.readableEnded) resolve(); else { child.once("close", resolve); setTimeout(resolve, 5_000).unref(); } });
// A process the app left running can hold a file of the copy for a moment on Windows; the result stands regardless.
try { if (copy) fs.rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (error) { console.error(`self-test: could not remove ${copy}: ${error.message}`); }
process.exit(code);
