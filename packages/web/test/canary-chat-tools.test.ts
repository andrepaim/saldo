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

// The chat's tool bridge sends ledger data to the model on the person's own ChatGPT account, and Chat anonymizes
// nothing: the names and identifiers planted in the redacted canary ledger reach the model as the ledger stores them,
// whatever the host's context asks for. What must still never leave does not: raw provider payloads, file-system paths
// and redaction placeholders. (canary.test.ts checks the bridge against every sensitive field of an import.)

const WRITES = ["batch_draft", "batch_apply", "batch_undo", "batch_discard"];
// Built as the desktop backend builds it: every core capability, then the engine's that the core does not have.
const capabilities = [...coreCapabilities, ...engineCapabilities.filter((capability) => !coreCapabilities.includes(capability))];
// What the planted ledger's descriptions, counterparties and batch titles hold, folded as `leaks` folds them.
const STORED = ["zorbina", "quuxwell", "plimth", "oswaldine", "sorrel", "joana", "carvalhosa", "quillonia", "vantorp", "quillon",
  "123.456.789-01", "12.345.678/0001-90", "name@host", "99999-8888", "7d9f3c2a", "987654321098", "12345678901"];
const NEVER = /raw_?json|payment_?data_?json|rawPayload|\[(?:COUNTERPARTY\*?|ACCOUNT_OWNER|PERSON|TAX_ID|PATH)\]/i;

describe("canary: the chat tool bridge sends planted names as stored, and never a raw payload or a path", () => {
  let tempDir: string, databasePath: string;
  const drafts: string[] = [];
  /** A host context that asks for redaction; the bridge must not redact anyway. */
  const redacted = (): CapabilityContext => ({ databasePath, redact: true, readOnly: null, db: () => openForReadTool(databasePath, [engineMigrations]) });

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

  it("the names come from a raw payment payload, which the ledger holds (the suite can fail)", () => {
    const db = redacted().db();
    try {
      const row = db.prepare("SELECT payment_data_json FROM transactions WHERE id = ?").get(REDACTED_TOOL_FIXTURE.transactionId) as { payment_data_json: string };
      assert.ok(leaks(row.payment_data_json).includes("zorbina"), "the fixture plants no payer or receiver");
    } finally { db.close(); }
  });

  it("offers no write capability", async () => {
    const bridge = createToolBridge(capabilities, redacted);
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

  it("calls every tool it offers with real data, and the names reach the model verbatim, without raw payloads or paths", async () => {
    // Uncapped, so every result parses for its check: a capped result is the start of the same text.
    const bridge = createToolBridge(capabilities, redacted, { maxResultChars: Number.POSITIVE_INFINITY });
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
    // Errors are sent to the model too, and echo what was asked for.
    const missing = await run("transaction_show", { id: "missing-Zorbina-12345678901" });
    assert.deepEqual([missing.ok, missing.body.error.code], [false, "NOT_FOUND"]);
    assert.match(missing.output, /missing-Zorbina-12345678901/);
    const shown = await run("transaction_show", { id: "t-pix-out" });
    assert.equal(shown.body.description, "PIX ENVIADO ZORBINA QUUXWELL PLIMTH");
    assert.equal(shown.body.counterparty, "Zorbina Quuxwell Plimth");
    const sql = await run("query_run", { sql: "SELECT group_concat(description || coalesce(counterparty, '') || coalesce(note, ''), '|') AS all_text FROM transactions" });
    assert.ok(sql.ok && sql.body.rows[0]?.all_text, "query_run returned no text to check");
    assert.deepEqual(STORED.filter((token) => !leaks(sql.output).includes(token)), [], "query_run did not return the stored text");
    assert.deepEqual(STORED.filter((token) => !leaks(sent.join("\n")).includes(token)), [], "a stored name or identifier did not reach the model");
    for (const [index, text] of sent.entries()) {
      assert.doesNotMatch(text, NEVER, `what was sent to the model (item ${index}) holds a raw payload or a placeholder`);
      assert.ok(!text.includes(tempDir), `what was sent to the model (item ${index}) holds the ledger's path`);
    }
  });

  it("runs every handler unredacted although the host's context asks for redaction", async () => {
    const seen: Array<[string, boolean]> = [];
    const spied: Capability[] = capabilities.map((capability) => ({ ...capability, handler: (args, context) => { seen.push([capability.name, context.redact]); return capability.handler(args, context); } }));
    const bridge = createToolBridge(spied, redacted);
    const checks = toolChecks(REDACTED_TOOL_FIXTURE, { draft: () => drafts[0], second: () => drafts[1] });
    for (const { name } of bridge.tools) {
      const [args] = checks[name];
      await bridge.run({ callId: `call-${name}`, name, namespace: "saldo", arguments: JSON.stringify(typeof args === "function" ? args() : args) });
    }
    assert.equal(seen.length, bridge.tools.length);
    assert.deepEqual(seen.filter(([, redact]) => redact), []);
  });
});
