import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { openDatabase } from "../src/database.js";
import { addOwnerAlias } from "../src/local-rules.js";
import { createOutputRedactor, readRedactionNames, readRedactionNamesAt, redactionFromEnvironment } from "../src/ledger-redaction.js";
import { createRedactor, looksLikePersonName, maskPersonNames } from "../src/redaction.js";

// Invented names only.
const names = { ownerNames: ["Quillon Zebedee de Vantorp"], counterpartyNames: ["Zorbina Quuxwell", "Mercado Teste", "Quillon Zebedee de Vantorp"] };

describe("the one redactor", () => {
  it("refuses option combinations it cannot honour", () => {
    assert.throws(() => createRedactor({ identifiers: "features", text: "raw", ownerNames: ["Quillon"] }));
    assert.throws(() => createRedactor({ identifiers: "outbound", text: "fold", personNames: true }));
    assert.throws(() => createRedactor({ identifiers: "outbound", text: "fold", ownerNames: [], requireOwnerNames: true }), /Owner-name redaction inputs unavailable/);
  });

  it("keeps the case of unmasked text in preserve mode", () => {
    const redactor = createRedactor({ identifiers: "outbound", text: "preserve", ownerNames: names.ownerNames });
    assert.equal(redactor.text("Pix enviado QUILLON Vantorp — Padaria São João"), "Pix enviado [ACCOUNT_OWNER] [ACCOUNT_OWNER] — Padaria São João");
    assert.equal(redactor.text("Zebedée123"), "[ACCOUNT_OWNER]123");
  });

  it("the person-name heuristic is shared with the Jev narrow scope", () => {
    assert.equal(maskPersonNames("Transferência enviada pelo Pix - Zorbina Quuxwell Plimth - Plausible Bank").includes("Zorbina"), false);
    assert.equal(looksLikePersonName("Zorbina Quuxwell"), true);
    assert.equal(looksLikePersonName("Invented Market Ltda"), false);
  });
});

