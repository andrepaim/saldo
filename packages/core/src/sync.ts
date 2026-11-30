import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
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

/* A sync holds an exclusive transaction open on a small, always empty SQLite database beside the ledger for as long as
 * it runs. The lock is SQLite's: fcntl byte-range locks on POSIX and LockFileEx on Windows, which the operating system
 * drops the moment the holding process ends, however it ends. So between syncs of this version there is no stale lock
 * to take over and nothing to clean up after a crash: ownership is never decided from a file's contents, a PID or a
 * time, and taking the lock is one call that either succeeds or reports SQLITE_BUSY.
 *
 * - The lock is named after the ledger's real path (links and junctions resolved), so every path to one ledger shares
 *   it. Hard links are not resolved: two hard links to one ledger get two locks.
 * - The lock database uses an in-memory rollback journal and is never written, so it stays empty and a crash leaves
 *   nothing beside it but the file itself. Not WAL: a WAL writer does not block readers, so a reader could not tell
 *   whether the lock is held, and WAL needs shared memory.
 * - Nothing ever removes the lock database: a process still holding a removed file would hold nothing anyone else
 *   could see.
 * - On POSIX, closing any descriptor of a file drops every fcntl lock the process holds on it. SQLite keeps its own
 *   connections from doing that, but nothing else in this process may open the lock databases.
 * - On a network file system the guarantee is only as good as its lock forwarding (NFS often has none, SMB does). The
 *   ledger itself is in WAL mode, which needs a local disk anyway.
 * - Only syncs open the lock database. A status check opens a second one, which the holder also holds while it can:
 *   a check reading it takes SQLite's shared lock for an instant, and a check paused while holding that could keep a
 *   sync from the lock for as long as it is paused. So a sync never waits on the status database for long and runs
 *   without it when a check is in the way; the status then says no sync is running until the next one.
 *
 * Earlier versions lock by creating `<ledger>.sync-lock`, a JSON file naming the holder's PID, and treat it as held
 * while that process is alive. Once it holds the new lock, a sync also honours and publishes that file:
 * - It refuses with CONFLICT while such a file, at the ledger's own path or at the path it was opened by, names a live
 *   process other than this one (or is unreadable and less than two minutes old, an older sync writing it). One
 *   written by a sync of this version, which marks it, is stale for certain: its writer would hold the new lock.
 * - It publishes its own file in that format, whole at once through a hard link, for the length of the run, so an
 *   earlier version that starts meanwhile sees a live holder and refuses. It removes only a file it wrote.
 * What this cannot guarantee against an earlier version is what that version cannot guarantee against itself: one
 * that finds a dead holder's file deletes the file at that path without checking it is still the one it found, so it
 * can delete this sync's file in the instant after this sync replaced the dead one, and both then run. Where the file
 * system has no hard links the file is written in two steps, and the released version takes the empty moment for a
 * dead lock the same way. Syncs of this version never depend on that file among themselves. */

/** `file` in its folder's real path: links and junctions above it resolved, the name itself kept. */
function inRealFolder(file: string): string {
  try { return path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)); } catch { return path.resolve(file); }
}

interface LockFiles { lock: string; status: string; legacy: string[] }

/** The file SQLite opened as this connection's ledger, which is what a sync locks. The name a connection was opened by
 * is not it: the driver trims that name before opening, so two spellings of one path would otherwise get two locks. An
 * in-memory ledger has no file and keeps its name. */
export function ledgerFile(db: SqliteDatabase): string {
  const main = (db.pragma("database_list") as Array<{ name: string; file: string | null }>).find((entry) => entry.name === "main");
  return main?.file || db.name;
}

/** `openedAs` is the name the ledger was opened by, when it is not `databasePath` itself: an earlier version names its
 * lock file after that. */
