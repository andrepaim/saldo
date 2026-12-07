import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { createCategory } from "../src/categories.js";
import { openDatabase } from "../src/database.js";
import { SaldoError } from "../src/errors.js";
import { addLocalRule, addOwnerAlias, deleteLocalRule, deleteOwnerAlias, documentDigitsOf, listLocalRules, listOwnerAliases, withAsciiDigits } from "../src/local-rules.js";

// Invented people only. The owner is "Jose Carvalho Neto"; everyone else is a third party.
const opened: Database.Database[] = [];
afterEach(() => { while (opened.length) opened.pop()!.close(); });

function fixture(options: { identity?: { full?: string | null; social?: string | null } } = {}) {
  const db = openDatabase(":memory:"); opened.push(db);
  db.prepare("INSERT INTO items (id,raw_json,synced_at) VALUES ('item','{}','2026-09-22')").run();
  if (options.identity) {
    db.prepare("INSERT INTO identities (id,item_id,full_name,social_name,raw_json,synced_at) VALUES ('me','item',?,?,'{}','2026-09-22')")
      .run(options.identity.full ?? null, options.identity.social ?? null);
  }
  db.prepare("INSERT INTO accounts (id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Checking','{}','2026-09-22'),('card','item','CREDIT','Card','{}','2026-09-22')").run();
  const insert = db.prepare(`INSERT INTO transactions
    (id,account_id,transaction_date,description,amount,category_name,transaction_type,operation_type,payment_data_json,status,raw_json,synced_at)
    VALUES (@id,@account,'2026-09-04',@description,@amount,@category,@direction,@rail,@payment,'POSTED','{}','2026-09-22')`);
  const add = (id: string, fields: { description?: string; receiver?: string; category?: string; direction?: "DEBIT" | "CREDIT"; rail?: string | null; account?: string } = {}) => {
    const direction = fields.direction ?? "DEBIT";
    insert.run({
      id, account: fields.account ?? "bank", description: fields.description ?? "Move money", amount: direction === "DEBIT" ? -100 : 100,
      category: fields.category ?? "Transfer - PIX", direction, rail: fields.rail === undefined ? "PIX" : fields.rail,
      payment: fields.receiver === undefined ? null : JSON.stringify({ receiver: { name: fields.receiver } }),
    });
  };
  const rows = () => new Map((db.prepare(`SELECT id, classification, effective_category AS category, inferred_category AS inferredCategory,
      excluded_from_spending AS excluded FROM classified_transactions ORDER BY id`).all() as Array<{ id: string; classification: string; category: string; inferredCategory: string; excluded: number }>)
    .map((row) => [row.id, row]));
  return { db, add, rows };
}

describe("self-transfer detection from ledger data", () => {
  it("treats an outgoing PIX to the identity's full or social name as an internal transfer", () => {
    const { add, rows } = fixture({ identity: { full: "JOSE CARVALHO NETO", social: "Zeca Carvalho" } });
    add("full", { receiver: "Jose Carvalho Neto" });
    add("social", { receiver: "ZECA CARVALHO" });
    add("other", { receiver: "Ana Beatriz Lopes" });
    const result = rows();
    assert.equal(result.get("full")!.classification, "internal_transfer");
    assert.equal(result.get("full")!.excluded, 1);
    assert.equal(result.get("social")!.classification, "internal_transfer");
    assert.equal(result.get("other")!.classification, "expense");
    assert.equal(result.get("other")!.category, "Uncategorized");
    assert.equal(result.get("other")!.excluded, 0);
  });

  it("strips each bank phrase before comparing a description fallback with the owner", () => {
    const { add, rows } = fixture({ identity: { full: "Jose Carvalho Neto" } });
    add("plain", { description: "Pix enviado JOSE CARVALHO NETO" });
    add("whatsapp", { description: "Pix enviado por Whatsapp José Carvalho Neto" });
    add("qr", { description: "Pagamento de Pix QR Code Jose Carvalho Neto" });
    add("bare", { description: "Jose Carvalho Neto" });
    for (const prefix of ["Pix enviado", "Pix enviado por Whatsapp", "Pagamento de Pix QR Code"]) add(`other ${prefix}`, { description: `${prefix} Ana Beatriz Lopes` });
    add("suffix", { description: "Jose Carvalho Neto Pix enviado" });
    add("inside", { description: "Pix enviado de Jose Carvalho Neto" });
    add("longer", { description: "Pix enviado Jose Carvalho Neto Filho" });
    add("no-name", { description: "Pix enviado" });
    const result = rows();
    for (const id of ["plain", "whatsapp", "qr", "bare"]) assert.equal(result.get(id)!.classification, "internal_transfer", id);
    for (const id of ["other Pix enviado", "other Pix enviado por Whatsapp", "other Pagamento de Pix QR Code", "suffix", "inside", "longer", "no-name"]) {
      assert.equal(result.get(id)!.classification, "expense", id);
    }
  });

  it("reads owner aliases and ignores empty or missing identity names", () => {
    const { db, add, rows } = fixture({ identity: { full: "   ", social: null } });
    add("alias", { receiver: "J. Carvalho Neto" });
    add("empty", { description: "", receiver: "" });
    add("prefix-only", { description: "Pix enviado " });
    assert.equal(rows().get("alias")!.classification, "expense");
    assert.equal(rows().get("empty")!.classification, "expense");
    assert.equal(rows().get("prefix-only")!.classification, "expense");
    addOwnerAlias(db, "j. carvalho neto");
    assert.equal(rows().get("alias")!.classification, "internal_transfer");
    assert.equal(rows().get("empty")!.classification, "expense");
    deleteOwnerAlias(db, "J. CARVALHO NETO");
    assert.equal(rows().get("alias")!.classification, "expense");
  });

  it("without any identity or alias every outgoing transfer-category PIX is an expense", () => {
    const { add, rows } = fixture();
    add("me", { receiver: "Jose Carvalho Neto" });
    assert.equal(rows().get("me")!.classification, "expense");
  });
});

