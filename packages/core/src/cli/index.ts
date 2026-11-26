#!/usr/bin/env node
import { createCoreProgram, runProgram } from "./program.js";

// `saldo` restricted to the core commands. The engine's `saldo-engine` and the
// web package's `saldo-web` build on the same program.
// With no arguments it prints help (only the full `saldo` defaults to serve).
const cli = createCoreProgram();
if (process.argv.length === 2) process.argv.push("--help");
runProgram(cli);
