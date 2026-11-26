import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { getCardDetail } from "../src/analytics.js";
import { openDatabase } from "../src/database.js";

const DAY = 86_400_000;
const startOfToday = new Date(Math.floor(Date.now() / DAY) * DAY).toISOString();
const inDays = (days: number) => new Date(Math.floor(Date.now() / DAY) * DAY + days * DAY).toISOString();

describe("forecast flag and card installments around today", () => {
  let db: Database.Database;

  before(() => {
    db = openDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-05T00:00:00Z')").run();
    db.prepare("INSERT INTO accounts (id,item_id,type,subtype,name,balance,currency_code,raw_json,synced_at) VALUES ('card','item','CREDIT','CREDIT_CARD','Card',0,'BRL','{}','2026-08-05T00:00:00Z')").run();
    const insert = db.prepare(`INSERT INTO transactions (id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
      VALUES (?, 'card', ?, ?, ?, 'BRL', 'Shopping', 'DEBIT', ?, ?, '2026-08-05T00:00:00Z')`);
    const raw = (n: number) => JSON.stringify({ creditCardMetadata: { purchaseDate: "2026-01-10", totalInstallments: 3, installmentNumber: n } });
    insert.run("pending-today", startOfToday, "Pending today", 10, "PENDING", "{}");
    insert.run("pending-future", inDays(2), "Pending later", 10, "PENDING", "{}");
    insert.run("posted-future", inDays(2), "Posted later", 10, "POSTED", "{}");
    insert.run("inst-today", startOfToday, "Sofa 02/03", 100, "POSTED", raw(2));
    insert.run("inst-future", inDays(30), "Sofa 03/03", 100, "POSTED", raw(3));
  });

  after(() => db.close());

  const flag = (id: string) => db.prepare("SELECT is_forecast FROM classified_transactions WHERE id=?").pluck().get(id);

  it("does not treat a pending transaction dated today as a forecast", () => {
    assert.equal(flag("pending-today"), 0);
  });

  it("still flags pending transactions dated after now, and never posted ones", () => {
    assert.equal(flag("pending-future"), 1);
    assert.equal(flag("posted-future"), 0);
  });

  it("does not count an installment dated today as remaining", () => {
    const detail = getCardDetail(db, "card") as { installments: { plans: Array<{ remaining: number; remainingAmount: number }> } };
    assert.equal(detail.installments.plans.length, 1);
    assert.equal(detail.installments.plans[0].remaining, 1);
    assert.equal(detail.installments.plans[0].remainingAmount, 100);
  });
});
