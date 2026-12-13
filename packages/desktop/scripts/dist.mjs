#!/usr/bin/env node
// Packages the desktop app for the platform it runs on: on Windows the NSIS installer (out/Saldo-Setup-<version>-x64.exe,
// plus out/win-unpacked/), on Linux the unpacked folder out/linux-unpacked/, which exists to run the packaged self-test.
//
//   node scripts/dist.mjs      (after npm run build at the repository root; `npm run desktop:dist` does both)
//
// It stages first (scripts/stage.mjs), then runs electron-builder with electron-builder.yml. Signing is mandatory when SALDO_SIGN_RELEASE is set to true.
import fs from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { DESKTOP, OUT, STAGE, platformEntry } from "./layout.mjs";
import { stage } from "./stage.mjs";

const { flag, unpacked } = platformEntry();
const sign = process.env.SALDO_SIGN_RELEASE === "true";
if (sign && (process.platform !== "win32" || !/^[a-f0-9]{40}$/i.test(process.env.SALDO_SIGNING_THUMBPRINT ?? "") ||
    !/^[a-f0-9]{64}$/i.test(process.env.SALDO_SIGNING_CERT_SHA256 ?? ""))) {
  throw new Error("Release signing requires Windows, SALDO_SIGNING_THUMBPRINT and SALDO_SIGNING_CERT_SHA256.");
}
const staged = stage();
if (sign) fs.writeFileSync(path.join(STAGE, "assets", "update-certificate.sha256"), process.env.SALDO_SIGNING_CERT_SHA256);
console.log(`staged ${staged.workspaces} workspaces and ${staged.packages} packages`);
const builder = path.join(path.dirname(createRequire(import.meta.url).resolve("electron-builder/package.json")), "cli.js");
const args = [builder, "--projectDir", DESKTOP, "--config", sign ? "electron-builder.signed.yml" : "electron-builder.yml", flag, "--x64", "--publish", "never"];
// The Windows store uses SHA-1 as a lookup ID. Signatures and identity checks both use SHA-256.
if (sign) args.push("-c.win.signtoolOptions.certificateSha1=" + process.env.SALDO_SIGNING_THUMBPRINT);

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
if (sign) {
  const version = JSON.parse(fs.readFileSync(path.join(STAGE, "package.json"), "utf8")).version;
  for (const file of [unpacked, path.join(OUT, `Saldo-Setup-${version}-x64.exe`)]) {
    const shell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = fs.readFileSync(path.join(DESKTOP, "assets", "verify-signature.ps1"), "utf8");
    execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: "inherit", env: { ...process.env, SALDO_VERIFY_FILE: file, SALDO_VERIFY_VERSION: version },
    });
  }
}
console.log(`\npackaged app: ${unpacked}\noutput: ${OUT}`);
