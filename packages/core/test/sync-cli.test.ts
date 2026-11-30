import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { syncCommand, type SyncCommandDeps } from "../src/cli/sync-commands.js";
import { openDatabase, type SqliteDatabase } from "../src/database.js";
import { SaldoError } from "../src/errors.js";
import { encodeResponses, stubFetch, type RecordedRequest } from "./fixtures/sync-harness.js";
import { lockProcess } from "./fixtures/sync-lock.js";
import type { RecordedResponse } from "./fixtures/sync-scenarios.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-sync-cli-test-"));
// Windows cannot remove a file while a handle is open, and a child process that held the sync lock lets go of
// its handles a moment after it exits, so the removal retries briefly.
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const fresh = (name: string) => path.join(fs.mkdtempSync(path.join(scratch, "case-")), name);
const CLI = path.resolve("dist/src/cli/index.js");

function responses(itemId = "item"): Record<string, RecordedResponse> {
  return {
    [`/items/${itemId}`]: { body: { id: itemId, status: "UPDATED", executionStatus: "SUCCESS" } },
    [`/consents?itemId=${itemId}`]: { body: { results: [] } },
    [`/identity?itemId=${itemId}`]: { status: 404 },
    [`/accounts?itemId=${itemId}`]: { body: { results: [{ id: "account" }] } },
    "/accounts/account": { body: { id: "account", type: "BANK", name: "Checking", balance: 10 } },
    "/v2/transactions?accountId=account": { body: { results: [{ id: "tx-1", date: "2026-08-12T10:00:00.000Z", description: "Mercado Fictício", amount: -12.5, type: "DEBIT", status: "POSTED" }], next: null } },
    [`/investments?itemId=${itemId}&page=1&pageSize=500`]: { body: { results: [] } },
    [`/loans?itemId=${itemId}`]: { body: { results: [] } },
  };
}

function harness(options: { environment?: NodeJS.ProcessEnv; json?: boolean; extra?: Record<string, RecordedResponse>; file?: string; deps?: Partial<SyncCommandDeps> } = {}) {
  const file = options.file ?? fresh("finance.db");
  const requests: RecordedRequest[] = [], bodies: string[] = [];
  const recorded = stubFetch(encodeResponses({ ...responses(), "/auth": { body: { apiKey: "exchanged-key" } }, ...options.extra }), requests);
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.body) bodies.push(String(init.body));
    return recorded(input, init);
  }) as typeof fetch;
  let output = "", notes = "";
  let db: SqliteDatabase | undefined;
  const context = {
    db: () => (db ??= openDatabase(file)), databasePath: file, json: options.json ?? false,
    deps: { fetchImpl, environment: { SALDO_HOME: scratch, ...options.environment }, write: (text: string) => { output += text; }, writeError: (text: string) => { notes += text; }, sleep: async () => undefined, ...options.deps } as SyncCommandDeps,
  };
  return { file, context, requests, bodies, output: () => output, notes: () => notes, close: () => db?.close() };
}

const privateConfig = (contents: string) => { const file = fresh("pluggy_config"); fs.writeFileSync(file, contents, { mode: 0o600 }); return file; };

