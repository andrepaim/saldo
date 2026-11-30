import path from "node:path";
import { config } from "./config.js";
import { openReadOnlyDatabase, type SqliteDatabase } from "./database.js";
import { chmodCommands, findLooseModes } from "./private-files.js";
import { coreMigrations, listMigrations, recordedOwners, recordedVersions, recordedViewsHash, viewsHash, type MigrationSet } from "./migrations.js";
import { authenticate, defaultPluggyConfigFile, PluggyClient, resolvePluggySettings, type PluggySettings } from "./pluggy.js";
import { ledgerFile, liveSyncLockHolder, pluggyBillId } from "./sync.js";
import { reattachmentSummary } from "./reattachment.js";

export type DoctorMode = "local" | "online" | "deep";
export type DoctorCheckStatus = "pass" | "warning" | "fail" | "skipped";

export interface DoctorCheck {
  id: string;
  status: DoctorCheckStatus;
  summary: string;
  details?: Record<string, unknown>;
  remediation?: string;
}

export interface DoctorReport {
  healthy: boolean;
  mode: DoctorMode;
  checkedAt: string;
  checks: DoctorCheck[];
  summary: { passed: number; warnings: number; failed: number; skipped: number };
}

/** A further local check another owner registers (the engine adds its plan
 * check). Core runs it on the read-only connection with its own checks and
 * lists its result right after core's check `after`, or last when `after` is
 * absent or unknown. */
export interface LocalDoctorCheck {
  id: string;
  after?: string;
  run: (db: SqliteDatabase, now: Date) => DoctorCheck;
}

interface DoctorOptions {
  databasePath?: string;
  configFile?: string;
  mode?: DoctorMode;
  now?: Date;
  environment?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** Waits between Pluggy retries (tests pass a no-op). */
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  /** Further owners' migrations this build knows (the engine passes its own). */
  migrations?: MigrationSet[];
  /** Further owners' local checks (the engine passes its own). */
  checks?: LocalDoctorCheck[];
  /** What turned read-only mode on, when it is on: reported as the first check. */
  readOnly?: string | null;
}

