import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createToolBridge } from "@saldo/assistant/tools";
import { getChangeBatch } from "@saldo/core/changes";
import { type CapabilityContext, coreCapabilities } from "@saldo/core/mcp/registry";
import { openLedgerForWriting } from "@saldo/core/database";
import { openForReadTool } from "@saldo/core/mcp/server";
import { engineMigrations } from "@saldo/engine/database";
import { engineCapabilities } from "@saldo/engine/mcp";
import { leaks, seedRedactedLedger } from "./redacted-ledger.js";

// The chat's drafting tool returns ledger text to the model too: the draft's transactions, before and after, and the
// ledger's refusals. None of the names and identifiers planted in the redacted canary ledger may reach the model
// through it, whatever the host's contexts ask for.

const capabilities = [...coreCapabilities, ...engineCapabilities.filter((capability) => !coreCapabilities.includes(capability))];
const PLANTED_ROWS = ["t-pix-out", "t-pix-in", "t-card", "t-ted", "t-email", "t-phone", "t-evp", "t-boleto", "t-self", "t-magie"];

describe("canary: the chat's drafting tool masks planted personal data in everything it sends to the model", () => {
  let tempDir: string, databasePath: string;
  const unredacted = (open: typeof openForReadTool) => (): CapabilityContext => ({ databasePath, redact: false, readOnly: null, db: () => open(databasePath, [engineMigrations]) });

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-canary-proposals-"));
    databasePath = path.join(tempDir, "finance.db");
    seedRedactedLedger(databasePath);
  });
  after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  it("drafts over every planted transaction and leaks nothing in the result, its errors or the tool list", async () => {
    const bridge = createToolBridge(capabilities, unredacted(openForReadTool), { proposals: unredacted((file, migrations) => openLedgerForWriting(file, { migrations })) });
    const sent: string[] = [JSON.stringify(bridge.tools)];
    const run = async (args: unknown) => {
      const result = await bridge.run({ callId: `call-${sent.length}`, name: "propose_corrections", namespace: "saldo", arguments: JSON.stringify(args) });
      sent.push(result.output);
      return result;
    };
    const drafted = await run({ title: "Sort out Zorbina Quuxwell and 123.456.789-01", createCategories: ["Gifts"],
      changes: PLANTED_ROWS.map((transactionId, index) => index % 2 ? { transactionId, category: "Gifts" } : { transactionId, classification: "other", excludeFromSpending: true }) });
    assert.equal(drafted.ok, true, JSON.parse(drafted.output).error?.code);
    assert.ok(drafted.proposal);
    const body = JSON.parse(drafted.output);
    assert.deepEqual(body.items.map((item: { transactionId: string }) => item.transactionId), PLANTED_ROWS);
    // The planted data is in the draft the ledger holds (the suite can fail), and only redacted in what was sent.
    const db = openForReadTool(databasePath, [engineMigrations]);
    try { assert.ok(leaks(JSON.stringify(getChangeBatch(db, drafted.proposal))).includes("zorbina")); } finally { db.close(); }
    // The ledger's refusals echo what was asked for.
    assert.equal((await run({ title: "Missing", changes: [{ transactionId: "missing-Zorbina-12345678901", category: "Bills" }] })).ok, false);
    assert.equal((await run({ title: "Unknown", changes: [{ transactionId: "t-pix-out", category: "Oswaldine Sorrel" }] })).ok, false);
    for (const [index, text] of sent.entries()) assert.deepEqual(leaks(text), [], `what was sent to the model (item ${index}) leaked planted data`);
  });
});
