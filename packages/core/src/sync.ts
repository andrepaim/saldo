import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { seedCategories } from "./categories.js";
import type { SqliteDatabase } from "./database.js";
import { SaldoError } from "./errors.js";
import { backupDatabase, ensurePrivateDirectory, PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "./private-files.js";
import { detachOverlays, restoreOverlays } from "./overlays.js";
import { isPyDict, PluggyClient, PluggyError, PyFloat, pyFloatRepr, pyOr, pythonJsonText, truthy, type PyJson } from "./pluggy.js";
import { CARD_INSTALLMENT_COLUMNS, recordReattachmentCandidates, type RemovedTransaction } from "./reattachment.js";

export { overlayTables } from "./overlays.js";

/** Pluggy to SQLite synchronization, ported from the Python importer.
 *
 * Everything is fetched first with no transaction open; the result is then
 * applied in one short write transaction, so the dashboard and other writers
 * are never blocked for the length of the network calls. Accounts and
 * investments a response omits are kept. The user decisions attached to a
 * transaction that sync removes are archived in detached_overlays and
 * restored if the same transaction ID returns. */

export const SYNC_COUNT_KEYS = [
  "items", "consents", "identities", "accounts", "transactions", "transactions_deleted",
  "overlays_detached", "overlays_restored", "reattachment_candidates", "bills", "investments", "investment_transactions", "loans",
] as const;
export type SyncCounts = Record<(typeof SYNC_COUNT_KEYS)[number], number>;
const emptyCounts = (): SyncCounts => Object.fromEntries(SYNC_COUNT_KEYS.map((key) => [key, 0])) as SyncCounts;

type Dict = { [key: string]: PyJson };
type SqlValue = string | number | bigint | null;

/** The importer's timestamp format, Python's datetime.isoformat() in UTC. */
export function syncTimestamp(date = new Date()): string {
  return date.toISOString().replace("Z", "000+00:00");
}

// ---------------------------------------------------------------------------
// Value conversion, matching what the Python importer bound and stored.
// ---------------------------------------------------------------------------

/** A JSON scalar as Python bound it: integers as INTEGER, floats as REAL,
 * strings as TEXT; booleans, objects and arrays as NULL. */
function scalar(value: unknown): SqlValue {
  if (typeof value === "string") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "bigint") return value;
  if (value instanceof PyFloat) return value.value;
  return null;
}

/** Python's str() of an ID. */
function pyStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value instanceof PyFloat) return pyFloatRepr(value.value);
  if (value === true) return "True";
  if (value === false) return "False";
  if (value === null || value === undefined) return "None";
  return pythonJsonText(value);
}

const dict = (value: unknown): Dict => (isPyDict(value) ? value as Dict : {});

function requireId(value: unknown, endpoint: string): string {
  if (!isPyDict(value) || !("id" in value)) throw new PluggyError("PLUGGY_INVALID_RESPONSE", `Pluggy returned a result without an ID (${endpoint})`, undefined, endpoint);
  return pyStr((value as Dict).id);
}

/** The bill a Pluggy transaction belongs to. Pluggy puts it in the card
 * metadata; a top-level billId, which sync once read alone, is the fallback
 * (B33). Shared with doctor's deep comparison. */
export function pluggyBillId(transaction: Record<string, unknown>): unknown {
  const metadata = transaction.creditCardMetadata;
  const nested = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>).billId : undefined;
  return truthy(nested) && nested !== "" ? nested : transaction.billId;
}