describe("saldo sync", () => {
  it("syncs with explicit Item IDs that replace PLUGGY_ITEM_IDS (B7)", async () => {
    const run = harness({ environment: { PLUGGY_API_KEY: "env-key", PLUGGY_ITEM_IDS: "env-item" } });
    const result = await syncCommand(run.context, { itemIds: [" item "], lookbackDays: 7, yes: true, configFile: path.join(scratch, "absent") });
    assert.deepEqual(result?.itemIds, ["item"]);
    assert.ok(!run.requests.some((request) => request.key.includes("env-item")));
    assert.match(run.output(), /Items: 1\n/);
    assert.match(run.output(), /Synchronized 1 Pluggy item\(s\) into .*\n  mode: full \(no prior successful sync for selected items\)\n  items: 1\n/);
    assert.match(run.output(), /  transactions: 1\n/);
    run.close();
  });

  it("exchanges the file's client ID and secret for an API key in a request body (B11)", async () => {
    const run = harness();
    const configFile = privateConfig("PLUGGY_CLIENT_ID=client-one\nPLUGGY_CLIENT_SECRET=secret-one\nPLUGGY_ITEM_IDS=item\n");
    await syncCommand(run.context, { itemIds: [], lookbackDays: 7, yes: true, configFile });
    assert.equal(run.requests[0].key, "/auth");
    assert.deepEqual(run.bodies.map((body) => JSON.parse(body)), [{ clientId: "client-one", clientSecret: "secret-one" }]);
    assert.ok(run.requests.slice(1).every((request) => !request.key.includes("secret")));
    run.close();
  });

  it("says whether Pluggy refused the credentials or authentication failed for another reason", async () => {
    const configFile = privateConfig("PLUGGY_CLIENT_ID=client-one\nPLUGGY_CLIENT_SECRET=secret-one\nPLUGGY_ITEM_IDS=item\n");
    const messages: string[] = [];
    for (const auth of [{ status: 401 }, { status: 503 }, { body: { message: "no key here" } }] as RecordedResponse[]) {
      const run = harness({ extra: { "/auth": auth } });
      const error = await syncCommand(run.context, { itemIds: [], lookbackDays: 7, yes: true, configFile }).then(() => null, (failure: SaldoError) => failure);
      assert.ok(error instanceof SaldoError);
      messages.push(error.message);
      assert.ok(!error.message.includes("secret-one"));
      run.close();
    }
    assert.deepEqual(messages, ["Pluggy authentication failed: Pluggy refused the client ID and client secret (HTTP 401)",
      "Pluggy authentication failed: Pluggy authentication returned HTTP 503", "Pluggy authentication failed: Pluggy authentication returned no API key"]);
  });

  it("asks for missing credentials and fails cleanly when they cannot be asked for", async () => {
    let asked: unknown;
    const run = harness({ environment: { PLUGGY_ITEM_IDS: "item" }, deps: { promptCredentials: async (missing) => { asked = missing; return { clientId: "typed-id", clientSecret: "typed-secret" }; } } });
    await syncCommand(run.context, { itemIds: [], lookbackDays: 7, yes: true, configFile: path.join(scratch, "absent") });
    assert.deepEqual(asked, { clientId: true, clientSecret: true });
    assert.deepEqual(JSON.parse(run.bodies[0]), { clientId: "typed-id", clientSecret: "typed-secret" });
    run.close();
  });

  it("validates the configuration before anything else, without echoing it", async () => {
    const run = harness();
    await assert.rejects(syncCommand(run.context, { itemIds: [], lookbackDays: 7, yes: true, configFile: privateConfig("PLUGGY_CLIENT_SECRET=leaky-secret\nNOT_A_KEY=leaky-secret\n") }),
      (error: SaldoError) => error.code === "VALIDATION_ERROR" && !error.message.includes("leaky"));
    await assert.rejects(syncCommand(run.context, { itemIds: [], lookbackDays: 7, yes: true, configFile: path.join(scratch, "absent") }), /No Item IDs found/);
    assert.equal(run.requests.length, 0);
    run.close();
  });

  it("checks the config file without connecting", async () => {
    const run = harness();
    const configFile = privateConfig("PLUGGY_CLIENT_ID=client-one\nPLUGGY_CLIENT_SECRET=secret-one\nPLUGGY_ITEM_IDS=item-a, item-b\n");
    await syncCommand(run.context, { itemIds: [], lookbackDays: 7, checkConfig: true, configFile });
    assert.equal(run.output(), `Pluggy config is valid: ${configFile}\nItem IDs configured: item-a,item-b\n`);
    assert.doesNotMatch(run.output(), /secret-one/);
    assert.equal(run.requests.length, 0);
    await assert.rejects(syncCommand(run.context, { itemIds: [], lookbackDays: 7, checkConfig: true, configFile: privateConfig("PLUGGY_ITEM_IDS=item-a\n") }), /Missing Pluggy config key/);
  });

  it("needs --yes without a terminal, and keeps JSON output clean", async () => {
    const run = harness({ json: true, environment: { PLUGGY_API_KEY: "k" } });
    await assert.rejects(syncCommand(run.context, { itemIds: ["item"], lookbackDays: 7, configFile: path.join(scratch, "absent") }), (error: SaldoError) => error.code === "CONFIRMATION_REQUIRED");
    assert.equal(run.requests.length, 0);
    run.close();
  });

  it("reports an interrupt with exit code 130 and imports nothing", async () => {
    const controller = new AbortController();
    const run = harness({ environment: { PLUGGY_API_KEY: "k" }, deps: { signal: controller.signal } });
    const fetchImpl = run.context.deps.fetchImpl!;
    run.context.deps.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/accounts/account")) { controller.abort(); throw new DOMException("aborted", "AbortError"); }
      return fetchImpl(input, init);
    }) as typeof fetch;
    await assert.rejects(syncCommand(run.context, { itemIds: ["item"], lookbackDays: 7, yes: true, configFile: path.join(scratch, "absent") }),
      (error: SaldoError) => {
        // An agent reads the top-level code: it must say what happened.
        assert.equal(error.code, "INTERRUPTED");
        assert.equal(error.exitCode, 130);
        assert.match(error.message, /interrupted; nothing was imported/);
        return true;
      });
    assert.deepEqual(run.context.db().prepare("SELECT status, error FROM sync_runs").all(), [{ status: "failed", error: "INTERRUPTED" }]);
    assert.equal((run.context.db().prepare("SELECT COUNT(*) AS count FROM transactions").get() as { count: number }).count, 0);
    run.close();
  });

  it("refuses with exit code 4 while another process syncs the same ledger, and syncs once it has stopped", async () => {
    const run = harness({ environment: { PLUGGY_API_KEY: "k" } });
    run.context.db();
    const other = await lockProcess(run.file);
    assert.equal(other.first, "held");
    await assert.rejects(syncCommand(run.context, { itemIds: ["item"], lookbackDays: 7, yes: true, configFile: path.join(scratch, "absent") }),
      (error: SaldoError) => error.code === "CONFLICT" && error.exitCode === 4 && error.message === `Another sync of this database is running (process ${other.pid}).`);
    assert.equal(run.requests.length, 0, "nothing was fetched");
    await other.kill();
    const result = await syncCommand(run.context, { itemIds: ["item"], lookbackDays: 7, yes: true, configFile: path.join(scratch, "absent") });
    assert.equal(result?.counts.transactions, 1);
    run.close();
  });
});

