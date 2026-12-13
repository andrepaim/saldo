import { absoluteAmountSql, accountCurrencySql, transactionCurrencySql } from "./currency.js";
import { createHash } from "node:crypto";
import { isMainThread, parentPort, workerData, Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { jsonTextSql } from "./provider-json.js";
import { openReadOnlyDatabase, type SqliteDatabase } from "./database.js";
import { SaldoError, validationError } from "./errors.js";
import { createOutputRedactor, readRedactionNames, type OutputRedactor } from "./ledger-redaction.js";

export const SAFE_QUERY_SCHEMA_VERSION = 1;
export const SAFE_QUERY_DEFAULT_MAX_ROWS = 500;
export const SAFE_QUERY_MAX_ROWS = 5_000;
export const SAFE_QUERY_DEFAULT_TIMEOUT_MS = 5_000;
export const SAFE_QUERY_MAX_TIMEOUT_MS = 30_000;
export const SAFE_QUERY_MAX_SQL_BYTES = 100 * 1024;
/** The serialised size of the rows one result may carry; rows past it are cut as rows past maxRows are. */
export const SAFE_QUERY_MAX_RESULT_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_TIMEOUT_MS = 30_000;

type ColumnSchema = { name: string; type: string; description: string };
type TableSchema = { name: string; description: string; columns: ColumnSchema[] };

const columns = (...values: Array<[string, string, string]>): ColumnSchema[] =>
  values.map(([name, type, description]) => ({ name, type, description }));

const TABLES: TableSchema[] = [
  {
    name: "transactions",
    description: "Sanitized transaction evidence with canonical economic measures and classifications.",
    columns: columns(
      ["id", "TEXT", "Opaque Saldo transaction ID; use it unchanged for transaction show or corrections."],
      ["transaction_date", "TEXT", "Imported posting/transaction timestamp."],
      ["purchase_date", "TEXT", "Card purchase timestamp when available; otherwise null."],
      ["description", "TEXT", "Effective description after an approved enrichment."],
      ["imported_description", "TEXT", "Original sanitized transaction description."],
      ["amount", "REAL", "Imported signed amount; sign conventions can vary by account type."],
      ["absolute_amount", "REAL", "Absolute imported amount."],
      ["spending_amount", "REAL", "Canonical expense measure; zero unless included_in_spending is 1."],
      ["income_amount", "REAL", "Canonical income measure; zero unless classification is income."],
      ["currency", "TEXT", "Three-letter currency code; never add different currencies without conversion."],
      ["category", "TEXT", "Effective category after an approved override."],
      ["imported_category", "TEXT", "Category imported from the financial institution."],
      ["classification", "TEXT", "Effective economic classification."],
      ["inferred_classification", "TEXT", "Classification inferred from imported transaction semantics."],
      ["included_in_spending", "INTEGER", "1 only for non-excluded expense transactions."],
      ["excluded_from_spending", "INTEGER", "1 when intentionally excluded from spending totals."],
      ["status", "TEXT", "Imported transaction status, commonly POSTED or PENDING."],
      ["is_forecast", "INTEGER", "1 for pending future transactions."],
      ["transaction_type", "TEXT", "Imported direction such as DEBIT or CREDIT."],
      ["rail", "TEXT", "Payment rail such as PIX, TED, BOLETO, or DOC when available."],
      ["counterparty", "TEXT", "Sanitized payer/payee name when available."],
      ["account_id", "TEXT", "Opaque account ID joining accounts."],
      ["account_name", "TEXT", "Display name of the account or card."],
      ["account_type", "TEXT", "Account family such as BANK or CREDIT."],
      ["account_subtype", "TEXT", "Imported account subtype."],
      ["bill_id", "TEXT", "Opaque statement ID joining bills when available."],
      ["has_override", "INTEGER", "1 when the user has reviewed or changed this transaction."],
      ["note", "TEXT", "User-authored factual override note when present."],
      ["has_enrichment", "INTEGER", "1 when a sanitized statement enrichment is active."],
      ["enrichment_source", "TEXT", "Sanitized enrichment source name."],
      ["enriched_institution", "TEXT", "Institution from the active sanitized enrichment."],
      ["enrichment_confidence", "REAL", "Confidence assigned to the active enrichment."],
      ["suggested_category", "TEXT", "Unapplied category suggestion from an enrichment."],
      ["posting_day", "TEXT", "Normalized posting date (YYYY-MM-DD) used by reports for filtering and grouping."],
    ),
  },
  {
    name: "accounts",
    description: "Sanitized bank and card accounts without account numbers, tax numbers, or connector identifiers.",
    columns: columns(
      ["id", "TEXT", "Opaque account ID joining transactions and bills."],
      ["name", "TEXT", "Account display name."],
      ["type", "TEXT", "Account family such as BANK or CREDIT."],
      ["subtype", "TEXT", "Imported account subtype."],
      ["balance", "REAL", "Latest imported balance."],
      ["currency", "TEXT", "Three-letter balance currency."],
    ),
  },
  {
    name: "bills",
    description: "Sanitized credit-card statement metadata.",
    columns: columns(
      ["id", "TEXT", "Opaque bill ID."],
      ["account_id", "TEXT", "Opaque card account ID joining accounts and transactions."],
      ["due_date", "TEXT", "Statement due date."],
      ["close_date", "TEXT", "Statement closing date."],
      ["state", "TEXT", "Imported statement state."],
      ["total_amount", "REAL", "Statement total."],
      ["minimum_payment", "REAL", "Minimum payment when available."],
      ["currency", "TEXT", "Three-letter statement currency."],
    ),
  },
  {
    name: "investments",
    description: "Sanitized current investment positions.",
    columns: columns(
      ["id", "TEXT", "Opaque investment ID."], ["type", "TEXT", "Investment type."],
      ["subtype", "TEXT", "Investment subtype."], ["name", "TEXT", "Product name."],
      ["issuer", "TEXT", "Issuer name."], ["current_value", "REAL", "Latest current value."],
      ["principal", "REAL", "Original invested amount when available."], ["gain", "REAL", "Current value less principal."],
      ["currency", "TEXT", "Three-letter position currency."], ["due_date", "TEXT", "Maturity date when available."],
    ),
  },
  {
    name: "loans",
    description: "Sanitized loan balances without contract or connector identifiers.",
    columns: columns(
      ["id", "TEXT", "Opaque loan ID."], ["type", "TEXT", "Loan type."],
      ["name", "TEXT", "Loan product name."], ["balance_due", "REAL", "Current outstanding balance."],
      ["original_amount", "REAL", "Original loan amount."], ["currency", "TEXT", "Three-letter loan currency."],
      ["due_date", "TEXT", "Due or maturity date when available."],
    ),
  },
  {
    name: "categories",
    description: "Canonical categories with included and excluded spending totals.",
    columns: columns(
      ["name", "TEXT", "Canonical category name."], ["source", "TEXT", "Whether the category is imported or user-created."],
      ["created_at", "TEXT", "Category creation timestamp."],
      ["currency", "TEXT", "Currency for this aggregate row; null when the category has no transactions."],
      ["transaction_count", "INTEGER", "Number of transactions using the effective category in this currency."],
      ["spending_amount", "REAL", "Included expense total across available history."],
      ["excluded_spending_amount", "REAL", "Excluded expense total across available history."],
    ),
  },
  {
    name: "sync_status",
    description: "One-row freshness receipt for the snapshot.",
    columns: columns(
      ["status", "TEXT", "Latest local sync status."], ["started_at", "TEXT", "Latest sync start time."],
      ["completed_at", "TEXT", "Latest sync completion time."], ["data_through", "TEXT", "Latest non-forecast transaction date."],
      ["item_count", "INTEGER", "Number of synchronized connections."], ["account_count", "INTEGER", "Number of accounts."],
      ["transaction_count", "INTEGER", "Number of transactions."],
    ),
  },
];

export function getSafeQuerySchema() {
  return {
    version: SAFE_QUERY_SCHEMA_VERSION,
    tables: TABLES,
    rules: [
      "Submit exactly one SELECT statement or WITH query.",
      "Use transactions.spending_amount for expense totals and exclude is_forecast = 1 unless the question asks for forecasts.",
      "Group every monetary result by currency; do not add currencies without an explicit conversion.",
      "Use posting_day for filtering and grouping, transaction_date for the original timestamp and purchase_date for the date of a card purchase.",
      "Treat Uncategorized and ambiguous PIX/card descriptions as candidates requiring evidence review, not confirmed spending categories.",
    ],
  };
}

/** `redact` builds the snapshot from redacted text (the output mode), so no
 * query, however it slices a column, can read a masked value. */
export type SafeQueryOptions = { databasePath: string; sql: string; maxRows?: number; timeoutMs?: number; redact?: boolean; signal?: AbortSignal };
export type SafeQueryResult = {
  schemaVersion: number;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  truncated: boolean;
  maxRows: number;
  elapsedMs: number;
  queryHash: string;
  snapshot: SnapshotReceipt;
};

type SnapshotReceipt = {
  createdAt: string;
  latestSyncAt: string | null;
  dataThrough: string | null;
  tableCounts: Record<string, number>;
};

type QueryWorkerData = {
  kind: "saldo-safe-query";
  databasePath: string;
  sql: string;
  maxRows: number;
  redact: boolean;
};

type WorkerMessage =
  | { type: "ready"; snapshot: SnapshotReceipt }
  | { type: "result"; columns: string[]; rows: Array<Record<string, unknown>>; truncated: boolean; elapsedMs: number }
  | { type: "error"; phase: "snapshot" | "query"; sqliteCode?: string };

function firstKeyword(sql: string) {
  let rest = sql.replace(/^\uFEFF/, "");
  while (true) {
    rest = rest.trimStart();
    if (rest.startsWith("--")) {
      const newline = rest.indexOf("\n");
      rest = newline === -1 ? "" : rest.slice(newline + 1);
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/", 2);
      if (end === -1) return "";
      rest = rest.slice(end + 2);
      continue;
    }
    return rest.match(/^([A-Za-z]+)/)?.[1]?.toUpperCase() ?? "";
  }
}

function validateSafeQueryInput(sql: string, maxRows: number, timeoutMs: number) {
  const bytes = Buffer.byteLength(sql, "utf8");
  if (!sql.trim()) throw validationError("Query input is empty.");
  if (bytes > SAFE_QUERY_MAX_SQL_BYTES) throw validationError(`Query input must be at most ${SAFE_QUERY_MAX_SQL_BYTES} bytes.`);
  const keyword = firstKeyword(sql);
  if (keyword !== "SELECT" && keyword !== "WITH") throw validationError("Safe queries must start with SELECT or WITH.");
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > SAFE_QUERY_MAX_ROWS) {
    throw validationError(`--max-rows must be a whole number from 1 to ${SAFE_QUERY_MAX_ROWS}.`);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > SAFE_QUERY_MAX_TIMEOUT_MS) {
    throw validationError(`--timeout-ms must be a whole number from 100 to ${SAFE_QUERY_MAX_TIMEOUT_MS}.`);
  }
}