function categoryFields(value: unknown, explicitId: unknown): [SqlValue, SqlValue] {
  if (isPyDict(value)) {
    const category = value as Dict;
    return [scalar(pyOr(category.id, explicitId)), scalar(pyOr(category.description, category.name))];
  }
  if (typeof value === "string") return [scalar(explicitId), value];
  return [scalar(explicitId), null];
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

interface AccountSnapshot { id: string; account: Dict; transactions: unknown[]; bills: Array<{ id: string; bill: Dict }> | null }
interface InvestmentSnapshot { id: string; investment: Dict; transactions: unknown[] }
export interface ItemSnapshot {
  itemId: string;
  item: Dict;
  consents: unknown[];
  identity: unknown;
  accounts: AccountSnapshot[];
  investments: InvestmentSnapshot[];
  loans: Array<{ id: string; loan: Dict }>;
  /** Transactions on or after this UTC date that Pluggy did not return are
   * removed. Null (a full sync) removes only those at or after the earliest
   * transaction returned for the same account. */
  deleteFrom: string | null;
}

const segment = encodeURIComponent;

async function detail(client: PluggyClient, pathname: string, summary: unknown): Promise<Dict> {
  const value = await client.get(pathname);
  return isPyDict(value) ? value as Dict : summary as Dict;
}

/** Everything one Item needs, read from Pluggy without touching the database. */
export async function fetchItem(client: PluggyClient, itemId: string, deleteFrom: string | null): Promise<ItemSnapshot> {
  const item = await client.get(`/items/${segment(itemId)}`);
  if (!isPyDict(item)) throw new PluggyError("PLUGGY_INVALID_RESPONSE", "Unexpected Item response (/items/:id)", undefined, "/items/:id");
  const consents = await client.listResults("/consents", { itemId });
  const identity = await client.get("/identity", { itemId }, { allowNotFound: true });
  // The request starts a day before the removal cutoff. Pluggy reads dateFrom
  // as a calendar day on its side, in a time zone it does not state; removal
  // compares UTC instants here. Asking from the previous day guarantees every
  // instant that removal can touch was inside the request, whichever zone
  // Pluggy uses (B9).
  const requestFrom = deleteFrom ? previousDay(deleteFrom) : null;
  const accounts: AccountSnapshot[] = [];
  for (const summary of await client.listResults("/accounts", { itemId })) {
    const id = requireId(summary, "/accounts");
    const account = await detail(client, `/accounts/${segment(id)}`, summary);
    const transactions = await client.transactionResults(id, requestFrom);
    let bills: AccountSnapshot["bills"] = null;
    if (account.type === "CREDIT" || account.subtype === "CREDIT_CARD") {
      bills = [];
      for (const billSummary of await client.listResults("/bills", { accountId: id })) {
        const billId = requireId(billSummary, "/bills");
        bills.push({ id: billId, bill: await detail(client, `/bills/${segment(billId)}`, billSummary) });
      }
    }
    accounts.push({ id, account, transactions, bills });
  }
  const investments: InvestmentSnapshot[] = [];
  for (const summary of await client.listResults("/investments", { itemId }, { supportsPageSize: true })) {
    const id = requireId(summary, "/investments");
    const investment = await detail(client, `/investments/${segment(id)}`, summary);
    const transactions = await client.listResults(`/investments/${segment(id)}/transactions`, {}, { supportsPageSize: true });
    investments.push({ id, investment, transactions });
  }
  const loans: ItemSnapshot["loans"] = [];
  for (const summary of await client.listResults("/loans", { itemId })) {
    const id = requireId(summary, "/loans");
    loans.push({ id, loan: await detail(client, `/loans/${segment(id)}`, summary) });
  }
  return { itemId, item: item as Dict, consents, identity, accounts, investments, loans, deleteFrom };
}

function previousDay(date: string): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

function upsert(db: SqliteDatabase, table: string, row: Record<string, SqlValue>) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ON CONFLICT(id) DO UPDATE SET ${columns.filter((column) => column !== "id").map((column) => `${column}=excluded.${column}`).join(", ")}`)
    .run(...columns.map((column) => row[column]));
}

/** Write one fetched Item. Call inside a write transaction. */
export function applyItem(db: SqliteDatabase, snapshot: ItemSnapshot, syncedAt: string, counts: SyncCounts) {
  const { itemId, item } = snapshot;
  const connector = dict(item.connector);
  upsert(db, "items", {
    id: itemId,
    connector_id: scalar(connector.id),
    connector_name: scalar(connector.name),
    client_user_id: scalar(item.clientUserId),
    status: scalar(item.status),
    execution_status: scalar(item.executionStatus),
    created_at: scalar(item.createdAt),
    updated_at: scalar(item.updatedAt),
    last_updated_at: scalar(item.lastUpdatedAt),
    next_auto_sync_at: scalar(item.nextAutoSyncAt),
    raw_json: pythonJsonText(item),
    synced_at: syncedAt,
  });
  counts.items += 1;

  for (const value of snapshot.consents) {
    const consent = value as Dict;
    upsert(db, "consents", {
      id: requireId(consent, "/consents"),
      item_id: itemId,
      products_json: pythonJsonText(consent.products),
      permissions_json: pythonJsonText(consent.openFinancePermissionsGranted),
      created_at: scalar(consent.createdAt),
      expires_at: scalar(consent.expiresAt),
      revoked_at: scalar(consent.revokedAt),
      raw_json: pythonJsonText(consent),
      synced_at: syncedAt,
    });
    counts.consents += 1;
  }
  db.prepare("DELETE FROM consents WHERE item_id=? AND synced_at<>?").run(itemId, syncedAt);

  const identity = snapshot.identity;
  if (isPyDict(identity) && truthy((identity as Dict).id)) {
    const value = identity as Dict, id = pyStr(value.id);
    // An Item has one identity (item_id is UNIQUE). Remove a previous one
    // under another ID first; the Python importer upserted first, so an
    // identity whose ID changed failed every later sync of the Item.
    db.prepare("DELETE FROM identities WHERE item_id=? AND id<>?").run(itemId, id);
    upsert(db, "identities", {
      id,
      item_id: itemId,
      full_name: scalar(value.fullName),
      social_name: scalar(value.socialName),
      tax_number: scalar(value.taxNumber),
      document: scalar(value.document),
      document_type: scalar(value.documentType),
      birth_date: scalar(value.birthDate),
      company_name: scalar(value.companyName),
      job_title: scalar(value.jobTitle),
      raw_json: pythonJsonText(value),
      synced_at: syncedAt,
    });
    counts.identities += 1;
  } else {
    db.prepare("DELETE FROM identities WHERE item_id=?").run(itemId);
  }

  for (const { id: accountId, account, transactions, bills } of snapshot.accounts) {
    const bankData = dict(account.bankData);
    upsert(db, "accounts", {
      id: accountId,
      item_id: itemId,
      type: scalar(account.type),
      subtype: scalar(account.subtype),
      name: scalar(account.name),
      marketing_name: scalar(account.marketingName),
      number: scalar(pyOr(account.number, bankData.transferNumber)),
      tax_number: scalar(account.taxNumber),
      balance: scalar(account.balance),
      currency_code: scalar(pyOr(account.currencyCode, account.currency)),
      raw_json: pythonJsonText(account),
      synced_at: syncedAt,
    });
    counts.accounts += 1;

    // Transactions this sync adds that are not a removed one coming back:
    // candidates for the corrections of a removed one the bank re-issued.
    const added: string[] = [];
    for (const value of transactions) {
      const transaction = value as Dict;
      const transactionId = requireId(transaction, "/v2/transactions");
      const isNew = db.prepare("SELECT 1 FROM transactions WHERE id=?").get(transactionId) === undefined
        && db.prepare("SELECT 1 FROM detached_overlays WHERE transaction_id=? AND restored_at IS NULL").get(transactionId) === undefined;
      const [categoryId, categoryName] = categoryFields(transaction.category, transaction.categoryId);
      upsert(db, "transactions", {
        id: transactionId,
        account_id: accountId,
        bill_id: scalar(pluggyBillId(transaction)),
        transaction_date: scalar(transaction.date),
        description: scalar(transaction.description),
        description_raw: scalar(transaction.descriptionRaw),
        amount: scalar(transaction.amount),
        currency_code: scalar(pyOr(transaction.currencyCode, transaction.currency)),
        category_id: categoryId,
        category_name: categoryName,
        transaction_type: scalar(transaction.type),
        operation_type: scalar(transaction.operationType),
        status: scalar(transaction.status),
        payment_data_json: pythonJsonText(transaction.paymentData),
        raw_json: pythonJsonText(transaction),
        synced_at: syncedAt,
      });
      counts.transactions += 1;
      counts.overlays_restored += restoreOverlays(db, transactionId, syncedAt);
      if (isNew) added.push(transactionId);
    }
    // An incremental sync removes a row only when its instant is at or after
    // the cutoff day's first UTC instant, which the request (a day earlier)
    // always covered. A full sync asked for everything, but Pluggy serves only
    // a recent window: it removes a row only when it is at or after the
    // earliest transaction this response returned for the account, so older
    // history is never lost (B3). An account with no returned transaction, or
    // a row whose date does not parse, loses nothing.
    const [staleWhere, staleParams]: [string, SqlValue[]] = snapshot.deleteFrom
      ? ["account_id=? AND date(transaction_date) >= date(?) AND synced_at<>?", [accountId, snapshot.deleteFrom, syncedAt]]
      : ["account_id=? AND synced_at<>? AND julianday(transaction_date) >= (SELECT MIN(julianday(transaction_date)) FROM transactions WHERE account_id=? AND synced_at=?)", [accountId, syncedAt, accountId, syncedAt]];
    const removed = db.prepare(`SELECT id, transaction_date AS date, description, amount, transaction_type AS type, status, ${CARD_INSTALLMENT_COLUMNS} FROM transactions WHERE ${staleWhere}`).all(...staleParams) as RemovedTransaction[];
    counts.overlays_detached += detachOverlays(db, staleWhere, staleParams, syncedAt);
    counts.transactions_deleted += db.prepare(`DELETE FROM transactions WHERE ${staleWhere}`).run(...staleParams).changes;
    // Never applied here: the owner reviews each candidate (T3.C12).
    counts.reattachment_candidates += recordReattachmentCandidates(db, { accountId, removed, added, detectedAt: syncedAt });

    if (bills) {
      for (const { id: billId, bill } of bills) {
        upsert(db, "bills", {
          id: billId,
          account_id: accountId,
          due_date: scalar(bill.dueDate),
          close_date: scalar(pyOr(bill.closeDate, bill.balanceCloseDate)),
          state: scalar(pyOr(bill.state, bill.status)),
          total_amount: scalar(bill.totalAmount),
          minimum_payment: scalar(bill.minimumPayment),
          currency_code: scalar(pyOr(bill.currencyCode, bill.currency)),
          raw_json: pythonJsonText(bill),
          synced_at: syncedAt,
        });
        counts.bills += 1;
      }
      // A bill Pluggy stops returning is removed unless a stored transaction
      // still refers to it: then it is kept with its last synced values, so
      // bill_id never points at nothing (transactions.bill_id has no foreign
      // key, so removing a bill never touched transactions either way).
      db.prepare("DELETE FROM bills WHERE account_id=? AND synced_at<>? AND id NOT IN (SELECT bill_id FROM transactions WHERE bill_id IS NOT NULL)").run(accountId, syncedAt);
    }
  }

  // Accounts and investments a response omits are kept, with their history.
  // One whose synced_at is older than its Item's was not returned by the
  // latest sync; `saldo doctor` reports them.
  for (const { id: investmentId, investment, transactions } of snapshot.investments) {
    upsert(db, "investments", {
      id: investmentId,
      item_id: itemId,
      type: scalar(investment.type),
      subtype: scalar(investment.subtype),
      name: scalar(investment.name),
      issuer: scalar(investment.issuer),
      balance: scalar(investment.balance),
      amount: scalar(investment.amount),
      amount_original: scalar(investment.amountOriginal),
      amount_profit: scalar(investment.amountProfit),
      currency_code: scalar(pyOr(investment.currencyCode, investment.currency)),
      due_date: scalar(investment.dueDate),
      raw_json: pythonJsonText(investment),
      synced_at: syncedAt,
    });
    counts.investments += 1;
    for (const value of transactions) {
      const transaction = value as Dict;
      upsert(db, "investment_transactions", {
        id: requireId(transaction, "/investments/:id/transactions"),
        investment_id: investmentId,
        transaction_date: scalar(transaction.date),
        trade_date: scalar(transaction.tradeDate),
        transaction_type: scalar(transaction.type),
        quantity: scalar(transaction.quantity),
        unit_value: scalar(transaction.value),
        amount: scalar(transaction.amount),
        raw_json: pythonJsonText(transaction),
        synced_at: syncedAt,
      });
      counts.investment_transactions += 1;
    }
    // Investment transactions are always fetched in full; the same rule as a
    // full sync keeps history older than what Pluggy still serves (B3).
    db.prepare("DELETE FROM investment_transactions WHERE investment_id=? AND synced_at<>? AND julianday(transaction_date) >= (SELECT MIN(julianday(transaction_date)) FROM investment_transactions WHERE investment_id=? AND synced_at=?)")
      .run(investmentId, syncedAt, investmentId, syncedAt);
  }

  for (const { id: loanId, loan } of snapshot.loans) {
    upsert(db, "loans", {
      id: loanId,
      item_id: itemId,
      type: scalar(loan.type),
      product_name: scalar(pyOr(loan.productName, loan.name)),
      contract_number: scalar(loan.contractNumber),
      balance_due: scalar(pyOr(loan.balanceDue, loan.outstandingBalance)),
      amount: scalar(loan.amount),
      currency_code: scalar(pyOr(loan.currencyCode, loan.currency)),
      due_date: scalar(loan.dueDate),
      raw_json: pythonJsonText(loan),
      synced_at: syncedAt,
    });
    counts.loans += 1;
  }
  db.prepare("DELETE FROM loans WHERE item_id=? AND synced_at<>?").run(itemId, syncedAt);
}

/** Record each account's and investment's balance as of its sync. Rows
 * already captured are left alone. */
export function captureBalanceSnapshots(db: SqliteDatabase) {
  db.exec(`
    INSERT OR IGNORE INTO account_balance_snapshots (account_id, captured_at, balance)
    SELECT id, synced_at, balance
    FROM accounts
    WHERE balance IS NOT NULL AND synced_at IS NOT NULL;

    INSERT OR IGNORE INTO investment_balance_snapshots (investment_id, captured_at, balance)
    SELECT id, synced_at, COALESCE(amount, balance)
    FROM investments
    WHERE COALESCE(amount, balance) IS NOT NULL AND synced_at IS NOT NULL;
  `);
}

// ---------------------------------------------------------------------------
// Cutoff
// ---------------------------------------------------------------------------

/** The UTC date `lookbackDays` before the last completed sync that included
 * this Item, `since` when given, or null for a full import. */
export function transactionDateFrom(db: SqliteDatabase, options: { itemId: string; incremental: boolean; lookbackDays: number; since?: string | null }): string | null {
  if (options.since) return options.since;
  if (!options.incremental) return null;
  const rows = db.prepare("SELECT completed_at AS completedAt, item_ids_json AS itemIds FROM sync_runs WHERE status='completed' AND completed_at IS NOT NULL ORDER BY id DESC")
    .all() as Array<{ completedAt: unknown; itemIds: string | null }>;
  for (const row of rows) {
    let ids: unknown;
    try { ids = JSON.parse(row.itemIds || "[]"); } catch { continue; }
    if (!Array.isArray(ids) || !ids.includes(options.itemId)) continue;
    if (!truthy(row.completedAt)) return null;
    return shiftedDate(String(row.completedAt), -options.lookbackDays);
  }
  return null;
}

/** The calendar date of an ISO timestamp in its own offset, shifted by days. */
function shiftedDate(text: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):?(\d{2})(?::?(\d{2})(?:[.,](\d+))?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(text.trim());
  if (!match) throw new SaldoError("UNEXPECTED_ERROR", "A completed sync run has an unreadable completion time");
  const local = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  return local.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Lock and run bookkeeping
// ---------------------------------------------------------------------------

/** The lock file a running sync holds next to the database. */
export function syncLockPath(databasePath: string): string | null {
  return !databasePath || databasePath === ":memory:" ? null : `${databasePath}.sync-lock`;
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** A lock that cannot be read whole is a sync still writing it (an older build writes in two steps, as does this one
 * on a file system without hard links), or one that died doing so: it counts as held until it is this old. */
const UNFINISHED_LOCK_MS = 2 * 60_000;
/** The guard a process holds for the instant it removes a dead holder's lock; one this old was left by a crash. */
const GUARD_STALE_MS = 30_000;

/** `stamp` tells one file from another that replaced it with the same text. */
interface LockFile { holder: { pid: number | null; startedAt?: string }; live: boolean; body: string | null; stamp: string | null; modified: number }

/** The lock as another process sees it, or null when there is none. */
function readLock(file: string, alive: (pid: number) => boolean, now: number, staleAfter = UNFINISHED_LOCK_MS): LockFile | null {
  let body: string, stat: fs.Stats;
  try { body = fs.readFileSync(file, "utf8"); stat = fs.statSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { holder: { pid: null }, live: true, body: null, stamp: null, modified: now };
  }
  const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  let value: { pid?: unknown; startedAt?: unknown } | null = null;
  try { value = JSON.parse(body); } catch { /* unfinished */ }
  const pid = Number(value?.pid);
  const modified = stat.mtimeMs;
  if (!value || !Number.isInteger(pid) || pid <= 0) return { holder: { pid: null }, live: now - modified < staleAfter, body, stamp, modified };
  return { holder: { pid, ...(typeof value.startedAt === "string" ? { startedAt: value.startedAt } : {}) }, live: alive(pid), body, stamp, modified };
}

/** The live process holding this database's sync lock, or null when none is. `pid` is null for a lock that is held but
 * cannot be read whole yet. */
export function liveSyncLockHolder(databasePath: string): { pid: number | null; startedAt?: string } | null {
  const file = syncLockPath(databasePath);
  const lock = file ? readLock(file, processAlive, Date.now()) : null;
  return lock?.live ? lock.holder : null;
}

/** Create `file` holding `body`, or return false when it exists. The body goes into a private temporary file that is
 * then hard-linked into place: link() fails on an existing target and is atomic on POSIX file systems and on NTFS, so
 * no reader ever sees the lock empty. Without hard links (FAT, some network shares) it falls back to an exclusive
 * create and write, whose empty moment readers take for a lock being written. */
function createExclusive(file: string, body: string): boolean {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, body, { flag: "wx", mode: 0o600 });
  try {
    try { fs.linkSync(temporary, file); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    }
    try { fs.writeFileSync(file, body, { flag: "wx", mode: 0o600 }); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally { fs.rmSync(temporary, { force: true }); }
}

/** Remove `file` only while it still holds `body`. Nothing else may replace a lock its live owner holds, so between
 * the read and the unlink it cannot change. */
function removeOwned(file: string, body: string) {
  try { if (fs.readFileSync(file, "utf8") === body) fs.unlinkSync(file); } catch { /* gone, or never ours */ }
}

export interface SyncLockOptions {
  pid?: number;
  alive?: (pid: number) => boolean;
  now?: () => number;
  /** Runs between finding a dead holder's lock and removing it, where another process may get in first. */
  beforeTakeover?: () => void;
}

/** Take this database's sync lock, or fail with CONFLICT while another process holds it. The returned function
 * releases it, and only it: a lock that has since been replaced is someone else's. */
export function acquireSyncLock(databasePath: string, options: SyncLockOptions = {}): () => void {
  const file = syncLockPath(databasePath);
  if (!file) return () => undefined;
  const alive = options.alive ?? processAlive, now = options.now ?? Date.now, pid = options.pid ?? process.pid;
  const body = JSON.stringify({ pid, startedAt: new Date(now()).toISOString(), token: randomBytes(16).toString("hex") });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (createExclusive(file, body)) return () => removeOwned(file, body);
    const lock = readLock(file, alive, now());
    if (!lock) continue;
    if (lock.live) {
      throw new SaldoError("CONFLICT", lock.holder.pid === null ? "Another sync of this database is starting." : `Another sync of this database is running (process ${lock.holder.pid}).`);
    }
    // Left by a sync that died without cleaning up.
    options.beforeTakeover?.();
    removeDeadLock(file, lock, { pid, alive, now: now() });
  }
  throw new SaldoError("CONFLICT", "Could not take the sync lock for this database.");
}

/** Two processes can find the same dead lock, and the first to remove it may already have replaced it with its own by
 * the time the second gets there. So the removal happens under a guard file, and only while the lock is still the
 * very file that was found dead. */
function removeDeadLock(file: string, dead: LockFile, options: { pid: number; alive: (pid: number) => boolean; now: number }) {
  const guard = `${file}.takeover`, guardBody = JSON.stringify({ pid: options.pid, startedAt: new Date(options.now).toISOString(), token: randomBytes(16).toString("hex") });
  if (!createExclusive(guard, guardBody)) {
    // Another process is removing it right now; a guard whose holder died is cleared for the next attempt.
    const held = readLock(guard, options.alive, options.now, GUARD_STALE_MS);
    if (held && held.body !== null && (!held.live || options.now - held.modified >= GUARD_STALE_MS)) removeOwned(guard, held.body);
    return;
  }
  try {
    const current = readLock(file, options.alive, options.now);
    if (current && !current.live && current.body === dead.body && current.stamp === dead.stamp) fs.rmSync(file, { force: true });
  } finally { removeOwned(guard, guardBody); }
}

/** What sync_runs.error stores: a code and, for HTTP failures, the status.
 * Never a message or a response body (L5). */
export function storedSyncError(error: unknown): string {
  if (error instanceof PluggyError) return error.status ? `${error.code} (HTTP ${error.status})` : error.code;
  const code = (error as { code?: unknown })?.code;
  if (typeof code === "string" && /^SQLITE_[A-Z_]+$/.test(code)) return code;
  if (error instanceof SaldoError) return error.code;
  return "SYNC_FAILED";
}

/** sync_runs.error as `saldo status` may show it: a stored code, or a marker
 * for free text an older importer wrote (it could quote a response body). */
export function publicSyncError(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return typeof value === "string" && /^[A-Z][A-Z0-9_]*( \(HTTP \d{3}\))?$/.test(value) ? value : "LEGACY_ERROR_TEXT_HIDDEN";
}

export interface SyncOptions {
  db: SqliteDatabase;
  client: PluggyClient;
  itemIds: string[];
  /** Reconcile a rolling window after the last completed sync (the default
   * for `saldo sync`); false imports every account's whole history. */
  incremental: boolean;
  lookbackDays?: number;
  since?: string | null;
  /** Interrupts fetching; nothing is written once it fires. */
  signal?: AbortSignal;
  /** Clock for synced_at, started_at and completed_at. */
  timestamp?: () => string;
}

export interface SyncResult {
  runId: number;
  itemIds: string[];
  mode: string;
  counts: SyncCounts;
  /** Per Item: the reconciliation cutoff (null for a full import). */
  cutoffs: Record<string, string | null>;
}

function describeMode(incremental: boolean, cutoffs: Array<string | null>): string {
  const distinct = new Set(cutoffs);
  if (!incremental) return "full";
  if (distinct.size === 1 && distinct.has(null)) return "full (no prior successful sync for selected items)";
  if (distinct.has(null)) return "incremental per item (full for items without prior sync)";
  if (distinct.size === 1) return `incremental from ${cutoffs[0]}`;
  return `incremental per item (earliest cutoff ${[...distinct].filter((value): value is string => value !== null).sort()[0]})`;
}

const interruptedError = () => new PluggyError("INTERRUPTED", "The sync was interrupted before anything was written");

/** Run one sync: take the lock, record the run, fetch every Item, then write
 * it all in one transaction. A failure or an interrupt before the write
 * leaves the ledger untouched and the run recorded as failed. */
export async function runSync(options: SyncOptions): Promise<SyncResult> {
  const { db, client } = options;
  const itemIds = [...new Set(options.itemIds)];
  if (!itemIds.length) throw new SaldoError("VALIDATION_ERROR", "No Item IDs to sync.", 2);
  const timestamp = options.timestamp ?? (() => syncTimestamp());
  const lookbackDays = options.lookbackDays ?? 7;
  const release = acquireSyncLock(db.name);
  try {
    // The lock is ours, so a run still marked running has no live holder: it
    // was interrupted (B6).
    if (db.prepare("SELECT 1 FROM sync_runs WHERE status='running'").get()) {
      db.prepare("UPDATE sync_runs SET status='failed', completed_at=?, error='INTERRUPTED' WHERE status='running'").run(timestamp());
    }
    const cutoffs = Object.fromEntries(itemIds.map((itemId) => [itemId, transactionDateFrom(db, { itemId, incremental: options.incremental, lookbackDays, since: options.since })]));
    const startedAt = timestamp();
    const runId = Number(db.prepare("INSERT INTO sync_runs (started_at, status, item_ids_json) VALUES (?, 'running', ?)").run(startedAt, pythonJsonText(itemIds)).lastInsertRowid);
    const counts = emptyCounts();
    try {
      const snapshots: ItemSnapshot[] = [];
      for (const itemId of itemIds) {
        if (options.signal?.aborted) throw interruptedError();
        snapshots.push(await fetchItem(client, itemId, cutoffs[itemId]));
      }
      if (options.signal?.aborted) throw interruptedError();
      db.transaction(() => {
        for (const snapshot of snapshots) applyItem(db, snapshot, startedAt, counts);
        // Derived state that changes only when sync writes. It once ran on
        // every open, so read commands wrote too (C5).
        captureBalanceSnapshots(db);
        seedCategories(db);
        db.prepare("UPDATE sync_runs SET completed_at=?, status='completed' WHERE id=?").run(timestamp(), runId);
      }).immediate();
    } catch (error) {
      try {
        db.prepare("UPDATE sync_runs SET completed_at=?, status='failed', error=? WHERE id=?").run(timestamp(), storedSyncError(error), runId);
      } catch { /* the lock file going away lets the next run mark it failed */ }
      throw error;
    }
    return { runId, itemIds, mode: describeMode(options.incremental, itemIds.map((id) => cutoffs[id])), counts, cutoffs };
  } finally {
    release();
  }
}

/** Item IDs this database already knows: the items table, then every run in
 * the sync log. */
export function knownItemIds(db: SqliteDatabase): string[] {
  const seen: string[] = [];
  const add = (value: unknown) => { if (typeof value === "string" && value && !seen.includes(value)) seen.push(value); };
  for (const row of db.prepare("SELECT id FROM items").all() as Array<{ id: unknown }>) add(row.id);
  for (const row of db.prepare("SELECT item_ids_json AS ids FROM sync_runs ORDER BY id").all() as Array<{ ids: string | null }>) {
    try { const ids = JSON.parse(row.ids || "[]"); if (Array.isArray(ids)) ids.forEach(add); } catch { /* skip unreadable rows */ }
  }
  return seen;
}

/** A WAL-safe copy of the ledger, private from its first byte: the
 * directory is made 700 and the file 600 regardless of the umask, and any
 * failure to secure either aborts (B12). A plain-text list of the Item IDs
 * sits beside it, also 600. Returns the backup's path. On Windows the modes
 * are not checked: every path reports group and other bits there, chmod
 * cannot clear them, and NTFS permissions are not inspected. */
export async function backupLedger(db: SqliteDatabase, options: { directory: string; itemIds: string[]; now?: Date; platform?: NodeJS.Platform }): Promise<string> {
  const checkModes = (options.platform ?? process.platform) !== "win32";
  // Unlike the data directory, an existing backup directory is tightened
  // here: a backup is a full copy of the ledger.
  ensurePrivateDirectory(options.directory);
  fs.chmodSync(options.directory, PRIVATE_DIRECTORY_MODE);
  const directory = fs.statSync(options.directory);
  if (!directory.isDirectory() || (checkModes && (directory.mode & 0o077) !== 0)) throw new SaldoError("UNEXPECTED_ERROR", "The backup directory could not be made private (mode 700).");
  const stamp = (options.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const file = path.join(options.directory, `${path.basename(db.name) || "finance.db"}.${stamp}.bak`);
  try {
    await backupDatabase(db, file);
    if (checkModes && (fs.statSync(file).mode & 0o077) !== 0) throw new SaldoError("UNEXPECTED_ERROR", "The backup file could not be made private (mode 600).");
    fs.writeFileSync(`${file}.items.txt`, `${options.itemIds.join("\n")}\n`, { flag: "wx", mode: PRIVATE_FILE_MODE });
  } catch (error) {
    if (!(error as NodeJS.ErrnoException).code?.startsWith("EEXIST")) fs.rmSync(file, { force: true });
    throw error;
  }
  return file;
}

export const formatCounts =(counts: SyncCounts) => SYNC_COUNT_KEYS.map((key) => `  ${key}: ${counts[key]}`);
