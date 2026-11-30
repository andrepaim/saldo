import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createToolBridge } from "@saldo/assistant/tools";
import { createChangeBatch } from "@saldo/core/changes";
import { openDatabase } from "@saldo/core/database";
import { type Capability, type CapabilityContext, coreCapabilities } from "@saldo/core/mcp/registry";
import { openForReadTool } from "@saldo/core/mcp/server";
import { engineMigrations } from "@saldo/engine/database";
import { engineCapabilities } from "@saldo/engine/mcp";
import { toolChecks } from "./mcp-client.js";
import { leaks, REDACTED_TOOL_FIXTURE, seedRedactedLedger } from "./redacted-ledger.js";

// The chat's tool bridge sends ledger data to an outside service, so it is a read surface like the CLI and MCP: the
// names and identifiers planted in the redacted canary ledger must reach the model nowhere, in no tool's result or
// error and not in the tool list itself, whatever the host's context asks for.

const WRITES = ["batch_draft", "batch_apply", "batch_undo", "batch_discard"];
// Built as the desktop backend builds it: every core capability, then the engine's that the core does not have.
const capabilities = [...coreCapabilities, ...engineCapabilities.filter((capability) => !coreCapabilities.includes(capability))];

describe("canary: the chat tool bridge masks planted personal data in everything it sends to the model", () => {
  let tempDir: string, databasePath: string;
  const drafts: string[] = [];
  /** A host context that asks for no redaction; the bridge must redact anyway. */
  const unredacted = (): CapabilityContext => ({ databasePath, redact: false, readOnly: null, db: () => openForReadTool(databasePath, [engineMigrations]) });

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-canary-chat-"));
    databasePath = path.join(tempDir, "finance.db");
    seedRedactedLedger(databasePath);
    // Two draft batches carrying planted text, so the batch reads have something to show.
    const db = openDatabase(databasePath, { migrations: [engineMigrations] });
    try {
      for (const title of ["Recategorize Zorbina Quuxwell", "Notes for Quillon 12345678901"]) {
        drafts.push(String(createChangeBatch(db, { title, source: "dashboard", changes: [{ transactionId: REDACTED_TOOL_FIXTURE.transactionId, ...REDACTED_TOOL_FIXTURE.change }] }).id));
      }
    } finally { db.close(); }
  });
  after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  it("the planted data is there to find without the bridge (the suite can fail)", async () => {
    const show = capabilities.find((capability) => capability.name === "transaction_show")!;
    const context = unredacted();
    const db = context.db();
    try {
      const plain = JSON.stringify(await show.handler({ id: REDACTED_TOOL_FIXTURE.transactionId } as never, { ...context, db: () => db }));
      assert.ok(leaks(plain).includes("zorbina"), "the fixture does not plant a name the transaction shows");
    } finally { db.close(); }
  });

  it("offers no write capability", async () => {
    const bridge = createToolBridge(capabilities, unredacted);
    const offered = bridge.tools.map((tool) => tool.name);
    assert.deepEqual(offered.sort(), capabilities.filter((capability) => capability.access === "read").map((capability) => capability.name).sort());
    for (const name of WRITES) {
      assert.ok(capabilities.some((capability) => capability.name === name && capability.access === "write"), `${name} is a write capability`);
      assert.ok(!offered.includes(name), `${name} is offered`);
      assert.equal(bridge.resolve({ name, namespace: "saldo" }), null);
      const result = await bridge.run({ callId: "call-write", name, namespace: "saldo", arguments: JSON.stringify({ id: drafts[0] }) });
      assert.deepEqual([result.ok, JSON.parse(result.output).error.code], [false, "NOT_FOUND"], name);
    }
  });

  it("calls every tool it offers with real data, and no result, error or tool description leaks", async () => {
    // Uncapped, so every result parses for its check: a capped result is the start of the same text.
    const bridge = createToolBridge(capabilities, unredacted, { maxResultChars: Number.POSITIVE_INFINITY });
    const checks = toolChecks(REDACTED_TOOL_FIXTURE, { draft: () => drafts[0], second: () => drafts[1] });
    const offered = bridge.tools.map((tool) => tool.name).sort();
    assert.deepEqual(offered, Object.keys(checks).filter((name) => !WRITES.includes(name)).sort(), "the offered tools and the tools with canary arguments differ");
    const sent: string[] = [JSON.stringify(bridge.tools)];
    let call = 0;
    const run = async (name: string, args: Record<string, unknown>) => {
      const result = await bridge.run({ callId: `call-${++call}`, name, namespace: "saldo", arguments: JSON.stringify(args) });
      sent.push(result.output);
      return { ...result, body: JSON.parse(result.output) };
    };
    for (const name of offered) {
      const [args, check] = checks[name];
      const result = await run(name, typeof args === "function" ? args() : args);
      // Messages name the tool and the error code only: a body could hold the data under test.
      assert.equal(result.ok, true, `${name} failed: ${result.body?.error?.code}`);
      assert.ok(check(result.body), `${name} returned an unexpected shape`);
    }
    // Errors are sent to the model too, and can echo what was asked for.
    const missing = await run("transaction_show", { id: "missing-Zorbina-12345678901" });
    assert.deepEqual([missing.ok, missing.body.error.code], [false, "NOT_FOUND"]);
    const sql = await run("query_run", { sql: "SELECT group_concat(description || coalesce(counterparty, '') || coalesce(note, ''), '|') AS all_text FROM transactions" });
    assert.ok(sql.ok && sql.body.rows[0]?.all_text, "query_run returned no text to check");
    for (const [index, text] of sent.entries()) assert.deepEqual(leaks(text), [], `what was sent to the model (item ${index}) leaked planted data`);
  });

  it("runs every handler redacted although the host's context asks for no redaction", async () => {
    const seen: Array<[string, boolean]> = [];
    const spied: Capability[] = capabilities.map((capability) => ({ ...capability, handler: (args, context) => { seen.push([capability.name, context.redact]); return capability.handler(args, context); } }));
    const bridge = createToolBridge(spied, unredacted);
    const checks = toolChecks(REDACTED_TOOL_FIXTURE, { draft: () => drafts[0], second: () => drafts[1] });
    for (const { name } of bridge.tools) {
      const [args] = checks[name];
      await bridge.run({ callId: `call-${name}`, name, namespace: "saldo", arguments: JSON.stringify(typeof args === "function" ? args() : args) });
    }
    assert.equal(seen.length, bridge.tools.length);
    assert.deepEqual(seen.filter(([, redact]) => !redact), []);
  });
});
