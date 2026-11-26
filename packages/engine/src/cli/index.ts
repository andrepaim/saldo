#!/usr/bin/env node
import { createCoreProgram, runProgram } from "@saldo/core/cli/program";
import { addEngineCommands } from "./program.js";

// `saldo-engine`: the core commands plus planning, classification and review.
const cli = addEngineCommands(createCoreProgram());
cli.program.name("saldo-engine");
// With no arguments it prints help (only the full `saldo` defaults to serve).
if (process.argv.length === 2) process.argv.push("--help");
runProgram(cli);