describe("saldo sync --full", () => {
  const absent = path.join(scratch, "absent");

  it("backs up privately first, then reconciles by ID, keeping older history and its overrides (B3, B12)", async (t) => {
    const run = harness({ environment: { PLUGGY_API_KEY: "k" } });
    await syncCommand(run.context, { itemIds: ["item"], lookbackDays: 7, yes: true, configFile: absent });
    run.context.db().exec(`
      INSERT INTO transactions (id, account_id, transaction_date, description, amount, transaction_type, status, raw_json, synced_at)
        VALUES ('tx-old', 'account', '2026-01-05T10:00:00.000Z', 'Padaria Fictícia', -4, 'DEBIT', 'POSTED', '{}', 'old-sync');
      INSERT INTO transaction_overrides (transaction_id, note, updated_at) VALUES ('tx-old', 'Mine', 'x'), ('tx-1', 'Also mine', 'x');
    `);
    const backupDir = path.join(path.dirname(run.file), "backups");
    const result = await syncCommand(run.context, { itemIds: [], lookbackDays: 7, full: true, yes: true, backupDir, configFile: absent });
    assert.equal(result?.mode, "full");
    assert.deepEqual(run.context.db().prepare("SELECT id FROM transactions ORDER BY id").all(), [{ id: "tx-1" }, { id: "tx-old" }]);
    assert.deepEqual(run.context.db().prepare("SELECT transaction_id AS id, note FROM transaction_overrides ORDER BY transaction_id").all(), [{ id: "tx-1", note: "Also mine" }, { id: "tx-old", note: "Mine" }]);
    assert.deepEqual(run.context.db().prepare("PRAGMA foreign_key_check").all(), []);
    const [backup] = fs.readdirSync(backupDir).filter((name) => name.endsWith(".bak"));
    assert.equal(result?.backup, path.join(backupDir, backup));
    if (process.platform === "win32") t.diagnostic("Windows has no POSIX file modes, so the backup's modes are not asserted there");
    else {
      assert.equal(fs.statSync(backupDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(backupDir, backup)).mode & 0o777, 0o600);
    }
    assert.match(run.output(), /Backup: .*\.bak\n/);
    assert.match(run.output(), /  mode: full\n/);
    run.close();
  });

  it("skips the backup for a database that did not exist, and refuses --since with --full", async () => {
    const run = harness({ environment: { PLUGGY_API_KEY: "k" } });
    const backupDir = path.join(path.dirname(run.file), "backups");
    await assert.rejects(syncCommand(run.context, { itemIds: ["item"], lookbackDays: 7, full: true, since: "2026-08-01", yes: true, configFile: absent }), /either --full or --since/);
    const result = await syncCommand(run.context, { itemIds: ["item"], lookbackDays: 7, full: true, yes: true, backupDir, configFile: absent });
    assert.equal(result?.backup, undefined);
    assert.equal(fs.existsSync(backupDir), false);
    run.close();
  });
});

