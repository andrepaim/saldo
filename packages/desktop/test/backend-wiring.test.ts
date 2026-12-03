import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { ResponsesProvider } from "@saldo/assistant/chatgpt/client";
import { createToolBridge } from "@saldo/assistant/tools";
import { runTurn } from "@saldo/assistant/turn";
import type { TurnEvent } from "@saldo/assistant/types";
import { openDatabase, openExistingLedger, openLedgerForWriting, openReadOnlyDatabase, type SqliteDatabase } from "@saldo/core/database";
import { VIEWS_HASH_KEY } from "@saldo/core/migrations";
import { applyChangeBatch, createChangeBatch, discardAdvisorDrafts, getChangeBatch } from "@saldo/core/changes";
import { cnpjCheckDigits } from "@saldo/core/company-registry";
import { createOpenDrafts } from "@saldo/assistant/drafts";
import { coreCapabilities } from "@saldo/core/mcp/registry";
import { openForReadTool } from "@saldo/core/mcp/server";
import { engineMigrations, openEngineDatabase } from "@saldo/engine/database";
import { engineCapabilities } from "@saldo/engine/mcp";
import { type CallMain, remoteOpenExternal, remoteSchedule, remoteSecrets, remoteShell } from "../src/host-adapters.js";
import { chatLedger, discardLeftoverDrafts, readToolContext } from "../src/read-context.js";

function recordingCall(answers: Record<string, unknown> = {}) {
  const calls: Array<[string, unknown]> = [];
  const call = (async (method: string, params: unknown) => { calls.push([method, params]); return answers[method] ?? null; }) as CallMain;
  return { calls, call };
}

describe("host adapters", () => {
  it("sends every secret operation to main", async () => {
    const { calls, call } = recordingCall({ "secrets.get": "stored" });
    const secrets = remoteSecrets(call);
    assert.equal(await secrets.get("pluggy"), "stored");
    await secrets.set("pluggy", "value");
    await secrets.delete("pluggy");
    assert.deepEqual(calls, [["secrets.get", { name: "pluggy" }], ["secrets.set", { name: "pluggy", value: "value" }], ["secrets.delete", { name: "pluggy" }]]);
  });

  it("keeps the schedule in main's preferences and the shell controls in main", async () => {
    const { calls, call } = recordingCall({ "schedule.get": { kind: "off" }, "shell.startAtLogin": true, "shell.setStartAtLogin": false });
    const settings = remoteSchedule(call);
    assert.deepEqual(await settings.read(), { kind: "off" });
    await settings.write({ kind: "interval", hours: 6 });
    const shell = remoteShell(call, "1.2.3");
    assert.equal(shell.version, "1.2.3");
    assert.equal(await shell.startAtLogin(), true);
    assert.equal(await shell.setStartAtLogin(true), false);
    await remoteOpenExternal(call)("https://example.com/");
    assert.deepEqual(calls, [["schedule.get", null], ["schedule.set", { schedule: { kind: "interval", hours: 6 } }], ["shell.startAtLogin", null], ["shell.setStartAtLogin", { on: true }], ["shell.openExternal", { url: "https://example.com/" }]]);
  });

  it("passes main's refusals on to the caller", async () => {
    const call = (async () => { throw new Error("refused"); }) as CallMain;
    await assert.rejects(remoteSecrets(call).set("pluggy", "x"), /refused/);
  });
});