export function runSafeQuery(options: SafeQueryOptions): Promise<SafeQueryResult> {
  const maxRows = options.maxRows ?? SAFE_QUERY_DEFAULT_MAX_ROWS;
  const timeoutMs = options.timeoutMs ?? SAFE_QUERY_DEFAULT_TIMEOUT_MS;
  validateSafeQueryInput(options.sql, maxRows, timeoutMs);
  const queryHash = createHash("sha256").update(options.sql).digest("hex");
  const stopped = () => new SaldoError("INTERRUPTED", "The safe query was stopped.");
  if (options.signal?.aborted) return Promise.reject(stopped());

  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { kind: "saldo-safe-query", databasePath: options.databasePath, sql: options.sql, maxRows, redact: options.redact === true } satisfies QueryWorkerData,
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    // A terminated native SQLite call can take longer than the parent-side
    // deadline to unwind. The watchdog owns the result lifecycle, so the
    // worker must not keep a CLI/test process alive after that deadline.
    worker.unref();
    let settled = false;
    let snapshot: SnapshotReceipt | undefined;
    let timer = setTimeout(() => fail(new SaldoError("UNEXPECTED_ERROR", "Safe query snapshot construction exceeded 30000 ms.")), SNAPSHOT_TIMEOUT_MS);

    const onAbort = () => fail(stopped());
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      callback();
      void worker.terminate();
    };
    const fail = (error: Error) => finish(() => reject(error));
    options.signal?.addEventListener("abort", onAbort, { once: true });

    worker.on("message", (message: WorkerMessage) => {
      if (message.type === "ready") {
        snapshot = message.snapshot;
        clearTimeout(timer);
        timer = setTimeout(() => fail(new SaldoError("UNEXPECTED_ERROR", `Safe query execution exceeded ${timeoutMs} ms.`)), timeoutMs);
        return;
      }
      if (message.type === "error") {
        const details = message.sqliteCode ? { sqliteCode: message.sqliteCode } : undefined;
        fail(message.phase === "snapshot"
          ? new SaldoError("UNEXPECTED_ERROR", "Could not build the safe query snapshot.", 1, 500, details)
          : validationError("Query could not be executed in the safe snapshot.", details));
        return;
      }
      if (!snapshot) {
        fail(new SaldoError("UNEXPECTED_ERROR", "Safe query worker returned a result before the snapshot receipt."));
        return;
      }
      const completedSnapshot = snapshot;
      finish(() => resolve({
        schemaVersion: SAFE_QUERY_SCHEMA_VERSION,
        columns: message.columns,
        rows: message.rows,
        rowCount: message.rows.length,
        truncated: message.truncated,
        maxRows,
        elapsedMs: message.elapsedMs,
        queryHash,
        snapshot: completedSnapshot,
      }));
    });
    worker.on("error", () => fail(new SaldoError("UNEXPECTED_ERROR", "Safe query worker failed.")));
    worker.on("exit", (code) => {
      if (!settled && code !== 0) fail(new SaldoError("UNEXPECTED_ERROR", "Safe query worker stopped unexpectedly."));
    });
  });
}

