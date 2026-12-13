// Seed data for the end-to-end suite.
//
// Every date is derived from the current day so the fixture always lands inside
// the dashboard's default period (the trailing six months) no matter when the
// suite runs. Amount signs follow the import convention, but classification is
// driven by transaction_type and the account type, not by the sign.

// The invented account owner. Seeded as the identity, so an outgoing PIX to this
// name is classified as a transfer to myself.
const OWNER = "Jose Carvalho Neto";

export function daysAgo(count) {
  // Start from the local day the dashboard opens on. Use UTC for day arithmetic to avoid DST shifts.
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() - count)).toISOString().slice(0, 10);
}
const daysAhead = (count) => daysAgo(-count);

export const seeded = {
  owner: OWNER,
  accounts: { bank: "Checking", savings: "Savings", card: "Platinum Card" },
  // Referenced by name in the specs, so keep these stable.
  uncategorized: { id: "txn", description: "Corner Market" },
  payee: "Alice Souza",
  sender: "Bruno Lima",
  cardMerchant: "Coffee Roasters",
  planProjectExpense: { id: "project-builder-pix", description: "Builder PIX" },
  fillerCount: 60,
};

export function seed(db) {
  const json = (value) => JSON.stringify(value);

  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', ?)").run(daysAgo(0));
  db.prepare("INSERT INTO identities (id, item_id, full_name, raw_json, synced_at) VALUES ('identity', 'item', ?, '{}', ?)")
    .run(OWNER, daysAgo(0));

  const account = db.prepare(`
    INSERT INTO accounts (id, item_id, type, subtype, name, marketing_name, balance, currency_code, raw_json, synced_at)
    VALUES (?, 'item', ?, ?, ?, ?, ?, 'BRL', ?, ?)
  `);
  account.run("bank", "BANK", "CHECKING_ACCOUNT", "Checking", null, 12450.75, "{}", daysAgo(0));
  account.run("savings", "BANK", "SAVINGS_ACCOUNT", "Savings", null, 5300, "{}", daysAgo(0));
  account.run("card", "CREDIT", "CREDIT_CARD", "Platinum Card", null, -2400, json({
    creditData: {
      brand: "Visa", level: "Platinum", creditLimit: 15000,
      availableCreditLimit: 12600, balanceDueDate: daysAhead(10), minimumPayment: 240,
    },
  }), daysAgo(0));

  const bill = db.prepare(`
    INSERT INTO bills (id, account_id, due_date, close_date, state, total_amount, minimum_payment, currency_code, raw_json, synced_at)
    VALUES (?, 'card', ?, ?, 'CLOSED', ?, ?, 'BRL', '{}', ?)
  `);
  bill.run("bill-1", daysAgo(70), daysAgo(78), 1840.5, 184, daysAgo(0));
  bill.run("bill-2", daysAgo(40), daysAgo(48), 2210.25, 221, daysAgo(0));
  bill.run("bill-3", daysAgo(10), daysAgo(18), 2400, 240, daysAgo(0));

  const txn = db.prepare(`
    INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code,
      category_name, transaction_type, operation_type, status, payment_data_json, raw_json, synced_at)
    VALUES (@id, @account, @date, @description, @amount, 'BRL', @category, @type, @rail, @status, @payment, @raw, @synced)
  `);
  const add = (row) => txn.run({
    rail: null, status: "POSTED", payment: null, raw: "{}", synced: daysAgo(0), ...row,
  });

  // The correction workflow's subject: left uncategorized on purpose.
  add({ id: "txn", account: "bank", date: daysAgo(6), description: seeded.uncategorized.description, amount: -30, category: "Uncategorized", type: "DEBIT" });

  // Income, so savings rate and the income metric have something to report.
  add({ id: "salary-1", account: "bank", date: daysAgo(5), description: "Salary Payment", amount: 9000, category: "Income", type: "CREDIT" });
  add({ id: "salary-2", account: "bank", date: daysAgo(35), description: "Salary Payment", amount: 9000, category: "Income", type: "CREDIT" });
  add({ id: "salary-3", account: "bank", date: daysAgo(65), description: "Salary Payment", amount: 8500, category: "Income", type: "CREDIT" });

  // Everyday spending across several months, so the trend charts have shape.
  add({ id: "rent-1", account: "bank", date: daysAgo(20), description: "Monthly Rent", amount: -3200, category: "Accomodation", type: "DEBIT" });
  add({ id: "rent-2", account: "bank", date: daysAgo(50), description: "Monthly Rent", amount: -3200, category: "Accomodation", type: "DEBIT" });
  add({ id: "bakery", account: "bank", date: daysAgo(9), description: "Sunrise Bakery", amount: -45.9, category: "Food and drinks", type: "DEBIT" });
  add({ id: "transit", account: "bank", date: daysAgo(12), description: "Metro Transit", amount: -12.5, category: "Transport", type: "DEBIT" });
  // Dated today, so the current month has everyday spending of its own even on its first day: the specs that open
  // Flexible spending need a row there, and the only other one dated today is assigned to a project along the way.
  add({ id: "lunch-today", account: "bank", date: daysAgo(0), description: "Garden Lunch Counter", amount: -27.3, category: "Food and drinks", type: "DEBIT" });
  for (const [index, day] of [15, 45, 75].entries()) {
    add({ id: `subscription-${index}`, account: "bank", date: daysAgo(day), description: "Cloud Backup", amount: -29.9, category: "Subscriptions", type: "DEBIT" });
  }

  // Payment rails: PIX, TED and BOLETO.
  add({ id: "pix-out-1", account: "bank", date: daysAgo(7), description: `PIX to ${seeded.payee}`, amount: -250, category: "Transfers", type: "DEBIT", rail: "PIX", payment: json({ receiver: { name: seeded.payee } }) });
  add({ id: "pix-out-2", account: "bank", date: daysAgo(40), description: `PIX to ${seeded.payee}`, amount: -150, category: "Transfers", type: "DEBIT", rail: "PIX", payment: json({ receiver: { name: seeded.payee } }) });
  add({ id: "pix-self", account: "bank", date: daysAgo(8), description: "PIX to savings", amount: -800, category: "Same person transfer", type: "DEBIT", rail: "PIX", payment: json({ receiver: { name: OWNER } }) });
  add({ id: "pix-spend", account: "bank", date: daysAgo(11), description: "PIX Grocery Store", amount: -120, category: "Food and drinks", type: "DEBIT", rail: "PIX", payment: json({ receiver: { name: "Grocery Store" } }) });
  add({ id: seeded.planProjectExpense.id, account: "bank", date: daysAgo(0), description: seeded.planProjectExpense.description, amount: -1150, category: "Housing", type: "DEBIT", rail: "PIX", payment: json({ receiver: { name: "Test Builder" } }) });
  add({ id: "pix-in-1", account: "bank", date: daysAgo(13), description: `PIX from ${seeded.sender}`, amount: 400, category: "Transfers", type: "CREDIT", rail: "PIX", payment: json({ payer: { name: seeded.sender } }) });
  add({ id: "ted-out", account: "bank", date: daysAgo(21), description: "TED to Landlord", amount: -1500, category: "Transfers", type: "DEBIT", rail: "TED", payment: json({ receiver: { name: "Landlord" } }) });
  add({ id: "boleto", account: "bank", date: daysAgo(22), description: "Utility Bill", amount: -180, category: "Utilities", type: "DEBIT", rail: "BOLETO" });

  // Credit-card purchases, including an installment plan with instalments still ahead.
  add({ id: "card-coffee-1", account: "card", date: daysAgo(4), description: seeded.cardMerchant, amount: -38.5, category: "Food and drinks", type: "DEBIT" });
  add({ id: "card-coffee-2", account: "card", date: daysAgo(26), description: seeded.cardMerchant, amount: -41.2, category: "Food and drinks", type: "DEBIT" });
  add({ id: "card-hotel", account: "card", date: daysAgo(33), description: "Hotel Stay", amount: -890, category: "Accomodation", type: "DEBIT" });
  add({ id: "card-payment", account: "card", date: daysAgo(10), description: "Credit card payment", amount: 2000, category: "Credit card payment", type: "CREDIT" });
  const flight = { purchaseDate: daysAgo(60), totalInstallments: 4 };
  for (const [index, day] of [60, 30, -1, -31].entries()) {
    add({
      id: `card-flight-${index}`, account: "card", date: daysAgo(day),
      description: `Flight Booking 0${index + 1}/04`, amount: -420, category: "Airport and airlines", type: "DEBIT",
      raw: json({ creditCardMetadata: flight }),
    });
  }

  // Enough rows to push the activity table past its 50-row page. Small amounts so
  // they never displace the real categories in category rankings.
  for (let index = 0; index < seeded.fillerCount; index += 1) {
    add({
      id: `filler-${index}`, account: "savings", date: daysAgo(3 + (index % 90)),
      description: `Filler Purchase ${String(index).padStart(2, "0")}`, amount: -5, category: "Shopping", type: "DEBIT",
    });
  }
}
