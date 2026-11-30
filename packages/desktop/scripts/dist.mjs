#!/usr/bin/env node
// Packages the desktop app for the platform it runs on: on Windows the NSIS installer (out/Saldo-Setup-<version>-x64.exe,
// plus out/win-unpacked/), on Linux the unpacked folder out/linux-unpacked/, which exists to run the packaged self-test.
//
//   node scripts/dist.mjs      (after npm run build at the repository root; `npm run desktop:dist` does both)
//
// It stages first (scripts/stage.mjs), then runs electron-builder with electron-builder.yml. Nothing is signed.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { DESKTOP, OUT, platformEntry } from "./layout.mjs";
import { stage } from "./stage.mjs";

const { flag, unpacked } = platformEntry();
const staged = stage();
console.log(`staged ${staged.workspaces} workspaces and ${staged.packages} packages`);
const builder = path.join(path.dirname(createRequire(import.meta.url).resolve("electron-builder/package.json")), "cli.js");
const args = [builder, "--projectDir", DESKTOP, "--config", "electron-builder.yml", flag, "--x64", "--publish", "never"];

/** Runs electron-builder, echoing its output, and resolves with the exit code and the output. */
const run = () => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, args, { cwd: DESKTOP, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  child.stdout.on("data", (data) => { output += data; process.stdout.write(data); });
  child.stderr.on("data", (data) => { output += data; process.stderr.write(data); });
  child.on("error", reject);
  child.on("close", (code) => resolve({ code: code ?? 1, output }));
});

let result = await run();
// A virus scanner on Windows can hold the freshly written NSIS stub for a moment; one retry gets past it.
if (result.code !== 0 && /Can't open output file|spawn EPERM/i.test(result.output)) {
  console.log("retrying once: the installer's output file was locked");
  await new Promise((resolve) => setTimeout(resolve, 2000));
  result = await run();
}
if (result.code !== 0) process.exit(result.code);
console.log(`\npackaged app: ${unpacked}\noutput: ${OUT}`);
