import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import ExcelJS from "exceljs";
import { getTransaction } from "../src/analytics.js";
import { openDatabase } from "../src/database.js";
import { dismissEnrichmentRow, importMagieWorkbook, listEnrichmentImports, listEnrichmentRows, previewMagieWorkbook, removeEnrichmentImport, resolveEnrichmentRow } from "../src/enrichment.js";
import { addOwnerAlias } from "../src/local-rules.js";

function fixture() {
  const db = openDatabase(":memory:");
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-18')").run();
  db.prepare("INSERT INTO accounts (id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','itau','{}','2026-08-18')").run();
  // Invented account owner; the real owner's names come from the synced identity.
  db.prepare("INSERT INTO identities (id,item_id,full_name,raw_json,synced_at) VALUES ('me','item','Bruna Invented Tavares','{}','2026-08-18')").run();
  return db;
}

function transaction(db: Database.Database, id: string, date: string, amount: number, description = "Pix enviado BRUNA INVENTED TAVARES") {
  db.prepare(`INSERT INTO transactions
    (id,account_id,transaction_date,description,amount,category_name,transaction_type,operation_type,status,raw_json,synced_at)
    VALUES (?, 'bank', ?, ?, ?, 'Same person transfer', 'DEBIT', 'PIX', 'POSTED', '{}', '2026-08-18')`)
    .run(id, date, description, amount);
}

async function workbook(rows: Array<{ date: string; amount: string; description: string }>) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Extrato Consolidado");
  sheet.getRow(9).values = ["Data da Transação", "Valor (R$)", "Descrição", "Banco", "Cartão", "Pago pela Magie?"];
  rows.forEach((item, index) => {
    sheet.getRow(11 + index).values = [item.date, item.amount, item.description, "Conta Itaú", "", "✓"];
  });
  return Buffer.from(await book.xlsx.writeBuffer());
}

const opened: Database.Database[] = [];
afterEach(() => { while (opened.length) opened.pop()!.close(); });