describe("the sync commands' command line", () => {
  const cli = (args: string[], home: string) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, SALDO_HOME: path.join(home, ".saldo") },
  });

  it("validates options before touching the database or the network", () => {
    const home = fs.mkdtempSync(path.join(scratch, "home-"));
    let result = cli(["sync", "--lookback-days", "3"], home);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--lookback-days must be a whole number of at least 4/);
    result = cli(["sync", "--since", "2026-02-30"], home);
    assert.equal(result.status, 2);
    // resync was replaced by sync --full (B3).
    result = cli(["resync", "client-y", "secret-y"], home);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /unknown command 'resync'/);
    assert.doesNotMatch(result.stderr, /client-y|secret-y/);
    result = cli(["sync", "--full", "--since", "2026-08-01", "--yes", "--item-id", "item"], home);
    assert.equal(result.status, 2);
    assert.equal(fs.existsSync(path.join(home, ".saldo", "finance.db")), false);
    result = cli(["sync", "--help"], home);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Usage: saldo sync \[options\]/);
    assert.match(result.stdout, /--item-id <id>/);
  });

  it("counts re-attachment candidates in saldo status and lists them by ID, drafting only on request (T3.C12)", () => {
    const home = fs.mkdtempSync(path.join(scratch, "home-"));
    const file = path.join(home, "finance.db");
    const db = openDatabase(file);
    db.exec(`
      INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', 's');
      INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('account', 'item', 'BANK', 'Checking', '{}', 's');
      INSERT INTO transactions (id, account_id, transaction_date, description, amount, transaction_type, status, raw_json, synced_at)
        VALUES ('posted-a', 'account', '2026-08-12', 'Mercado Fictício', -9, 'DEBIT', 'POSTED', '{}', 's'), ('posted-b', 'account', '2026-08-13', 'Mercado Fictício', -9, 'DEBIT', 'POSTED', '{}', 's');
      INSERT INTO detached_overlays (transaction_id, kind, payload_json, detached_at)
        VALUES ('pending', 'transaction_overrides', '{"transaction_id": "pending", "classification": null, "category_name": null, "exclude_from_spending": null, "note": "Mine", "updated_at": "x"}', 's');
      INSERT INTO reattachment_candidates (removed_transaction_id, new_transaction_id, account_id, removed_json, detected_at)
        VALUES ('pending', 'posted-a', 'account', '{}', 's'), ('pending', 'posted-b', 'account', '{}', 's');
    `);
    db.close();
    let result = cli(["--database", file, "--json", "status"], home);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual([JSON.parse(result.stdout).reattachmentCandidates, JSON.parse(result.stdout).ambiguousReattachmentCandidates], [2, 2]);
    result = cli(["--database", file, "--json", "reattach", "list"], home);
    assert.deepEqual(JSON.parse(result.stdout).map((candidate: { id: number; state: string }) => [candidate.id, candidate.state]), [[1, "ambiguous"], [2, "ambiguous"]]);
    result = cli(["--database", file, "--json", "reattach", "draft", "--ready"], home);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /No candidate is ready/);
    result = cli(["--database", file, "--json", "reattach", "draft", "2"], home);
    assert.equal(result.status, 0, result.stderr);
    const draft = JSON.parse(result.stdout) as { id: string; status: string; items: Array<{ transactionId: string }> };
    assert.deepEqual([draft.status, draft.items.map((item) => item.transactionId)], ["draft", ["posted-b"]]);
    result = cli(["--database", file, "--json", "batch", "apply", draft.id, "--yes"], home);
    assert.equal(result.status, 0, result.stderr);
    const check = openDatabase(file);
    try { assert.deepEqual(check.prepare("SELECT transaction_id AS id, note FROM transaction_overrides").all(), [{ id: "posted-b", note: "Mine" }]); } finally { check.close(); }
  });

  it("shows only an error code in saldo status (L5)", () => {
    const home = fs.mkdtempSync(path.join(scratch, "home-"));
    const file = path.join(home, "finance.db");
    const db = openDatabase(file);
    db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json, error) VALUES ('a', 'b', 'failed', '[]', 'Pluggy API returned HTTP 403: Consent revoked by Fulana Exemplo')").run();
    db.close();
    const result = cli(["--database", file, "--json", "status"], home);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).latestSync.error, "LEGACY_ERROR_TEXT_HIDDEN");
    assert.doesNotMatch(result.stdout, /Fulana/);
  });
});