const SNAPSHOT_SQL = `
  CREATE TABLE transactions (
    id TEXT PRIMARY KEY, transaction_date TEXT, purchase_date TEXT, description TEXT, imported_description TEXT,
    amount REAL, absolute_amount REAL, spending_amount REAL, income_amount REAL, currency TEXT, category TEXT,
    imported_category TEXT, classification TEXT, inferred_classification TEXT, included_in_spending INTEGER,
    excluded_from_spending INTEGER, status TEXT, is_forecast INTEGER, transaction_type TEXT, rail TEXT,
    counterparty TEXT, account_id TEXT, account_name TEXT, account_type TEXT, account_subtype TEXT, bill_id TEXT,
    has_override INTEGER, note TEXT, has_enrichment INTEGER, enrichment_source TEXT, enriched_institution TEXT,
    enrichment_confidence REAL, suggested_category TEXT, posting_day TEXT
  );
  CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT, type TEXT, subtype TEXT, balance REAL, currency TEXT);
  CREATE TABLE bills (id TEXT PRIMARY KEY, account_id TEXT, due_date TEXT, close_date TEXT, state TEXT, total_amount REAL, minimum_payment REAL, currency TEXT);
  CREATE TABLE investments (id TEXT PRIMARY KEY, type TEXT, subtype TEXT, name TEXT, issuer TEXT, current_value REAL, principal REAL, gain REAL, currency TEXT, due_date TEXT);
  CREATE TABLE loans (id TEXT PRIMARY KEY, type TEXT, name TEXT, balance_due REAL, original_amount REAL, currency TEXT, due_date TEXT);
  CREATE TABLE categories (name TEXT COLLATE NOCASE, source TEXT, created_at TEXT, currency TEXT, transaction_count INTEGER, spending_amount REAL, excluded_spending_amount REAL);
  CREATE TABLE sync_status (status TEXT, started_at TEXT, completed_at TEXT, data_through TEXT, item_count INTEGER, account_count INTEGER, transaction_count INTEGER);
`;