describe("local rules in the classification view", () => {
  function varied() {
    const context = fixture({ identity: { full: "Jose Carvalho Neto" } });
    const { add } = context;
    add("pix-other", { receiver: "Ana Beatriz Lopes", description: "Pix enviado Ana Beatriz Lopes" });
    add("pix-self", { receiver: "Jose Carvalho Neto" });
    add("ted-in", { description: "TED recebida JOSE CARVALHO NETO", category: "Same person transfer", direction: "CREDIT", rail: "TED" });
    add("card-payment", { description: "Pagamento fatura", category: "Credit card payment", rail: null });
    add("investment", { description: "Aplicacao CDB", category: "Fixed income", rail: null });
    add("groceries", { description: "Mercado Bom Preco", category: "Groceries", rail: null, account: "card" });
    add("refund", { description: "Estorno Mercado", category: "Groceries", direction: "CREDIT", rail: null, account: "card" });
    add("salary", { description: "Salario", category: "Salary", direction: "CREDIT", rail: null });
    add("contractor", { description: "Pix enviado ACME REFORMAS", receiver: "ACME REFORMAS", category: "Housing" });
    return context;
  }
  const expected = {
    "pix-other": ["expense", "Uncategorized"], "pix-self": ["internal_transfer", "Transfer - PIX"],
    "ted-in": ["internal_transfer", "Same person transfer"], "card-payment": ["debt_payment", "Credit card payment"],
    investment: ["investment", "Fixed income"], groceries: ["expense", "Groceries"], refund: ["income", "Groceries"],
    salary: ["income", "Salary"], contractor: ["expense", "Housing"],
  } as const;
  const snapshot = (rows: ReturnType<ReturnType<typeof fixture>["rows"]>) => Object.fromEntries([...rows].map(([id, row]) => [id, [row.classification, row.category]]));

  it("an empty local_rules table, or rules that match nothing, change nothing", () => {
    const { db, rows } = varied();
    assert.deepEqual(snapshot(rows()), expected);
    createCategory(db, "Home renovation");
    addLocalRule(db, { description: "Pix enviado ACME REFORMAS", accountType: "CREDIT", category: "Home renovation" });
    addLocalRule(db, { description: "TED recebida JOSE CARVALHO NETO", direction: "debit", classification: "income" });
    addLocalRule(db, { description: "Pix enviado ACME", classification: "other" });
    addLocalRule(db, { description: "Pagamento fatura", rail: "PIX", classification: "expense" });
    assert.deepEqual(snapshot(rows()), expected);
    for (const rule of listLocalRules(db)) deleteLocalRule(db, rule.id);
    assert.deepEqual(snapshot(rows()), expected);
  });

  it("applies a rule classification after the card-payment arm and before every PIX and category arm", () => {
    const { db, rows } = varied();
    addLocalRule(db, { description: "TED recebida JOSE CARVALHO NETO", accountType: "BANK", direction: "credit", classification: "income" });
    addLocalRule(db, { description: "Pagamento fatura", classification: "expense" });
    addLocalRule(db, { description: "  PIX ENVIADO ana beatriz lopes ", accountType: "BANK", direction: "debit", rail: "pix", classification: "internal_transfer" });
    addLocalRule(db, { description: "Aplicacao CDB", classification: "other" });
    const result = rows();
    assert.equal(result.get("ted-in")!.classification, "income");
    assert.equal(result.get("ted-in")!.category, "Same person transfer");
    assert.equal(result.get("card-payment")!.classification, "debt_payment");
    // Beats the outgoing-PIX expense arm; the uncategorized fallback still follows the imported transfer label.
    assert.equal(result.get("pix-other")!.classification, "internal_transfer");
    assert.equal(result.get("pix-other")!.category, "Transfer - PIX");
    assert.equal(result.get("investment")!.classification, "other");
    db.prepare("INSERT INTO transaction_overrides (transaction_id,classification,updated_at) VALUES ('ted-in','internal_transfer','2026-09-22')").run();
    assert.equal(rows().get("ted-in")!.classification, "internal_transfer");
  });

  it("applies a rule category first, ahead of the uncategorized PIX fallback and the imported category, but behind overrides", () => {
    const { db, rows } = varied();
    createCategory(db, "Home renovation");
    createCategory(db, "Gifts");
    addLocalRule(db, { description: "Pix enviado ACME REFORMAS", accountType: "BANK", direction: "debit", rail: "PIX", category: "home RENOVATION" });
    addLocalRule(db, { description: "Pix enviado Ana Beatriz Lopes", category: "Gifts" });
    const result = rows();
    assert.equal(result.get("contractor")!.category, "Home renovation");
    assert.equal(result.get("contractor")!.inferredCategory, "Home renovation");
    assert.equal(result.get("contractor")!.classification, "expense");
    assert.equal(result.get("pix-other")!.category, "Gifts");
    assert.equal(result.get("pix-other")!.classification, "expense");
    db.prepare("INSERT INTO transaction_overrides (transaction_id,category_name,updated_at) VALUES ('contractor','Services','2026-09-22')").run();
    assert.equal(rows().get("contractor")!.category, "Services");
    assert.equal(rows().get("contractor")!.inferredCategory, "Home renovation");
  });

  it("uses the lowest matching rule id, and a NULL condition matches any value", () => {
    const { db, rows } = varied();
    createCategory(db, "Home renovation");
    createCategory(db, "Services");
    addLocalRule(db, { description: "Pix enviado ACME REFORMAS", category: "Services" });
    addLocalRule(db, { description: "Pix enviado ACME REFORMAS", accountType: "BANK", category: "Home renovation" });
    assert.equal(rows().get("contractor")!.category, "Services");
    deleteLocalRule(db, listLocalRules(db)[0].id);
    assert.equal(rows().get("contractor")!.category, "Home renovation");
  });
});

