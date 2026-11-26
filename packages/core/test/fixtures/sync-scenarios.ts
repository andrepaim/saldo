// Recorded Pluggy responses for the sync tests. Every name, ID and amount is
// invented. A response body is written as JSON text so number forms ("1500.0",
// "1E-7") reach the importer exactly as an API would send them.

/** A number written with this exact lexeme in the response body. */
export class Raw { constructor(readonly lexeme: string) {} }
export const raw = (lexeme: string) => new Raw(lexeme);

export function jsonBody(value: unknown): string {
  if (value instanceof Raw) return value.lexeme;
  if (Array.isArray(value)) return `[${value.map(jsonBody).join(", ")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, child]) => child !== undefined).map(([key, child]) => `${JSON.stringify(key)}: ${jsonBody(child)}`).join(", ")}}`;
  return JSON.stringify(value);
}

export interface RecordedResponse {
  status?: number;
  /** Before answering: "interrupt" (Ctrl-C) or "concurrentWrite" (another
   * connection writes to the ledger without waiting). */
  hook?: "interrupt" | "concurrentWrite";
  /** A value (encoded with jsonBody) or, with `text`, the exact body. */
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
  /** The connection fails instead of answering. */
  network?: boolean;
}

export interface SyncRunSpec {
  itemIds: string[];
  incremental: boolean;
  lookbackDays?: number;
  since?: string;
  /** started_at (also every synced_at), then completed_at. */
  clock: [string, string];
  /** Keyed by path and sorted query (dateFrom left out); a list answers
   * successive requests. A key ending in `#dateFrom=<date>` answers only that
   * dateFrom and takes precedence. */
  responses: Record<string, RecordedResponse | RecordedResponse[]>;
  /** SQL run on the ledger after the previous run and before this one. */
  before?: string[];
  expectFailure?: boolean;
  /** Transactions the Python importer deleted on this full run and the port
   * keeps, because they are older than the earliest transaction the response
   * returned for their account (B3). */
  keptByPort?: string[];
}

export interface SyncScenario {
  name: string;
  /** "legacy": the single schema.sql older ledgers came from, engine tables included; "core": core migrations only. */
  schema: "legacy" | "core";
  seed: string[];
  runs: SyncRunSpec[];
}

/** The request key the stubs answer by. */
export function requestKey(pathname: string, params: Array<[string, string]>): string {
  const query = params.filter(([key]) => key !== "dateFrom").map(([key, value]) => `${key}=${value}`).sort().join("&");
  return query ? `${pathname}?${query}` : pathname;
}

const ok = (body: unknown): RecordedResponse => ({ body });
const page = (results: unknown[], totalPages?: number) => ok(totalPages === undefined ? { results } : { results, totalPages });

// ---------------------------------------------------------------------------
// Scenario 1: two Items into a fresh core-only ledger, then three more runs.
// ---------------------------------------------------------------------------

const alphaItem = {
  id: "item-alpha", status: "UPDATED", executionStatus: "SUCCESS",
  connector: { id: 201, name: "Banco Exemplo", imageUrl: "https://example.invalid/logo.png" },
  clientUserId: "user-one", createdAt: "2025-01-02T10:00:00.000Z", updatedAt: "2026-08-17T09:00:00.000Z",
  lastUpdatedAt: "2026-08-17T09:00:00.000Z", nextAutoSyncAt: null, consentExpiresAt: "2027-01-02T10:00:00.000Z",
  statusDetail: null, error: null, products: ["ACCOUNTS", "TRANSACTIONS", "IDENTITY"],
};

const identity = (jobTitle: string) => ({
  id: "identity-alpha", itemId: "item-alpha", fullName: "Fulana Exemplo de Teste", socialName: null, taxNumber: "TAX-PLACEHOLDER-1",
  document: "DOC-PLACEHOLDER-1", documentType: "CPF", birthDate: "1990-01-01T00:00:00.000Z", companyName: null,
  jobTitle, addresses: [{ city: "Cidade Exemplo", state: "XX" }], emails: [], phoneNumbers: [],
});

