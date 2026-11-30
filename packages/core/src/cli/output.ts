import fs from "node:fs/promises";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { SaldoError, validationError } from "../errors.js";
import type { OutputRedactor } from "../ledger-redaction.js";

// The output boundary. When redaction is on (`--redact`, SALDO_REDACT), every
// command result and error passes through the redactor here, so a command
// cannot forget it. The redactor is built on first use, after the command has
// opened its database.
let redaction: { build: () => OutputRedactor; redactor?: OutputRedactor } | null = null;

/** Turn output redaction on for this process (`build` runs once, lazily), or off with null. */
export function setOutputRedaction(build: (() => OutputRedactor) | null) {
  redaction = build ? { build } : null;
}

export function outputRedactionEnabled() {
  return redaction !== null;
}

function outputRedactor(): OutputRedactor | null {
  if (!redaction) return null;
  return redaction.redactor ??= redaction.build();
}

export function print(value: unknown, json = false) {
  const redactor = outputRedactor();
  if (redactor) value = redactor.value(value);
  if (json) stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  else if (Array.isArray(value)) value.length ? console.table(value) : stdout.write("No results.\n");
  else if (typeof value === "string") stdout.write(`${value}\n`);
  else console.table([value]);
}

export async function confirm(action: string, yes: boolean, json: boolean) {
  if (yes) return;
  if (!stdin.isTTY || json) throw new SaldoError("CONFIRMATION_REQUIRED", `${action}; pass --yes to confirm.`);
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const answer = await rl.question(`${action}? [y/N] `);
  rl.close();
  if (!/^y(es)?$/i.test(answer.trim())) throw new SaldoError("CONFIRMATION_REQUIRED", "Cancelled.");
}

/** Ask on the terminal (stderr), echoing the answer. */
export async function promptVisible(question: string): Promise<string> {
  const rl = readline.createInterface({ input: stdin, output: process.stderr });
  // The terminal's raw mode turns Ctrl-C into a readline event, not a signal.
  const cancel = new AbortController();
  rl.on("SIGINT", () => cancel.abort());
  try { return await rl.question(question, { signal: cancel.signal }); } catch (error) {
    if (cancel.signal.aborted) throw new SaldoError("CONFIRMATION_REQUIRED", "Cancelled.");
    throw error;
  } finally { rl.close(); }
}

/** Ask on the terminal without echoing the answer (a secret). */
export function promptHidden(question: string): Promise<string> {
  if (!stdin.isTTY) return Promise.reject(validationError("A secret can only be entered on a terminal."));
  process.stderr.write(question);
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (result: () => void) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      result();
    };
    const onData = (chunk: Buffer | string) => {
      for (const character of chunk.toString("utf8")) {
        if (character === "\r" || character === "\n" || character === "\u0004") return finish(() => resolve(value));
        if (character === "\u0003") return finish(() => reject(new SaldoError("CONFIRMATION_REQUIRED", "Cancelled.")));
        if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
        else value += character;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

export async function readInput(file?: string, inputName = "JSON") {
  if (file) return fs.readFile(file, "utf8");
  // Without this, an interactive `saldo batch create` blocks on an empty stdin
  // with no prompt and no way to tell it is waiting.
  if (stdin.isTTY) throw validationError(`No input provided; pass --file <path> or pipe ${inputName} through stdin.`);
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** One plain line of command output that is not a result (a footer or a count). */
export function printLine(text: string) {
  const redactor = outputRedactor();
  stdout.write(`${redactor ? redactor.text(text) : text}\n`);
}

export function reportError(error: unknown, json: boolean): never {
  const known = error instanceof SaldoError ? error : new SaldoError("UNEXPECTED_ERROR", error instanceof Error ? error.message : String(error));
  let message = known.message, details = known.details;
  if (redaction) {
    try {
      const redactor = outputRedactor()!;
      message = redactor.text(message);
      details = details === undefined ? undefined : redactor.value(details);
    } catch {
      // Fail closed: without a working redactor nothing from the error is shown.
      message = "The command failed, and output redaction could not be prepared.";
      details = undefined;
    }
  }
  // The file an error is about is for the person at this terminal; redacted output may be headed for an agent.
  const file = !redaction && known.localPath ? known.localPath : undefined;
  const body = { error: { code: known.code, message, ...(details === undefined ? {} : { details }), ...(file ? { path: file } : {}) } };
  process.stderr.write(json ? `${JSON.stringify(body)}\n` : `saldo: ${message}${file ? ` (${file})` : ""}\n`);
  process.exit(known.exitCode);
}
