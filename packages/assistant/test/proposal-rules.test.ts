import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { applyChangeBatch, discardChangeBatch, getChangeBatch, undoChangeBatch } from "@saldo/core/changes";
import { createCategory, seedCategories } from "@saldo/core/categories";
import { openLedgerForWriting } from "@saldo/core/database";
import { addLocalRule, deleteLocalRule, listLocalRules } from "@saldo/core/local-rules";
import { type CapabilityContext, coreCapabilities } from "@saldo/core/mcp/registry";
import { openForReadTool } from "@saldo/core/mcp/server";
import { engineMigrations, openEngineDatabase } from "@saldo/engine/database";
import { engineCapabilities } from "@saldo/engine/mcp";
import { buildInstructions } from "../src/instructions.js";
import { MAX_PROPOSAL_RULES, PROPOSAL_TOOL } from "../src/proposals.js";
import { createToolBridge } from "../src/tools.js";
import { inventedLedger } from "./helpers.js";

// Rules in a proposal: drafted only, for a description the ledger already holds, and summarized back to the model
// with what they match. Invented data only (helpers.ts's ledger).

const capabilities = [...coreCapabilities, ...engineCapabilities];
const call = (name: string, args: unknown, callId = "call_1") => ({ callId, name, namespace: "saldo", arguments: JSON.stringify(args) });
const error = (output: string) => JSON.parse(output).error as { code: string; message: string } | undefined;
const SHOP = "MERCADO INVENTADO";