const checking = {
  id: "acct-checking", itemId: "item-alpha", type: "BANK", subtype: "CHECKING_ACCOUNT", name: "Conta Corrente",
  marketingName: null, number: "", bankData: { transferNumber: "0001/12345-6", closingBalance: raw("1500.0") },
  taxNumber: "TAX-PLACEHOLDER-1", owner: "Fulana Exemplo de Teste", balance: raw("1500.0"), currencyCode: "BRL",
};

const card = {
  id: "acct-card", itemId: "item-alpha", type: "CREDIT", subtype: "CREDIT_CARD", name: "Cartão Exemplo", marketingName: "Cartão Exemplo Gold",
  number: "4321", balance: raw("-320.50"), currencyCode: "BRL",
  creditData: { creditLimit: 5000, availableCreditLimit: raw("4679.5"), brand: "VISA", level: "GOLD", balanceDueDate: "2026-09-05T00:00:00.000Z", minimumPayment: raw("32.05"), additionalCards: [] },
};

const tx = (id: string, date: string, description: string, amount: unknown, extra: Record<string, unknown> = {}) => ({
  id, accountId: "acct-checking", date, description, descriptionRaw: null, amount, amountInAccountCurrency: null,
  currencyCode: "BRL", category: { id: "cat-shopping", description: "Shopping" }, type: "DEBIT", operationType: null,
  status: "POSTED", balance: null, providerCode: null, paymentData: null, creditCardMetadata: null, ...extra,
});

const pix = { payer: { name: "Fulana Exemplo de Teste", documentNumber: { type: "CPF", value: "DOC-PLACEHOLDER-1" } }, receiver: { name: "Padaria Imaginária" }, paymentMethod: "PIX", referenceNumber: null, reason: "Pão – café ✓" };

const t1 = tx("tx-pix", "2026-08-01T13:20:00.000Z", "Pix enviado – Padaria Imaginária", raw("-45.9"), { category: { id: "cat-food", description: "Alimentação" }, paymentData: pix, operationType: "PIX" });
const t2 = tx("tx-salary", "2026-08-05T03:00:00.000Z", "Salário Empresa Fictícia", 2500, { category: "Salary", categoryId: "cat-salary", currencyCode: null, currency: "BRL", type: "CREDIT" });
const t3 = tx("tx-odd", "2026-08-12T15:00:00.000Z", "Linha\u0001com \"aspas\" e \\barra", raw("-12.30"), { category: undefined, ratio: raw("1E-7"), large: raw("98765.4321e12"), negativeZero: raw("-0.0"), flag: true });
const t4 = (status: string, amount: unknown) => tx("tx-pending", "2026-08-10T03:00:00.000Z", "Mercado Fictício Ltda", amount, { status, category: { name: "Groceries" } });
const t5 = tx("tx-new", "2026-08-17T11:00:00.000Z", "Farmácia Exemplo", raw("-80.00"), { category: { id: "cat-health", description: null, name: "Health" } });

const cardTx = {
  id: "tx-card-1", accountId: "acct-card", date: "2026-08-09T00:00:00.000Z", description: "Loja Inventada 1/3", amount: raw("120.0"),
  currencyCode: "BRL", category: { id: "cat-shopping", description: "Shopping" }, type: "DEBIT", status: "POSTED", billId: "bill-1",
  creditCardMetadata: { purchaseDate: "2026-07-09T00:00:00.000Z", totalInstallments: 3, installmentNumber: 1, cardNumber: "9876", totalAmount: raw("360.0") },
};

const bill1 = { id: "bill-1", dueDate: "2026-09-05T00:00:00.000Z", closeDate: null, balanceCloseDate: "2026-08-28T00:00:00.000Z", state: null, status: "OPEN", totalAmount: raw("320.5"), minimumPayment: raw("32.05"), currency: "BRL", financeCharges: [] };
const bill2Summary = { id: "bill-2", dueDate: "2026-08-05T00:00:00.000Z", closeDate: "2026-07-28T00:00:00.000Z", state: "CLOSED", totalAmount: raw("100.0"), currencyCode: "BRL" };