describe("output redaction mode", () => {
  const redactor = createOutputRedactor(names);

  it("masks owner names, counterparties, people and identifiers", () => {
    const masked = redactor.text("PIX ENVIADO ZORBINA QUUXWELL cpf 123.456.789-01 cnpj 12.345.678/0001-90 tel (11) 98765-4321 chave a@host.com "
      + "evp 00112233-4455-6677-8899-aabbccddeeff ref REF1234567 conta 98765-4 maria joana silva paid Quillon");
    for (const leaked of ["zorbina", "quuxwell", "123.456", "12.345", "98765", "a@host.com", "00112233", "1234567", "maria", "joana", "quillon"]) {
      assert.ok(!masked.toLowerCase().includes(leaked), `${leaked} leaked: ${masked}`);
    }
    assert.match(masked, /\[COUNTERPARTY\]/); assert.match(masked, /\[TAX_ID\]/); assert.match(masked, /\[PERSON\]/); assert.match(masked, /\[ACCOUNT_OWNER\]/);
  });

  it("masks each word of a person-like counterparty, but only whole business names", () => {
    assert.equal(redactor.text("note: lunch with Zorbina"), "note: lunch with [COUNTERPARTY]");
    assert.equal(redactor.text("MERCADO TESTE 1/1"), "[COUNTERPARTY] 1/1");
    assert.equal(redactor.text("Supermercado Central"), "Supermercado Central");
    // A sole trader's registered name: a tax number, then the person's name.
    const soleTrader = createOutputRedactor({ ownerNames: [], counterpartyNames: ["12.345.678 Plimth Oswaldine"] });
    assert.equal(soleTrader.text("lunch, Oswaldine paid"), "lunch, [COUNTERPARTY] paid");
  });

  it("leaves opaque IDs, dates, numbers and field names alone", () => {
    const value = { id: "00112233-4455-6677-8899-aabbccddeeff", transactionId: "12345678901", account_id: "acct-1234567", date: "2026-08-03",
      at: "2026-08-03T10:11:12.000Z", revision: "0123456789abcdef0123456789abcdef", amount: 12345678, ok: true, description: "Pix 12345678901", byCategory: { "Zorbina Quuxwell": 1, "2026-08": 2 } };
    assert.deepEqual(redactor.value(value), { ...value, description: "Pix [TAX_ID]", byCategory: { "[COUNTERPARTY]": 1, "2026-08": 2 } });
  });

  it("preserves adjacent or spaced placeholders and masks a long sequence with a name at the end", () => {
    const masked = "  [ACCOUNT_OWNER][PERSON] \t[COUNTERPARTY]  ";
    assert.equal(redactor.field("counterparty", masked), masked);
    assert.equal(redactor.field("counterparty", "[PERSON] ".repeat(5000) + "Sorrel"), "[COUNTERPARTY]");
  });

  it("masks counterparty fields whole and their values anywhere else in the same result", () => {
    const preview = { rows: [{ counterparty: "Plimth Oswaldine Sorrel", counterpartyKey: "plimth oswaldine sorrel", description: "Pix enviado para Plimth Oswaldine Sorrel" }],
      receiver: { name: "Zorbina Quuxwell" }, enrichedCounterparty: "Invented Shop" };
    assert.deepEqual(redactor.value(preview), { rows: [{ counterparty: "[COUNTERPARTY]", counterpartyKey: "[COUNTERPARTY]", description: "Pix enviado para [COUNTERPARTY]" }],
      receiver: { name: "[COUNTERPARTY]" }, enrichedCounterparty: "[COUNTERPARTY]" });
    assert.equal(redactor.field("counterparty", "Mercado Teste"), "[COUNTERPARTY]");
  });

  it("masks every word of a CPF holder's name but only the whole name of a company", () => {
    const kinds = createOutputRedactor({ ownerNames: [], counterpartyNames: ["Plimth Oswaldine", "Invented Unibank", "Brindle", "12.345.678 Sorrel Fennimore"],
      personNames: ["Plimth Oswaldine", "Brindle"], organisationNames: ["Invented Unibank", "12.345.678 Sorrel Fennimore"] });
    assert.equal(kinds.text("Oswaldine, Brindle"), "[COUNTERPARTY], [COUNTERPARTY]");
    assert.equal(kinds.text("Invented Unibank card; Unibank savings"), "[COUNTERPARTY] card; Unibank savings");
    assert.equal(kinds.text("Sorrel paid"), "[COUNTERPARTY] paid");
  });

  it("masks a first name joined to a masked name", () => {
    assert.equal(redactor.text("PIX ENVIADO PLIMTH VANTORP cpf 123"), "PIX ENVIADO [PERSON] [ACCOUNT_OWNER] cpf 123");
    assert.equal(redactor.text("dinner with Zorbina"), "dinner with [COUNTERPARTY]");
  });

  it("is idempotent", () => {
    const once = redactor.text("Pix Zorbina Quuxwell 123.456.789-01 Quillon");
    assert.equal(redactor.text(once), once);
  });

  it("reads the owner's names and counterparties from the ledger", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-redaction-"));
    const databasePath = path.join(directory, "ledger.db");
    const db = openDatabase(databasePath);
    try {
      db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-01-01')").run();
      db.prepare("INSERT INTO identities(id,item_id,full_name,raw_json,synced_at) VALUES ('identity','item','Quillon Vantorp','{}','2026-01-01')").run();
      db.prepare("INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES ('acct','item','BANK','Fixture','{}','2026-01-01')").run();
      db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,transaction_type,status,payment_data_json,raw_json,synced_at)
        VALUES ('t1','acct','2026-01-10','Pix',-25,'DEBIT','POSTED',?,'{}','2026-01-11')`).run(JSON.stringify({ payer: { name: "Quillon Vantorp" }, receiver: { name: "Zorbina Quuxwell", documentNumber: { type: "CPF", value: "invented" } } }));
      addOwnerAlias(db, "Q. Z. Vantorp");
      // A person by the same rule as company_lookup: a CPF typed in any case, or an untyped document of 11 digits.
      const other = db.prepare("INSERT INTO transactions(id,account_id,payment_data_json,raw_json,synced_at) VALUES (?,'acct',?,'{}','2026-01-11')");
      other.run("t2", JSON.stringify({ receiver: { name: "Wilbrom Taxley", documentNumber: { type: " cpf ", value: "invented" } } }));
      other.run("t3", JSON.stringify({ payer: { name: "Yarrow Plenderby", documentNumber: { value: "123.456.789-01" } }, receiver: { name: "Loja Inventada", documentNumber: { type: "CNPJ", value: "invented" } } }));
      other.run("t4", JSON.stringify({ receiver: { name: "Codigo Inventado", documentNumber: { type: "OTHER", value: "1234" } } }));
      const read = readRedactionNames(db);
      assert.deepEqual(read.counterpartyNames, ["Codigo Inventado", "Loja Inventada", "Quillon Vantorp", "Wilbrom Taxley", "Yarrow Plenderby", "Zorbina Quuxwell"]);
      assert.ok(read.ownerNames.includes("quillon vantorp") && read.ownerNames.includes("q. z. vantorp"));
      assert.deepEqual(read.personNames, ["Wilbrom Taxley", "Yarrow Plenderby", "Zorbina Quuxwell"]);
      assert.deepEqual(read.organisationNames, ["Loja Inventada"]);
    } finally { db.close(); }
    assert.deepEqual(readRedactionNamesAt(databasePath).personNames, ["Wilbrom Taxley", "Yarrow Plenderby", "Zorbina Quuxwell"]);
    assert.deepEqual(readRedactionNamesAt(path.join(directory, "missing.db")), { ownerNames: [], counterpartyNames: [] });
    assert.equal(fs.existsSync(path.join(directory, "missing.db")), false);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("SALDO_REDACT turns on for anything but an explicit off", () => {
    assert.equal(redactionFromEnvironment({}), false);
    for (const value of ["0", "false", "no", "off", ""]) assert.equal(redactionFromEnvironment({ SALDO_REDACT: value }), false);
    for (const value of ["1", "true", "yes", "on", "typo"]) assert.equal(redactionFromEnvironment({ SALDO_REDACT: value }), true);
  });
});