describe("Magie enrichment", () => {
  it("previews and imports a timezone-adjusted high-confidence match without changing the Pluggy row", async () => {
    const db = fixture(); opened.push(db);
    transaction(db, "pix", "2026-07-22T22:14:27.000Z", -150);
    const data = await workbook([{ date: "2026-07-22T19:14:27.000Z", amount: "-150,00", description: "Pix enviado para Escola Exemplo Ltda" }]);

    const preview = await previewMagieWorkbook(db, data, "magie.xlsx");
    assert.equal(preview.matchedCount, 1);
    assert.equal(preview.rows[0].transactionId, "pix");
    assert.equal(preview.rows[0].confidence, .99);
    assert.equal(listEnrichmentImports(db).length, 0);

    const imported = await importMagieWorkbook(db, data, "magie.xlsx") as { id: string; duplicate: boolean };
    assert.equal(imported.duplicate, false);
    const enriched = getTransaction(db, "pix") as { description: string; importedDescription: string };
    assert.equal(enriched.description, "Pix enviado para Escola Exemplo Ltda");
    assert.equal(enriched.importedDescription, "Pix enviado BRUNA INVENTED TAVARES");
    assert.equal(db.prepare("SELECT description FROM transactions WHERE id='pix'").pluck().get(), "Pix enviado BRUNA INVENTED TAVARES");
    assert.equal((listEnrichmentRows(db)[0] as Record<string, unknown>).status, "matched");

    const duplicate = await importMagieWorkbook(db, data, "renamed.xlsx") as { duplicate: boolean };
    assert.equal(duplicate.duplicate, true);
    assert.equal(listEnrichmentImports(db).length, 1);

    removeEnrichmentImport(db, imported.id);
    assert.equal((getTransaction(db, "pix") as { description: string }).description, "Pix enviado BRUNA INVENTED TAVARES");
  });

  it("holds ambiguous same-value transactions for review", async () => {
    const db = fixture(); opened.push(db);
    transaction(db, "first", "2026-06-11T13:21:43.000Z", -60);
    transaction(db, "second", "2026-06-11T13:21:43.000Z", -60);
    const data = await workbook([{ date: "2026-06-11T10:21:43.000Z", amount: "-60,00", description: "Pix enviado para Pet Hotel" }]);

    const preview = await previewMagieWorkbook(db, data, "magie.xlsx");
    assert.equal(preview.reviewCount, 1);
    assert.equal(preview.rows[0].status, "review");
    assert.deepEqual(preview.rows[0].candidates.map((candidate) => candidate.id).sort(), ["first", "second"]);

    await importMagieWorkbook(db, data, "magie.xlsx");
    const row = listEnrichmentRows(db)[0] as Record<string, unknown>;
    resolveEnrichmentRow(db, String(row.id), "first");
    assert.equal((getTransaction(db, "first") as { description: string }).description, "Pix enviado para Pet Hotel");
    dismissEnrichmentRow(db, String(row.id));
    assert.equal((getTransaction(db, "first") as { description: string }).description, "Pix enviado BRUNA INVENTED TAVARES");
    assert.equal((listEnrichmentRows(db)[0] as Record<string, unknown>).status, "dismissed");
  });

  it("scores transfers to the ledger's owner names, including aliases, as generic funding legs", async () => {
    const db = fixture(); opened.push(db);
    addOwnerAlias(db, "Bruninha Távares");
    const at = "2026-06-11T13:21:43.000Z";
    transaction(db, "identity", at, -60);
    transaction(db, "alias", at, -60, "PIX ENVIADO BRUNINHA TÁVARES");
    transaction(db, "other", at, -60, "Pix enviado OTHER PERSON");
    const data = await workbook([{ date: "2026-06-11T10:21:43.000Z", amount: "-60,00", description: "Pix enviado para Pet Hotel" }]);
    const scores = async () => new Map((await previewMagieWorkbook(db, data, "magie.xlsx")).rows[0].candidates.map((candidate) => [candidate.id, candidate.score]));

    const withOwner = await scores();
    assert.equal(withOwner.get("identity")! - withOwner.get("other")!, 8);
    assert.equal(withOwner.get("alias")! - withOwner.get("other")!, 8);

    // With no owner names in the ledger, no description is treated as the owner's.
    db.prepare("DELETE FROM identities").run();
    db.prepare("DELETE FROM owner_aliases").run();
    const withoutOwner = await scores();
    assert.equal(withoutOwner.get("identity"), withoutOwner.get("other"));
    assert.equal(withoutOwner.get("alias"), withoutOwner.get("other"));
  });
  describe("resolving a review row", () => {
    async function ambiguous(rows = 1) {
      const db = fixture(); opened.push(db);
      transaction(db, "first", "2026-06-11T13:21:43.000Z", -60);
      transaction(db, "second", "2026-06-11T13:21:43.000Z", -60);
      const data = await workbook(Array.from({ length: rows }, (_, index) => ({ date: "2026-06-11T10:21:43.000Z", amount: "-60,00", description: `Pix enviado para Pet Hotel ${index + 1}` })));
      await importMagieWorkbook(db, data, "magie.xlsx");
      const ids = (listEnrichmentRows(db) as Array<Record<string, unknown>>).sort((a, b) => Number(a.rowNumber ?? a.row_number) - Number(b.rowNumber ?? b.row_number)).map((row) => String(row.id));
      return { db, ids };
    }
    const description = (db: Database.Database, id: string) => (getTransaction(db, id) as { description: string }).description;

    it("removes the previous transaction's enrichment when a row is resolved again", async () => {
      const { db, ids } = await ambiguous();
      resolveEnrichmentRow(db, ids[0], "first");
      resolveEnrichmentRow(db, ids[0], "second");
      assert.equal(description(db, "first"), "Pix enviado BRUNA INVENTED TAVARES");
      assert.equal(description(db, "second"), "Pix enviado para Pet Hotel 1");
      assert.equal(db.prepare("SELECT COUNT(*) FROM transaction_enrichments").pluck().get(), 1);
    });

    it("refuses a transaction already claimed by another row", async () => {
      const { db, ids } = await ambiguous(2);
      resolveEnrichmentRow(db, ids[0], "first");
      assert.throws(() => resolveEnrichmentRow(db, ids[1], "first"), { code: "CONFLICT" });
      assert.equal(description(db, "first"), "Pix enviado para Pet Hotel 1");
    });

    it("refuses a dismissed row", async () => {
      const { db, ids } = await ambiguous();
      dismissEnrichmentRow(db, ids[0]);
      assert.throws(() => resolveEnrichmentRow(db, ids[0], "first"), { code: "VALIDATION_ERROR" });
      assert.equal(db.prepare("SELECT COUNT(*) FROM transaction_enrichments").pluck().get(), 0);
    });

    it("refuses a transaction in the opposite direction", async () => {
      const { db, ids } = await ambiguous();
      db.prepare(`INSERT INTO transactions (id,account_id,transaction_date,description,amount,category_name,transaction_type,operation_type,status,raw_json,synced_at)
        VALUES ('refund','bank','2026-06-11T13:21:43.000Z','Refund',60,'Other','CREDIT','PIX','POSTED','{}','2026-08-18')`).run();
      assert.throws(() => resolveEnrichmentRow(db, ids[0], "refund"), { code: "VALIDATION_ERROR" });
    });

    it("allows resolving the same row to the same transaction again", async () => {
      const { db, ids } = await ambiguous();
      resolveEnrichmentRow(db, ids[0], "first");
      resolveEnrichmentRow(db, ids[0], "first");
      assert.equal(description(db, "first"), "Pix enviado para Pet Hotel 1");
    });
  });

  it("scores a late-evening transaction as the same day as its Magie row", async () => {
    // Magie writes local wall-clock time with a Z suffix; Pluggy stores the UTC instant,
    // which falls on the next UTC day after 21:00 local. A daytime pair matches on the unique
    // same-day rule, so the evening pair must too.
    const outcome = async (magie: string, pluggy: string) => {
      const db = fixture(); opened.push(db);
      transaction(db, "pix", pluggy, -150);
      const data = await workbook([{ date: magie, amount: "-150,00", description: "Pix enviado para Escola Exemplo Ltda" }]);
      return (await previewMagieWorkbook(db, data, "magie.xlsx")).rows[0];
    };
    const day = await outcome("2026-07-29T15:30:00.000Z", "2026-07-29T18:40:00.000Z");
    const evening = await outcome("2026-07-29T22:30:00.000Z", "2026-07-30T01:40:00.000Z");
    assert.equal(day.status, "matched");
    assert.equal(evening.status, "matched");
    assert.equal(evening.candidates[0].score, day.candidates[0].score);
  });

  it("reads a Brazilian thousands separator without a decimal part as thousands", async () => {
    const db = fixture(); opened.push(db);
    transaction(db, "big", "2026-07-29T18:40:00.000Z", -1234);
    const data = await workbook([{ date: "2026-07-29T15:40:00.000Z", amount: "-1.234", description: "Pix enviado para Escola Exemplo Ltda" }]);
    const preview = await previewMagieWorkbook(db, data, "magie.xlsx");
    assert.equal(preview.rows[0]?.amount, -1234);
    assert.equal(preview.rows[0]?.transactionId, "big");
  });
});