interface RemoteSnapshot {
  items: Array<Record<string, unknown>>;
  accounts: Array<Record<string, unknown>>;
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function count(db: SqliteDatabase, sql: string): number {
  return Number((db.prepare(sql).get() as { count: number }).count);
}

function check(
  id: string,
  status: DoctorCheckStatus,
  summary: string,
  details?: Record<string, unknown>,
  remediation?: string,
): DoctorCheck {
  return { id, status, summary, ...(details ? { details } : {}), ...(remediation ? { remediation } : {}) };
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? null : parsed;
}

function formatAge(milliseconds: number): string {
  const minutes = Math.max(0, Math.round(milliseconds / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

/** Every migration this build knows is recorded for core and for each further
 * known owner that has started migrating this database, and the views match
 * the views file. Owners this build does not know are not judged. */
function fileModeCheck(db: SqliteDatabase): DoctorCheck {
  if (!db.name || db.name === ":memory:" || process.platform === "win32") return check("files.private_modes", "skipped", "File modes are not checked for this database");
  const loose = findLooseModes(path.resolve(db.name));
  return loose.length === 0
    ? check("files.private_modes", "pass", "The data directory and database files are private to their owner")
    : check("files.private_modes", "fail", `${loose.length} data path${loose.length === 1 ? " is" : "s are"} readable by other users`, { paths: loose }, `Run: ${chmodCommands(loose)}`);
}

function schemaCheck(db: SqliteDatabase, owners: MigrationSet[]): DoctorCheck {
  const present = new Set(recordedOwners(db));
  const missing: Record<string, number[]> = {}, newer: Record<string, number[]> = {};
  let known = 0;
  for (const set of [coreMigrations, ...owners.filter((owner) => owner.owner !== coreMigrations.owner)]) {
    if (set.owner !== coreMigrations.owner && !present.has(set.owner)) continue;
    const recorded = recordedVersions(db, set.owner), versions = listMigrations(set).map((migration) => migration.version);
    known += versions.length;
    const absent = versions.filter((version) => !recorded.has(version));
    if (absent.length) missing[set.owner] = absent;
    const ahead = [...recorded].filter((version) => !versions.includes(version)).sort((a, b) => a - b);
    if (ahead.length) newer[set.owner] = ahead;
  }
  const viewsCurrent = recordedViewsHash(db) === viewsHash();
  if (Object.keys(missing).length || !viewsCurrent) {
    return check("database.schema", "fail", "The database schema is behind this build", { missingMigrations: missing, viewsCurrent },
      "Run saldo migrate to apply the pending migrations.");
  }
  if (Object.keys(newer).length) {
    return check("database.schema", "warning", "The database has migrations newer than this build", { newerMigrations: newer },
      "Update Saldo before writing to this database.");
  }
  return check("database.schema", "pass", `All ${known} known migrations are recorded and the views are current`);
}

function runExtension(db: SqliteDatabase, now: Date, extension: LocalDoctorCheck): DoctorCheck {
  try { return extension.run(db, now); } catch {
    return check(extension.id, "fail", "This check could not run", undefined, "Close other Saldo processes and run doctor again.");
  }
}

/** Core's local checks, with each registered check placed after its anchor. */
export function runLocalDoctor(db: SqliteDatabase, now = new Date(), migrations: MigrationSet[] = [], extensions: LocalDoctorCheck[] = []): DoctorCheck[] {
  const core = runCoreLocalChecks(db, now, migrations);
  const anchors = new Set(core.map((entry) => entry.id));
  const placed = (after: string) => extensions.filter((extension) => extension.after === after).map((extension) => runExtension(db, now, extension));
  return [
    ...core.flatMap((entry) => [entry, ...placed(entry.id)]),
    ...extensions.filter((extension) => extension.after === undefined || !anchors.has(extension.after)).map((extension) => runExtension(db, now, extension)),
  ];
}

function runCoreLocalChecks(db: SqliteDatabase, now: Date, migrations: MigrationSet[]): DoctorCheck[] {
  const checks: DoctorCheck[] = [];

  try {
    const rows = db.prepare("PRAGMA quick_check").all() as Array<Record<string, unknown>>;
    const messages = rows.flatMap((row) => Object.values(row).map(String));
    checks.push(messages.length === 1 && messages[0] === "ok"
      ? check("database.integrity", "pass", "SQLite integrity check passed")
      : check("database.integrity", "fail", "SQLite reported integrity errors", { errors: messages.length }, "Restore a known-good backup before making further changes."));
  } catch {
    checks.push(check("database.integrity", "fail", "SQLite integrity check could not run", undefined, "Close other Saldo processes and run doctor again."));
  }

  const foreignKeyErrors = (db.prepare("PRAGMA foreign_key_check").all() as unknown[]).length;
  checks.push(foreignKeyErrors === 0
    ? check("database.foreign_keys", "pass", "All database relationships are valid")
    : check("database.foreign_keys", "fail", `${foreignKeyErrors} broken database relationship${foreignKeyErrors === 1 ? "" : "s"} found`, { violations: foreignKeyErrors }, "Inspect or restore the affected data before syncing."));

  checks.push(schemaCheck(db, migrations));
  checks.push(fileModeCheck(db));

  const transactions = count(db, "SELECT COUNT(*) AS count FROM transactions");
  let classifiedTransactions = -1;
  try { classifiedTransactions = count(db, "SELECT COUNT(*) AS count FROM classified_transactions"); } catch { /* reported below */ }
  checks.push(classifiedTransactions === transactions
    ? check("database.classified_view", "pass", `All ${transactions} imported transactions are available to Saldo's classification layer`)
    : check("database.classified_view", "fail", "The classified transaction view is incomplete or unavailable", { imported: transactions, classified: Math.max(0, classifiedTransactions) }, "Apply the current schema before using analytics."));

  const latestSync = db.prepare("SELECT status, started_at AS startedAt, completed_at AS completedAt FROM sync_runs ORDER BY id DESC LIMIT 1").get() as
    { status: string; startedAt: string; completedAt: string | null } | undefined;
  const items = db.prepare("SELECT status, execution_status AS executionStatus, raw_json AS rawJson FROM items").all() as
    Array<{ status: string | null; executionStatus: string | null; rawJson: string }>;
  // Nothing synced yet is a starting point, not a fault (B21).
  const freshInstall = !latestSync && !items.length && transactions === 0;
  if (!latestSync) {
    checks.push(check("sync.latest", "warning", "No synchronization has been recorded", undefined, "Run saldo sync when you are ready to import Pluggy data."));
  } else if (latestSync.status === "running") {
    // A sync holds a lock file beside the database while it runs. A running
    // row with no live holder was interrupted; the next sync marks it failed.
    checks.push(liveSyncLockHolder(ledgerFile(db), db.name)
      ? check("sync.latest", "warning", "A synchronization is in progress", { startedAt: latestSync.startedAt }, "Run doctor again when it finishes.")
      : check("sync.latest", "fail", "The latest synchronization was interrupted before it finished; it imported nothing", { startedAt: latestSync.startedAt }, "Run saldo sync again."));
  } else if (latestSync.status === "failed") {
    checks.push(check("sync.latest", "fail", "The latest synchronization failed", { completedAt: latestSync.completedAt }, "Resolve the sync error and run saldo sync again."));
  } else {
    const completedAt = parseDate(latestSync.completedAt);
    if (!completedAt) {
      checks.push(check("sync.latest", "fail", "The latest completed synchronization has no valid completion time", undefined, "Inspect the sync log before trusting freshness."));
    } else {
      const age = now.valueOf() - completedAt.valueOf();
      checks.push(age > 48 * 60 * 60 * 1000
        ? check("sync.latest", "warning", `The latest synchronization completed ${formatAge(age)} ago`, { completedAt: latestSync.completedAt }, "Run saldo sync to refresh local data." )
        : check("sync.latest", "pass", `The latest synchronization completed ${formatAge(age)} ago`, { completedAt: latestSync.completedAt }));
    }
  }

  if (!items.length) {
    checks.push(check("items.local_state", freshInstall ? "warning" : "fail", freshInstall ? "No Pluggy Items are stored yet" : "No Pluggy Items are stored locally", undefined, "Configure Item IDs and run saldo sync."));
  } else {
    let healthy = 0, partial = 0, unhealthy = 0;
    for (const item of items) {
      if (item.status === "UPDATED" && item.executionStatus === "SUCCESS") { healthy += 1; continue; }
      if (item.executionStatus === "PARTIAL_SUCCESS") {
        try {
          const raw = JSON.parse(item.rawJson) as { statusDetail?: { transactions?: { isUpdated?: boolean } } };
          if (raw.statusDetail?.transactions?.isUpdated) { partial += 1; continue; }
        } catch { /* count as unhealthy */ }
      }
      unhealthy += 1;
    }
    checks.push(unhealthy > 0
      ? check("items.local_state", "fail", `${unhealthy} of ${items.length} stored Items do not show a successful transaction update`, { healthy, partial, unhealthy }, "Run saldo doctor --online to inspect current Pluggy Item state.")
      : partial > 0
        ? check("items.local_state", "warning", `${partial} of ${items.length} stored Items completed partially, with transactions reported as updated`, { healthy, partial })
        : check("items.local_state", "pass", `All ${items.length} stored Items show successful updates`));
  }

  checks.push(transactions > 0
    ? check("transactions.available", "pass", `${transactions} imported transactions are available`)
    : check("transactions.available", freshInstall ? "warning" : "fail", freshInstall ? "No transactions have been imported yet" : "No imported transactions are available", undefined, "Run saldo sync after confirming the connected Items are healthy."));

  const overrides = count(db, "SELECT COUNT(*) AS count FROM transaction_overrides");
  const orphanOverrides = count(db, "SELECT COUNT(*) AS count FROM transaction_overrides o LEFT JOIN transactions t ON t.id=o.transaction_id WHERE t.id IS NULL");
  checks.push(orphanOverrides === 0
    ? check("overrides.integrity", "pass", `All ${overrides} classification overrides are attached to imported transactions`, { overrides })
    : check("overrides.integrity", "fail", `${orphanOverrides} classification override${orphanOverrides === 1 ? " is" : "s are"} detached from imported transactions`, { overrides, orphaned: orphanOverrides }, "Preserve the overrides and restore their matching Pluggy transactions before editing classifications."));

  const missingCategories = count(db, `
    SELECT COUNT(*) AS count FROM (
      SELECT DISTINCT category_name FROM transactions WHERE trim(COALESCE(category_name,'')) <> ''
      UNION SELECT DISTINCT category_name FROM transaction_overrides WHERE trim(COALESCE(category_name,'')) <> ''
    ) used LEFT JOIN categories c ON c.name=used.category_name COLLATE NOCASE WHERE c.name IS NULL
  `);
  checks.push(missingCategories === 0
    ? check("categories.integrity", "pass", "Every used category exists in the canonical category list")
    : check("categories.integrity", "fail", `${missingCategories} used categor${missingCategories === 1 ? "y is" : "ies are"} missing from the canonical list`, { missing: missingCategories }, "Open Saldo with the current build to restore canonical category entries."));

  const invalidEnrichments = count(db, `
    SELECT COUNT(*) AS count FROM transaction_enrichments e
    LEFT JOIN enrichment_rows r ON r.id=e.enrichment_row_id
    WHERE r.id IS NULL OR r.status<>'matched' OR r.transaction_id<>e.transaction_id
  `);
  checks.push(invalidEnrichments === 0
    ? check("enrichments.integrity", "pass", "Active enrichments are attached to confirmed matches")
    : check("enrichments.integrity", "fail", `${invalidEnrichments} active enrichment${invalidEnrichments === 1 ? " is" : "s are"} inconsistent`, { inconsistent: invalidEnrichments }, "Review or remove the affected enrichment import."));

  // Sync keeps accounts and investments that a response omits. One stamped
  // before its Item's latest sync was not returned by that sync.
  const missingFromSource = db.prepare(`SELECT
      (SELECT COUNT(*) FROM accounts a JOIN items i ON i.id=a.item_id WHERE a.synced_at < i.synced_at) AS accounts,
      (SELECT COUNT(*) FROM investments v JOIN items i ON i.id=v.item_id WHERE v.synced_at < i.synced_at) AS investments`)
    .get() as { accounts: number; investments: number };
  const missingTotal = missingFromSource.accounts + missingFromSource.investments;
  checks.push(missingTotal === 0
    ? check("sync.missing_from_source", "pass", "Every stored account and investment was returned by its Item's latest sync")
    : check("sync.missing_from_source", "warning", `${missingFromSource.accounts} account${missingFromSource.accounts === 1 ? "" : "s"} and ${missingFromSource.investments} investment${missingFromSource.investments === 1 ? "" : "s"} were not returned by their Item's latest sync`, { ...missingFromSource }, "Their history is kept. Check the connection in Pluggy; remove the rows yourself only if the account or investment was closed."));

  const hasDetachedOverlays = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='detached_overlays'").get() !== undefined;
  const detachedOverlays = hasDetachedOverlays
    ? db.prepare("SELECT COUNT(*) AS detached, COUNT(DISTINCT transaction_id) AS transactions FROM detached_overlays WHERE restored_at IS NULL").get() as { detached: number; transactions: number }
    : { detached: 0, transactions: 0 };
  checks.push(detachedOverlays.detached === 0
    ? check("overlays.detached", "pass", "No user decisions are archived for transactions removed by sync")
    : check("overlays.detached", "warning", `${detachedOverlays.detached} user decision${detachedOverlays.detached === 1 ? " is" : "s are"} archived for ${detachedOverlays.transactions} transaction${detachedOverlays.transactions === 1 ? "" : "s"} that sync removed`, { ...detachedOverlays }, "They are restored automatically if Pluggy returns the same transaction IDs; otherwise review them in detached_overlays."));

  // Never a failure: candidates wait for the owner's review (T3.C12).
  const candidates = reattachmentSummary(db);
  const openCandidates = candidates.ready + candidates.ambiguous;
  checks.push(openCandidates === 0
    ? check("overlays.reattachment", "pass", "No archived decisions are waiting to be re-attached to a re-issued transaction")
    : check("overlays.reattachment", "warning", `${openCandidates} re-attachment candidate${openCandidates === 1 ? "" : "s"} for archived decisions${candidates.ambiguous ? `, ${candidates.ambiguous} competing for the same transaction` : ""}`, { ready: candidates.ready, ambiguous: candidates.ambiguous },
      "Review them with saldo reattach list; draft the ones you accept with saldo reattach draft and apply the batch. Nothing is re-attached automatically."));

  const detachedHistory = count(db, "SELECT COUNT(*) AS count FROM change_batch_items i LEFT JOIN transactions t ON t.id=i.transaction_id WHERE t.id IS NULL");
  checks.push(detachedHistory === 0
    ? check("changes.history", "pass", "Audited transaction changes still reference imported transactions")
    : check("changes.history", "warning", `${detachedHistory} historical change record${detachedHistory === 1 ? " references" : "s reference"} transactions no longer imported`, { detached: detachedHistory }, "Keep these audit records; a deep Pluggy audit can determine whether the source transactions still exist."));

  return checks;
}

/** The config.pluggy check for resolved settings. */
function pluggyConfigCheck(settings: PluggySettings, required: boolean): DoctorCheck {
  if (settings.configError && !settings.credentialsFromEnvironment) {
    return check("config.pluggy", "fail", `Pluggy configuration is invalid: ${settings.configError}`, undefined, "Run saldo sync --check-config and correct the private credential file.");
  }
  if (settings.itemError) {
    return check("config.pluggy", "fail", `Pluggy configuration is invalid: ${settings.itemError}`, undefined, "Replace the configured Item IDs with the exact Pluggy Item IDs.");
  }
  const itemIds = settings.itemIds;
  if (!itemIds.length) {
    return check("config.pluggy", required ? "fail" : "warning", "No Pluggy Item IDs are configured or stored locally", undefined, "Add PLUGGY_ITEM_IDS to the private config or complete an initial sync.");
  }
  if (settings.apiKey) return check("config.pluggy", "pass", `Pluggy access is configured for ${itemIds.length} Item${itemIds.length === 1 ? "" : "s"} using an environment API key`);
  if (settings.clientId && settings.clientSecret) return check("config.pluggy", "pass", `Private Pluggy credentials and ${itemIds.length} Item ID${itemIds.length === 1 ? " are" : "s are"} configured`);
  return check("config.pluggy", required ? "fail" : "warning", "Pluggy credentials are not available", undefined, "Set environment credentials or create the private Pluggy config with mode 600.");
}

function inspectRemoteItem(item: Record<string, unknown>): "healthy" | "partial" | "unhealthy" {
  if (item.status === "UPDATED" && item.executionStatus === "SUCCESS") return "healthy";
  if (item.executionStatus === "PARTIAL_SUCCESS") {
    const detail = item.statusDetail as { transactions?: { isUpdated?: boolean } } | undefined;
    if (detail?.transactions?.isUpdated) return "partial";
  }
  return "unhealthy";
}

async function inspectOnline(
  db: SqliteDatabase,
  client: PluggyClient,
  itemIds: string[],
  now: Date,
): Promise<{ checks: DoctorCheck[]; snapshot?: RemoteSnapshot }> {
  const checks: DoctorCheck[] = [];
  const localItemIds = new Set((db.prepare("SELECT id FROM items").all() as Array<{ id: string }>).map((row) => row.id));
  const targetItemIds = new Set(itemIds);
  const missingLocalItems = itemIds.filter((id) => !localItemIds.has(id)).length;
  const untargetedLocalItems = [...localItemIds].filter((id) => !targetItemIds.has(id)).length;
  checks.push(missingLocalItems > 0
    ? check("pluggy.items.coverage", "fail", `${missingLocalItems} configured Pluggy Item${missingLocalItems === 1 ? " is" : "s are"} missing locally`, { configured: itemIds.length, local: localItemIds.size, missingLocal: missingLocalItems }, "Run saldo sync after verifying the configured Item IDs.")
    : untargetedLocalItems > 0
      ? check("pluggy.items.coverage", "warning", `${untargetedLocalItems} local Item${untargetedLocalItems === 1 ? " is" : "s are"} not included in the active configuration`, { configured: itemIds.length, local: localItemIds.size, untargetedLocal: untargetedLocalItems }, "Add every active Item ID to the private Pluggy configuration.")
      : check("pluggy.items.coverage", "pass", `The active configuration covers all ${itemIds.length} local Items`));

  const items: Array<Record<string, unknown>> = [];
  let itemFetchErrors = 0;
  for (const itemId of itemIds) {
    try {
      const item = await client.get(`/items/${encodeURIComponent(itemId)}`);
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid Item response");
      items.push(item as Record<string, unknown>);
    } catch { itemFetchErrors += 1; }
  }
  if (itemFetchErrors) {
    checks.push(check("pluggy.items.reachable", "fail", `${itemFetchErrors} of ${itemIds.length} configured Items could not be retrieved`, { retrieved: items.length, failed: itemFetchErrors }, "Verify the Item IDs, credentials, and connector state."));
  } else {
    checks.push(check("pluggy.items.reachable", "pass", `All ${items.length} configured Items are reachable`));
  }

  let healthy = 0, partial = 0, unhealthy = 0;
  for (const item of items) {
    const state = inspectRemoteItem(item);
    if (state === "healthy") healthy += 1;
    else if (state === "partial") partial += 1;
    else unhealthy += 1;
  }
  checks.push(unhealthy > 0
    ? check("pluggy.items.fresh", "fail", `${unhealthy} Pluggy Item${unhealthy === 1 ? " does" : "s do"} not report a successful transaction update`, { healthy, partial, unhealthy }, "Resolve connector, consent, credential, or MFA errors before trusting completeness.")
    : partial > 0
      ? check("pluggy.items.fresh", "warning", `${partial} Items completed partially but report transactions as updated`, { healthy, partial })
      : check("pluggy.items.fresh", "pass", `All ${healthy} Pluggy Items report successful updates`));

  const expirations = items.map((item) => parseDate(item.consentExpiresAt)).filter((value): value is Date => Boolean(value));
  const expired = expirations.filter((value) => value.valueOf() <= now.valueOf()).length;
  const expiring = expirations.filter((value) => value.valueOf() > now.valueOf() && value.valueOf() - now.valueOf() < 30 * 86_400_000).length;
  checks.push(expired > 0
    ? check("pluggy.consents", "fail", `${expired} Pluggy consent${expired === 1 ? " has" : "s have"} expired`, { expired, expiringSoon: expiring }, "Reconnect the affected Item to renew consent.")
    : expiring > 0
      ? check("pluggy.consents", "warning", `${expiring} Pluggy consent${expiring === 1 ? " expires" : "s expire"} within 30 days`, { expiringSoon: expiring }, "Plan to renew the affected consent before it expires.")
      : check("pluggy.consents", "pass", "No Pluggy consents are expired or expiring within 30 days"));

  const accounts: Array<Record<string, unknown>> = [];
  let accountFetchErrors = 0;
  for (const item of items) {
    if (typeof item.id !== "string") { accountFetchErrors += 1; continue; }
    try { accounts.push(...(await client.listResults("/accounts", { itemId: item.id })).filter(isObject)); } catch { accountFetchErrors += 1; }
  }
  if (accountFetchErrors) {
    checks.push(check("pluggy.accounts.complete", "fail", `Accounts could not be retrieved for ${accountFetchErrors} Item${accountFetchErrors === 1 ? "" : "s"}`, undefined, "Retry after the Items finish updating."));
    return { checks };
  }
  const remoteAccountIds = new Set(accounts.map((account) => account.id).filter((id): id is string => typeof id === "string"));
  const localAccountIds = new Set((db.prepare("SELECT id FROM accounts").all() as Array<{ id: string }>).map((row) => row.id));
  const missingLocalAccounts = [...remoteAccountIds].filter((id) => !localAccountIds.has(id)).length;
  const extraLocalAccounts = [...localAccountIds].filter((id) => !remoteAccountIds.has(id)).length;
  checks.push(missingLocalAccounts > 0
    ? check("pluggy.accounts.complete", "fail", `${missingLocalAccounts} Pluggy account${missingLocalAccounts === 1 ? " is" : "s are"} missing locally`, { pluggy: remoteAccountIds.size, local: localAccountIds.size, missingLocal: missingLocalAccounts }, "Run a scoped sync after the affected Items are healthy.")
    : extraLocalAccounts > 0
      ? check("pluggy.accounts.complete", "warning", `${extraLocalAccounts} local account${extraLocalAccounts === 1 ? " is" : "s are"} no longer returned by Pluggy`, { pluggy: remoteAccountIds.size, local: localAccountIds.size, localOnly: extraLocalAccounts }, "Preserve historical data and review whether the account connection was removed.")
      : check("pluggy.accounts.complete", "pass", `Pluggy and Saldo contain the same ${remoteAccountIds.size} accounts`));
  // A comparison over some of the Items would call the others' rows stale
  // or missing, so it needs every configured Item (B15).
  return itemFetchErrors ? { checks } : { checks, snapshot: { items, accounts } };
}

function normalizedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizedJson);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, normalizedJson(child)]));
  return value ?? null;
}