describe("read tool context", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-read-context-"));
  after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const ledger = (name: string, seed: (db: SqliteDatabase) => void) => {
    const file = path.join(scratch, name);
    const db = openEngineDatabase(file);
    try { seed(db); } finally { db.close(); }
    return file;
  };
  /** The real opener, with every connection it hands out remembered. */
  const recording = () => {
    const handed: SqliteDatabase[] = [];
    return { handed, opener: { engineMigrations, openForReadTool: (file: string, migrations: Parameters<typeof openForReadTool>[1]) => { const db = openForReadTool(file, migrations); handed.push(db); return db; } } };
  };
  const capabilities = [...coreCapabilities, ...engineCapabilities.filter((capability) => !coreCapabilities.includes(capability))];
  const call = (name: string, args: unknown, callId: string) => ({ type: "call" as const, call: { callId, name, namespace: "saldo", arguments: JSON.stringify(args) }, item: { type: "function_call", call_id: callId, name } });
  /** A model that asks for two tools in one response, then answers. */
  const scripted = (): ResponsesProvider => {
    let round = 0;
    return { async *stream() {
      if (round++ === 0) {
        const calls = [call("transaction_search", { from: "2026-08-01", to: "2026-08-31" }, "call-1"), call("status", {}, "call-2")];
        yield* calls;
        yield { type: "completed", output: calls.map((item) => item.item) };
      } else { yield { type: "text", delta: "Done." }; yield { type: "completed", output: [] }; }
    } };
  };
  const turn = async (tools: ReturnType<typeof createToolBridge>) => {
    const events: TurnEvent[] = [];
    for await (const event of runTurn({ provider: scripted(), tools, model: "invented-model", instructions: "", history: [], question: "Invented question?", signal: new AbortController().signal })) events.push(event);
    return events;
  };

  it("hands each call its own read-only connection, which stays open until the bridge closes it after the call", async () => {
    const file = ledger("finance.db", (db) => {
      db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item-1', '{}', '2026-08-20')").run();
      db.prepare("INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES ('bank', 'item-1', 'BANK', 'CHECKING_ACCOUNT', 'Everyday Checking', 100, 'BRL', '{}', '2026-08-20')").run();
      db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, transaction_type, status, payment_data_json, raw_json, synced_at)
        VALUES ('t-1', 'bank', '2026-08-09T12:00:00.000Z', 'MERCADO INVENTADO', -12.5, 'BRL', 'DEBIT', 'POSTED', '{}', '{}', '2026-08-20')`).run();
    });
    const { handed, opener } = recording();
    const context = readToolContext(file, opener);
    assert.deepEqual([context.databasePath, context.redact, context.readOnly], [file, false, null]);
    const one = context.db(), two = context.db();
    assert.notEqual(one, two, "every db() is a fresh connection");
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(one.open && two.open, "nothing but the caller closes a connection");
    assert.equal(one.readonly, true);
    one.close(); two.close();

    handed.length = 0;
    const outputs: string[] = [];
    const bridge = createToolBridge(capabilities, () => readToolContext(file, opener));
    const events = await turn({ ...bridge, run: async (request) => { const result = await bridge.run(request); outputs.push(result.output); return result; } });
    assert.deepEqual(events.filter((event) => event.type === "tool"), [
      { type: "tool", name: "transaction_search", status: "started" }, { type: "tool", name: "transaction_search", status: "done" },
      { type: "tool", name: "status", status: "started" }, { type: "tool", name: "status", status: "done" },
    ]);
    assert.deepEqual(events.at(-1), { type: "done" });
    assert.match(outputs[0], /MERCADO INVENTADO/);
    assert.match(outputs[1], /"transactions":1\b/);
    assert.ok(handed.length >= 2);
    assert.ok(handed.every((db) => !db.open), "the bridge closed every connection it was given");
  });

  it("gives the drafting tool its own writable connection, and none in read-only mode", async () => {
    const file = ledger("drafts.db", (db) => {
      db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item-1', '{}', '2026-08-20')").run();
      db.prepare("INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES ('bank', 'item-1', 'BANK', 'CHECKING_ACCOUNT', 'Everyday Checking', 100, 'BRL', '{}', '2026-08-20')").run();
      db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, payment_data_json, raw_json, synced_at)
        VALUES ('t-1', 'bank', '2026-08-09T12:00:00.000Z', 'MERCADO INVENTADO', -12.5, 'BRL', 'Groceries', 'DEBIT', 'POSTED', '{}', '{}', '2026-08-20')`).run();
      db.prepare("INSERT INTO categories (name, source, created_at) VALUES ('Groceries', 'imported', '2026-08-20')").run();
    });
    const writes: SqliteDatabase[] = [];
    const opener = { ...recording().opener, openExistingLedger, openLedgerForWriting: (path: string, options: Parameters<typeof openLedgerForWriting>[1]) => { const db = openLedgerForWriting(path, options); writes.push(db); return db; } };
    const off = chatLedger(file, opener, true);
    assert.equal(off.proposals, undefined, "read-only mode offers no drafting context");
    const on = chatLedger(file, opener, false);
    assert.ok(on.proposals);
    const read = on.context().db();
    try { assert.equal(read.readonly, true, "the read tools still read"); } finally { read.close(); }
    const bridge = createToolBridge(capabilities, on.context, { proposals: on.proposals });
    const result = await bridge.run({ callId: "call-1", name: "propose_corrections", namespace: "saldo", arguments: JSON.stringify({ title: "Invented proposal", changes: [{ transactionId: "t-1", classification: "other" }] }) });
    assert.equal(result.ok, true, result.output);
    assert.ok(result.proposal);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].readonly, false);
    assert.equal(writes[0].open, false, "the bridge closed the writable connection");
    assert.equal(createToolBridge(capabilities, off.context, {}).resolve({ name: "propose_corrections", namespace: "saldo" }), null);
  });

  it("saves company lookups through a writable connection of their own, never on a ledger of another schema, and none in read-only mode", async () => {
    const company = `112223330001${cnpjCheckDigits("112223330001")}`;
    const file = ledger("companies.db", (db) => {
      db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item-1', '{}', '2026-08-20')").run();
      db.prepare("INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES ('bank', 'item-1', 'BANK', 'CHECKING_ACCOUNT', 'Everyday Checking', 100, 'BRL', '{}', '2026-08-20')").run();
      db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, transaction_type, status, payment_data_json, raw_json, synced_at)
        VALUES ('t-1', 'bank', '2026-08-09T12:00:00.000Z', 'Pix enviado Padaria Inventada', -12.5, 'BRL', 'DEBIT', 'POSTED', ?, '{}', '2026-08-20')`)
        .run(JSON.stringify({ receiver: { name: "PADARIA INVENTADA LTDA", documentNumber: { type: "CNPJ", value: company } } }));
    });
    const sent: string[] = [];
    const fetch = async (url: string) => { sent.push(url); return new Response(JSON.stringify({ cnpj: company, razao_social: "PADARIA INVENTADA LTDA", cnae_fiscal: 1091102, cnae_fiscal_descricao: "Padaria inventada" }), { status: 200 }); };
    const rows = () => { const db = openReadOnlyDatabase(file); try { return db.prepare("SELECT cnpj FROM company_registry").all(); } finally { db.close(); } };
    const writes: SqliteDatabase[] = [];
    const opener = { ...recording().opener, openExistingLedger, openLedgerForWriting: (path: string, options: Parameters<typeof openLedgerForWriting>[1]) => { const db = openLedgerForWriting(path, options); writes.push(db); return db; } };
    const lookup = (contexts: ReturnType<typeof chatLedger>) => createToolBridge(capabilities, contexts.context, { companies: { fetch, spacingMs: 0, ...(contexts.companyCache ? { cache: contexts.companyCache } : {}) } })
      .run({ callId: "call-1", name: "company_lookup", namespace: "saldo", arguments: JSON.stringify({ transactionIds: ["t-1"] }) });

    const off = chatLedger(file, opener, true);
    assert.equal(off.companyCache, undefined, "read-only mode gives no cache connection");
    assert.match((await lookup(off)).output, /PADARIA INVENTADA LTDA/);
    assert.deepEqual([rows(), writes.length], [[], 0], "and nothing is written");

    assert.match((await lookup(chatLedger(file, opener, false))).output, /PADARIA INVENTADA LTDA/);
    assert.deepEqual(rows(), [{ cnpj: company }]);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].readonly, false);
    assert.equal(writes[0].open, false, "the tool closed its cache connection");

    // A ledger a newer build migrated: the cache is not written, and the answer still comes back.
    const edit = openDatabase(file);
    try { edit.exec("DELETE FROM company_registry; INSERT INTO schema_migrations (owner, version, name, applied_at) VALUES ('engine', 999, 'from_a_newer_build', '2026-08-20')"); } finally { edit.close(); }
    const stale = chatLedger(file, opener, false);
    assert.throws(() => stale.companyCache!(), /nothing was written/);
    assert.match((await lookup(stale)).output, /PADARIA INVENTADA LTDA/);
    assert.deepEqual(rows(), []);
    assert.deepEqual(sent, Array(3).fill(`https://minhareceita.org/${company}`));
  });

  it("drafts on a ledger it never migrates: views another version put back stay as they are, and the draft is refused", async () => {
    const file = ledger("older-views.db", (db) => {
      db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item-1', '{}', '2026-08-20')").run();
      db.prepare("INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES ('bank', 'item-1', 'BANK', 'CHECKING_ACCOUNT', 'Everyday Checking', 100, 'BRL', '{}', '2026-08-20')").run();
      db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, transaction_type, status, payment_data_json, raw_json, synced_at)
        VALUES ('t-1', 'bank', '2026-08-09T12:00:00.000Z', 'MERCADO INVENTADO', -12.5, 'BRL', 'DEBIT', 'POSTED', '{}', '{}', '2026-08-20')`).run();
      // What an older command line leaves behind: its own classification view, recorded under its own hash.
      db.exec("DROP VIEW classified_transactions; CREATE VIEW classified_transactions AS SELECT t.*, 'Older view' AS effective_category FROM transactions t");
      db.prepare("UPDATE schema_metadata SET value = 'older-views-hash' WHERE key = ?").run(VIEWS_HASH_KEY);
    });
    const schema = () => {
      const raw = openReadOnlyDatabase(file);
      try {
        return JSON.stringify([raw.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all(), raw.prepare("SELECT key, value FROM schema_metadata ORDER BY key").all(),
          raw.prepare("SELECT COUNT(*) AS batches FROM change_batches").get()]);
      } finally { raw.close(); }
    };
    const before = schema();
    const on = chatLedger(file, { ...recording().opener, openLedgerForWriting, openExistingLedger }, false);
    const bridge = createToolBridge(capabilities, on.context, { proposals: on.proposals });
    const result = await bridge.run({ callId: "call-1", name: "propose_corrections", namespace: "saldo", arguments: JSON.stringify({ title: "Invented proposal", changes: [{ transactionId: "t-1", classification: "other" }] }) });
    assert.equal(result.ok, false);
    assert.equal(result.proposal, undefined);
    const failure = JSON.parse(result.output).error;
    assert.equal(failure.code, "CONFLICT");
    assert.match(failure.message, /nothing was written/);
    assert.equal(schema(), before, "no migration, no view re-created, no batch");
  });

  it("refuses to draft on a ledger a newer build migrated, with views this build would leave alone", () => {
    const file = ledger("newer.db", (db) => {
      db.prepare("INSERT INTO schema_migrations (owner, version, name, applied_at) VALUES ('engine', 999, 'from_a_newer_build', '2026-08-20')").run();
    });
    assert.throws(() => openLedgerForWriting(file, { migrations: [engineMigrations] }),
      (error: { code?: string } & Error) => error.code === "CONFLICT" && /nothing was written/.test(error.message));
    // Reading it is not writing into it: the read tools still work.
    openForReadTool(file, [engineMigrations]).close();
  });

  it("cleans up drafts through a connection that needs no schema check, so a ledger the drafting open refuses is still cleaned", () => {
    const file = ledger("cleanup.db", (db) => {
      db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item-1', '{}', '2026-08-20')").run();
      db.prepare("INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES ('bank', 'item-1', 'BANK', 'CHECKING_ACCOUNT', 'Everyday Checking', 100, 'BRL', '{}', '2026-08-20')").run();
      db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, transaction_type, status, payment_data_json, raw_json, synced_at)
        VALUES ('t-1', 'bank', '2026-08-09T12:00:00.000Z', 'MERCADO INVENTADO', -12.5, 'BRL', 'DEBIT', 'POSTED', '{}', '{}', '2026-08-20')`).run();
      // A conversation the older, saved-chat advisor kept.
      db.prepare("INSERT INTO chat_sessions (id, title, created_at, accessed_at) VALUES ('invented-session', 'Invented session', '2026-08-20', '2026-08-20')").run();
    });
    const writer = openEngineDatabase(file);
    const draft = (source: "advisor" | "dashboard", extra: { sessionId?: string } = {}) => createChangeBatch(writer, { title: "Invented draft", source, changes: [{ transactionId: "t-1", classification: "other" }], ...extra }).id;
    const ids = { chat: draft("advisor"), applied: draft("advisor"), olderAdvisor: draft("advisor", { sessionId: "invented-session" }), dashboard: draft("dashboard"), unseen: draft("advisor") };
    applyChangeBatch(writer, ids.applied);
    // Then another version puts its own views back while the app runs: drafting is refused from here on.
    writer.prepare("UPDATE schema_metadata SET value = 'older-views-hash' WHERE key = ?").run(VIEWS_HASH_KEY);
    writer.close();
    const status = (id: string) => { const db = openReadOnlyDatabase(file); try { return getChangeBatch(db, id)?.status; } finally { db.close(); } };
    const opener = { ...recording().opener, openLedgerForWriting, openExistingLedger };
    const on = chatLedger(file, opener, false);
    assert.throws(() => on.proposals!().db(), /nothing was written/);
    const drafts = createOpenDrafts(on.cleanup!);
    drafts.add(ids.unseen, 1);
    drafts.sweep([], 1);
    assert.equal(status(ids.unseen), "discarded");
    assert.deepEqual(drafts.list(), []);
    // At the next start, the drafts the chat left behind go; nothing else does. Read-only mode writes nothing.
    assert.equal(discardLeftoverDrafts(file, { openExistingLedger, discardAdvisorDrafts }, true), 0);
    assert.equal(status(ids.chat), "draft");
    assert.equal(discardLeftoverDrafts(file, { openExistingLedger, discardAdvisorDrafts }, false), 1);
    assert.deepEqual([status(ids.chat), status(ids.applied), status(ids.olderAdvisor), status(ids.dashboard)], ["discarded", "applied", "draft", "draft"]);
    assert.equal(chatLedger(file, opener, true).cleanup, undefined, "read-only mode has no cleanup connection");
    assert.equal(discardLeftoverDrafts(path.join(scratch, "missing.db"), { openExistingLedger, discardAdvisorDrafts }, false), null);
  });

  it("refuses a ledger whose engine tables are behind, without migrating it", async () => {
    const file = path.join(scratch, "behind.db");
    openDatabase(file).close();
    const bridge = createToolBridge(capabilities, () => readToolContext(file, recording().opener));
    const result = await bridge.run({ callId: "call-1", name: "status", namespace: "saldo", arguments: "{}" });
    assert.equal(result.ok, false);
    assert.equal(JSON.parse(result.output).error.code, "CONFLICT");
    assert.throws(() => openForReadTool(file, [engineMigrations]), /behind/, "still not migrated");
  });
});
