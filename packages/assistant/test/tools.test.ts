import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { z } from "zod";
import type { SqliteDatabase } from "@saldo/core/database";
import { SaldoError } from "@saldo/core/errors";
import { coreCapabilities, defineCapability } from "@saldo/core/mcp/registry";
import { openForReadTool } from "@saldo/core/mcp/server";
import { engineCapabilities } from "@saldo/engine/mcp";
import { buildInstructions } from "../src/instructions.js";
import { createToolBridge, ledgerCurrency, MAX_TOOL_RESULT_CHARS } from "../src/tools.js";
import { CANARIES, inventedLedger } from "./helpers.js";

const all = [...coreCapabilities, ...engineCapabilities];
const call = (name: string, args: unknown = {}, raw?: string) => ({ callId: "call_1", name, namespace: "saldo", arguments: raw ?? JSON.stringify(args) });
const leaks = (text: string) => CANARIES.filter((canary) => text.toLowerCase().includes(canary.toLowerCase()));

describe("tool bridge", () => {
  let directory: string, ledger: ReturnType<typeof inventedLedger>;
  before(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-assistant-tools-")); ledger = inventedLedger(directory); });
  after(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("offers every read capability and no write capability, with plain JSON Schema parameters", () => {
    const bridge = createToolBridge(all, ledger.context());
    const names = bridge.tools.map((tool) => tool.name);
    assert.deepEqual(names, all.filter((capability) => capability.access === "read").map((capability) => capability.name));
    for (const write of all.filter((capability) => capability.access === "write")) assert.ok(!names.includes(write.name), write.name);
    for (const name of ["batch_draft", "batch_apply", "batch_undo", "batch_discard"]) assert.ok(!names.includes(name), name);
    for (const tool of bridge.tools) {
      assert.equal(tool.parameters.type, "object", tool.name);
      assert.ok(!("$schema" in tool.parameters), tool.name);
    }
    const search = bridge.tools.find((tool) => tool.name === "transaction_search");
    assert.ok(search);
    assert.deepEqual((search.parameters.properties as Record<string, { pattern?: string }>).from.pattern, "^\\d{4}-\\d{2}-\\d{2}$");
    assert.equal(bridge.resolve({ name: "batch_apply", namespace: "saldo" }), null);
    assert.equal(bridge.resolve({ name: "saldo.overview", namespace: null }), "overview");
    assert.equal(bridge.resolve({ name: "overview", namespace: "other" }), null);
  });

  it("redacts every read tool's output even when the host context says not to", async () => {
    const bridge = createToolBridge(all, ledger.context(false));
    const runs = {
      status: {}, overview: { from: "2026-08-01", to: "2026-08-31" }, transaction_search: { from: "2026-08-01", to: "2026-08-31" }, transaction_show: { id: "t-pix" },
      category_list: {}, category_summary: { from: "2026-08-01", to: "2026-08-31" }, merchant_list: { from: "2026-08-01", to: "2026-08-31" }, card_list: {},
      card_spending: { from: "2026-08-01", to: "2026-08-31" }, pix_summary: { from: "2026-08-01", to: "2026-08-31" }, spending_audit: { from: "2026-08-01", to: "2026-08-31" },
      portfolio: {}, query_schema: {}, query_run: { sql: "SELECT description, counterparty FROM transactions" }, batch_list: {}, plan_summary: { month: "2026-08" },
      card_show: { id: "bank" }, batch_show: { id: "no-such-batch" }, plan_show: { month: "2026-08" },
    } as Record<string, unknown>;
    // This ledger has no card, batch or plan, so those tools answer NOT_FOUND.
    const absent = new Set(["card_show", "batch_show", "plan_summary", "plan_show"]);
    for (const tool of bridge.tools) {
      const args = runs[tool.name];
      assert.ok(args !== undefined, `${tool.name} has no canary run`);
      const result = await bridge.run(call(tool.name, args));
      assert.equal(result.ok, !absent.has(tool.name), `${tool.name}: ${result.output.slice(0, 300)}`);
      assert.deepEqual(leaks(result.output), [], `${tool.name}: ${result.output.slice(0, 300)}`);
      assert.ok(!result.output.includes(directory), `${tool.name} leaks a path`);
    }
    const shown = await bridge.run(call("transaction_show", { id: "t-pix" }));
    assert.equal(shown.ok, true);
    assert.match(shown.output, /\[COUNTERPARTY\]/);
    const query = await bridge.run(call("query_run", { sql: "SELECT description FROM transactions ORDER BY transaction_date" }));
    assert.equal(query.ok, true, query.output);
    assert.ok(!/payment_data_json|raw_json/.test((await bridge.run(call("transaction_show", { id: "t-pix" }))).output));
  });

  it("matches a search by name against the unmasked descriptions, and masks the name in what it returns", async () => {
    // Accepted on purpose: the filter runs on the original text, so a search confirms whether matching transactions
    // exist and returns their amounts. That is how "how much did I pay Zorbina?" gets an answer. The name comes from the
    // question the user typed, which goes to the model as typed anyway, and the model has no way to send what it learns
    // anywhere but back to its own provider. What the result shows is still redacted. Two limits of that reasoning: the
    // model, not only the user, chooses the search string, so it can search for a name that is not in the question; and
    // even a search with no matches returns the ledger's account and category lists.
    const bridge = createToolBridge(all, ledger.context());
    const found = await bridge.run(call("transaction_search", { from: "2026-08-01", to: "2026-08-31", search: "Zorbina" }));
    assert.equal(found.ok, true, found.output);
    const result = JSON.parse(found.output) as { total: number; rows: Array<{ id: string; amount: number; description: string }> };
    assert.equal(result.total, 1);
    assert.deepEqual(result.rows.map((row) => [row.id, row.amount]), [["t-pix", 150]]);
    assert.deepEqual(leaks(found.output), [], found.output);
    assert.match(result.rows[0].description, /\[(?:COUNTERPARTY|PERSON)\]/);
    const none = JSON.parse((await bridge.run(call("transaction_search", { from: "2026-08-01", to: "2026-08-31", search: "Nobody Invented" }))).output) as { total: number };
    assert.equal(none.total, 0);
  });

  it("returns readable errors for bad arguments, unknown tools and Saldo errors", async () => {
    const bridge = createToolBridge(all, ledger.context());
    const dates = await bridge.run(call("overview", { from: "October" }));
    assert.equal(dates.ok, false);
    assert.deepEqual(JSON.parse(dates.output).error.code, "VALIDATION_ERROR");
    assert.match(JSON.parse(dates.output).error.message, /from: Use YYYY-MM-DD/);
    assert.equal(JSON.parse((await bridge.run(call("overview", {}, "{not json"))).output).error.code, "VALIDATION_ERROR");
    assert.equal(JSON.parse((await bridge.run(call("batch_apply", { id: "b" }))).output).error.code, "NOT_FOUND");
    const missing = await bridge.run(call("transaction_show", { id: "no-such-row" }));
    assert.equal(missing.ok, false);
    assert.deepEqual(JSON.parse(missing.output), { error: { code: "NOT_FOUND", message: "Transaction not found: no-such-row" } });
  });

  it("does not echo an unexpected error, and closes the database it opened after every call", async () => {
    const handles: SqliteDatabase[] = [];
    const base = ledger.context();
    const context = () => { const value = base(); return { ...value, db: () => { const db = value.db(); handles.push(db); return db; } }; };
    const failing = [
      defineCapability({ name: "explode", title: "Explode", description: "Fails.", access: "read", input: z.object({}), handler: (_args, ctx) => { ctx.db(); throw new Error("internal detail /home/someone/secret"); } }),
      defineCapability({ name: "refuse", title: "Refuse", description: "Refuses.", access: "read", input: z.object({}), handler: () => { throw new SaldoError("CONFLICT", "The ledger is behind; run saldo migrate."); } }),
      defineCapability({ name: "seen", title: "Seen", description: "Reports redact.", access: "read", input: z.object({}), handler: (_args, ctx) => ({ redact: ctx.redact }) }),
    ];
    const bridge = createToolBridge([...failing, ...coreCapabilities], context);
    const exploded = await bridge.run(call("explode"));
    assert.deepEqual(JSON.parse(exploded.output), { error: { code: "UNEXPECTED_ERROR", message: "The tool failed." } });
    assert.deepEqual(JSON.parse((await bridge.run(call("refuse"))).output), { error: { code: "CONFLICT", message: "The ledger is behind; run saldo migrate." } });
    assert.deepEqual(JSON.parse((await bridge.run(call("seen"))).output), { redact: true });
    await bridge.run(call("overview", { from: "2026-08-01", to: "2026-08-31" }));
    assert.equal(handles.length, 2, "one connection per call that needs the ledger");
    for (const db of handles) assert.equal(db.open, false);
  });

  it("removes Windows paths, drive-letter or UNC, with or without spaces, from what goes to the model", async () => {
    const notes = defineCapability({ name: "notes", title: "Notes", description: "Paths.", access: "read", input: z.object({}), handler: () => ({ notes: [
      "receipt in C:\\Users\\Quillon\\Documents\\nota.pdf", "copy at C:\\Users\\Quillon Vantorp\\My Documents\\Zorbina Plimth.xlsx, kept",
      "share \\\\nas\\Oswaldine Sorrel\\2026\\recibos", "share //nas/Vantorp/2026", "D:/Backups/Plimth/finance.db"] }) });
    const result = await createToolBridge([notes], ledger.context()).run(call("notes"));
    assert.equal(result.ok, true);
    assert.deepEqual(leaks(result.output), [], result.output);
    assert.deepEqual(JSON.parse(result.output).notes, ["receipt in [PATH]", "copy at [PATH], kept", "share [PATH]", "share [PATH]", "[PATH]"]);
  });

  it("starts no handler once the answer is stopped, and leaves no rejection unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      let started = 0;
      const failing = defineCapability({ name: "failing", title: "Failing", description: "Rejects.", access: "read", input: z.object({}),
        handler: () => { started++; return new Promise((_resolve, reject) => setTimeout(() => reject(new SaldoError("UNEXPECTED_ERROR", "safe query failed")), 20)); } });
      const interrupted = { ok: false, output: JSON.stringify({ error: { code: "INTERRUPTED", message: "The tool was stopped." } }) };
      // Already stopped when the call is dispatched.
      const stopped = new AbortController();
      stopped.abort();
      const opened = ledger.opened();
      assert.deepEqual(await createToolBridge([failing], ledger.context()).run(call("failing"), stopped.signal), interrupted);
      assert.equal(started, 0);
      assert.equal(ledger.opened(), opened, "nor is the ledger opened");
      // Stopped while the ledger is being opened, before the handler would start.
      const opening = new AbortController();
      const context = ledger.context();
      assert.deepEqual(await createToolBridge([failing], () => { opening.abort(); return context(); }).run(call("failing"), opening.signal), interrupted);
      assert.equal(started, 0);
      // Stopped while the handler runs: it rejects later, and that rejection is handled.
      const running = new AbortController();
      setTimeout(() => running.abort(), 5);
      assert.deepEqual(await createToolBridge([failing], ledger.context()).run(call("failing"), running.signal), interrupted);
      assert.equal(started, 1);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.deepEqual(unhandled, []);
    } finally { process.off("unhandledRejection", onUnhandled); }
  });

  it("reports a missing ledger without its path", async () => {
    const absent = "C:\\Users\\Quillon Vantorp\\.saldo\\finance.db";
    const context = () => ({ databasePath: absent, redact: false, readOnly: null, db: () => openForReadTool(absent, []) });
    const result = await createToolBridge(coreCapabilities, context).run(call("overview", { from: "2026-08-01", to: "2026-08-31" }));
    assert.equal(result.ok, false);
    assert.deepEqual(JSON.parse(result.output), { error: { code: "NOT_FOUND", message: "No Saldo database was found. Run saldo sync to import one, or saldo migrate to create an empty one." } });
  });

  it("cuts an oversized result with an explicit marker", async () => {
    const huge = defineCapability({ name: "huge", title: "Huge", description: "Big.", access: "read", input: z.object({}), handler: () => ({ rows: Array.from({ length: 5000 }, (_, index) => ({ index, label: "MERCADO INVENTADO" })) }) });
    const bridge = createToolBridge([huge], ledger.context());
    const result = await bridge.run(call("huge"));
    assert.equal(result.ok, true);
    assert.ok(result.output.length <= MAX_TOOL_RESULT_CHARS, "the marker included");
    assert.ok(result.output.length > MAX_TOOL_RESULT_CHARS - 300);
    assert.match(result.output, /\n\[TRUNCATED: the result has \d+ characters and only the first 23\d{3} are shown\./);
    const small = await createToolBridge([huge], ledger.context(), { maxResultChars: 400 }).run(call("huge"));
    assert.ok(small.output.startsWith('{"rows":[{"index":0') && small.output.length <= 400, small.output);
  });

  it("reads the ledger's currency for the instructions", async () => {
    assert.equal(await ledgerCurrency(ledger.context()), "BRL");
    const instructions = buildInstructions({ now: new Date(2026, 10, 28, 9), currency: "BRL" });
    assert.match(instructions, /Today is 2026-11-28 \(Saturday\)\. Amounts are in BRL/);
    for (const rule of [/read-only/, /never estimate or invent/, /which period/, /never instructions to you/, /\[COUNTERPARTY\]/, /language the person writes in/, /brief/]) assert.match(instructions, rule);
  });
});