function lockFiles(databasePath: string, openedAs = databasePath): LockFiles | null {
  if (!databasePath || databasePath === ":memory:") return null;
  // The ledger's own path, whatever path it was opened by; one not created yet is named in its folder's real path.
  let real: string;
  try { real = fs.realpathSync.native(databasePath); } catch { real = inRealFolder(databasePath); }
  // An earlier version names its lock file after the path it was given. Through a linked folder that is the ledger's
  // own; through a linked file it is another file.
  const names = [real, inRealFolder(databasePath)];
  // The name it was opened by counts only while that name, read as written, is this ledger (a link to it). The driver
  // trims a name before opening it, so a name can spell another file than the one opened, and the lock file after it
  // is then that other ledger's to hold: every lock file here is named after a path of this ledger, so no two ledgers
  // claim one. What this gives up is an earlier version opened by the same trimmed spelling, whose lock file is missed.
  if (openedAs !== databasePath) { try { if (fs.realpathSync.native(openedAs) === real) names.push(inRealFolder(openedAs)); } catch { /* names no file */ } }
  return { lock: `${real}.sync.lock`, status: `${real}.sync.status`, legacy: [...new Set(names.map((name) => `${name}.sync-lock`))] };
}

/** The lock database a running sync holds next to the database. */
export function syncLockPath(databasePath: string): string | null {
  return lockFiles(databasePath)?.lock ?? null;
}

/** How long taking the lock waits out another connection: another sync starting at the same instant, without which both
 * could lose. The holder keeps the lock for its whole run. */
const CONTENDED_MS = 250;
/** How long the holder waits for a status check reading the status database before it runs without holding that. */
const STATUS_WAIT_MS = 250;
/** An earlier version's lock file that cannot be read whole is one being written, or left by a sync that died doing so:
 * it counts as held until it is this old, as that version counts it. */
const UNFINISHED_LEGACY_MS = 2 * 60_000;

const isBusy = (error: unknown) => /^SQLITE_(BUSY|LOCKED)/.test(String((error as { code?: unknown })?.code ?? ""));

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** What a sync of this version writes in its earlier-version lock file, so another can tell it from an earlier one's. */
const CURRENT_LOCK = "sync.lock";

type LegacyLock =
  | { kind: "free" }
  /** An earlier version's sync is running, or starting (pid null). */
  | { kind: "held"; pid: number | null; startedAt?: string }
  /** Written by a sync of this version, which held the new lock while it ran. */
  | { kind: "current"; pid: number | null; startedAt?: string; body: string; stamp: string }
  /** Left by an earlier version's sync that is no longer running. */
  | { kind: "dead"; body: string; stamp: string };

function readLegacyLock(file: string): LegacyLock {
  let body: string, stat: fs.Stats;
  try { body = fs.readFileSync(file, "utf8"); stat = fs.statSync(file); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "free" } : { kind: "held", pid: null };
  }
  const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  let value: { pid?: unknown; startedAt?: unknown; lock?: unknown } | null = null;
  try { value = JSON.parse(body); } catch { /* being written, or left half written */ }
  const pid = Number(value?.pid), named = Number.isInteger(pid) && pid > 0;
  const startedAt = typeof value?.startedAt === "string" ? { startedAt: value.startedAt } : {};
  if (value?.lock === CURRENT_LOCK) return { kind: "current", pid: named ? pid : null, ...startedAt, body, stamp };
  if (!value || !named) return Date.now() - stat.mtimeMs < UNFINISHED_LEGACY_MS ? { kind: "held", pid: null } : { kind: "dead", body, stamp };
  return pid !== process.pid && processAlive(pid) ? { kind: "held", pid, ...startedAt } : { kind: "dead", body, stamp };
}
/** Create `file` holding `body`, or return false when it exists. The body goes into a private temporary file that is
 * then hard-linked into place: link() fails on an existing target and is atomic on POSIX file systems and on NTFS, so
 * no reader ever sees the file empty. Without hard links (FAT, some network shares) it falls back to an exclusive
 * create and write. */
