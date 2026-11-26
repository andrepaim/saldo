import type { Command } from "commander";
import fs from "node:fs";
import { config } from "../config.js";
import type { SqliteDatabase } from "../database.js";
import { SaldoError, validationError } from "../errors.js";
import { authenticate, checkPluggyConfig, defaultPluggyConfigFile, parsePythonJson, PluggyClient, PluggyConfigError, PluggyError, resolvePluggySettings, type PluggySettings } from "../pluggy.js";
import { createReattachmentBatch } from "../changes.js";
import { dismissReattachmentCandidate, listReattachmentCandidates } from "../reattachment.js";
import { backupLedger, formatCounts, knownItemIds, runSync, type SyncResult } from "../sync.js";
import { confirm, print, promptHidden, promptVisible } from "./output.js";

/** `saldo sync`, incremental by default and a full reconcile with --full.
 * Credentials come from the environment, the private config file, or a
 * terminal prompt, never from arguments. */

export interface SyncCommandDeps {
  fetchImpl?: typeof fetch;
  environment?: NodeJS.ProcessEnv;
  /** Asks for missing credentials; the default prompts on a terminal. */
  promptCredentials?: (missing: { clientId: boolean; clientSecret: boolean }) => Promise<{ clientId?: string; clientSecret?: string }>;
  /** Interrupts the run; the default listens for SIGINT and SIGTERM. */
  signal?: AbortSignal;
  write?: (text: string) => void;
  writeError?: (text: string) => void;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

interface Context { db: () => SqliteDatabase; databasePath: string; json: boolean; deps: SyncCommandDeps }

const isoDate = (label: string) => (value: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const parsed = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  if (!parsed || parsed.toISOString().slice(0, 10) !== value) throw validationError(`${label} must use YYYY-MM-DD, received: ${value}`);
  return value;
};
const lookback = (value: string) => {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed < 4) throw validationError(`--lookback-days must be a whole number of at least 4, received: ${value}`);
  return parsed;
};
const collect = (value: string, previous: string[]) => [...previous, value];

async function defaultPromptCredentials(missing: { clientId: boolean; clientSecret: boolean }) {
  if (!process.stdin.isTTY) throw validationError("Pluggy credentials are not configured. Put PLUGGY_CLIENT_ID and PLUGGY_CLIENT_SECRET in the private Pluggy config (mode 600) or the environment.");
  return {
    ...(missing.clientId ? { clientId: (await promptVisible("Pluggy client ID: ")).trim() } : {}),
    ...(missing.clientSecret ? { clientSecret: (await promptHidden("Pluggy client secret: ")).trim() } : {}),
  };
}

function settingsFor(context: Context, options: { itemIds: string[]; configFile: string }): PluggySettings {
  const settings = resolvePluggySettings({
    environment: context.deps.environment ?? process.env, configFile: options.configFile, itemIds: options.itemIds,
    fallbackItemIds: () => knownItemIds(context.db()),
  });
  if (settings.itemError) throw validationError(settings.itemError);
  // The file is needed unless the Item IDs and the credentials both came
  // from arguments or the environment.
  const needsFile = !(settings.itemIdSource === "arguments" || settings.itemIdSource === "environment") || !settings.credentialsFromEnvironment;
  if (settings.configError && needsFile) throw validationError(`Pluggy config is invalid: ${settings.configError}`);
  if (!settings.itemIds.length) throw validationError("No Item IDs found; pass --item-id, set PLUGGY_ITEM_IDS, or add PLUGGY_ITEM_IDS to the private Pluggy config.");
  return settings;
}

async function apiKeyFor(context: Context, settings: PluggySettings, signal: AbortSignal): Promise<string> {
  let { clientId, clientSecret } = settings;
  if (!settings.apiKey && (!clientId || !clientSecret)) {
    const prompted = await (context.deps.promptCredentials ?? defaultPromptCredentials)({ clientId: !clientId, clientSecret: !clientSecret });
    clientId ||= prompted.clientId; clientSecret ||= prompted.clientSecret;
    if (!clientId || !clientSecret) throw validationError("The Pluggy client ID and client secret cannot be empty.");
  }
  try {
    return await authenticate({ apiKey: settings.apiKey, clientId, clientSecret }, { fetchImpl: context.deps.fetchImpl, signal });
  } catch (error) { throw failure(error, "Pluggy authentication failed"); }
}

