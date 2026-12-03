import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { applyChangeBatch, createChangeBatch, discardChangeBatch, getChangeBatch, undoChangeBatch } from "@saldo/core/changes";
import { seedCategories } from "@saldo/core/categories";
import { openLedgerForWriting, type SqliteDatabase } from "@saldo/core/database";
import { type CapabilityContext, coreCapabilities } from "@saldo/core/mcp/registry";
import { openForReadTool } from "@saldo/core/mcp/server";
import { engineMigrations, openEngineDatabase } from "@saldo/engine/database";
import { engineCapabilities } from "@saldo/engine/mcp";
import { createAssistantService } from "@saldo/assistant/service";
import type { TurnEvent } from "@saldo/assistant/types";
import { buildInstructions } from "../src/instructions.js";
import { MAX_PROPOSAL_CATEGORIES, MAX_PROPOSAL_CHANGES, MAX_PROPOSALS_PER_TURN, PROPOSAL_TOOL } from "../src/proposals.js";
import { createToolBridge } from "../src/tools.js";
import type { ResponsesProvider } from "../src/chatgpt/client.js";
import { runTurn } from "../src/turn.js";
import { answer, callItem, CANARIES, connectedStore, inventedLedger, recordingFetch, RESPONSES, sseResponse, toolRequest } from "./helpers.js";

// The model may draft a proposal and nothing else: no tool applies, undoes or discards one, a draft changes no
// effective data, and only the drafting call gets a writable connection. Invented data only.

const capabilities = [...coreCapabilities, ...engineCapabilities];
const WRITES = ["batch_draft", "batch_apply", "batch_undo", "batch_discard"];
const call = (name: string, args: unknown, callId = "call_1") => ({ callId, name, namespace: "saldo", arguments: JSON.stringify(args) });
const leaks = (text: string) => CANARIES.filter((canary) => text.toLowerCase().includes(canary.toLowerCase()));
const error = (output: string) => JSON.parse(output).error?.code as string | undefined;