const investment = { id: "inv-1", itemId: "item-alpha", type: "FIXED_INCOME", subtype: "CDB", name: "CDB Exemplo", issuer: "Banco Exemplo", balance: raw("10500.25"), amount: raw("10500.25"), amountOriginal: 10000, amountProfit: raw("500.25"), currencyCode: "BRL", dueDate: "2028-01-01T00:00:00.000Z", rate: raw("1.1e2") };
const invTx1 = { id: "invtx-1", date: "2025-01-10T00:00:00.000Z", tradeDate: "2025-01-09T00:00:00.000Z", type: "BUY", quantity: 1, value: raw("10000.0"), amount: 10000 };
const invTx2 = { id: "invtx-2", date: "2026-02-10T00:00:00.000Z", tradeDate: null, type: "TAX", quantity: raw("0"), value: null, amount: raw("-1.5") };
const loan = { id: "loan-1", itemId: "item-alpha", type: "PERSONAL", productName: "", name: "Empréstimo Exemplo", contractNumber: "CT-0001", balanceDue: 0, outstandingBalance: raw("1999.99"), amount: 3000, currency: "BRL", dueDate: "2027-06-01T00:00:00.000Z" };

const betaItem = (executionStatus: string) => ({ id: "item-beta", status: "OUTDATED", executionStatus, connector: { id: 202, name: "Cooperativa Exemplo" }, statusDetail: { transactions: { isUpdated: true } }, createdAt: "2025-03-01T00:00:00.000Z" });

const alphaCommon = {
  "/items/item-alpha": ok(alphaItem),
  "/accounts/acct-checking": ok(checking),
  "/accounts/acct-card": ok(card),
  "/v2/transactions?accountId=acct-card": ok({ results: [cardTx], next: null }),
  "/bills/bill-1": ok(bill1),
  "/bills/bill-2": { text: "" },
  "/investments?itemId=item-alpha&page=1&pageSize=500": page([{ id: "inv-1" }], 1),
  "/investments/inv-1": ok(investment),
  "/loans/loan-1": ok(loan),
};

const betaCommon = {
  "/identity?itemId=item-beta": { status: 404, body: { message: "Identity not found for Fulana Exemplo de Teste" } },
  "/accounts/acct-beta": { text: "null" },
  "/v2/transactions?accountId=acct-beta": ok({ results: [], next: null }),
  "/investments?itemId=item-beta&page=1&pageSize=500": page([], 1),
  "/loans?itemId=item-beta": ok({ results: [] }),
};