function categoryFields(value: unknown, explicitId: unknown): { categoryId: unknown; categoryName: unknown } {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    return { categoryId: object.id ?? explicitId ?? null, categoryName: object.description ?? object.name ?? null };
  }
  return { categoryId: explicitId ?? null, categoryName: typeof value === "string" ? value : null };
}

function remoteProjection(transaction: Record<string, unknown>, accountId: string): Record<string, unknown> {
  const category = categoryFields(transaction.category, transaction.categoryId);
  return normalizedJson({
    accountId: transaction.accountId ?? accountId,
    billId: pluggyBillId(transaction) ?? null,
    date: transaction.date ?? null,
    description: transaction.description ?? null,
    descriptionRaw: transaction.descriptionRaw ?? null,
    amount: transaction.amount ?? null,
    currencyCode: transaction.currencyCode ?? transaction.currency ?? null,
    ...category,
    transactionType: transaction.type ?? null,
    operationType: transaction.operationType ?? null,
    status: transaction.status ?? null,
    paymentData: transaction.paymentData ?? null,
  }) as Record<string, unknown>;
}

function parseStoredJson(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try { return JSON.parse(value); } catch { return null; }
}

function localProjection(row: Record<string, unknown>): Record<string, unknown> {
  return normalizedJson({
    accountId: row.accountId,
    billId: row.billId ?? null,
    date: row.date ?? null,
    description: row.description ?? null,
    descriptionRaw: row.descriptionRaw ?? null,
    amount: row.amount ?? null,
    currencyCode: row.currencyCode ?? null,
    categoryId: row.categoryId ?? null,
    categoryName: row.categoryName ?? null,
    transactionType: row.transactionType ?? null,
    operationType: row.operationType ?? null,
    status: row.status ?? null,
    paymentData: parseStoredJson(row.paymentDataJson),
  }) as Record<string, unknown>;
}

