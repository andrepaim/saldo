import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedServerEnv } from "./isolated-env.mjs";

// Playwright starts this wrapper; the wrapper starts the real server with an
// explicit, minimal environment (see isolated-env.mjs).
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-e2e-home-"));
const port = Number(process.env.SALDO_E2E_PORT ?? 4312);
const child = spawn(process.execPath, [fileURLToPath(new URL("./server.mjs", import.meta.url))], {
  env: isolatedServerEnv(process.env, scratch, port),
  stdio: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => { fs.rmSync(scratch, { recursive: true, force: true }); process.exit(code ?? 0); });