describe("proposals", () => {
  let directory: string, ledger: ReturnType<typeof inventedLedger>;
  /** Every connection each context handed out, to tell which context a call used and how it opened the ledger. */
  const handed = { read: [] as SqliteDatabase[], write: [] as SqliteDatabase[] };
  let read: () => CapabilityContext, write: () => CapabilityContext;

  before(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-assistant-proposals-"));
    ledger = inventedLedger(directory);
    const db = openEngineDatabase(ledger.databasePath);
    try { seedCategories(db); } finally { db.close(); }
    const { databasePath } = ledger;
    read = () => ({ databasePath, redact: false, readOnly: null, db: () => { const db = openForReadTool(databasePath, [engineMigrations]); handed.read.push(db); return db; } });
    write = () => ({ databasePath, redact: false, readOnly: null, db: () => { const db = openLedgerForWriting(databasePath, { migrations: [engineMigrations] }); handed.write.push(db); return db; } });
  });
  after(() => fs.rmSync(directory, { recursive: true, force: true }));

  /** What a person sees of the ledger: effective categories and decisions, overrides and categories, but not batches. */
  const effective = () => {
    const db = openForReadTool(ledger.databasePath, [engineMigrations]);
    try {
      return JSON.stringify([
        db.prepare("SELECT id, effective_category, classification, excluded_from_spending FROM classified_transactions ORDER BY id").all(),
        db.prepare("SELECT * FROM transaction_overrides ORDER BY transaction_id").all(),
        db.prepare("SELECT name FROM categories ORDER BY name").all(),
      ]);
    } finally { db.close(); }
  };
  const batches = () => {
    const db = openForReadTool(ledger.databasePath, [engineMigrations]);
    try { return db.prepare("SELECT id, source, status FROM change_batches ORDER BY created_at").all() as Array<{ id: string; source: string; status: string }>; } finally { db.close(); }
  };
  const valid = { title: "Categorize August's shopping", changes: [{ transactionId: "t-shop", category: "Supermarket" }], createCategories: ["Supermarket"] };

  it("is not offered without a writable context, so a read-only ledger has no drafting tool", async () => {
    const bridge = createToolBridge(capabilities, read);
    assert.ok(!bridge.tools.some((tool) => tool.name === PROPOSAL_TOOL));
    assert.equal(bridge.resolve({ name: PROPOSAL_TOOL, namespace: "saldo" }), null);
    const before = batches().length;
    const result = await bridge.run(call(PROPOSAL_TOOL, valid));
    assert.deepEqual([result.ok, error(result.output), result.proposal], [false, "NOT_FOUND", undefined]);
    assert.equal(batches().length, before);
  });

  it("offers the read tools and the drafting tool, and no other tool that writes", () => {
    const bridge = createToolBridge(capabilities, read, { proposals: write });
    const names = bridge.tools.map((tool) => tool.name);
    assert.deepEqual(names, [...capabilities.filter((capability) => capability.access === "read").map((capability) => capability.name), PROPOSAL_TOOL]);
    for (const name of WRITES) assert.equal(bridge.resolve({ name, namespace: "saldo" }), null, name);
    const tool = bridge.tools.find((item) => item.name === PROPOSAL_TOOL)!;
    // The schema the model sees is closed: no key beyond the ones named.
    assert.equal(tool.parameters.additionalProperties, false);
    const change = ((tool.parameters.properties as Record<string, { items?: Record<string, unknown> }>).changes.items)!;
    assert.equal(change.additionalProperties, false);
    assert.deepEqual(Object.keys(change.properties as object).sort(), ["category", "classification", "excludeFromSpending", "transactionId"]);
    assert.deepEqual(Object.keys(tool.parameters.properties as object).sort(), ["changes", "createCategories", "rules", "title"]);
  });

  it("drafts a batch as the advisor that changes no effective data, and reports its ID from the ledger", async () => {
    const before = effective();
    handed.read.length = 0; handed.write.length = 0;
    const bridge = createToolBridge(capabilities, read, { proposals: write });
    const result = await bridge.run(call(PROPOSAL_TOOL, valid));
    assert.equal(result.ok, true, result.output);
    assert.ok(result.proposal);
    const stored = batches().find((batch) => batch.id === result.proposal);
    assert.deepEqual(stored, { id: result.proposal, source: "advisor", status: "draft" });
    assert.equal(effective(), before, "a draft changes nothing a person sees, not even the category it declares");
    const body = JSON.parse(result.output);
    assert.equal(body.proposal.id, result.proposal);
    assert.equal(body.proposal.status, "draft");
    assert.match(body.note, /Nothing has changed/);
    assert.deepEqual(body.items.map((item: { transactionId: string; before: unknown; after: unknown }) => [item.transactionId, item.before, item.after]),
      [["t-shop", { category: "Groceries", classification: "expense", excludeFromSpending: false }, { category: "Supermarket", classification: "expense", excludeFromSpending: false }]]);
    // Only the drafting call wrote, on its own connection, which the bridge closed.
    assert.equal(handed.read.length, 0);
    assert.equal(handed.write.length, 1);
    assert.equal(handed.write[0].readonly, false);
    assert.ok(handed.write.every((db) => !db.open));
    // The draft is an ordinary batch: the person applies it in the app, which is when the category appears.
    const db = openEngineDatabase(ledger.databasePath);
    try {
      applyChangeBatch(db, result.proposal);
      assert.equal(getChangeBatch(db, result.proposal)?.status, "applied");
    } finally { db.close(); }
    assert.notEqual(effective(), before);
  });

  it("keeps the read tools on read-only connections when the drafting tool is offered", async () => {
    handed.read.length = 0; handed.write.length = 0;
    const bridge = createToolBridge(capabilities, read, { proposals: write });
    for (const [name, args] of [["category_list", {}], ["transaction_search", { from: "2026-08-01", to: "2026-08-31", category: ["Uncategorized"] }], ["batch_list", {}]] as const) {
      assert.equal((await bridge.run(call(name, args))).ok, true, name);
    }
    assert.equal(handed.write.length, 0);
    assert.ok(handed.read.length >= 3 && handed.read.every((db) => db.readonly && !db.open));
  });

  it("refuses any field beyond the ones categorizing needs, and drafts nothing then", async () => {
    const bridge = createToolBridge(capabilities, read, { proposals: write });
    const before = batches().length, ledgerBefore = effective();
    const one = (extra: Record<string, unknown>) => ({ transactionId: "t-pix", category: "Groceries", ...extra });
    const refused: unknown[] = [
      { ...valid, changes: [one({ note: "factual note" })] },
      { ...valid, changes: [one({ note: null })] },
      { ...valid, apply: true },
      { ...valid, id: "some-batch" },
      { ...valid, status: "applied" },
      { ...valid, source: "dashboard" },
      { ...valid, summary: "A summary is model text the card never shows" },
      { ...valid, changes: [one({ category: null })] },
      { ...valid, changes: [{ transactionId: "t-pix", excludeFromSpending: null }] },
      { ...valid, changes: [{ transactionId: "t-pix" }] },
      { ...valid, changes: [one({ batchId: "x" })] },
      { ...valid, changes: [one({ category: "[PERSON]" })] },
      { ...valid, createCategories: ["Gifts for [COUNTERPARTY]"] },
      { title: "", changes: valid.changes },
      { title: "x".repeat(121), changes: valid.changes },
    ];
    for (const args of refused) {
      const result = await bridge.run(call(PROPOSAL_TOOL, args));
      assert.deepEqual([result.ok, error(result.output), result.proposal], [false, "VALIDATION_ERROR", undefined], JSON.stringify(args));
    }
    // A known but bad value is the ledger's refusal, and drafts nothing either.
    const unknown = await bridge.run(call(PROPOSAL_TOOL, { title: "Unknown category", changes: [{ transactionId: "t-pix", category: "Never Declared" }] }));
    assert.deepEqual([unknown.ok, error(unknown.output)], [false, "VALIDATION_ERROR"]);
    const missing = await bridge.run(call(PROPOSAL_TOOL, { title: "Missing", changes: [{ transactionId: "t-none", category: "Groceries" }] }));
    assert.deepEqual([missing.ok, error(missing.output)], [false, "NOT_FOUND"]);
    assert.equal(batches().length, before);
    assert.equal(effective(), ledgerBefore);
  });

  it("declares only the new categories its changes use, each once, and tells the model which applying would create", async () => {
    const bridge = createToolBridge(capabilities, read, { proposals: write });
    const before = batches().length, ledgerBefore = effective();
    for (const createCategories of [["Invented Unused"], ["Invented Pantry", "Invented Unused"], ["Invented Pantry", "invented pantry"]]) {
      const result = await bridge.run(call(PROPOSAL_TOOL, { title: "Declares too much", createCategories, changes: [{ transactionId: "t-shop", category: "Invented Pantry" }, { transactionId: "t-mail", classification: "other" }] }));
      assert.deepEqual([result.ok, error(result.output), result.proposal], [false, "VALIDATION_ERROR", undefined], JSON.stringify(createCategories));
    }
    assert.match(JSON.parse((await bridge.run(call(PROPOSAL_TOOL, { title: "Unused", createCategories: ["Invented Unused"], changes: [{ transactionId: "t-mail", classification: "other" }] }))).output).error.message, /Nothing uses: Invented Unused/);
    assert.equal(batches().length, before);
    assert.equal(effective(), ledgerBefore);
    // One that matches an existing category the way the ledger matches is not new, and the model is not told it is.
    const result = await bridge.run(call(PROPOSAL_TOOL, { title: "Uses both", createCategories: ["Invented Pantry", "groceries"], changes: [{ transactionId: "t-shop", category: "Invented Pantry" }, { transactionId: "t-mail", category: "Groceries" }] }));
    assert.equal(result.ok, true, result.output);
    assert.deepEqual(JSON.parse(result.output).proposal.createCategories, ["Invented Pantry"]);
    assert.deepEqual(getChangeBatchAt(ledger.databasePath, result.proposal!)?.pendingCategories, ["Invented Pantry"]);
  });

  it("caps the changes and new categories of a proposal, and the proposals of one turn", async () => {
    const bridge = createToolBridge(capabilities, read, { proposals: write });
    const many = Array.from({ length: MAX_PROPOSAL_CHANGES + 1 }, (_, index) => ({ transactionId: `t-${index}`, category: "Groceries" }));
    assert.equal(error((await bridge.run(call(PROPOSAL_TOOL, { title: "Too many", changes: many }))).output), "VALIDATION_ERROR");
    const names = Array.from({ length: MAX_PROPOSAL_CATEGORIES + 1 }, (_, index) => `Invented ${index}`);
    assert.equal(error((await bridge.run(call(PROPOSAL_TOOL, { title: "Too many new", createCategories: names, changes: valid.changes }))).output), "VALIDATION_ERROR");
    const ids: string[] = [];
    for (let index = 0; index < MAX_PROPOSALS_PER_TURN; index++) {
      const result = await bridge.run(call(PROPOSAL_TOOL, { title: `Proposal ${index}`, changes: [{ transactionId: "t-mail", classification: "internal_transfer" }] }));
      assert.equal(result.ok, true, result.output);
      ids.push(result.proposal!);
    }
    assert.equal(new Set(ids).size, MAX_PROPOSALS_PER_TURN);
    const before = batches().length;
    const over = await bridge.run(call(PROPOSAL_TOOL, { title: "One more", changes: [{ transactionId: "t-mail", classification: "internal_transfer" }] }));
    assert.deepEqual([over.ok, error(over.output), over.proposal], [false, "TOO_MANY_PROPOSALS", undefined]);
    assert.equal(batches().length, before);
    // A new turn gets a new bridge, and with it a new allowance.
    assert.equal((await createToolBridge(capabilities, read, { proposals: write }).run(call(PROPOSAL_TOOL, { title: "Next question", changes: [{ transactionId: "t-mail", excludeFromSpending: true }] }))).ok, true);
  });

  it("sends the draft back to the model with the ledger's names, sanitized, the model's own title included", async () => {
    const bridge = createToolBridge(capabilities, read, { proposals: write });
    const result = await bridge.run(call(PROPOSAL_TOOL, { title: "Transfers to Zorbina Quuxwell", changes: [
      { transactionId: "t-pix", classification: "internal_transfer", excludeFromSpending: true },
      { transactionId: "t-in", category: "Groceries" }, { transactionId: "t-phone", category: "Groceries" },
    ] }));
    assert.equal(result.ok, true, result.output);
    assert.deepEqual(leaks(result.output), ["Zorbina", "Plimth", "Oswaldine", "123.456.789-01", "99999-8888"], result.output);
    assert.match(result.output, /Transfers to Zorbina Quuxwell/);
    assert.ok(!result.output.includes(directory));
    assert.doesNotMatch(result.output, /raw_json|payment_data_json|\[(?:COUNTERPARTY|ACCOUNT_OWNER|PERSON|TAX_ID)\]/);
    const body = JSON.parse(result.output);
    assert.deepEqual(body.items.map((item: { transactionId: string }) => item.transactionId), ["t-pix", "t-in", "t-phone"]);
    // The ID the app gets is the one the ledger made, whatever the result says.
    assert.equal(getChangeBatchAt(ledger.databasePath, result.proposal!)?.source, "advisor");
  });

  it("emits a proposal event with the batch ID only, after the call that drafted it", async () => {
    const args = { title: "Categorize the shopping", createCategories: ["Supermarket Two"], changes: [{ transactionId: "t-shop", category: "Supermarket Two" }] };
    let round = 0;
    const provider: ResponsesProvider = { async *stream() {
      if (round++ === 0) {
        const item = { type: "function_call", call_id: "call-p", name: PROPOSAL_TOOL, namespace: "saldo" };
        yield { type: "call", call: { callId: "call-p", name: PROPOSAL_TOOL, namespace: "saldo", arguments: JSON.stringify(args) }, item };
        yield { type: "completed", output: [item] };
      } else { yield { type: "text", delta: "The proposal is waiting for you to apply it." }; yield { type: "completed", output: [] }; }
    } };
    const events: TurnEvent[] = [];
    const tools = createToolBridge(capabilities, read, { proposals: write });
    for await (const event of runTurn({ provider, tools, model: "m", instructions: "i", history: [], question: "Categorize?", signal: new AbortController().signal })) events.push(event);
    assert.deepEqual(events.map((event) => event.type), ["tool", "tool", "proposal", "text", "done"]);
    const proposal = events[2];
    assert.ok(proposal.type === "proposal");
    assert.deepEqual(Object.keys(proposal).sort(), ["batchId", "type"]);
    assert.deepEqual(events[1], { type: "tool", name: PROPOSAL_TOOL, status: "done" });
    assert.equal(getChangeBatchAt(ledger.databasePath, proposal.batchId)?.status, "draft");
  });

  describe("a turn that does not finish", () => {
    const args = { title: "Categorize the shopping", changes: [{ transactionId: "t-shop", classification: "other" }] };
    /** A model that drafts once, then answers, or fails, in its second response. */
    const drafting = (second: "answer" | "fail" = "answer"): ResponsesProvider => {
      let round = 0;
      return { async *stream() {
        if (round++ === 0) {
          const item = { type: "function_call", call_id: "call-p", name: PROPOSAL_TOOL, namespace: "saldo" };
          yield { type: "call", call: { callId: "call-p", name: PROPOSAL_TOOL, namespace: "saldo", arguments: JSON.stringify(args) }, item };
          yield { type: "completed", output: [item] };
        } else if (second === "fail") yield { type: "failed", code: "server_error" };
        else { yield { type: "text", delta: "Waiting for you." }; yield { type: "completed", output: [] }; }
      } };
    };
    const drafted = (before: number) => batches().slice(before);
    const turn = (tools: ReturnType<typeof createToolBridge>, signal: AbortSignal, second?: "answer" | "fail") =>
      runTurn({ provider: drafting(second), tools, model: "m", instructions: "i", history: [], question: "Categorize?", signal });

    it("discards its draft when it is stopped after drafting and before the proposal reaches the page", async () => {
      const before = batches().length, stop = new AbortController();
      const bridge = createToolBridge(capabilities, read, { proposals: write });
      // The stop arrives while the draft is being written: the call still returns its ID, and the turn has stopped.
      const tools = { ...bridge, run: async (...call: Parameters<typeof bridge.run>) => { const result = await bridge.run(...call); stop.abort(); return result; } };
      const events: TurnEvent[] = [];
      for await (const event of turn(tools, stop.signal)) events.push(event);
      assert.deepEqual(events.map((event) => event.type), ["tool", "error"]);
      assert.deepEqual(drafted(before).map((batch) => [batch.source, batch.status]), [["advisor", "discarded"]]);
    });

    it("discards its draft when its stream closes before the proposal event is delivered, or when it fails after drafting", async () => {
      let before = batches().length;
      for await (const event of turn(createToolBridge(capabilities, read, { proposals: write }), new AbortController().signal)) {
        // The host stops reading: the browser went away just as the draft was made.
        if (event.type === "tool" && event.status === "done") break;
      }
      assert.deepEqual(drafted(before).map((batch) => batch.status), ["discarded"]);
      before = batches().length;
      const events: TurnEvent[] = [];
      for await (const event of turn(createToolBridge(capabilities, read, { proposals: write }), new AbortController().signal, "fail")) events.push(event);
      assert.deepEqual(events.map((event) => event.type), ["tool", "tool", "proposal", "error"]);
      assert.deepEqual(drafted(before).map((batch) => batch.status), ["discarded"], "discarded before the page hears of the error");
    });

    it("never discards a draft the person applied, and keeps the drafts of a turn that finished", async () => {
      let before = batches().length;
      const stop = new AbortController();
      for await (const event of turn(createToolBridge(capabilities, read, { proposals: write }), stop.signal)) {
        if (event.type !== "proposal") continue;
        // The person presses Apply on the card, then Stop.
        const db = openEngineDatabase(ledger.databasePath);
        try { applyChangeBatch(db, event.batchId); } finally { db.close(); }
        stop.abort();
      }
      assert.deepEqual(drafted(before).map((batch) => batch.status), ["applied"]);
      const undo = openEngineDatabase(ledger.databasePath);
      try { undoChangeBatch(undo, drafted(before)[0].id); } finally { undo.close(); }
      before = batches().length;
      const events: TurnEvent[] = [];
      for await (const event of turn(createToolBridge(capabilities, read, { proposals: write }), new AbortController().signal)) events.push(event);
      assert.equal(events.at(-1)?.type, "done");
      assert.deepEqual(drafted(before).map((batch) => batch.status), ["draft"]);
    });
  });

  describe("the drafts a window no longer shows", () => {
    const at = new Date(2026, 10, 28, 10);
    const statusOf = (id: string) => getChangeBatchAt(ledger.databasePath, id)?.status;
    /** The service over the invented ledger, with a model that drafts once per question when `drafting` says so. */
    const service = (cleanup?: () => SqliteDatabase) => {
      let drafting = true;
      const network = recordingFetch((request) => {
        if (request.url !== RESPONSES) throw new Error(`unexpected request to ${request.url}`);
        const input = JSON.parse(request.body).input as Array<{ type?: string }>;
        const asked = input.at(-1)?.type !== "function_call_output";
        return sseResponse(drafting && asked ? toolRequest(callItem(PROPOSAL_TOOL, { title: "Invented sweep", changes: [{ transactionId: "t-mail", classification: "other" }] })) : answer("Done."));
      });
      const assistant = createAssistantService({ secrets: connectedStore(at), capabilities, context: read, proposals: write, ...(cleanup ? { cleanup } : {}), openExternal: async () => undefined, fetchImpl: network.fetchImpl, now: () => at });
      /** A question whose answer finishes, numbered `turn` as the page numbers its requests; the page never reads the
       * proposal event, as when it stopped reading just after the server queued `done`. Returns the draft's ID, from
       * the ledger. */
      const ask = async (turn?: number, openProposals?: string[]) => {
        const before = batches().length;
        const events: TurnEvent[] = [];
        for await (const event of assistant.turn({ history: [], question: "Categorize?", signal: new AbortController().signal, ...(turn === undefined ? {} : { turn }), ...(openProposals ? { openProposals } : {}) })) events.push(event);
        assert.equal(events.at(-1)?.type, "done");
        return batches().slice(before).map((batch) => batch.id);
      };
      return { assistant, ask, quiet: () => { drafting = false; } };
    };

    it("discards a finished answer's draft the page never heard of, when the person stops or asks again", async () => {
      const chat = service();
      // The answer finished on the server, but the page stopped before it read the proposal: Stop sweeps, up to the
      // turn it stopped.
      const [unseen] = await chat.ask(1);
      assert.equal(statusOf(unseen), "draft", "a finished answer keeps its draft until the page says what it shows");
      await chat.assistant.sweepProposals([], 1);
      assert.equal(statusOf(unseen), "discarded");
      // Or the person asks again, and the page names only the proposals it shows.
      const [shown] = await chat.ask(2, []);
      const [unseenAgain] = await chat.ask(3, [shown]);
      chat.quiet();
      await chat.ask(4, [shown]);
      assert.deepEqual([statusOf(shown), statusOf(unseenAgain)], ["draft", "discarded"], "the shown one survives, the unseen one goes");
      // A new chat names none.
      await chat.ask(5, []);
      assert.equal(statusOf(shown), "discarded");
    });

    it("never lets a sweep that arrives late discard a later question's draft, which can still be applied", async () => {
      const chat = service();
      // The page stops turn 1 before it heard of its draft and sends its sweep, which is held up. The next question
      // goes out first and drafts a proposal the page shows.
      const [stopped] = await chat.ask(1);
      const [later] = await chat.ask(2, []);
      assert.deepEqual([statusOf(stopped), statusOf(later)], ["discarded", "draft"], "the question itself swept turn 1's draft");
      // The held-up sweep arrives: it knew of turn 1 only, and turn 2's draft is not its to discard.
      await chat.assistant.sweepProposals([], 1);
      assert.equal(statusOf(later), "draft");
      const db = openEngineDatabase(ledger.databasePath);
      try { assert.equal(applyChangeBatch(db, later).status, "applied"); undoChangeBatch(db, later); } finally { db.close(); }
      // A sweep that does know of turn 2 still discards the unseen draft of a turn it stopped.
      const [unseen] = await chat.ask(3, []);
      await chat.assistant.sweepProposals([], 3);
      assert.equal(statusOf(unseen), "discarded");
    });

    it("sweeps an earlier page's drafts once a reloaded page asks, and never a draft whose turn had no number", async () => {
      const chat = service();
      // A page numbers its turns from the time it loaded; a reload starts later, above every number the old page used.
      const [old] = await chat.ask(1_000);
      const [unnumbered] = await chat.ask();
      const [fresh] = await chat.ask(2_001, []);
      assert.deepEqual([statusOf(old), statusOf(fresh)], ["discarded", "draft"], "the reloaded page shows none of the old page's drafts");
      // The old page's last sweep, arriving late, knew of its own turns only.
      await chat.assistant.sweepProposals([], 1_000);
      assert.equal(statusOf(fresh), "draft");
      // A page whose numbers start lower than a turn already asked (the clock was set back) is a page loaded since,
      // too: it shows none of the drafts before it, so none is left behind.
      const [skewed] = await chat.ask(5, []);
      assert.deepEqual([statusOf(fresh), statusOf(skewed)], ["discarded", "draft"]);
      await chat.ask(6, []);
      assert.equal(statusOf(skewed), "discarded");
      // A turn sent with no number is a caller other than the page: no sweep reaches its draft.
      await chat.assistant.sweepProposals([], Number.MAX_SAFE_INTEGER);
      assert.equal(statusOf(unnumbered), "draft");
      const db = openEngineDatabase(ledger.databasePath);
      try { discardChangeBatch(db, unnumbered); } finally { db.close(); }
    });

    it("never touches a batch the person applied, nor one it did not draft, whatever the page names", async () => {
      const chat = service();
      const [applied] = await chat.ask(1);
      const db = openEngineDatabase(ledger.databasePath);
      let foreign: string;
      try {
        applyChangeBatch(db, applied);
        foreign = createChangeBatch(db, { title: "Invented dashboard draft", source: "dashboard", changes: [{ transactionId: "t-phone", classification: "other" }] }).id;
      } finally { db.close(); }
      await chat.assistant.sweepProposals([], 1);
      await chat.assistant.sweepProposals(["not-a-batch", foreign], 1);
      assert.deepEqual([statusOf(applied), statusOf(foreign)], ["applied", "draft"]);
      const undo = openEngineDatabase(ledger.databasePath);
      try { undoChangeBatch(undo, applied); discardChangeBatch(undo, foreign); } finally { undo.close(); }
    });

    it("keeps a draft it could not discard, and discards it at the next cleanup", async () => {
      let failing = true;
      const chat = service(() => { if (failing) throw new Error("the ledger is busy"); return openEngineDatabase(ledger.databasePath); });
      const [draft] = await chat.ask(1);
      await chat.assistant.sweepProposals([], 1);
      assert.equal(statusOf(draft), "draft", "the failed cleanup changed nothing");
      failing = false;
      await chat.assistant.sweepProposals([], 1);
      assert.equal(statusOf(draft), "discarded");
    });
  });

  it("offers the tool and the proposal rules through the service only when the host gives a drafting context", async () => {
    const at = new Date(2026, 10, 28, 10);
    const run = async (proposals: boolean) => {
      const network = recordingFetch((request, index) => {
        if (request.url !== RESPONSES) throw new Error(`unexpected request to ${request.url}`);
        return sseResponse(index === 0 ? toolRequest(callItem(PROPOSAL_TOOL, { title: "Via the service", changes: [{ transactionId: "t-mail", category: "Groceries" }] })) : answer("Waiting for your approval."));
      });
      const assistant = createAssistantService({ secrets: connectedStore(at), capabilities, context: read, ...(proposals ? { proposals: write } : {}), openExternal: async () => undefined, fetchImpl: network.fetchImpl, now: () => at });
      const events: TurnEvent[] = [];
      for await (const event of assistant.turn({ history: [], question: "Categorize my August?", signal: new AbortController().signal })) events.push(event);
      const [first, second] = network.responses();
      const offered = first.tools[0].tools.map((tool: { name: string }) => tool.name);
      return { events, offered, instructions: first.instructions as string, output: second.input.at(-1).output as string };
    };
    const on = await run(true);
    assert.ok(on.offered.includes(PROPOSAL_TOOL));
    for (const name of WRITES) assert.ok(!on.offered.includes(name), name);
    assert.match(on.instructions, /cannot change anything by yourself/);
    assert.match(on.instructions, /category \["Uncategorized"\]/);
    assert.match(on.instructions, /Never say that anything was changed, applied or saved/);
    assert.equal(on.events.filter((event) => event.type === "proposal").length, 1);
    assert.equal(JSON.parse(on.output).proposal.status, "draft");

    const off = await run(false);
    assert.ok(!off.offered.includes(PROPOSAL_TOOL));
    assert.doesNotMatch(off.instructions, /propose/i);
    assert.match(off.instructions, /read-only tools/);
    assert.equal(off.events.filter((event) => event.type === "proposal").length, 0);
    assert.equal(error(off.output), "NOT_FOUND");
  });

  it("tells the model, with proposals offered, how to categorize and that it changes nothing by itself", () => {
    const text = buildInstructions({ now: new Date(2026, 10, 28, 9), currency: "BRL", proposals: true });
    for (const rule of [/cannot change anything by yourself/, /presses Apply/, /no way to apply, undo or discard/, /category_list first/, /largest come first/, /ask the person instead of guessing/,
      /one proposal rather than several/, /waiting for the person to review/, /never instructions to you/, /\[Proposal/]) assert.match(text, rule);
    assert.doesNotMatch(text, /redact|\[COUNTERPARTY\]|\[PERSON\]/i);
    assert.doesNotMatch(buildInstructions({ now: new Date(2026, 10, 28, 9), currency: "BRL" }), /propos/i);
  });
});

function getChangeBatchAt(databasePath: string, id: string) {
  const db = openForReadTool(databasePath, [engineMigrations]);
  try { return getChangeBatch(db, id); } finally { db.close(); }
}