export function comparePluggyTransactions(
  db: SqliteDatabase,
  remoteByAccount: Map<string, Array<Record<string, unknown>>>,
): DoctorCheck[] {
  const localRows = db.prepare(`
    SELECT id, account_id AS accountId, bill_id AS billId, transaction_date AS date,
      description, description_raw AS descriptionRaw, amount, currency_code AS currencyCode,
      category_id AS categoryId, category_name AS categoryName, transaction_type AS transactionType,
      operation_type AS operationType, status, payment_data_json AS paymentDataJson
    FROM transactions
  `).all() as Array<Record<string, unknown> & { id: string; accountId: string; date: string | null }>;
  const local = new Map(localRows.map((row) => [row.id, row]));
  const remote = new Map<string, { accountId: string; transaction: Record<string, unknown> }>();
  const remoteMinDate = new Map<string, string>();
  let duplicates = 0;
  for (const [accountId, transactions] of remoteByAccount) {
    for (const transaction of transactions) {
      if (typeof transaction.id !== "string") continue;
      if (remote.has(transaction.id)) duplicates += 1;
      remote.set(transaction.id, { accountId, transaction });
      if (typeof transaction.date === "string") {
        const date = transaction.date.slice(0, 10), current = remoteMinDate.get(accountId);
        if (!current || date < current) remoteMinDate.set(accountId, date);
      }
    }
  }

  const missing = [...remote.keys()].filter((id) => !local.has(id));
  const mismatched: string[] = [];
  const mismatchFields = new Map<string, number>();
  for (const [id, value] of remote) {
    const row = local.get(id);
    if (!row) continue;
    const localValue = localProjection(row), remoteValue = remoteProjection(value.transaction, value.accountId);
    const fields = Object.keys(remoteValue).filter((field) => JSON.stringify(localValue[field]) !== JSON.stringify(remoteValue[field]));
    if (fields.length) {
      mismatched.push(id);
      for (const field of fields) mismatchFields.set(field, (mismatchFields.get(field) ?? 0) + 1);
    }
  }
  const remoteAccountIds = new Set(remoteByAccount.keys());
  const stale = localRows.filter((row) => {
    if (!remoteAccountIds.has(row.accountId) || remote.has(row.id) || typeof row.date !== "string") return false;
    const minDate = remoteMinDate.get(row.accountId);
    return Boolean(minDate && row.date.slice(0, 10) >= minDate);
  }).map((row) => row.id);
  const overrides = count(db, "SELECT COUNT(*) AS count FROM transaction_overrides");

  return [
    duplicates === 0
      ? check("pluggy.transactions.unique", "pass", "Pluggy returned unique transaction IDs across all accounts")
      : check("pluggy.transactions.unique", "fail", `Pluggy returned ${duplicates} duplicate transaction ID${duplicates === 1 ? "" : "s"}`, { duplicates }, "Retry the audit and contact Pluggy if duplicate IDs persist."),
    missing.length === 0
      ? check("pluggy.transactions.complete", "pass", `All ${remote.size} transactions currently returned by Pluggy exist locally`, { pluggy: remote.size, overridesIgnored: overrides })
      : check("pluggy.transactions.complete", "fail", `${missing.length} Pluggy transaction${missing.length === 1 ? " is" : "s are"} missing locally`, { pluggy: remote.size, missing: missing.length, sampleTransactionIds: missing.slice(0, 10), overridesIgnored: overrides }, "Run a scoped reconciliation after confirming Item freshness."),
    stale.length === 0
      ? check("pluggy.transactions.stale", "pass", "No stale local transactions were found inside Pluggy's returned history windows")
      : check("pluggy.transactions.stale", "fail", `${stale.length} local transaction${stale.length === 1 ? " is" : "s are"} absent from Pluggy inside the audited history windows`, { stale: stale.length, sampleTransactionIds: stale.slice(0, 10) }, "Review and reconcile these IDs without deleting older archived history."),
    mismatched.length === 0
      ? check("pluggy.transactions.fields", "pass", "All shared transactions match Pluggy's imported source fields")
      : check("pluggy.transactions.fields", "fail", `${mismatched.length} shared transaction${mismatched.length === 1 ? " has" : "s have"} stale imported fields`, {
          mismatched: mismatched.length,
          fields: Object.fromEntries([...mismatchFields].sort((a, b) => b[1] - a[1])),
          sampleTransactionIds: mismatched.slice(0, 10),
          overridesIgnored: overrides,
        }, "Refresh the imported rows; classification overrides are separate and should remain unchanged."),
  ];
}