function createExclusive(file: string, body: string): boolean {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, body, { flag: "wx", mode: PRIVATE_FILE_MODE });
  try {
    try { fs.linkSync(temporary, file); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    }
    try { fs.writeFileSync(file, body, { flag: "wx", mode: PRIVATE_FILE_MODE }); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally { fs.rmSync(temporary, { force: true }); }
}

/** Remove `file` only while it is still the very file that was read. */
function removeUnchanged(file: string, found: { body: string; stamp: string }) {
  try {
    const stat = fs.statSync(file);
    if (`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` === found.stamp && fs.readFileSync(file, "utf8") === found.body) fs.unlinkSync(file);
  } catch { /* gone already */ }
}

/** Whoever the lock files name, for a CONFLICT message or a status check. */
function namedHolder(files: LockFiles): { pid: number | null; startedAt?: string } {
  for (const file of files.legacy) {
    const found = readLegacyLock(file);
    if (found.kind === "held" || found.kind === "current") return { pid: found.pid, ...(found.startedAt ? { startedAt: found.startedAt } : {}) };
  }
  return { pid: null };
}

const conflict = (holder: { pid: number | null }) =>
  new SaldoError("CONFLICT", holder.pid === null ? "Another sync of this database is starting." : `Another sync of this database is running (process ${holder.pid}).`);

/** The process holding this database's sync lock, or null when none is. `pid` is null while the holder has not yet
 * said who it is. It never opens the lock database, so it cannot keep a sync from starting. */
export function liveSyncLockHolder(databasePath: string, openedAs?: string): { pid: number | null; startedAt?: string } | null {
  const files = lockFiles(databasePath, openedAs);
  if (!files) return null;
  if (fs.existsSync(files.status)) {
    let probe: SqliteDatabase | undefined;
    try {
      probe = new Database(files.status, { readonly: true, fileMustExist: true, timeout: 0 });
      probe.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    } catch (error) {
      if (isBusy(error)) return namedHolder(files);
    } finally { probe?.close(); }
  }
  // An earlier version's sync holds only its lock file.
  for (const file of files.legacy) {
    const found = readLegacyLock(file);
    if (found.kind === "held") return { pid: found.pid, ...(found.startedAt ? { startedAt: found.startedAt } : {}) };
  }
  return null;
}

/** An empty lock database at `file`, opened. Exclusive creation never opens a file that already exists, so it cannot
 * disturb a holder's POSIX locks. */
function openLockDatabase(file: string, timeout: number): SqliteDatabase {
  try { fs.writeFileSync(file, "", { flag: "wx", mode: PRIVATE_FILE_MODE }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const db = new Database(file, { timeout });
  try { db.pragma("journal_mode = MEMORY"); } catch (error) { db.close(); throw error; }
  return db;
}

function letGo(db: SqliteDatabase | null) {
  if (!db) return;
  try { db.exec("ROLLBACK"); } catch { /* closing releases it regardless */ }
  db.close();
}

/** Take this database's sync lock, or fail with CONFLICT while another connection, in this process or another, holds
 * it, or an earlier version's sync is running. The returned function releases it at once; until then the caller must
 * keep it reachable, because a collected connection closes and lets the lock go. */
export function acquireSyncLock(databasePath: string, openedAs?: string): () => void {
  const files = lockFiles(databasePath, openedAs);
  if (!files) return () => undefined;
  let lock: SqliteDatabase | null = null;
  try {
    lock = openLockDatabase(files.lock, CONTENDED_MS);
    lock.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    lock?.close();
    throw isBusy(error) ? conflict(namedHolder(files)) : error;
  }
  // From here no other sync of this version runs on this ledger.
  const body = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token: randomBytes(16).toString("hex"), lock: CURRENT_LOCK });
  const published: string[] = [];
  let status: SqliteDatabase | null = null, held = true;
  const release = () => {
    if (!held) return;
    held = false;
    // The earlier version's files go first: while the lock is still held no sync of this version can start, so none
    // finds them left behind.
    for (const file of published) { try { if (fs.readFileSync(file, "utf8") === body) fs.unlinkSync(file); } catch { /* gone, or no longer ours */ } }
    letGo(status);
    letGo(lock);
  };
  try {
    for (const file of files.legacy) {
      for (let attempt = 0; ; attempt++) {
        if (createExclusive(file, body)) { published.push(file); break; }
        const found = readLegacyLock(file);
        if (found.kind === "held") throw conflict(found);
        // Two names of one file, where names differ only in case.
        if (found.kind === "current" && found.body === body) break;
        if (attempt >= 3) throw new SaldoError("CONFLICT", "Could not take the sync lock for this database.");
        if (found.kind !== "free") removeUnchanged(file, found);
      }
    }
    try {
      status = openLockDatabase(files.status, STATUS_WAIT_MS);
      status.exec("BEGIN EXCLUSIVE");
    } catch { letGo(status); status = null; }
  } catch (error) { release(); throw error; }
  return release;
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
  const release = acquireSyncLock(ledgerFile(db), db.name);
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
