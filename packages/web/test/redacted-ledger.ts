// Shared by the redacted-mode canary suites: a ledger with invented names and identifiers planted in every field
// that redaction must mask, and a detector for them. The chat canaries use it the other way round: Chat anonymizes
// nothing, so they check that these names reach the model as stored. Not a test file itself. All names and numbers
// are invented.
import { createCategory } from "@saldo/core/categories";
import { addLocalRule } from "@saldo/core/local-rules";
import { openEngineDatabase } from "@saldo/engine/database";
import { createPlanLine } from "@saldo/engine/plan";
import type { ToolFixture } from "./mcp-client.js";

export const PLANTED = [
  // owner (identity record and an owner alias)
  "quillon", "zebedee", "vantorp", "quillonia",
  // other parties (PIX payer/receiver, an enrichment workbook, free text)
  "zorbina", "quuxwell", "plimth", "oswaldine", "sorrel", "brindlewood", "fennimore", "joana", "carvalhosa",
  // identifiers: CPF, CNPJ, e-mail and phone and random PIX keys, long digit runs
  "123.456.789-01", "456.789", "12345678901", "12.345.678/0001-90", "345.678",
  "name@host", "host.com", "99999-8888", "999998888", "7d9f3c2a", "987654321098", "5432109",
];
export const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
export const leaks = (text: string) => PLANTED.filter((token) => fold(text).includes(token));