function report(mode: DoctorMode, checkedAt: string, checks: DoctorCheck[]): DoctorReport {
  const summary = {
    passed: checks.filter((entry) => entry.status === "pass").length,
    warnings: checks.filter((entry) => entry.status === "warning").length,
    failed: checks.filter((entry) => entry.status === "fail").length,
    skipped: checks.filter((entry) => entry.status === "skipped").length,
  };
  return { healthy: summary.failed === 0, mode, checkedAt, checks, summary };
}

export async function diagnoseSaldo(options: DoctorOptions = {}): Promise<DoctorReport> {
  const mode = options.mode ?? "online", now = options.now ?? new Date(), checks: DoctorCheck[] = [];
  const databasePath = options.databasePath ?? config.databasePath;
  if (options.readOnly) checks.push(check("mode.read_only", "pass", `Read-only mode is on (turned on by ${options.readOnly}); commands that write to the ledger are refused`));
  let db: SqliteDatabase;
  try {
    db = openReadOnlyDatabase(databasePath);
    checks.push(check("database.access", "pass", "The Saldo database opened in read-only mode"));
  } catch {
    checks.push(check("database.access", "fail", "The Saldo database could not be opened in read-only mode", undefined, "Verify that the database exists and is readable."));
    checks.push(check("doctor.remaining", "skipped", "Remaining checks require a readable Saldo database"));
    return report(mode, now.toISOString(), checks);
  }

  try {
    checks.push(...runLocalDoctor(db, now, options.migrations, options.checks));
    const environment = options.environment ?? process.env;
    const localItemIds = (db.prepare("SELECT id FROM items").all() as Array<{ id: string }>).map((row) => row.id);
    const configFile = options.configFile ? path.resolve(options.configFile) : defaultPluggyConfigFile(environment);
    const settings = resolvePluggySettings({ environment, configFile, fallbackItemIds: () => localItemIds });
    const configCheck = pluggyConfigCheck(settings, mode !== "local");
    checks.push(configCheck);
    if (mode === "local") return report(mode, now.toISOString(), checks);
    if (configCheck.status === "fail") {
      checks.push(check("pluggy.online", "skipped", "Online checks require valid Pluggy configuration"));
      return report(mode, now.toISOString(), checks);
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    let apiKey: string;
    try {
      apiKey = await authenticate(settings, { fetchImpl });
      checks.push(check("pluggy.authentication", "pass", "Pluggy authentication succeeded"));
    } catch (error) {
      checks.push(check("pluggy.authentication", "fail", error instanceof Error ? error.message : "Pluggy authentication failed", undefined, "Verify private credentials and network access."));
      checks.push(check("pluggy.online", "skipped", "Remaining online checks require Pluggy authentication"));
      return report(mode, now.toISOString(), checks);
    }

    const client = new PluggyClient({ apiKey, fetchImpl, ...(options.sleep ? { sleep: options.sleep } : {}) });
    const online = await inspectOnline(db, client, settings.itemIds, now);
    checks.push(...online.checks);
    if (mode !== "deep") return report(mode, now.toISOString(), checks);
    if (!online.snapshot) {
      checks.push(check("pluggy.transactions.audit", "skipped", "Deep transaction checks require complete Item and account retrieval"));
      return report(mode, now.toISOString(), checks);
    }

    const remoteByAccount = new Map<string, Array<Record<string, unknown>>>();
    let transactionFetchErrors = 0;
    for (const account of online.snapshot.accounts) {
      if (typeof account.id !== "string") { transactionFetchErrors += 1; continue; }
      try { remoteByAccount.set(account.id, (await client.transactionResults(account.id)).filter(isObject)); } catch { transactionFetchErrors += 1; }
    }
    if (transactionFetchErrors) {
      checks.push(check("pluggy.transactions.audit", "fail", `Transactions could not be fully retrieved for ${transactionFetchErrors} account${transactionFetchErrors === 1 ? "" : "s"}`, undefined, "Retry when Pluggy and the affected connectors are healthy."));
    } else {
      checks.push(check("pluggy.transactions.audit", "pass", `All cursor pages were retrieved for ${remoteByAccount.size} accounts`));
      checks.push(...comparePluggyTransactions(db, remoteByAccount));
    }
    return report(mode, now.toISOString(), checks);
  } finally {
    db.close();
  }
}

export function formatDoctorReport(value: DoctorReport): string {
  const labels: Record<DoctorCheckStatus, string> = { pass: "PASS", warning: "WARN", fail: "FAIL", skipped: "SKIP" };
  const lines = [`Saldo doctor (${value.mode})`, ""];
  for (const entry of value.checks) {
    lines.push(`[${labels[entry.status]}] ${entry.id}: ${entry.summary}`);
    if (entry.remediation && entry.status !== "pass") lines.push(`       ${entry.remediation}`);
  }
  lines.push("", `${value.healthy ? "Healthy" : "Problems found"}: ${value.summary.passed} passed, ${value.summary.warnings} warnings, ${value.summary.failed} failed, ${value.summary.skipped} skipped`);
  return lines.join("\n");
}
