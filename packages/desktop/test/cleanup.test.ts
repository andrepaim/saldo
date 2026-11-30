import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { removeAfterExitCommand } from "../src/cleanup.js";

describe("removal after exit", () => {
  it("keeps the directory and the process id out of the command text", () => {
    const directory = "C:\\Users\\Someone\\AppData\\Local\\Temp\\saldo-desktop-smoke-'; Remove-Item C:\\ #";
    for (const platform of ["win32", "linux"] as const) {
      const { args, env } = removeAfterExitCommand(platform, 4321, directory);
      assert.ok(!args.join(" ").includes("Someone") && !args.join(" ").includes("4321"), platform);
      assert.deepEqual(env, { SALDO_CLEANUP_PID: "4321", SALDO_CLEANUP_DIR: directory });
    }
  });

  it("waits for the process to end, then removes the directory", { skip: process.platform === "win32" ? "runs the POSIX shell command" : false }, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-cleanup-"));
    fs.writeFileSync(path.join(directory, "Local State"), "{}");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 400)"]);
    const { command, args, env } = removeAfterExitCommand(process.platform, child.pid as number, directory);
    const started = Date.now();
    // Spawned asynchronously, so this process reaps the waited-on child when it ends, as a real parent would.
    const status = await new Promise((resolve) => spawn(command, args, { env: { ...process.env, ...env } }).once("exit", resolve));
    assert.equal(status, 0);
    assert.ok(Date.now() - started >= 200, "it waited for the process");
    assert.equal(fs.existsSync(directory), false);
  });
});
