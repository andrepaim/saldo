#!/usr/bin/env node
import { runProgram } from "@saldo/core/cli/program";
import { createSaldoProgram } from "./program.js";

// The full command set. With no arguments it starts the dashboard.
const cli = createSaldoProgram();
if (process.argv.length === 2) process.argv.push("serve");
runProgram(cli);
