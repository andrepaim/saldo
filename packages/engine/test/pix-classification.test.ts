import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { openEngineDatabase } from "../src/database.js";
import { getActivity } from "@saldo/core/analytics";
import { getPlan, initializePlan } from "../src/plan.js";

const opened: Database.Database[] = [];
afterEach(() => { while (opened.length) opened.pop()!.close(); });
function fixture() {
  const db = openEngineDatabase(":memory:"); opened.push(db);
  db.prepare("INSERT INTO items (id,raw_json,synced_at) VALUES ('item','{}','2026-09-22')").run();
  // The account owner's name comes from the synced identity, as in a real ledger.
  db.prepare("INSERT INTO identities (id,item_id,full_name,raw_json,synced_at) VALUES ('me','item','JOSE CARVALHO NETO','{}','2026-09-22')").run();
  db.prepare("INSERT INTO accounts (id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Checking','{}','2026-09-22')").run();
  const insert = db.prepare(`INSERT INTO transactions
    (id,account_id,transaction_date,description,amount,category_name,transaction_type,operation_type,payment_data_json,status,raw_json,synced_at)
    VALUES (?,'bank','2026-09-04',?,?,?,?,?,?,'POSTED','{}','2026-09-22')`);
  const add = (id: string, description: string, receiver?: string, category = "Transfer - PIX", direction = "DEBIT", rail = "PIX") =>
    insert.run(id, description, direction === "DEBIT" ? -100 : 100, category, direction, rail,
      JSON.stringify({ payer: { name: "JOSE CARVALHO NETO" }, ...(receiver === undefined ? {} : { receiver: { name: receiver } }) }));
  const read = () => getActivity(db, { from: "2026-09-01", to: "2026-09-30" }).rows as Array<{ id: string; classification: string; category: string; excludeFromSpending: number }>;
  return { db, add, read };
}

describe("outgoing PIX classification", () => {
  it("counts other recipients as expenses regardless of generic imported transfer category", () => {
    const { add, read } = fixture();
    for (const category of ["Transfer - PIX", "Transfers", "Same person transfer"]) add(category, "Pix enviado OTHER PERSON", "OTHER PERSON", category);
    add("fallback", "Pagamento de Pix QR Code OTHER PERSON");
    add("unknown", "Pix enviado");
    add("similar", "Pix enviado Jose Carvalho Neto Junior", "Jose Carvalho Neto Junior");
    add("receiver-wins", "Pix enviado Jose Carvalho Neto", "OTHER PERSON");
    for (const row of read()) {
      assert.equal(row.classification, "expense", row.id);
      assert.equal(row.category, "Uncategorized", row.id);
      assert.equal(row.excludeFromSpending, 0, row.id);
    }
  });

  it("preserves exact self recipients with accents, case differences and description fallback", () => {
    const { add, read } = fixture();
    for (const [i, name] of ["Jose Carvalho Neto", "José Carvalho Neto", "JOSÉ CARVALHO NETO", "Jose\u0301 Carvalho Neto"].entries()) {
      add(`structured-${i}`, "Move money", name);
      add(`description-${i}`, `Pix enviado ${name}`);
    }
    add("whatsapp", "Pix enviado por Whatsapp José Carvalho Neto");
    for (const row of read()) {
      assert.equal(row.classification, "internal_transfer", row.id);
      assert.equal(row.excludeFromSpending, 1, row.id);
    }
  });

  it("preserves incoming transfers, non-PIX rules, known categories and explicit corrections", () => {
    const { db, add, read } = fixture();
    add("incoming", "PIX RECEBIDO FRIEND", "Jose Carvalho Neto", "Transfer - PIX", "CREDIT");
    add("ted", "TED", "OTHER PERSON", "Transfers", "DEBIT", "TED");
    add("known", "Groceries", "SHOP", "Groceries");
    add("corrected", "Pix enviado LANDLORD", "LANDLORD");
    db.prepare("INSERT INTO transaction_overrides (transaction_id,classification,category_name,exclude_from_spending,updated_at) VALUES ('corrected','expense','Rent',0,'2026-09-22')").run();
    const rows = new Map(read().map(row => [row.id, row]));
    assert.equal(rows.get("incoming")!.classification, "internal_transfer");
    assert.equal(rows.get("ted")!.classification, "internal_transfer");
    assert.equal(rows.get("known")!.category, "Groceries");
    assert.equal(rows.get("corrected")!.category, "Rent");
  });

  it("includes external PIX in household actuals, charts and uncategorized review", () => {
    const { db, add } = fixture();
    initializePlan(db, "2026-09", [{ name: "Rent", direction: "expense", amount: 100, budgetCategory: "Rent", matchRules: [{ category: "Rent" }] }]);
    add("external", "Pix enviado OTHER PERSON", "OTHER PERSON");
    add("self", "Pix enviado José Carvalho Neto", "José Carvalho Neto");
    const plan = getPlan(db, "2026-09", { asOf: "2026-09-22" });
    assert.equal(plan.summary.actualExpenses, 100);
    assert.equal(plan.chart.filter(point => point.actual !== null).at(-1)!.actual, 100);
    assert.deepEqual(plan.unplanned.map(row => row.id), ["external"]);
    assert.equal(plan.unplanned[0].category, "Uncategorized");
  });
});