describe("rules in a proposal", () => {
  let directory: string, databasePath: string, read: () => CapabilityContext, write: () => CapabilityContext;
  before(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-assistant-rules-"));
    ({ databasePath } = inventedLedger(directory));
    const db = openEngineDatabase(databasePath);
    try { seedCategories(db); } finally { db.close(); }
    read = () => ({ databasePath, redact: false, readOnly: null, db: () => openForReadTool(databasePath, [engineMigrations]) });
    write = () => ({ databasePath, redact: false, readOnly: null, db: () => openLedgerForWriting(databasePath, { migrations: [engineMigrations] }) });
  });
  after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const ledger = <T>(run: (db: ReturnType<typeof openEngineDatabase>) => T) => {
    const db = openEngineDatabase(databasePath);
    try { return run(db); } finally { db.close(); }
  };
  const state = () => ledger((db) => JSON.stringify([listLocalRules(db), db.prepare("SELECT id, effective_category, classification FROM classified_transactions ORDER BY id").all(),
    db.prepare("SELECT COUNT(*) AS n FROM change_batches").get()]));
  const bridge = () => createToolBridge(capabilities, read, { proposals: write });

  it("offers a closed rule schema, bounded, beside optional changes", () => {
    const tool = bridge().tools.find((item) => item.name === PROPOSAL_TOOL)!;
    const properties = tool.parameters.properties as Record<string, { items?: Record<string, unknown>; maxItems?: number; minItems?: number }>;
    assert.equal(properties.rules.maxItems, MAX_PROPOSAL_RULES);
    assert.equal(properties.changes.minItems, undefined);
    assert.deepEqual(tool.parameters.required, ["title"]);
    const rule = properties.rules.items!;
    assert.equal(rule.additionalProperties, false);
    assert.deepEqual(Object.keys(rule.properties as object).sort(), ["accountType", "category", "classification", "description", "direction", "rail"]);
    assert.deepEqual(rule.required, ["description"]);
    const description = (rule.properties as Record<string, { maxLength?: number }>).description;
    assert.equal(description.maxLength, 200);
  });

  it("refuses a malformed rule, too many rules, and a proposal with neither changes nor rules, and drafts nothing", async () => {
    const before = state(), tools = bridge();
    const one = (extra: Record<string, unknown>) => ({ description: SHOP, category: "Groceries", ...extra });
    const refused: unknown[] = [
      { title: "Nothing" },
      { title: "Empty", changes: [], rules: [] },
      { title: "Bare", rules: [{ description: SHOP }] },
      { title: "Blank", rules: [one({ description: "   " })] },
      { title: "Long", rules: [one({ description: "x".repeat(201) })] },
      { title: "Extra", rules: [one({ transactionId: "t-shop" })] },
      { title: "Extra", rules: [one({ id: 3 })] },
      { title: "Extra", rules: [one({ note: "remember this" })] },
      { title: "Extra", rules: [one({ delete: true })] },
      { title: "Null", rules: [one({ category: null })] },
      { title: "Placeholder", rules: [one({ category: "[PERSON]" })] },
      { title: "Account", rules: [one({ accountType: "WALLET" })] },
      { title: "Direction", rules: [one({ direction: "out" })] },
      { title: "Rail", rules: [one({ rail: "PIX; DROP" })] },
      { title: "Too many", rules: Array.from({ length: MAX_PROPOSAL_RULES + 1 }, (_, index) => one({ description: `${SHOP} ${index}` })) },
      { title: "Unused", createCategories: ["Invented Unused"], rules: [one({})] },
    ];
    for (const args of refused) {
      const result = await tools.run(call(PROPOSAL_TOOL, args));
      assert.deepEqual([result.ok, error(result.output)?.code, result.proposal], [false, "VALIDATION_ERROR", undefined], JSON.stringify(args).slice(0, 200));
    }
    assert.equal(state(), before);
  });

  it("refuses a rule for a description no transaction has, so the model cannot plant one for text never seen", async () => {
    const before = state();
    for (const rule of [{ description: "MERCADO INVENTADO FILIAL", category: "Groceries" }, { description: SHOP, category: "Groceries", accountType: "CREDIT" }]) {
      const result = await bridge().run(call(PROPOSAL_TOOL, { title: "Planted", changes: [{ transactionId: "t-mail", classification: "other" }], rules: [rule] }));
      assert.deepEqual([result.ok, error(result.output)?.code, result.proposal], [false, "VALIDATION_ERROR", undefined]);
      assert.match(error(result.output)!.message, /No transaction has the description/);
    }
    assert.equal(state(), before);
  });

  it("refuses a rule Saldo already has, naming it", async () => {
    const stored = ledger((db) => addLocalRule(db, { description: SHOP, category: "Groceries" }));
    try {
      const before = state();
      const result = await bridge().run(call(PROPOSAL_TOOL, { title: "Again", rules: [{ description: SHOP.toLowerCase(), category: "Groceries" }] }));
      assert.deepEqual([result.ok, error(result.output)?.code], [false, "CONFLICT"]);
      assert.match(error(result.output)!.message, new RegExp(`already has this rule \\(rule ${stored.id}: “mercado inventado” → Groceries\\)`));
      assert.equal(state(), before);
    } finally { ledger((db) => deleteLocalRule(db, stored.id)); }
  });

  it("drafts a rules-only proposal that adds nothing, and tells the model what each rule matches", async () => {
    const before = state();
    const result = await bridge().run(call(PROPOSAL_TOOL, { title: "Remember the market", createCategories: ["Invented Market"],
      rules: [{ description: ` ${SHOP} `, category: "Invented Market", direction: "debit" }, { description: "Pix chave name@host.com", classification: "internal_transfer", rail: "pix" }] }));
    assert.equal(result.ok, true, result.output);
    const after = JSON.parse(state());
    assert.equal(JSON.stringify(after.slice(0, 2)), JSON.stringify(JSON.parse(before).slice(0, 2)), "no rule is added and nothing a person sees changes");
    const body = JSON.parse(result.output);
    assert.deepEqual(body.proposal, { id: result.proposal, title: "Remember the market", status: "draft", changes: 0, rules: 2, createCategories: ["Invented Market"] });
    assert.match(body.note, /Nothing has changed.*future transactions/);
    assert.deepEqual(body.items, []);
    assert.deepEqual(body.rules, [
      { description: SHOP, category: "Invented Market", classification: null, accountType: null, direction: "DEBIT", rail: null, matchesNow: 1, wouldChange: 1, keepTheirOwn: 0, setByThisProposal: 0 },
      { description: "Pix chave name@host.com", category: null, classification: "internal_transfer", accountType: null, direction: null, rail: "PIX", matchesNow: 1, wouldChange: 1, keepTheirOwn: 0, setByThisProposal: 0 },
    ]);
    // Applied by the person, the rules are added; undone, they are removed.
    ledger((db) => {
      applyChangeBatch(db, result.proposal!, { revision: getChangeBatch(db, result.proposal!)!.revision! });
      assert.equal(listLocalRules(db).length, 2);
      assert.equal(undoChangeBatch(db, result.proposal!).rules.every((rule) => rule.undo === "removed"), true);
      assert.deepEqual(listLocalRules(db), []);
    });
  });

  it("counts the transactions the proposal's own changes already cover", async () => {
    const result = await bridge().run(call(PROPOSAL_TOOL, { title: "Both", changes: [{ transactionId: "t-shop", category: "Groceries", excludeFromSpending: true }],
      rules: [{ description: SHOP, category: "Groceries" }] }));
    assert.equal(result.ok, true, result.output);
    const body = JSON.parse(result.output);
    assert.deepEqual([body.proposal.changes, body.proposal.rules], [1, 1]);
    assert.deepEqual(body.rules.map((rule: Record<string, number>) => [rule.matchesNow, rule.wouldChange, rule.setByThisProposal]), [[1, 0, 1]]);
    assert.equal(ledger((db) => getChangeBatch(db, result.proposal!))?.rules[0].preview?.sample[0].outcome, "proposal");
  });

  it("compares new categories' names as the ledger does, so it neither refuses two it keeps apart nor creates one nothing uses", async () => {
    // SQLite's NOCASE folds only A to Z: "Água" and "água" are two categories.
    ledger((db) => createCategory(db, "Invented água"));
    const before = state();
    const unused = await bridge().run(call(PROPOSAL_TOOL, { title: "Water", createCategories: ["Invented Água"], rules: [{ description: SHOP, category: "Invented água" }] }));
    assert.deepEqual([unused.ok, error(unused.output)?.code], [false, "VALIDATION_ERROR"]);
    assert.match(error(unused.output)!.message, /Nothing uses: Invented Água\./);
    assert.equal(state(), before);

    const pair = await bridge().run(call(PROPOSAL_TOOL, { title: "Wood", createCategories: ["Invented Ébano", "Invented ébano"],
      changes: [{ transactionId: "t-mail", category: "Invented Ébano" }], rules: [{ description: SHOP, category: "Invented ébano" }] }));
    assert.equal(pair.ok, true, pair.output);
    assert.deepEqual(JSON.parse(pair.output).proposal.createCategories, ["Invented Ébano", "Invented ébano"]);
    ledger((db) => discardChangeBatch(db, pair.proposal!));
  });

  it("teaches the workflow in the instructions only when proposals are offered", () => {
    const offered = buildInstructions({ now: new Date(2026, 7, 20), currency: "BRL", proposals: true });
    assert.match(offered, /rule_list/);
    assert.match(offered, /future transactions/);
    assert.doesNotMatch(buildInstructions({ now: new Date(2026, 7, 20), currency: "BRL" }), /rule_list|future transactions/);
  });
});