function copyRows(source: SqliteDatabase, snapshot: SqliteDatabase, table: string, select: string, columns: string[], redactor: OutputRedactor | null) {
  const params = columns.map((name) => `@${name}`).join(", ");
  const insert = snapshot.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${params})`);
  const redact = (row: Record<string, unknown>) => {
    if (!redactor) return row;
    for (const [column, value] of Object.entries(row)) if (typeof value === "string") row[column] = redactor.field(column, value);
    return row;
  };
  const copy = snapshot.transaction(() => {
    for (const row of source.prepare(select).iterate() as Iterable<Record<string, unknown>>) insert.run(redact(row));
  });
  copy();
}

function buildSnapshot(databasePath: string, redact: boolean) {
  const source = openReadOnlyDatabase(databasePath);
  let opened: Database.Database | undefined;
  try {
    const snapshot = opened = new Database(":memory:");
    // Every read from the ledger shares one read transaction, so the tables,
    // the redaction names and the receipt come from a single revision even
    // when a sync commits meanwhile. The ledger is in WAL mode, where this
    // reader never blocks that sync's write.
    source.exec("BEGIN");
    const redactor = redact ? createOutputRedactor(readRedactionNames(source)) : null;
    snapshot.exec(SNAPSHOT_SQL);
    copyRows(source, snapshot, "transactions", `
      SELECT ct.id, ct.transaction_date,
        ${jsonTextSql("ct.raw_json", "$.creditCardMetadata.purchaseDate")} AS purchase_date,
        ct.effective_description AS description,
        COALESCE(ct.description, ct.description_raw, 'Transaction') AS imported_description,
        ROUND(ct.amount, 2) AS amount, ${absoluteAmountSql("ct.amount")} AS absolute_amount,
        CASE WHEN ct.classification='expense' AND ct.excluded_from_spending=0 THEN ${absoluteAmountSql("ct.amount")} ELSE 0 END AS spending_amount,
        CASE WHEN ct.classification='income' THEN ${absoluteAmountSql("ct.amount")} ELSE 0 END AS income_amount,
        ${transactionCurrencySql()} AS currency, ct.effective_category AS category,
        ct.category_name AS imported_category, ct.classification, ct.inferred_classification,
        CASE WHEN ct.classification='expense' AND ct.excluded_from_spending=0 THEN 1 ELSE 0 END AS included_in_spending,
        ct.excluded_from_spending, ct.status, ct.is_forecast, ct.transaction_type, upper(ct.operation_type) AS rail,
        COALESCE(ct.enriched_counterparty, CASE WHEN ct.transaction_type='DEBIT'
          THEN ${jsonTextSql("ct.payment_data_json", "$.receiver.name")} ELSE ${jsonTextSql("ct.payment_data_json", "$.payer.name")} END) AS counterparty,
        ct.account_id, ct.account_name, ct.account_type, ct.account_subtype, ct.bill_id, ct.has_override,
        (SELECT note FROM transaction_overrides WHERE transaction_id=ct.id) AS note,
        CASE WHEN ct.enrichment_source IS NULL THEN 0 ELSE 1 END AS has_enrichment,
        ct.enrichment_source, ct.enriched_institution, ct.enrichment_confidence, ct.suggested_category, date(ct.transaction_date) AS posting_day
      FROM classified_transactions ct
    `, TABLES[0].columns.map((column) => column.name), redactor);
    copyRows(source, snapshot, "accounts", `
      SELECT id, COALESCE(marketing_name, name, 'Account') AS name, type, subtype,
        ROUND(COALESCE(balance, 0), 2) AS balance, ${accountCurrencySql("currency_code")} AS currency FROM accounts
    `, TABLES[1].columns.map((column) => column.name), redactor);
    copyRows(source, snapshot, "bills", `
      SELECT id, account_id, due_date, close_date, state, ROUND(COALESCE(total_amount, 0), 2) AS total_amount,
        ROUND(COALESCE(minimum_payment, 0), 2) AS minimum_payment, ${transactionCurrencySql("bills")} AS currency FROM bills
    `, TABLES[2].columns.map((column) => column.name), redactor);
    copyRows(source, snapshot, "investments", `
      SELECT id, type, subtype, name, issuer, ROUND(COALESCE(amount, balance, 0), 2) AS current_value,
        ROUND(COALESCE(amount_original, 0), 2) AS principal,
        ROUND(COALESCE(amount, balance, 0)-COALESCE(amount_original, 0), 2) AS gain,
        ${accountCurrencySql("currency_code")} AS currency, due_date FROM investments
    `, TABLES[3].columns.map((column) => column.name), redactor);
    copyRows(source, snapshot, "loans", `
      SELECT id, type, product_name AS name, ROUND(COALESCE(balance_due, 0), 2) AS balance_due,
        ROUND(COALESCE(amount, 0), 2) AS original_amount, ${accountCurrencySql("currency_code")} AS currency, due_date FROM loans
    `, TABLES[4].columns.map((column) => column.name), redactor);
    copyRows(source, snapshot, "categories", `
      SELECT c.name, c.source, c.created_at,
        CASE WHEN COUNT(ct.id)=0 THEN NULL ELSE ${transactionCurrencySql()} END AS currency,
        COUNT(ct.id) AS transaction_count,
        ROUND(COALESCE(SUM(CASE WHEN ct.classification='expense' AND ct.excluded_from_spending=0 THEN ${absoluteAmountSql("ct.amount")} END), 0), 2) AS spending_amount,
        ROUND(COALESCE(SUM(CASE WHEN ct.classification='expense' AND ct.excluded_from_spending=1 THEN ${absoluteAmountSql("ct.amount")} END), 0), 2) AS excluded_spending_amount
      FROM categories c LEFT JOIN classified_transactions ct ON ct.effective_category=c.name COLLATE NOCASE
      GROUP BY c.name, ${transactionCurrencySql()}
    `, TABLES[5].columns.map((column) => column.name), redactor);

    const sync = source.prepare("SELECT status, started_at, completed_at FROM sync_runs ORDER BY id DESC LIMIT 1").get() as Record<string, unknown> | undefined;
    const status = source.prepare(`
      SELECT MAX(CASE WHEN is_forecast=0 THEN date(transaction_date) END) AS data_through,
        (SELECT COUNT(*) FROM items) AS item_count, (SELECT COUNT(*) FROM accounts) AS account_count,
        (SELECT COUNT(*) FROM transactions) AS transaction_count FROM classified_transactions
    `).get() as Record<string, unknown>;
    source.exec("COMMIT");
    source.close();
    snapshot.prepare(`INSERT INTO sync_status VALUES (@status, @started_at, @completed_at, @data_through, @item_count, @account_count, @transaction_count)`)
      .run({ status: sync?.status ?? null, started_at: sync?.started_at ?? null, completed_at: sync?.completed_at ?? null, ...status });
    snapshot.exec(`
      CREATE INDEX transactions_date ON transactions(transaction_date);
      CREATE INDEX transactions_day ON transactions(posting_day);
      CREATE INDEX transactions_category ON transactions(category);
      CREATE INDEX transactions_classification ON transactions(classification);
      CREATE INDEX transactions_account ON transactions(account_id);
      CREATE INDEX transactions_rail ON transactions(rail);
      CREATE INDEX transactions_description ON transactions(description);
      CREATE INDEX transactions_counterparty ON transactions(counterparty);
      CREATE INDEX categories_name ON categories(name);
    `);
    const tableCounts = Object.fromEntries(TABLES.map((table) => [
      table.name,
      Number((snapshot.prepare(`SELECT COUNT(*) AS count FROM ${table.name}`).get() as { count: number }).count),
    ]));
    const receipt: SnapshotReceipt = {
      createdAt: new Date().toISOString(),
      latestSyncAt: typeof sync?.completed_at === "string" ? sync.completed_at : null,
      dataThrough: typeof status.data_through === "string" ? status.data_through : null,
      tableCounts,
    };
    snapshot.pragma("query_only = ON");
    return { snapshot, receipt };
  } catch (error) {
    // Closing the connection also ends a read transaction left open.
    if (source.open) source.close();
    if (opened?.open) opened.close();
    throw error;
  }
}

function workerError(error: unknown): WorkerMessage {
  const sqliteCode = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
  return { type: "error", phase: "query", ...(sqliteCode ? { sqliteCode } : {}) };
}

function runWorker(data: QueryWorkerData) {
  let built: ReturnType<typeof buildSnapshot>;
  try {
    built = buildSnapshot(data.databasePath, data.redact);
  } catch (error) {
    const message = workerError(error);
    parentPort?.postMessage({ ...message, phase: "snapshot" });
    return;
  }
  parentPort?.postMessage({ type: "ready", snapshot: built.receipt } satisfies WorkerMessage);
  const started = performance.now();
  try {
    const statement = built.snapshot.prepare(data.sql);
    if (!statement.reader) throw validationError("Safe queries must produce rows.");
    const columns = statement.columns().map((column) => column.name);
    const rows: Array<Record<string, unknown>> = [];
    let truncated = false, bytes = 2;
    for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
      if (rows.length === data.maxRows) { truncated = true; break; }
      // Counted as the rows' JSON (with a comma each), so what is posted back stays bounded however wide a row is.
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes > SAFE_QUERY_MAX_RESULT_BYTES) { truncated = true; break; }
      rows.push(row);
    }
    parentPort?.postMessage({ type: "result", columns, rows, truncated, elapsedMs: Math.round(performance.now() - started) } satisfies WorkerMessage);
  } catch (error) {
    parentPort?.postMessage(workerError(error));
  } finally {
    built.snapshot.close();
  }
}

if (!isMainThread && (workerData as QueryWorkerData | undefined)?.kind === "saldo-safe-query") runWorker(workerData as QueryWorkerData);