const twoItems: SyncScenario = {
  name: "two Items into a fresh core-only ledger, then incremental, failed and restoring runs",
  schema: "core",
  seed: [],
  runs: [
    {
      itemIds: ["item-alpha", "item-beta"], incremental: true,
      clock: ["2026-08-17T12:00:00.250000+00:00", "2026-08-17T12:00:05.500000+00:00"],
      responses: {
        ...alphaCommon,
        "/consents?itemId=item-alpha": page([{ id: "consent-1", products: ["ACCOUNTS"], openFinancePermissionsGranted: ["ACCOUNTS_READ"], createdAt: "2025-01-02T10:00:00.000Z", expiresAt: "2027-01-02T10:00:00.000Z", revokedAt: null }], 2),
        "/consents?itemId=item-alpha&page=2": page([{ id: "consent-2", products: null, createdAt: "2025-01-03T10:00:00.000Z" }], 2),
        "/identity?itemId=item-alpha": ok(identity("Analista Fictícia")),
        "/accounts?itemId=item-alpha": page([{ id: "acct-checking" }], 2),
        "/accounts?itemId=item-alpha&page=2": page([{ id: "acct-card" }], 2),
        "/v2/transactions?accountId=acct-checking": ok({ results: [t1, t2], next: "https://api.pluggy.ai/v2/transactions?accountId=acct-checking&after=cursor-1" }),
        "/v2/transactions?accountId=acct-checking&after=cursor-1": ok({ results: [t3], next: "cursor-2" }),
        "/v2/transactions?accountId=acct-checking&after=cursor-2": ok({ results: [t4("PENDING", raw("0.0"))], next: null }),
        "/bills?accountId=acct-card": page([{ id: "bill-1" }, bill2Summary], 1),
        "/investments/inv-1/transactions?page=1&pageSize=500": page([invTx1], 2),
        "/investments/inv-1/transactions?page=2&pageSize=500": page([invTx2], 2),
        "/loans?itemId=item-alpha": page([{ id: "loan-1" }], 1),
        ...betaCommon,
        "/items/item-beta": [{ status: 429, headers: { "Retry-After": "0" }, body: { message: "slow down" } }, ok(betaItem("PARTIAL_SUCCESS"))],
        "/consents?itemId=item-beta": [{ status: 503, text: "<html>upstream for Fulana</html>" }, page([], 0)],
        "/accounts?itemId=item-beta": page([{ id: "acct-beta", type: "BANK", name: "Poupança Exemplo", balance: 10 }], 1),
      },
    },
    {
      // A day later: a consent, a bill, an investment transaction and the
      // loan are gone; tx-odd (inside the window, and corrected by hand) is
      // gone; tx-pix (before the window) is not returned but kept; the beta
      // account is omitted and kept; the identity changed.
      before: [
        "INSERT INTO transaction_overrides (transaction_id, classification, category_name, exclude_from_spending, note, updated_at) VALUES ('tx-odd', 'expense', 'Household', 1, 'Checked by hand', '2026-08-17T20:00:00.000Z')",
        "INSERT INTO categories (name, source, created_at) VALUES ('Household', 'user', '2026-08-17T20:00:00.000Z')",
        "INSERT INTO transaction_overrides (transaction_id, classification, note, updated_at) VALUES ('tx-pix', 'internal_transfer', 'Own account', '2026-08-17T20:00:00.000Z')",
      ],
      itemIds: ["item-alpha", "item-beta"], incremental: true,
      clock: ["2026-08-18T12:00:00.125000+00:00", "2026-08-18T12:00:04.000000+00:00"],
      responses: {
        ...alphaCommon,
        "/consents?itemId=item-alpha": page([{ id: "consent-1", products: ["ACCOUNTS"], createdAt: "2025-01-02T10:00:00.000Z", expiresAt: "2027-01-02T10:00:00.000Z" }]),
        "/identity?itemId=item-alpha": ok(identity("Gerente Fictícia")),
        "/accounts?itemId=item-alpha": page([{ id: "acct-checking" }, { id: "acct-card" }], 1),
        "/v2/transactions?accountId=acct-checking": ok({ results: [t2, t4("POSTED", raw("-210.4")), t5], next: null }),
        "/bills?accountId=acct-card": page([{ id: "bill-1" }], 1),
        "/investments/inv-1/transactions?page=1&pageSize=500": page([invTx1], 1),
        "/loans?itemId=item-alpha": page([], 1),
        ...betaCommon,
        "/items/item-beta": ok(betaItem("SUCCESS")),
        "/consents?itemId=item-beta": page([], 1),
        "/accounts?itemId=item-beta": page([], 1),
      },
    },
    {
      // tx-odd comes back, then the beta Item fails three times: nothing of
      // this run may be written, including the restore.
      itemIds: ["item-alpha", "item-beta"], incremental: true, expectFailure: true,
      clock: ["2026-08-19T12:00:00.000500+00:00", "2026-08-19T12:00:09.000000+00:00"],
      responses: {
        ...alphaCommon,
        "/consents?itemId=item-alpha": page([]),
        "/identity?itemId=item-alpha": ok(identity("Gerente Fictícia")),
        "/accounts?itemId=item-alpha": page([{ id: "acct-checking" }], 1),
        "/v2/transactions?accountId=acct-checking": ok({ results: [t2, t3, t5], next: null }),
        "/investments/inv-1/transactions?page=1&pageSize=500": page([invTx1], 1),
        "/loans?itemId=item-alpha": page([], 1),
        "/items/item-beta": [{ status: 500, body: { message: "internal error for Fulana Exemplo de Teste" } }, { status: 502, text: "bad gateway" }, { status: 500, body: { message: "still failing" } }],
      },
    },
    {
      itemIds: ["item-alpha"], incremental: true, lookbackDays: 10,
      clock: ["2026-08-20T12:00:00.000001+00:00", "2026-08-20T12:00:01.000000+00:00"],
      responses: {
        ...alphaCommon,
        "/consents?itemId=item-alpha": page([]),
        "/identity?itemId=item-alpha": { status: 404, text: "" },
        "/accounts?itemId=item-alpha": page([{ id: "acct-checking" }], 1),
        "/v2/transactions?accountId=acct-checking": ok({ results: [t2, t3, t5], next: null }),
        "/investments/inv-1/transactions?page=1&pageSize=500": page([invTx1], 1),
        "/loans?itemId=item-alpha": page([], 1),
      },
    },
  ],
};