/** A sync error as the CLI reports it: the code, status and endpoint, never a body. */
function failure(error: unknown, prefix = "Sync failed"): SaldoError {
  if (error instanceof SaldoError) return error;
  if (error instanceof PluggyError && error.code === "INTERRUPTED") return new SaldoError("INTERRUPTED", "Sync interrupted; nothing was imported.", 130);
  if (error instanceof PluggyError) return new SaldoError("UNEXPECTED_ERROR", `${prefix}: ${error.message}`, 1, 500, { code: error.code, ...(error.status ? { status: error.status } : {}) });
  const code = (error as { code?: unknown })?.code;
  return new SaldoError("UNEXPECTED_ERROR", `${prefix}${typeof code === "string" ? ` (${code})` : ""}.`, 1);
}

/** Run with SIGINT and SIGTERM turned into an abort, so the run is recorded
 * as interrupted and the lock released before the process exits. */
async function interruptible<T>(deps: SyncCommandDeps, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (deps.signal) return work(deps.signal);
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try { return await work(controller.signal); } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

const clientFor = (context: Context, apiKey: string, signal: AbortSignal) =>
  new PluggyClient({ apiKey, fetchImpl: context.deps.fetchImpl, signal, parseJson: parsePythonJson, ...(context.deps.sleep ? { sleep: context.deps.sleep } : {}) });

function summary(result: SyncResult, databasePath: string): string[] {
  return [`Synchronized ${result.itemIds.length} Pluggy item(s) into ${databasePath}`, `  mode: ${result.mode}`, ...formatCounts(result.counts)];
}

export interface SyncCommandOptions {
  itemIds: string[]; lookbackDays: number; since?: string; configFile?: string; checkConfig?: boolean; yes?: boolean;
  /** Refetch everything Pluggy serves and reconcile by ID, after a private backup. */
  full?: boolean;
  /** Where --full writes its backup (default: SALDO_BACKUP_DIR, else backups in SALDO_HOME). */
  backupDir?: string;
}

export interface SyncCommandResult extends SyncResult { backup?: string }

export async function syncCommand(context: Context, options: SyncCommandOptions): Promise<SyncCommandResult | null> {
  const write = context.deps.write ?? ((text) => process.stdout.write(text));
  const note = context.json ? (context.deps.writeError ?? ((text) => process.stderr.write(text))) : write;
  const environment = context.deps.environment ?? process.env;
  const configFile = options.configFile ?? defaultPluggyConfigFile(environment);
  if (options.checkConfig) {
    let values: Record<string, string>;
    try { values = checkPluggyConfig(configFile); } catch (error) {
      throw validationError(error instanceof PluggyConfigError ? error.message : "Pluggy config could not be read");
    }
    const itemIds = values.PLUGGY_ITEM_IDS ? values.PLUGGY_ITEM_IDS.split(",") : [];
    if (context.json) print({ valid: true, configFile, itemIds }, true);
    else write(`Pluggy config is valid: ${configFile}\n${itemIds.length ? `Item IDs configured: ${itemIds.join(",")}\n` : ""}`);
    return null;
  }
  if (options.full && options.since) throw validationError("Use either --full or --since, not both.");

  // Checked before the database is opened, which creates it.
  const existed = context.databasePath !== ":memory:" && fs.existsSync(context.databasePath);
  const settings = settingsFor(context, { itemIds: options.itemIds, configFile });
  note(`Database: ${context.databasePath}\nItems: ${settings.itemIds.length}\n`);
  if (options.full) note("Transaction window: everything Pluggy serves; older stored history is kept\n");
  else note(options.since ? `Transaction window: from ${options.since}\n` : `Transaction window: last successful sync minus ${options.lookbackDays} days\n`);

  await confirm(options.full ? `Back up ${context.databasePath}, then refetch everything Pluggy serves and reconcile it` : "Incrementally sync now", Boolean(options.yes), context.json);

  let backup: string | undefined;
  const result = await interruptible(context.deps, async (signal) => {
    // Authenticate first: a bad credential must not cost a backup.
    const apiKey = await apiKeyFor(context, settings, signal);
    if (options.full && existed) {
      backup = await backupLedger(context.db(), { directory: options.backupDir ?? environment.SALDO_BACKUP_DIR ?? `${config.saldoHome}/backups`, itemIds: settings.itemIds });
      note(`Backup: ${backup}\n`);
    }
    try {
      return await runSync({ db: context.db(), client: clientFor(context, apiKey, signal), itemIds: settings.itemIds, incremental: !options.full, lookbackDays: options.lookbackDays, since: options.since ?? null, signal });
    } catch (error) { throw failure(error, options.full ? "Full sync failed; the database was not changed" : "Sync failed"); }
  });
  if (context.json) print({ database: context.databasePath, runId: result.runId, itemIds: result.itemIds, mode: result.mode, counts: result.counts, ...(backup ? { backup } : {}) }, true);
  else write(`${summary(result, context.databasePath).join("\n")}\n${backup ? "Remove the backup once the dashboard looks right.\n" : ""}`);
  return { ...result, ...(backup ? { backup } : {}) };
}

/** Register `sync`, and `reattach` for the candidates it records. */
export function registerSyncCommands(program: Command, cli: { db: (command?: Command) => SqliteDatabase; json: (command: Command) => boolean }, deps: SyncCommandDeps = {}) {
  const context = (command: Command): Context => ({
    db: () => cli.db(command), databasePath: command.optsWithGlobals().database ?? config.databasePath, json: cli.json(command), deps,
  });
  program.command("sync").description("incrementally sync from Pluggy (fetches first, then writes in one short transaction)")
    .option("--item-id <id>", "sync this Item; repeat for several (replaces PLUGGY_ITEM_IDS and the config's IDs)", collect, [])
    .option("--lookback-days <n>", "reconcile this many days before the last successful sync (minimum 4)", lookback, 7)
    .option("--since <date>", "reconcile from this date instead (YYYY-MM-DD)", isoDate("--since"))
    .option("--full", "back up, then refetch everything Pluggy serves and reconcile by ID; history older than what Pluggy returns is kept")
    .option("--config <path>", "Pluggy credential file (default: PLUGGY_CONFIG_FILE, else pluggy_config in SALDO_HOME)")
    .option("--check-config", "validate the credential file without connecting")
    .option("-y, --yes", "skip the confirmation prompt")
    .action(async (options, command) => {
      await syncCommand(context(command), { itemIds: options.itemId, lookbackDays: options.lookbackDays, since: options.since, full: options.full, configFile: options.config, checkConfig: options.checkConfig, yes: options.yes });
    });
  registerReattachCommands(program, cli);
}

const candidateId = (value: string) => {
  if (!/^[1-9]\d*$/.test(value)) throw validationError(`Candidate IDs are whole numbers, received: ${value}`);
  return Number(value);
};

/** Register `reattach`: review the re-attachment candidates sync records and
 * draft audited batches from them. Applying and undoing go through `batch`. */
export function registerReattachCommands(program: Command, cli: { db: (command?: Command) => SqliteDatabase; json: (command: Command) => boolean }) {
  const reattach = program.command("reattach").description("review corrections sync could re-attach to a transaction the bank re-issued");
  reattach.command("list").description("list re-attachment candidates by ID (open ones unless --all)")
    .option("--all", "include dismissed and applied candidates")
    .action((options, command) => print(listReattachmentCandidates(cli.db(command), { all: options.all }), cli.json(command)));
  reattach.command("draft").description("draft an audited batch from candidates; preview it with `batch show`, then `batch apply`")
    .argument("[ids...]", "candidate IDs")
    .option("--ready", "every candidate in the ready state (never an ambiguous one)")
    .action((ids: string[], options, command) => {
      if (options.ready && ids.length) throw validationError("Use either candidate IDs or --ready, not both.");
      const db = cli.db(command);
      const chosen = options.ready ? listReattachmentCandidates(db).filter((candidate) => candidate.state === "ready").map((candidate) => candidate.id) : ids.map(candidateId);
      if (options.ready && !chosen.length) throw validationError("No candidate is ready; ambiguous ones must be drafted by ID.");
      print(createReattachmentBatch(db, { candidateIds: chosen }), cli.json(command));
    });
  reattach.command("dismiss").description("dismiss a candidate; its decisions stay archived").argument("<id>", "candidate ID", candidateId)
    .option("-y, --yes", "skip confirmation")
    .action(async (id: number, options, command) => {
      await confirm(`Dismiss re-attachment candidate ${id}`, Boolean(options.yes), cli.json(command));
      print(dismissReattachmentCandidate(cli.db(command), id), cli.json(command));
    });
}