/** Writes the planted ledger to a new file at `databasePath`. */
export function seedRedactedLedger(databasePath: string): void {
  const db = openEngineDatabase(databasePath);
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item-1', '{}', '2026-08-20')").run();
  db.prepare("INSERT INTO identities (id, item_id, full_name, raw_json, synced_at) VALUES ('identity-1', 'item-1', 'Quillon Zebedee Vantorp', '{}', '2026-08-20')").run();
  db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES
    ('bank', 'item-1', 'BANK', 'CHECKING_ACCOUNT', 'Everyday Checking', 1000, 'BRL', '{}', '2026-08-20'),
    ('card', 'item-1', 'CREDIT', 'CREDIT_CARD', 'Invented Visa', -60, 'BRL', '{"creditData":{"creditLimit":5000}}', '2026-08-20')`).run();
  db.prepare("INSERT INTO bills (id, account_id, due_date, close_date, state, total_amount, currency_code, raw_json, synced_at) VALUES ('bill-1', 'card', '2026-09-10', '2026-09-03', 'OPEN', 60, 'BRL', '{}', '2026-08-20')").run();
  const insert = db.prepare(`INSERT INTO transactions (id, account_id, bill_id, transaction_date, description, amount, currency_code, category_name,
    transaction_type, operation_type, status, payment_data_json, raw_json, synced_at) VALUES (?, ?, ?, ?, ?, ?, 'BRL', ?, ?, ?, 'POSTED', ?, '{}', '2026-08-20')`);
  const party = (payer: string, receiver: string) => JSON.stringify({ payer: { name: payer }, receiver: { name: receiver } });
  insert.run("t-pix-out", "bank", null, "2026-08-03T12:00:00.000Z", "PIX ENVIADO ZORBINA QUUXWELL PLIMTH", -150, "Transfer - PIX", "DEBIT", "PIX", party("Quillon Zebedee Vantorp", "Zorbina Quuxwell Plimth"));
  insert.run("t-pix-in", "bank", null, "2026-08-04T12:00:00.000Z", "Pix recebido Oswaldine Sorrel 123.456.789-01", 200, "Transfer - PIX", "CREDIT", "PIX", party("Oswaldine Sorrel", "Quillon Zebedee Vantorp"));
  insert.run("t-card", "card", "bill-1", "2026-08-05T12:00:00.000Z", "Invented Bistro 12.345.678/0001-90", 60, "Restaurants", "DEBIT", null, "{}");
  insert.run("t-ted", "bank", null, "2026-08-06T12:00:00.000Z", "TED maria joana carvalhosa", -80, "Transfer", "DEBIT", "TED", "{}");
  insert.run("t-email", "bank", null, "2026-08-07T12:00:00.000Z", "Pix chave name@host.com", -10, "Transfer - PIX", "DEBIT", "PIX", "{}");
  insert.run("t-phone", "bank", null, "2026-08-08T12:00:00.000Z", "Pix chave +55 (11) 99999-8888", -11, "Transfer - PIX", "DEBIT", "PIX", "{}");
  insert.run("t-evp", "bank", null, "2026-08-09T12:00:00.000Z", "Pix chave 7d9f3c2a-1b4e-4c6d-8e2f-0a1b2c3d4e5f", -12, "Transfer - PIX", "DEBIT", "PIX", "{}");
  insert.run("t-boleto", "bank", null, "2026-08-10T12:00:00.000Z", "Boleto ref 987654321098 and REF12345678901", -13, "Bills", "DEBIT", "BOLETO", "{}");
  insert.run("t-self", "bank", null, "2026-08-11T12:00:00.000Z", "Pix enviado Quillonia Vantorp", -14, "Transfer - PIX", "DEBIT", "PIX", "{}");
  insert.run("t-magie", "bank", null, "2026-07-22T22:14:27.000Z", "Pix enviado", -150, "Transfer - PIX", "DEBIT", "PIX", "{}");
  for (const name of ["Uncategorized", "Transfer - PIX", "Transfer", "Restaurants", "Bills"]) createCategory(db, name, "imported");
  // A rule keyed on a name, which the rule tool returns lower-cased. It sets what the transaction already shows.
  addLocalRule(db, { description: "PIX ENVIADO ZORBINA QUUXWELL PLIMTH", classification: "expense" });
  // An investment and a loan, so the portfolio tool has rows to return.
  db.prepare(`INSERT INTO investments (id, item_id, type, subtype, name, issuer, balance, amount, amount_original, currency_code, raw_json, synced_at)
    VALUES ('inv-1', 'item-1', 'FIXED_INCOME', 'CDB', 'Invented Treasury Fund', 'Invented Bank', 250, 250, 200, 'BRL', '{}', '2026-08-20')`).run();
  db.prepare(`INSERT INTO loans (id, item_id, type, product_name, balance_due, amount, currency_code, raw_json, synced_at)
    VALUES ('loan-1', 'item-1', 'PERSONAL', 'Invented Car Loan', 430, 600, 'BRL', '{}', '2026-08-20')`).run();
  // A re-attachment candidate: a removed transaction's archived correction, offered for the re-issued row.
  const removed = { id: "t-gone", account_id: "bank", transaction_date: "2026-08-06T09:00:00.000Z", description: "TED maria joana carvalhosa", amount: -80, transaction_type: "DEBIT", status: "PENDING" };
  db.prepare("INSERT INTO detached_overlays (transaction_id, kind, payload_json, detached_at) VALUES ('t-gone', 'transaction_overrides', ?, '2026-08-07')")
    .run(JSON.stringify({ transaction_id: "t-gone", classification: "expense", category_name: "Bills", exclude_from_spending: 0, note: "Paid to Zorbina Quuxwell Plimth, CPF 123.456.789-01", updated_at: "2026-08-06" }));
  db.prepare("INSERT INTO removed_transactions (transaction_id, account_id, transaction_date, description, amount, transaction_type, status, removed_at) VALUES ('t-gone', 'bank', ?, ?, -80, 'DEBIT', 'PENDING', '2026-08-07')")
    .run(removed.transaction_date, removed.description);
  db.prepare("INSERT INTO reattachment_candidates (removed_transaction_id, new_transaction_id, account_id, removed_json, detected_at) VALUES ('t-gone', 't-ted', 'bank', ?, '2026-08-07')").run(JSON.stringify(removed));
  // The MCP plan tools read only a month that already has a plan, so one is seeded here rather than left to a CLI case.
  createPlanLine(db, "2026-08", { name: "Invented storage unit", direction: "expense", amount: 300, matchRules: [{ description: "Invented Bistro" }] });
  db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES (datetime('now','-1 minute'), datetime('now'), 'completed', '[\"item-1\"]')").run();
  db.close();
}

/** The tool arguments and the values the planted ledger holds, so each tool's check reads real data. */
export const REDACTED_TOOL_FIXTURE: ToolFixture = { transactionId: "t-pix-out", cardId: "card", month: "2026-08", from: "2026-07-01", to: "2026-08-31",
  change: { note: "Zorbina Quuxwell Plimth, CPF 123.456.789-01" },
  expected: { transactions: 10, balances: { bank: 1000, card: -60 }, spending: 500, uncategorized: 6, netWorth: 760,
    portfolio: { cash: 1000, investments: 250, loanDebt: 430 }, transaction: { date: "2026-08-03", amount: 150 },
    card: { creditLimit: 5000, spending: 60, statements: 1 }, pix: { sent: 347, count: 7 }, rules: { count: 1, matched: 1 }, plan: { plannedExpenses: 300, actualExpenses: 350 } } };