// ---------------------------------------------------------------------------
// Scenario 2: a ledger from the old single schema, with every kind of overlay.
// ---------------------------------------------------------------------------

const legacyTx = (id: string, date: string, description: string, amount: number) => ({
  id, date, description, amount, category: { id: "category", description: "Shopping" }, type: "DEBIT", status: "POSTED",
});

const legacyResponses = (transactions: unknown[], extra: Record<string, RecordedResponse | RecordedResponse[]> = {}) => ({
  "/items/item": ok({ id: "item", status: "UPDATED", executionStatus: "SUCCESS", connector: { id: 1, name: "Bank" } }),
  "/consents?itemId=item": page([]),
  "/identity?itemId=item": { status: 404, text: "" },
  "/accounts?itemId=item": page([{ id: "account" }]),
  "/accounts/account": ok({ id: "account", type: "BANK", name: "Checking", balance: 100 }),
  "/v2/transactions?accountId=account": ok({ results: transactions, next: null }),
  "/investments?itemId=item&page=1&pageSize=500": page([]),
  "/loans?itemId=item": page([]),
  ...extra,
});

const kept = [legacyTx("old", "2026-01-10", "Old history", -10), legacyTx("updated", "2026-08-10", "After update", -25)];
const returned = legacyTx("deleted", "2026-08-11", "Removed upstream", -30);

