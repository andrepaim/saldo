import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createCategory } from "../src/categories.js";
import { createChangeBatch } from "../src/changes.js";
import { openDatabase } from "../src/database.js";
import { addLocalRule } from "../src/local-rules.js";
import { sanitizeToolValue } from "../src/mcp/server.js";

// `saldo mcp` over stdio, end to end: the core binary is spawned as a real
// MCP server and driven by the SDK's client. All data is invented.
const cliPath = fileURLToPath(new URL("../dist/src/cli/index.js", import.meta.url));
const READ = ["status", "overview", "transaction_search", "transaction_show", "category_list", "category_summary", "merchant_list", "card_list",
  "card_spending", "card_show", "pix_summary", "spending_audit", "portfolio", "query_schema", "query_run", "rule_list", "batch_list", "batch_show"];
const WRITE = ["batch_draft", "batch_apply", "batch_undo", "batch_discard"];
const NAMES = ["zorbina", "quuxwell", "quillon", "vantorp", "123.456.789-01"];

describe("saldo mcp over stdio", () => {
  let directory: string, databasePath: string;
  const clients: Client[] = [];

  before(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-mcp-"));
    databasePath = path.join(directory, "finance.db");
    const db = openDatabase(databasePath);
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item-1', '{\"clientUserId\":\"RAW_CANARY_ITEM\"}', '2026-08-20')").run();
    db.prepare("INSERT INTO identities (id, item_id, full_name, raw_json, synced_at) VALUES ('identity-1', 'item-1', 'Quillon Vantorp', '{}', '2026-08-20')").run();
    db.prepare("INSERT INTO accounts (id, item_id, type, name, balance, currency_code, raw_json, synced_at) VALUES ('bank', 'item-1', 'BANK', 'Everyday Checking', 1000, 'BRL', '{\"number\":\"RAW_CANARY_ACCOUNT\"}', '2026-08-20')").run();
    db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, operation_type, status, payment_data_json, raw_json, synced_at)
      VALUES ('t-pix', 'bank', '2026-08-03T12:00:00.000Z', 'PIX ENVIADO ZORBINA QUUXWELL 123.456.789-01', -150, 'BRL', 'Transfer - PIX', 'DEBIT', 'PIX', 'POSTED', ?, '{"accountNumber":"RAW_CANARY_TXN"}', '2026-08-20')`)
      .run(JSON.stringify({ payer: { name: "Quillon Vantorp" }, receiver: { name: "Zorbina Quuxwell", documentNumber: { value: "RAW_CANARY_DOC" } } }));
    for (const name of ["Uncategorized", "Transfer - PIX", "Groceries"]) createCategory(db, name, "imported");
    addLocalRule(db, { description: "PIX ENVIADO ZORBINA QUUXWELL 123.456.789-01", classification: "expense" });
    db.close();
  });

  after(async () => {
    for (const client of clients) await client.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function connect(...extra: string[]) {
    const client = new Client({ name: "saldo-test", version: "1.0.0" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [cliPath, "--database", databasePath, "mcp", ...extra],
      env: { PATH: process.env.PATH ?? "", SALDO_HOME: path.join(directory, "home") }, stderr: "pipe" });
    await client.connect(transport);
    clients.push(client);
    return client;
  }
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const block = (result.content as Array<{ type: string; text?: string }>)[0];
    assert.equal(block.type, "text");
    return { isError: Boolean(result.isError), text: block.text!, value: JSON.parse(block.text!) };
  };

  it("lists the registry's tools with read-only and destructive annotations, and nothing else", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [...READ, ...WRITE].sort());
    for (const tool of tools) {
      const write = WRITE.includes(tool.name);
      assert.equal(tool.annotations?.readOnlyHint, !write, tool.name);
      assert.equal(tool.annotations?.destructiveHint, write, tool.name);
      assert.equal(tool.annotations?.openWorldHint, false, tool.name);
      assert.equal(tool.inputSchema.type, "object");
    }
    assert.ok(!tools.some((tool) => /sync|doctor|rule_(?!list$)|alias|category_(create|delete)|enrichment|transaction_(edit|reset)/.test(tool.name)));
  });

  it("uses the supplied end month and rejects a reversed default period across read tools", async () => {
    const client = await connect();
    for (const name of ["overview", "transaction_search", "card_spending", "spending_audit", "pix_summary", "merchant_list", "category_summary"]) {
      const result = await call(client, name, { to: "2026-08-31" });
      assert.equal(result.isError, false, name);
      if (Array.isArray(result.value)) assert.equal(result.value.length, 1, name);
      else assert.deepEqual(result.value.period, { from: "2026-08-01", to: "2026-08-31" }, name);
      assert.equal((await call(client, name, { from: "9999-12-31" })).isError, true, name);
    }
  });

  it("calls a read tool, then drafts, applies and undoes a batch", async () => {
    const client = await connect();
    const status = await call(client, "status");
    assert.equal(status.isError, false);
    assert.equal(status.value.transactions, 1);
    assert.equal(status.value.database, "finance.db");

    const draft = await call(client, "batch_draft", { title: "Recategorize", changes: [{ transactionId: "t-pix", category: "Groceries", note: "checked" }] });
    assert.equal(draft.isError, false, draft.text);
    assert.equal(draft.value.status, "draft");
    assert.equal((await call(client, "transaction_show", { id: "t-pix" })).value.category, "Uncategorized");

    const applied = await call(client, "batch_apply", { id: draft.value.id });
    assert.equal(applied.isError, false, applied.text);
    assert.equal((await call(client, "transaction_show", { id: "t-pix" })).value.category, "Groceries");
    assert.equal((await call(client, "batch_show", { id: draft.value.id })).value.status, "applied");

    const undone = await call(client, "batch_undo", { id: draft.value.id });
    assert.equal(undone.isError, false, undone.text);
    assert.equal((await call(client, "transaction_show", { id: "t-pix" })).value.category, "Uncategorized");

    const second = await call(client, "batch_draft", { title: "Discard me", changes: [{ transactionId: "t-pix", classification: "expense" }] });
    assert.equal((await call(client, "batch_discard", { id: second.value.id })).value.status, "discarded");
    assert.deepEqual((await call(client, "batch_list", { status: "draft" })).value, []);
  });

  it("applies a draft that adds rules only with the revision batch_show gave, which redaction leaves whole", async () => {
    const db = openDatabase(databasePath);
    const id = createChangeBatch(db, { title: "Remember", source: "advisor", changes: [], rules: [{ description: "PIX ENVIADO ZORBINA QUUXWELL 123.456.789-01", category: "Groceries" }] }).id;
    db.close();
    const client = await connect();
    const refused = await call(client, "batch_apply", { id });
    assert.deepEqual([refused.isError, refused.value.error.code], [true, "VALIDATION_ERROR"]);
    const { revision } = (await call(client, "batch_show", { id })).value as { revision: string };
    assert.match(revision, /^[0-9a-f]{64}$/);
    assert.equal((await call(client, "batch_apply", { id, revision: "0".repeat(64) })).value.error.code, "CONFLICT");
    const applied = await call(client, "batch_apply", { id, revision });
    assert.equal(applied.value.status, "applied", applied.text);
    assert.equal((await call(client, "batch_undo", { id })).value.status, "undone");
  });

  it("returns structured error codes without stack traces or paths", async () => {
    const client = await connect();
    const missing = await call(client, "transaction_show", { id: "no-such-transaction" });
    assert.equal(missing.isError, true);
    assert.equal(missing.value.error.code, "NOT_FOUND");
    const sql = await call(client, "query_run", { sql: "DELETE FROM transactions" });
    assert.equal(sql.value.error.code, "VALIDATION_ERROR");
    const conflict = await call(client, "batch_apply", { id: "no-such-batch" });
    assert.equal(conflict.isError, true);
    for (const result of [missing, sql, conflict]) {
      assert.doesNotMatch(result.text, /\n\s+at |\.ts:\d+|\.js:\d+/);
      assert.ok(!result.text.includes(directory));
    }
    const invalid = await client.callTool({ name: "transaction_search", arguments: { from: "August" } });
    assert.equal(invalid.isError, true);
  });

  it("redacts by default, and no tool argument turns it off", async () => {
    const client = await connect();
    for (const args of [{ id: "t-pix" }, { id: "t-pix", redact: false, unredacted: true }]) {
      const shown = await call(client, "transaction_show", args);
      assert.deepEqual(NAMES.filter((name) => shown.text.toLowerCase().includes(name)), []);
      assert.match(shown.text, /\[COUNTERPARTY\]/);
    }
    const rows = await call(client, "query_run", { sql: "SELECT description, counterparty FROM transactions" });
    assert.deepEqual(NAMES.filter((name) => rows.text.toLowerCase().includes(name)), []);
    // A rule's description is the transaction's, lower-cased.
    const rules = await call(client, "rule_list");
    assert.deepEqual(rules.value.map((rule: { matchedTransactions: number }) => rule.matchedTransactions), [1]);
    assert.deepEqual(NAMES.filter((name) => rules.text.toLowerCase().includes(name)), []);
  });

  it("the owner turns redaction off only at start-up", async () => {
    const client = await connect("--unredacted");
    const shown = await call(client, "transaction_show", { id: "t-pix" });
    assert.ok(shown.text.includes("ZORBINA QUUXWELL"));
    const conflict = spawnSync(process.execPath, [cliPath, "--database", databasePath, "--json", "--redact", "mcp", "--unredacted"], {
      encoding: "utf8", input: "", env: { ...process.env, SALDO_HOME: path.join(directory, "home") } });
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /VALIDATION_ERROR/);
  });

  it("never returns raw provider payloads or file-system paths, in either mode", async () => {
    for (const client of [await connect(), await connect("--unredacted")]) {
      for (const [name, args] of [["transaction_show", { id: "t-pix" }], ["transaction_search", {}], ["portfolio", {}], ["status", {}],
        ["query_run", { sql: "SELECT * FROM transactions" }], ["query_run", { sql: "SELECT * FROM accounts" }]] as const) {
        const result = await call(client, name, args);
        assert.doesNotMatch(result.text, /RAW_CANARY|raw_json|rawJson/, name);
        assert.ok(!result.text.includes(directory), name);
      }
    }
    assert.deepEqual(sanitizeToolValue({ raw_json: "x", rawJson: "y", nested: [{ payment_data_json: "z", note: "saved in /home/someone/ledger/finance.db" }], rails: "PIX/TED" }),
      { nested: [{ note: "saved in [PATH]" }], rails: "PIX/TED" });
  });

  it("reports a missing ledger to a tool caller without its path, and names the path on the command line", async () => {
    const absent = path.join(directory, "Quillon Vantorp", "absent.db");
    const client = new Client({ name: "saldo-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, "--database", absent, "mcp"],
      env: { PATH: process.env.PATH ?? "", SALDO_HOME: path.join(directory, "home") }, stderr: "pipe" }));
    clients.push(client);
    const result = await call(client, "status");
    assert.equal(result.isError, true);
    assert.deepEqual(result.value, { error: { code: "NOT_FOUND", message: "No Saldo database was found. Run saldo sync to import one, or saldo migrate to create an empty one." } });
    const env = { ...process.env, SALDO_HOME: path.join(directory, "home") };
    const json = spawnSync(process.execPath, [cliPath, "--database", absent, "--json", "status"], { encoding: "utf8", env });
    assert.equal(json.status, 3);
    assert.equal(JSON.parse(json.stderr).error.path, absent);
    assert.ok(!JSON.parse(json.stderr).error.message.includes(absent));
    const plain = spawnSync(process.execPath, [cliPath, "--database", absent, "status"], { encoding: "utf8", env });
    assert.ok(plain.stderr.includes(`(${absent})`), plain.stderr);
    const redacted = spawnSync(process.execPath, [cliPath, "--database", absent, "--json", "--redact", "status"], { encoding: "utf8", env });
    assert.ok(!redacted.stderr.includes(absent), "redacted output may be headed for an agent");
  });
});

describe("tool output sanitizer", () => {
  const masked = (cases: Array<[string, string]>) => { for (const [input, expected] of cases) assert.equal(sanitizeToolValue(input), expected, input); };

  it("masks every form of path whole, prefix included", () => {
    masked([
      ["saved in C:\\Users\\Quillon\\Documents\\finance.db", "saved in [PATH]"],
      ["the folder D:/Backups/Zorbina Quuxwell/2026", "the folder [PATH]"],
      ["mixed C:\\Users/Quillon\\x.txt", "mixed [PATH]"],
      ["share \\\\nas-vantorp\\home\\quillon\\ledger.xlsx", "share [PATH]"],
      ["share //nas/Vantorp/2026", "share [PATH]"],
      ["long \\\\?\\C:\\Users\\Quillon\\x.txt", "long [PATH]"],
      ["archive \\\\?\\UNC\\archive\\share\\ledger.db", "archive [PATH]"],
      ["device \\\\.\\C:\\Users\\Quillon\\x.txt and \\\\.\\pipe\\vantorp-sync", "device [PATH] and [PATH]"],
      ["volume \\\\?\\Volume{0f3a}\\Users\\Quillon", "volume [PATH]"],
      ["link file:///C:/Users/Quillon%20Vantorp/x.pdf and file:///home/quillon/x.pdf", "link [PATH] and [PATH]"],
      ["mac /Users/Quillon Vantorp/Library/finance.db", "mac [PATH]"],
      ["home ~/Documents/Zorbina/finance.db", "home [PATH]"],
      ["profile C:\\Users\\Quillon Vantorp\\", "profile [PATH]"],
    ]);
  });

  it("keeps commas, parentheses, dots, hyphens and accents inside a name", () => {
    masked([
      ["C:\\Users\\archive,west\\personal\\ledger.db", "[PATH]"],
      ["C:\\Program Files (x86)\\Vantorp-Plimth\\São João\\a.b.c.txt", "[PATH]"],
      ["/home/zé.quillon/notas (2026)/recibo-1.pdf", "[PATH]"],
      ["\\\\NAS\\Zorbina Quuxwell\\Notas fiscais\\2026; paid", "[PATH]; paid"],
    ]);
  });

  it("ends a path at the last name, so the text after it survives", () => {
    masked([
      ["receipt C:\\docs\\bill.pdf paid BRL 230", "receipt [PATH] paid BRL 230"],
      ["receipt /home/quillon/bill.pdf paid BRL 230", "receipt [PATH] paid BRL 230"],
      ["C:\\docs\\bill.pdf R$ 1.234,56 on 12/11/2026", "[PATH] R$ 1.234,56 on 12/11/2026"],
      ["BRL 230 for C:\\docs\\bill.pdf", "BRL 230 for [PATH]"],
      ["saved in C:\\Users\\Quillon Vantorp\\My Documents\\finance.db, then copied", "saved in [PATH], then copied"],
      ["share \\\\nas-vantorp\\home\\quillon\\ledger.xlsx.", "share [PATH]."],
      ["(see /home/quillon/x.pdf)", "(see [PATH])"],
      ["\"C:\\Users\\Quillon\\x.pdf\"", "\"[PATH]\""],
      ["first C:\\a\\b.txt then D:\\c\\d.txt", "first [PATH] then [PATH]"],
      ["first /a/b.txt then ~/c/d.txt", "first [PATH] then [PATH]"],
      ["C:\\a\\b.txt\nBRL 230", "[PATH]\nBRL 230"],
    ]);
  });

  it("masks names with spaces whole when they are folders, files with an extension or capitalised names", () => {
    masked([
      ["C:\\Users\\Quillon Vantorp\\Annual Report.pdf", "[PATH]"],
      ["/Users/Quillon Vantorp/Annual Report.pdf, kept", "[PATH], kept"],
      ["copy at C:\\Users\\Quillon Vantorp\\My Documents\\Zorbina Plimth.xlsx, kept", "copy at [PATH], kept"],
      ["profile C:\\Users\\Quillon Vantorp", "profile [PATH]"],
      ["profile C:\\Users\\Quillon Vantorp, then BRL 230", "profile [PATH], then BRL 230"],
      ["home /home/Zé Quuxwell Ávila", "home [PATH]"],
    ]);
  });

  it("pins where the rule hides more text, or shows more of a name, than it should", () => {
    masked([
      // A last name with spaces, no extension and lower-case words shows its tail.
      ["C:\\docs\\notas fiscais", "[PATH] fiscais"],
      // Capitalised words after a last folder, and prose up to four words before a later separator, join the path.
      ["C:\\Users\\Quillon BRL 230", "[PATH] 230"],
      // Prose up to four words before a later separator joins the path: more is hidden, never less.
      ["/tmp/x and PIX/TED", "[PATH]"],
      ["/tmp/x paid BRL 230 via PIX/TED", "[PATH] paid BRL 230 via PIX/TED"],
      // Text between a backslash path and a later backslash on the line is masked with it.
      ["C:\\a\\b.txt then Food\\Drinks", "[PATH]"],
      ["C:\\Users\\Quillon. See Food\\Drinks", "[PATH]"],
      // So does a last file name of more than four words with an extension.
      ["C:\\docs\\notas fiscais de agosto do ano.pdf", "[PATH] fiscais de agosto do ano.pdf"],
      // A forward-slash folder name of more than five words shows its tail.
      ["/Users/Maria da Silva e Costa Plimth/x.db", "[PATH] da Silva e Costa Plimth/x.db"],
    ]);
  });

  it("carries a backslash path across spaces to its last backslash, however many words a folder name has", () => {
    masked([
      ["C:\\Users\\Maria da Silva e Costa\\Documents\\ledger.db", "[PATH]"],
      ["saved in C:\\Users\\Maria da Silva e Costa\\Documents\\ledger.db, then copied", "saved in [PATH], then copied"],
      // A long name in the first, a middle and the last-but-one folder.
      ["D:\\Fotos da Família Quuxwell e Vantorp 2026\\Viagem\\a.jpg", "[PATH]"],
      ["C:\\Users\\Quillon\\Notas Fiscais de Zorbina da Silva e Costa Plimth\\2026\\recibo.pdf", "[PATH]"],
      ["C:\\Users\\Quillon\\Documents\\Notas Fiscais de Zorbina da Silva e Costa\\recibo.pdf BRL 230", "[PATH] BRL 230"],
      ["\\\\nas-vantorp\\Maria da Silva e Costa Quuxwell\\ledger.db", "[PATH]"],
      ["\\\\?\\C:\\Users\\Maria da Silva e Costa\\ledger.db", "[PATH]"],
      // An initial or an abbreviation inside a folder name does not end it.
      ["C:\\Users\\Maria J. Silva\\Documents\\x.db", "[PATH]"],
      ["C:\\Users\\Dr. Zorbina Plimth\\x.db", "[PATH]"],
      ["C:\\Users\\Silva, Maria\\x.db", "[PATH]"],
    ]);
  });

  it("never carries a backslash path over a forward slash, a date, a URL or another path", () => {
    masked([
      ["receipt C:\\docs\\bill.pdf BRL 230 12/11/2026", "receipt [PATH] BRL 230 12/11/2026"],
      ["C:\\docs\\bill.pdf 12/11/2026 Food\\Drinks", "[PATH] 12/11/2026 Food\\Drinks"],
      ["C:\\Users\\Quillon\\bill.pdf from https://example.test/a/b", "[PATH] from https://example.test/a/b"],
      ["C:\\docs\\bill.pdf via https://example.test/a and Food\\Drinks", "[PATH] via https://example.test/a and Food\\Drinks"],
      ["C:\\docs\\bill.pdf at 10:30 and Food\\Drinks", "[PATH] at 10:30 and Food\\Drinks"],
      ["C:\\a\\b.txt and \\\\nas\\share\\c.txt", "[PATH] and [PATH]"],
      ["C:\\a\\b.txt and /home/quillon/c.txt", "[PATH] and [PATH]"],
      ["C:\\Users\\Maria da Silva\\a.txt, D:\\Zorbina Plimth\\b.txt", "[PATH], [PATH]"],
      // A sentence that ends after a file name ends the path.
      ["Saved to C:\\a\\b.txt. Category Food\\Drinks", "Saved to [PATH]. Category Food\\Drinks"],
      ["Saved to C:\\a\\b.txt; category Food\\Drinks", "Saved to [PATH]; category Food\\Drinks"],
      ["Saved to C:\\a\\b.txt\ncategory Food\\Drinks", "Saved to [PATH]\ncategory Food\\Drinks"],
    ]);
  });

  it("carries a forward-slash path only to a later word that is itself path-like", () => {
    masked([
      ["C:/docs/bill.pdf 12/11/2026", "[PATH] 12/11/2026"],
      ["C:/Users/Maria Silva/bill.pdf paid BRL 230 on 12/11/2026", "[PATH] paid BRL 230 on 12/11/2026"],
      ["C:/Users/Maria da Silva e Costa/bill.pdf 1/2 paid", "[PATH] 1/2 paid"],
      ["//nas/Maria da Silva/ledger.db on 12/11/2026", "[PATH] on 12/11/2026"],
      ["/home/Maria da Silva/Documents/ledger.db", "[PATH]"],
      ["/Users/Maria da Silva e Costa/Documents/ledger.db, kept", "[PATH], kept"],
      ["~/Notas Fiscais/2026/recibo.pdf paid 12/11/2026", "[PATH] paid 12/11/2026"],
      ["/home/quillon/bill.pdf see https://example.test/a/b", "[PATH] see https://example.test/a/b"],
      ["/home/quillon/bill.pdf and C:\\docs\\b.txt", "[PATH] and [PATH]"],
    ]);
  });

  it("leaves text that only looks like a path alone", () => {
    masked([
      ["PIX/TED at 10:30, 1/2 paid on 12/11/2026 and R$ 1.234,56", "PIX/TED at 10:30, 1/2 paid on 12/11/2026 and R$ 1.234,56"],
      ["see https://example.test/a/b and http://host:8080/x/y", "see https://example.test/a/b and http://host:8080/x/y"],
      ["category Food\\Drinks and and/or", "category Food\\Drinks and and/or"],
      ["Nota: 3/4 // comment", "Nota: 3/4 // comment"],
      ["drive C:\\ only", "drive C:\\ only"],
    ]);
  });

  it("does the same inside structured values and error bodies", () => {
    assert.deepEqual(sanitizeToolValue({ error: { code: "NOT_FOUND", message: "No file at C:\\Users\\Quillon Vantorp\\.saldo\\finance.db" } }),
      { error: { code: "NOT_FOUND", message: "No file at [PATH]" } });
  });
});