describe("local rule and owner alias management", () => {
  it("validates, normalizes, de-duplicates and counts matches", () => {
    const { db, add } = fixture();
    add("contractor", { description: "Pix enviado ACME REFORMAS" });
    createCategory(db, "Home renovation");
    const rule = addLocalRule(db, { description: "  Pix enviado ACME REFORMAS ", accountType: "bank", direction: "out", rail: "pix", category: "home renovation" });
    assert.deepEqual({ ...rule, createdAt: undefined }, {
      id: rule.id, descriptionKey: "pix enviado acme reformas", accountType: "BANK", direction: "DEBIT", rail: "PIX",
      classification: null, category: "Home renovation", createdAt: undefined, matchedTransactions: 1, created: true,
    });
    const again = addLocalRule(db, { description: "PIX ENVIADO ACME REFORMAS", accountType: "BANK", direction: "debit", rail: "PIX", category: "Home renovation" });
    assert.equal(again.created, false);
    assert.equal(again.id, rule.id);
    assert.equal(listLocalRules(db).length, 1);
    const rejects = (input: Parameters<typeof addLocalRule>[1], code: string) =>
      assert.throws(() => addLocalRule(db, input), (error: unknown) => error instanceof SaldoError && error.code === code);
    rejects({ description: "x" }, "VALIDATION_ERROR");
    rejects({ description: "  ", classification: "income" }, "VALIDATION_ERROR");
    rejects({ description: "x", classification: "salary" }, "VALIDATION_ERROR");
    rejects({ description: "x", category: "Not a category" }, "NOT_FOUND");
    rejects({ description: "x", classification: "income", accountType: "SAVINGS" }, "VALIDATION_ERROR");
    rejects({ description: "x", classification: "income", direction: "sideways" }, "VALIDATION_ERROR");
    assert.throws(() => db.prepare("INSERT INTO local_rules (description_key, created_at) VALUES ('x', 'now')").run(), /CHECK constraint/);
    assert.throws(() => deleteLocalRule(db, 999), (error: unknown) => error instanceof SaldoError && error.code === "NOT_FOUND");

    assert.equal(addOwnerAlias(db, "  Zeca   Carvalho ").created, true);
    assert.equal(addOwnerAlias(db, "ZECA CARVALHO").created, false);
    assert.deepEqual(listOwnerAliases(db).map((row) => row.name), ["Zeca Carvalho"]);
    assert.throws(() => addOwnerAlias(db, " "), (error: unknown) => error instanceof SaldoError && error.code === "VALIDATION_ERROR");
    assert.throws(() => deleteOwnerAlias(db, "Nobody"), (error: unknown) => error instanceof SaldoError && error.code === "NOT_FOUND");
  });

  it("keeps rules and aliases when the schema is re-applied on every open", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-local-rules-"));
    try {
      const file = path.join(directory, "finance.db");
      let db = openDatabase(file);
      addLocalRule(db, { description: "Salario", classification: "income" });
      addOwnerAlias(db, "Zeca Carvalho");
      db.close();
      db = openDatabase(file);
      assert.equal(listLocalRules(db).length, 1);
      assert.equal(listOwnerAliases(db).length, 1);
      db.close();
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it("is managed through the compiled CLI with JSON output and delete confirmation", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-local-rules-cli-"));
    try {
      const databasePath = path.join(directory, "finance.db");
      const db = openDatabase(databasePath);
      db.prepare("INSERT INTO items (id,raw_json,synced_at) VALUES ('item','{}','2026-09-22')").run();
      db.prepare("INSERT INTO accounts (id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Checking','{}','2026-09-22')").run();
      db.prepare(`INSERT INTO transactions (id,account_id,transaction_date,description,amount,category_name,transaction_type,operation_type,status,raw_json,synced_at)
        VALUES ('contractor','bank','2026-09-04','Pix enviado ACME REFORMAS',-100,'Housing','DEBIT','PIX','POSTED','{}','2026-09-22')`).run();
      createCategory(db, "Home renovation");
      db.close();
      const run = (...args: string[]) => spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "--json", ...args], { cwd: path.resolve("."), encoding: "utf8" });
      const ok = (...args: string[]) => { const result = run(...args); assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };

      const added = ok("rule", "add", "--description", "Pix enviado ACME REFORMAS", "--account-type", "BANK", "--direction", "debit", "--rail", "PIX", "--category", "Home renovation");
      assert.equal(added.created, true);
      assert.equal(added.matchedTransactions, 1);
      assert.equal(ok("transaction", "show", "contractor").category, "Home renovation");
      assert.equal(ok("rule", "list").length, 1);
      assert.equal(run("rule", "add", "--description", "x", "--category", "Unknown").status, 3);
      assert.equal(run("rule", "add", "--description", "x").status, 2);
      assert.equal(run("rule", "add", "--description", "x", "--classification", "salary").status, 2);
      const unconfirmed = run("rule", "delete", String(added.id));
      assert.equal(unconfirmed.status, 2);
      assert.equal(JSON.parse(unconfirmed.stderr).error.code, "CONFIRMATION_REQUIRED");
      assert.deepEqual(ok("rule", "delete", String(added.id), "--yes"), { id: added.id, deleted: true });
      assert.deepEqual(ok("rule", "list"), []);
      assert.equal(ok("transaction", "show", "contractor").category, "Housing");

      assert.equal(ok("owner-alias", "add", "Zeca Carvalho").created, true);
      assert.deepEqual(ok("owner-alias", "list").map((row: { name: string }) => row.name), ["Zeca Carvalho"]);
      assert.equal(run("owner-alias", "delete", "Zeca Carvalho").status, 2);
      assert.deepEqual(ok("owner-alias", "delete", "zeca carvalho", "--yes"), { name: "Zeca Carvalho", deleted: true });
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("document digits", () => {
  it("reads every script's decimal digits, and full-width ones, as ASCII digits, and leaves everything else alone", () => {
    // Invented digits, written in ASCII, full width, Arabic-Indic, Extended Arabic-Indic, Devanagari and Bengali.
    const digits = "0123456789", script = (zero: number) => [...digits].map((digit) => String.fromCodePoint(zero + Number(digit))).join("");
    for (const zero of [0x30, 0xff10, 0x0660, 0x06f0, 0x0966, 0x09e6, 0x1d7ce]) assert.equal(withAsciiDigits(script(zero)), digits, zero.toString(16));
    assert.equal(withAsciiDigits(`***.${script(0x0660).slice(1, 4)}-x`), "***.123-x");
    assert.equal(documentDigitsOf(`${script(0x0660).slice(0, 3)}.${script(0xff10).slice(3, 6)}.${script(0x0966).slice(6, 9)}-${digits.slice(0, 2)}`), `${digits.slice(0, 9)}01`);
  });
});
