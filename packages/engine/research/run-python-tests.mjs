#!/usr/bin/env node
// Runs the research scripts' Python tests (research/test/test_*.py) with unittest.
//
//   node research/run-python-tests.mjs      (from packages/engine; npm run test:classification-benchmarks)
//
// It is a script, not a one-line npm command, because neither half of that command is portable: Python for Windows
// installs python.exe and no python3.exe, and npm runs scripts there through cmd.exe, which passes quotes on as part
// of an argument instead of keeping a pattern from the shell.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const python = process.platform === "win32" ? "python" : "python3";
const tests = path.join(path.dirname(fileURLToPath(import.meta.url)), "test");
const result = spawnSync(python, ["-m", "unittest", "discover", "-s", tests, "-p", "test_*.py"], { stdio: "inherit" });
if (result.error) {
  console.error(`run-python-tests: could not start ${python}: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
