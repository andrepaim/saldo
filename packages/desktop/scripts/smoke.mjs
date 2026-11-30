#!/usr/bin/env node
// Runs the shell's self-test (`--smoke`, see src/smoke.ts) and exits with its result.
//
//   node scripts/smoke.mjs              Electron on the built shell in this checkout (after npm run build)
//   node scripts/smoke.mjs --packaged   the unpacked app scripts/dist.mjs left in out/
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
let command, args, copy;
if (packaged) {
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
console.log(`self-test: ${packaged ? "packaged app" : "checkout"} (${command} ${args.join(" ")})`);
// Piped rather than inherited: a Windows GUI executable writes nothing to a console it did not open.
const child = spawn(command, args, { cwd: DESKTOP, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
const timer = setTimeout(() => { console.error(`self-test: no result within ${TIMEOUT_MS / 1000} s`); child.kill(); }, TIMEOUT_MS);
const code = await new Promise((resolve) => {
  child.on("error", (error) => { console.error(`self-test: could not start ${command}: ${error.message}`); resolve(1); });
  child.on("close", (status) => resolve(status ?? 1));
});
clearTimeout(timer);
// A process the app left running can hold a file of the copy for a moment on Windows; the result stands regardless.
try { if (copy) fs.rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (error) { console.error(`self-test: could not remove ${copy}: ${error.message}`); }
process.exit(code);