const legacyLedger: SyncScenario = {
  name: "a legacy ledger with plan, enrichment and override overlays",
  schema: "legacy",
  seed: [
    "INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', 'old-sync')",
    "INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('account', 'item', 'BANK', 'Checking', '{}', 'old-sync')",
    "INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('savings', 'item', 'BANK', 'Savings', '{}', 'old-sync')",
    "INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES ('old', 'account', '2026-01-10', 'Old history', -10, 'Shopping', 'DEBIT', 'POSTED', '{}', 'old-sync')",
    "INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES ('updated', 'account', '2026-08-10', 'Before update', -20, 'Shopping', 'DEBIT', 'POSTED', '{}', 'old-sync')",
    "INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES ('deleted', 'account', '2026-08-11', 'Removed upstream', -30, 'Shopping', 'DEBIT', 'POSTED', '{}', 'old-sync')",
    "INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES ('edge', 'account', '2026-08-07T23:30:00-03:00', 'Late evening', -7.5, 'Shopping', 'DEBIT', 'POSTED', '{}', 'old-sync')",
    "INSERT INTO transactions (id, account_id, transaction_date, description, amount, transaction_type, status, raw_json, synced_at) VALUES ('kept', 'savings', '2026-08-05', 'Corner bakery', -5, 'DEBIT', 'POSTED', '{}', 'old-sync')",
    "INSERT INTO investments (id, item_id, type, name, balance, raw_json, synced_at) VALUES ('bond', 'item', 'FIXED_INCOME', 'Bond', 50, '{}', 'old-sync')",
    "INSERT INTO investment_balance_snapshots (investment_id, captured_at, balance) VALUES ('bond', 'old-sync', 50)",
    "INSERT INTO transaction_overrides (transaction_id, classification, category_name, exclude_from_spending, note, updated_at) VALUES ('kept', 'expense', 'Groceries', 0, 'Checked by hand', '2026-08-12')",
    "INSERT INTO transaction_overrides (transaction_id, classification, category_name, exclude_from_spending, note, updated_at) VALUES ('deleted', 'expense', 'Groceries', 0, 'Checked by hand', '2026-08-12')",
    "INSERT INTO plan_months (month, created_at) VALUES ('2026-08', '2026-08-01')",
    "INSERT INTO plan_month_lines (id, month, name, direction, scope, mode, baseline_amount, current_amount, created_at, updated_at) VALUES ('line-food', '2026-08', 'Food', 'expense', 'household', 'variable', 100, 100.5, '2026-08-01', '2026-08-01')",
    "INSERT INTO plan_transaction_assignments (transaction_id, month, line_id, created_at) VALUES ('deleted', '2026-08', 'line-food', '2026-08-12')",
    "INSERT INTO enrichment_imports (id, source, file_name, file_hash, row_count, matched_count, review_count, unmatched_count, imported_at) VALUES ('import', 'magie', 'statement.xlsx', 'hash', 1, 1, 0, 0, '2026-08-12')",
    "INSERT INTO enrichment_rows (id, import_id, sheet_name, row_number, occurred_at, amount, direction, enriched_description, status, transaction_id, confidence, match_reason, sanitized_row_json, created_at, updated_at) VALUES ('row', 'import', 'Sheet', 11, '2026-08-11', -30, 'debit', 'Pix to Example Store', 'matched', 'deleted', 0.9, 'Same amount and day', '{}', '2026-08-12', '2026-08-12')",
    "INSERT INTO transaction_enrichments (transaction_id, enrichment_row_id, source, enriched_description, confidence, updated_at) VALUES ('deleted', 'row', 'magie', 'Pix to Example Store', 0.9, '2026-08-12')",
    "INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES ('2026-08-15T11:20:00+00:00', '2026-08-15T11:20:00+00:00', 'completed', '[\"item\"]')",
  ],
  runs: [
    {
      // Cutoff 2026-08-08: 'deleted' goes (its three overlays archived);
      // 'edge' is 2026-08-08T02:30Z, inside the window, and goes too.
      itemIds: ["item"], incremental: true,
      clock: ["2026-08-17T12:00:00.000000+00:00", "2026-08-17T12:00:01.000000+00:00"],
      responses: legacyResponses(kept),
    },
    {
      itemIds: ["item"], incremental: true,
      clock: ["2026-08-18T12:00:00.000000+00:00", "2026-08-18T12:00:01.000000+00:00"],
      responses: legacyResponses([...kept, returned]),
    },
    {
      // An explicit window and a full-history run.
      itemIds: ["item"], incremental: true, since: "2026-08-11",
      clock: ["2026-08-19T12:00:00.000000+00:00", "2026-08-19T12:00:01.000000+00:00"],
      responses: legacyResponses([kept[1]]),
    },
    {
      itemIds: ["item"], incremental: false,
      clock: ["2026-08-20T12:00:00.000000+00:00", "2026-08-20T12:00:01.000000+00:00"],
      responses: legacyResponses([returned]),
      // Pluggy returned 2026-08-11 onwards; the Python importer deleted the
      // older rows anyway.
      keptByPort: ["old", "updated"],
    },
  ],
};

export const SYNC_SCENARIOS: SyncScenario[] = [twoItems, legacyLedger];
