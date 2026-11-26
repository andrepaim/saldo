// Read-only mode on the core program: the flag and SALDO_READ_ONLY both turn
// it on, a refusal comes before any prompt, input or network call, `status`
// and `doctor` report it, and `saldo mcp` registers no write tool. The walk
// over every command of every binary is in the repository's
// test/read-only-mode.test.ts. All data is invented.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createCategory } from "../src/categories.js";
import { createCoreProgram } from "../src/cli/program.js";
import { readOnlyFromEnvironment } from "../src/cli/open-mode.js";
import { openDatabase } from "../src/database.js";
import { SaldoError } from "../src/errors.js";

const cliPath = fileURLToPath(new URL("../dist/src/cli/index.js", import.meta.url));
const WRITE_TOOLS = ["batch_draft", "batch_apply", "batch_undo", "batch_discard"];
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-read-only-core-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let cases = 0;
function ledger() {
  const file = path.join(scratch, `case-${cases += 1}`, "finance.db");
  const db = openDatabase(file);
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item-1', '{}', '2026-08-20')").run();
  db.prepare("INSERT INTO accounts (id, item_id, type, name, balance, currency_code, raw_json, synced_at) VALUES ('bank', 'item-1', 'BANK', 'Invented Checking', 100, 'BRL', '{}', '2026-08-20')").run();
  db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, raw_json, synced_at)
    VALUES ('t-1', 'bank', '2026-08-03T12:00:00.000Z', 'PADARIA INVENTADA', -20, 'BRL', 'Groceries', 'DEBIT', 'POSTED', '{}', '2026-08-20')`).run();
  createCategory(db, "Groceries", "imported");
  db.close();
  return file;
}

const saved = { ...process.env };
afterEach(() => {
  for (const key of ["SALDO_READ_ONLY", "PLUGGY_CLIENT_ID", "PLUGGY_CLIENT_SECRET", "PLUGGY_API_KEY", "SALDO_HOME"]) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});

/** Run one invocation of a fresh core program in this process, capturing stdout. */
async function invoke(args: string[]): Promise<{ error?: SaldoError; stdout: string }> {
  const { program, closeDatabase } = createCoreProgram();
  let stdout = "";
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; }) as typeof process.stdout.write;
  try {
    await program.parseAsync(["node", "saldo", ...args]);
    return { stdout };
  } catch (error) {
    if (!(error instanceof SaldoError)) throw error;
    return { error, stdout };
  } finally {
    process.stdout.write = write;
    // `doctor` sets exit code 4 for a failed check; this file's result is its own.
    process.exitCode = undefined;
    closeDatabase();
  }
}

const categoryNames = (file: string) => {
  const db = openDatabase(file);
  try { return (db.prepare("SELECT name FROM categories ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name); } finally { db.close(); }
};

describe("read-only mode", () => {
  it("reads SALDO_READ_ONLY like SALDO_REDACT", () => {
    for (const value of ["1", "true", "yes", "on"]) assert.equal(readOnlyFromEnvironment({ SALDO_READ_ONLY: value }), true, value);
    for (const value of ["0", "false", "no", "off", "", " "]) assert.equal(readOnlyFromEnvironment({ SALDO_READ_ONLY: value }), false, value);
    assert.equal(readOnlyFromEnvironment({}), false);
  });

  it("is turned on by the flag, naming it, with exit code 2 and nothing written", async () => {
    const file = ledger();
    const { error } = await invoke(["--json", "--read-only", "--database", file, "category", "create", "Invented"]);
    assert.equal(error?.code, "READ_ONLY");
    assert.equal(error?.exitCode, 2);
    assert.match(error!.message, /read-only mode \(turned on by --read-only\)/);
    assert.deepEqual(error?.details, { turnedOnBy: "--read-only", command: "category create" });
    assert.deepEqual(categoryNames(file), ["Groceries"]);
  });

  it("is turned on by SALDO_READ_ONLY, naming it; the flag is named when both are set", async () => {
    const file = ledger();
    process.env.SALDO_READ_ONLY = "1";
    const byEnvironment = await invoke(["--json", "--database", file, "category", "create", "Invented"]);
    assert.equal(byEnvironment.error?.code, "READ_ONLY");
    assert.match(byEnvironment.error!.message, /turned on by SALDO_READ_ONLY/);
    const both = await invoke(["--json", "--read-only", "--database", file, "category", "create", "Invented"]);
    assert.match(both.error!.message, /turned on by --read-only/);
    assert.deepEqual(categoryNames(file), ["Groceries"]);
  });

  it("changes nothing when neither is set, or SALDO_READ_ONLY=0", async () => {
    const file = ledger();
    assert.equal((await invoke(["--json", "--database", file, "category", "create", "Invented one"])).error, undefined);
    process.env.SALDO_READ_ONLY = "0";
    assert.equal((await invoke(["--json", "--database", file, "category", "create", "Invented two"])).error, undefined);
    assert.deepEqual(categoryNames(file), ["Groceries", "Invented one", "Invented two"]);
    const status = JSON.parse((await invoke(["--json", "--database", file, "status"])).stdout);
    assert.equal("readOnly" in status, false);
  });

  it("refuses before asking for confirmation or reading input", async () => {
    const file = ledger();
    // Without --yes, --json would otherwise fail with CONFIRMATION_REQUIRED.
    assert.equal((await invoke(["--json", "--read-only", "--database", file, "transaction", "edit", "t-1", "--note", "Invented"])).error?.code, "READ_ONLY");
    // Without --file, batch create would otherwise read stdin.
    assert.equal((await invoke(["--json", "--read-only", "--database", file, "batch", "create"])).error?.code, "READ_ONLY");
  });

  it("refuses sync before any network call", async () => {
    const file = ledger();
    process.env.PLUGGY_CLIENT_ID = "invented-id";
    process.env.PLUGGY_CLIENT_SECRET = "invented-secret";
    process.env.SALDO_HOME = path.dirname(file);
    const calls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => { calls.push(String(input)); return new Response("{}", { status: 503 }); }) as typeof fetch;
    const stderr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      for (const args of [["sync", "--item-id", "item-1", "--yes"], ["sync", "--item-id", "item-1", "--full", "--yes"], ["sync", "--yes"]]) {
        const { error } = await invoke(["--json", "--read-only", "--database", file, ...args]);
        assert.equal(error?.code, "READ_ONLY", args.join(" "));
      }
      assert.deepEqual(calls, []);
      // The same sync without read-only mode does reach the (stubbed) network.
      await invoke(["--json", "--database", file, "sync", "--item-id", "item-1", "--yes"]);
      assert.ok(calls.length > 0, "the control sync should have called fetch");
    } finally {
      globalThis.fetch = original;
      process.stderr.write = stderr;
    }
  });

  it("is reported by status and doctor", async () => {
    const file = ledger();
    const status = JSON.parse((await invoke(["--json", "--read-only", "--database", file, "status"])).stdout);
    assert.deepEqual(status.readOnly, { turnedOnBy: "--read-only" });
    assert.equal(status.transactions, 1);
    process.env.SALDO_HOME = path.dirname(file);
    process.env.SALDO_READ_ONLY = "1";
    const doctor = JSON.parse((await invoke(["--json", "--database", file, "doctor", "--local"])).stdout);
    assert.equal(doctor.checks[0].id, "mode.read_only");
    assert.equal(doctor.checks[0].status, "pass");
    assert.match(doctor.checks[0].summary, /turned on by SALDO_READ_ONLY/);
  });
});

describe("saldo mcp in read-only mode", () => {
  const clients: Client[] = [];
  after(async () => { for (const client of clients) await client.close(); });

  async function connect(file: string, args: string[], env: Record<string, string> = {}) {
    const client = new Client({ name: "saldo-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, "--database", file, ...args],
      env: { PATH: process.env.PATH ?? "", SALDO_HOME: path.dirname(file), ...env }, stderr: "pipe" }));
    clients.push(client);
    return client;
  }

  for (const [label, args, env] of [
    ["--read-only before mcp", ["--read-only", "mcp"], {}],
    ["--read-only after mcp", ["mcp", "--read-only"], {}],
    ["SALDO_READ_ONLY=1", ["mcp"], { SALDO_READ_ONLY: "1" }],
  ] as const) {
    it(`lists no write tool (${label}), and a write tool cannot be called`, async () => {
      const file = ledger();
      const client = await connect(file, [...args], env);
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      assert.ok(names.includes("status") && names.includes("batch_show"));
      assert.deepEqual(names.filter((name) => WRITE_TOOLS.includes(name)), []);
      for (const tool of tools) assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
      await assert.rejects(client.callTool({ name: "batch_draft", arguments: { title: "Invented", changes: [{ transactionId: "t-1", note: "x" }] } }), /batch_draft not found/);
      const status = await client.callTool({ name: "status", arguments: {} });
      const value = JSON.parse((status.content as Array<{ text: string }>)[0].text);
      assert.deepEqual(value.readOnly, { turnedOnBy: env.SALDO_READ_ONLY ? "SALDO_READ_ONLY" : "--read-only" });
    });
  }

  it("still lists the write tools without read-only mode", async () => {
    const client = await connect(ledger(), ["mcp"]);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of WRITE_TOOLS) assert.ok(names.includes(name), name);
  });
});
