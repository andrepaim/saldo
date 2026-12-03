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
// ledger's refusals. Chat anonymizes nothing, so the names and identifiers planted in the redacted canary ledger reach
// the model through it as stored, whatever the host's contexts ask for; raw payloads, paths and placeholders do not.

const capabilities = [...coreCapabilities, ...engineCapabilities.filter((capability) => !coreCapabilities.includes(capability))];
const PLANTED_ROWS = ["t-pix-out", "t-pix-in", "t-card", "t-ted", "t-email", "t-phone", "t-evp", "t-boleto", "t-self", "t-magie"];
// What those rows' descriptions hold, folded as `leaks` folds them.
const STORED = ["zorbina", "quuxwell", "plimth", "oswaldine", "sorrel", "joana", "carvalhosa", "quillonia", "vantorp",
  "123.456.789-01", "12.345.678/0001-90", "name@host", "99999-8888", "7d9f3c2a", "987654321098", "12345678901"];
const NEVER = /raw_?json|payment_?data_?json|rawPayload|\[(?:COUNTERPARTY\*?|ACCOUNT_OWNER|PERSON|TAX_ID|PATH)\]/i;

describe("canary: the chat's drafting tool sends planted names as stored, and never a raw payload or a path", () => {
  let tempDir: string, databasePath: string;
  const redacted = (open: typeof openForReadTool) => (): CapabilityContext => ({ databasePath, redact: true, readOnly: null, db: () => open(databasePath, [engineMigrations]) });

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-canary-proposals-"));
    databasePath = path.join(tempDir, "finance.db");
    seedRedactedLedger(databasePath);
  });
  after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  it("drafts over every planted transaction and returns the names verbatim, in the result and its errors", async () => {
    const bridge = createToolBridge(capabilities, redacted(openForReadTool), { proposals: redacted((file, migrations) => openLedgerForWriting(file, { migrations })) });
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
    // What the model reads of the draft is what the ledger holds: the same descriptions, the model's own title included.
    assert.equal(body.proposal.title, "Sort out Zorbina Quuxwell and 123.456.789-01");
    const db = openForReadTool(databasePath, [engineMigrations]);
    try {
      const batch = getChangeBatch(db, drafted.proposal);
      assert.deepEqual(body.items.map((item: { description: string }) => item.description), batch?.items.map((item) => item.preview.description));
    } finally { db.close(); }
    assert.deepEqual(STORED.filter((token) => !leaks(drafted.output).includes(token)), [], "a stored name or identifier did not reach the model");
    // The ledger's refusals echo what was asked for.
    const missing = await run({ title: "Missing", changes: [{ transactionId: "missing-Zorbina-12345678901", category: "Bills" }] });
    assert.equal(missing.ok, false);
    assert.match(missing.output, /missing-Zorbina-12345678901/);
    assert.equal((await run({ title: "Unknown", changes: [{ transactionId: "t-pix-out", category: "Oswaldine Sorrel" }] })).ok, false);
    for (const [index, text] of sent.entries()) {
      assert.doesNotMatch(text, NEVER, `what was sent to the model (item ${index}) holds a raw payload or a placeholder`);
      assert.ok(!text.includes(tempDir), `what was sent to the model (item ${index}) holds the ledger's path`);
    }
  });
});
