import { Command, CommanderError, Option } from "commander";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { config } from "../config.js";
import { connectDatabase, openDatabase, openLedgerForReading, type SqliteDatabase } from "../database.js";
import { migrateDatabase, type MigrationSet } from "../migrations.js";
import { ACTIVITY_RAILS, activityClassifications, activityRails, textFilters } from "../activity-filters.js";
import { ACTIVITY_SORT_FIELDS, getActivity, getCardDetail, getCards, getCardSpending, getOverview, getPayments, getPortfolio, getSpendingAudit, getTransaction, type ActivityFilters } from "../analytics.js";
import { createCategory, deleteCategory, getCategorySummary, getMerchantSummary, listCategories } from "../categories.js";
import { applyChangeBatch, applySingleChange, CLASSIFICATIONS, createChangeBatch, discardChangeBatch, getChangeBatch, listChangeBatches, resetTransaction, undoChangeBatch, type Classification, type OverridePatch } from "../changes.js";
import { localDay, parseDate, resolveDates } from "../dates.js";
import { SaldoError, validationError } from "../errors.js";
import { dismissEnrichmentRow, importMagieWorkbook, listEnrichmentImports, listEnrichmentRows, previewMagieWorkbook, removeEnrichmentImport, resolveEnrichmentRow } from "../enrichment.js";
import { diagnoseSaldo, formatDoctorReport, type DoctorMode, type LocalDoctorCheck } from "../doctor.js";
import { ACCOUNT_TYPES, addLocalRule, addOwnerAlias, deleteLocalRule, deleteOwnerAlias, listLocalRules, listOwnerAliases } from "../local-rules.js";
import { getSafeQuerySchema, runSafeQuery, SAFE_QUERY_DEFAULT_MAX_ROWS, SAFE_QUERY_DEFAULT_TIMEOUT_MS, SAFE_QUERY_MAX_ROWS, SAFE_QUERY_MAX_TIMEOUT_MS } from "../query.js";
import { confirm, outputRedactionEnabled, print, printLine, readInput, reportError } from "./output.js";
import { commandPath, CORE_READ_COMMANDS, READ_ONLY_AWARE_COMMANDS, readOnlyError, readOnlyMode, SELF_OPENING_READ_COMMANDS } from "./open-mode.js";
import { installOutputRedaction } from "./redaction.js";
import { registerMcpCommand } from "./mcp-command.js";
import { getLedgerStatus } from "../status.js";
import { coreCapabilities, type Capability } from "../mcp/registry.js";
import { registerSyncCommands } from "./sync-commands.js";

/** The commander program plus the helpers every layer's commands share. The
 * engine adds its commands to this program, and web adds `serve` on top. */
export interface SaldoCli {
  program: Command;
  /** Lazily opened database for this invocation (global --database or the
   * default): read-only for a command in `readCommands`, else for writing. */
  db: (command?: Command) => SqliteDatabase;
  /** The invocation's database opened for writing, even under a read
   * command, for a read that must first create what it shows. */
  writableDb: (command?: Command) => SqliteDatabase;
  /** Paths of the commands that open the ledger read-only (see open-mode.ts),
   * the only ones read-only mode runs. */
  readCommands: Set<string>;
  /** Owners' migrations applied after core's on open, by `migrate`, and known
   * to `doctor`. The engine adds its own; core's are always applied first. */
  migrations: MigrationSet[];
  /** Further owners' local checks that `doctor` runs after core's own,
   * registered like `migrations`. The engine adds its plan check. */
  doctorChecks: LocalDoctorCheck[];
  /** Capabilities `saldo mcp` serves as tools, registered like `migrations`.
   * The engine adds its read-only plan tools. */
  mcpCapabilities: Capability[];
  json: (command: Command) => boolean;
  closeDatabase: () => void;
  fail: (error: unknown) => never;
}

export const collect = (value: string, previous: string[]) => [...previous, value];
const collectFilter = (validate: (value: string) => string[]) =>
  (value: string, previous: string[]) => [...previous, ...validate(value)];
export const integer = (label: string, min?: number, max?: number) => (value: string) => {
  const parsed = Number(value);
  if (!/^-?\d+$/.test(value)) throw validationError(`${label} must be a whole number, received: ${value}`);
  if (!Number.isSafeInteger(parsed)) throw validationError(`${label} exceeds the safe integer range, received: ${value}`);
  if (min !== undefined && parsed < min) throw validationError(`${label} must be at least ${min}, received: ${value}`);
  if (max !== undefined && parsed > max) throw validationError(`${label} must be at most ${max}, received: ${value}`);
  return parsed;
};
export const decimal = (label: string, min?: number) => (value: string) => {
  const parsed = Number(value);
  if (!value.trim() || !Number.isFinite(parsed) || (min !== undefined && parsed < min)) throw validationError(`${label} must be a number${min === undefined ? "" : ` at least ${min}`}, received: ${value}`);
  return parsed;
};
export const bool = (value: string) => {
  if (/^(true|1|yes)$/i.test(value)) return true;
  if (/^(false|0|no)$/i.test(value)) return false;
  throw validationError(`Expected true or false, received: ${value}`);
};
const dateOptions = (command: Command) => command
  .option("--from <date>", "start date (YYYY-MM-DD, defaults to the first day of the end month)", (value) => parseDate(value, "from"))
  .option("--to <date>", "end date (YYYY-MM-DD, defaults to today in local time)", (value) => parseDate(value, "to"));
export const currentMonth = () => localDay().slice(0, 7);

/** Find a registered subcommand by name. */
export function findCommand(parent: Command, name: string): Command {
  const found = parent.commands.find((command) => command.name() === name);
  if (!found) throw new Error(`saldo CLI: no command named ${name}`);
  return found;
}

/** Move a subcommand so help lists it right after `after`, or first when
 * `after` is null. Each layer registers its own commands, and this keeps the
 * listing in the same order as the single program it replaced. */
export function moveCommand(parent: Command, name: string, after: string | null) {
  const commands = parent.commands as Command[];
  const command = findCommand(parent, name);
  commands.splice(commands.indexOf(command), 1);
  const index = after === null ? 0 : commands.indexOf(findCommand(parent, after)) + 1;
  commands.splice(index, 0, command);
}

/** Build the program with the core commands: sync, reads, corrections, safe
 * SQL, enrichment, batches, rules and owner aliases. */
export function createCoreProgram(): SaldoCli {
  // exitOverride + silenced stderr must be set before any subcommand is created:
  // commander copies both onto children at .command() time. Without them, parse
  // errors print plain text and exit 1, breaking the documented JSON contract.
  const program = new Command()
    .name("saldo")
    .description("Local personal-finance dashboard and agent-friendly CLI")
    // The package's own version, which scripts/dev/release.mjs sets for every release.
    .version((JSON.parse(readFileSync(resolve(config.packageDir, "package.json"), "utf8")) as { version: string }).version)
    .exitOverride()
    .configureOutput({ writeErr: () => {} })
    .option("--json", "emit machine-readable JSON")
    .option("--database <path>", "SQLite database path")
    .option("--redact", "mask names and identifiers in all output (also SALDO_REDACT=1)")
    .option("--read-only", "refuse every command that would write to the ledger (also SALDO_READ_ONLY=1)");

  let database: SqliteDatabase | undefined;
  const migrations: MigrationSet[] = [];
  const doctorChecks: LocalDoctorCheck[] = [];
  // Read commands open read-only and never migrate; writes migrate on open (C5).
  const readCommands = new Set<string>(CORE_READ_COMMANDS);
  const databasePath = (command?: Command) => command?.optsWithGlobals().database ?? program.opts().database;
  // Every open for writing goes through here, so read-only mode refuses it
  // before the file is touched, whichever command asked.
  const refuseInReadOnlyMode = (command?: Command) => {
    const source = readOnlyMode(command ?? program);
    if (source) throw readOnlyError(source, command ? commandPath(command) : program.name());
  };
  // `migrate` connects without applying, so it can report what it applied.
  const openForWriting = (command?: Command, applyMigrations = true) => {
    refuseInReadOnlyMode(command);
    return applyMigrations ? openDatabase(databasePath(command), { migrations }) : connectDatabase(databasePath(command));
  };
  const db = (command?: Command) => database ??= command && readCommands.has(commandPath(command))
    ? openLedgerForReading(databasePath(command), { migrations })
    : openForWriting(command);
  const writableDb = (command?: Command) => {
    if (database?.readonly) { database.close(); database = undefined; }
    return database ??= openForWriting(command);
  };
  // Read-only mode runs only read commands: any other command, including one
  // a layer adds later, is refused before its action prompts, reads input,
  // reaches the network or opens the ledger. Registered first, so it runs
  // before the other hooks.
  program.hook("preAction", (_program, action) => {
    const path = commandPath(action);
    if (!readCommands.has(path) && !(READ_ONLY_AWARE_COMMANDS as readonly string[]).includes(path)) refuseInReadOnlyMode(action);
  });
  program.hook("preAction", (_program, action) => {
    if ((SELF_OPENING_READ_COMMANDS as readonly string[]).includes(commandPath(action))) openLedgerForReading(databasePath(action), { migrations }).close();
  });
  const json = (command: Command) => Boolean(command.optsWithGlobals().json);

  function closeDatabase() {
    if (database?.open) database.close();
  }

  // Commander signals --help/--version through the same channel as parse errors;
  // only the non-zero ones are failures, and they are validation problems.
  function fail(error: unknown): never {
    closeDatabase();
    const wantsJson = Boolean(program.opts().json) || process.argv.includes("--json");
    if (error instanceof CommanderError) {
      if (!error.exitCode) process.exit(0);
      reportError(validationError(error.message.replace(/^error: /, "")), wantsJson);
    }
    reportError(error, wantsJson);
  }

  installOutputRedaction(program, () => database);

  registerSyncCommands(program, { db, json });

  const query = program.command("query").description("run SQL against a short-lived sanitized read-only snapshot");
  query.command("schema").description("show the safe SQL schema and semantic rules")
    .action((_options, command) => print(getSafeQuerySchema(), json(command)));
  query.command("run").description("run one SELECT or WITH query from a file or stdin")
    .option("--file <path>", "read SQL from a file instead of stdin")
    .option("--max-rows <number>", `maximum rows (1-${SAFE_QUERY_MAX_ROWS})`, integer("--max-rows", 1, SAFE_QUERY_MAX_ROWS), SAFE_QUERY_DEFAULT_MAX_ROWS)
    .option("--timeout-ms <number>", `execution timeout in milliseconds (100-${SAFE_QUERY_MAX_TIMEOUT_MS})`, integer("--timeout-ms", 100, SAFE_QUERY_MAX_TIMEOUT_MS), SAFE_QUERY_DEFAULT_TIMEOUT_MS)
    .action(async (options, command) => {
      const result = await runSafeQuery({
        databasePath: command.optsWithGlobals().database ?? config.databasePath,
        sql: await readInput(options.file, "SQL"),
        maxRows: options.maxRows,
        timeoutMs: options.timeoutMs,
        redact: outputRedactionEnabled(),
      });
      if (json(command)) print(result, true);
      else {
        print(result.rows);
        printLine(`${result.rowCount} row${result.rowCount === 1 ? "" : "s"}${result.truncated ? ` (truncated at ${result.maxRows})` : ""}; ${result.elapsedMs} ms.`);
      }
    });

  program.command("status").description("show local database and sync status")
    .action((_options, command) => print(getLedgerStatus(db(command), command.optsWithGlobals().database ?? config.databasePath, readOnlyMode(command)), json(command)));

  program.command("doctor").description("diagnose Saldo without changing data")
    .option("--local", "run offline database and configuration checks only")
    .option("--online", "include Pluggy Item and account health (default)")
    .option("--deep", "compare every currently available Pluggy transaction")
    .option("--config <path>", "Pluggy credential file")
    .action(async (options, command) => {
      const selected = [options.local, options.online, options.deep].filter(Boolean).length;
      if (selected > 1) throw validationError("Use only one of --local, --online, or --deep.");
      const mode: DoctorMode = options.local ? "local" : options.deep ? "deep" : "online";
      const result = await diagnoseSaldo({ databasePath: command.optsWithGlobals().database, configFile: options.config, mode, migrations, checks: doctorChecks, readOnly: readOnlyMode(command) });
      print(json(command) ? result : formatDoctorReport(result), json(command));
      if (!result.healthy) process.exitCode = 4;
    });

  program.command("migrate").description("apply pending schema migrations and report what was applied")
    .action((_options, command) => {
      // Connect without applying, so the report shows what this run applied.
      database ??= openForWriting(command, false);
      print(migrateDatabase(database, migrations), true);
    });

  dateOptions(program.command("overview").description("show dashboard overview metrics"))
    .action((options, command) => { const range = resolveDates(options); print(getOverview(db(command), range), json(command)); });

  const transaction = program.command("transaction").description("inspect and correct transactions");
  dateOptions(transaction.command("list").description("list exact transaction evidence"))
    .option("--account <id>", "account ID; repeatable", collectFilter((value) => textFilters("Account", value)), [])
    .option("--category <name>", "category; repeatable", collectFilter((value) => textFilters("Category", value)), [])
    .option("--classification <type>", `classification (${CLASSIFICATIONS.join(", ")}); repeatable, case-insensitive`, collectFilter(activityClassifications), [])
    .option("--rail <rail>", `payment rail (${ACTIVITY_RAILS.join(", ")}); repeatable, case-insensitive. Use --account for cards`, collectFilter(activityRails), [])
    .option("--search <text>", "search text", (value) => textFilters("Search", value)[0]).option("--include-forecast")
    .option("--limit <number>", "maximum rows", integer("--limit", 1, 500), 100).option("--offset <number>", "rows to skip", integer("--offset", 0), 0)
    .addOption(new Option("--sort <field>").choices(ACTIVITY_SORT_FIELDS))
    .addOption(new Option("--dir <direction>").choices(["asc", "desc"]))
    .action((options, command) => {
      const filters: ActivityFilters = { ...resolveDates(options), accountId: options.account, category: options.category, classification: options.classification,
        rail: options.rail, search: options.search, includeForecast: options.includeForecast, limit: options.limit, offset: options.offset, sort: options.sort, dir: options.dir };
      print(getActivity(db(command), filters), json(command));
    });
  transaction.command("show").argument("<id>").action((id, _options, command) => {
    const found = getTransaction(db(command), id);
    if (!found) throw new SaldoError("NOT_FOUND", `Transaction not found: ${id}`);
    print(found, json(command));
  });
  transaction.command("edit").argument("<id>")
    .option("--category <name>").addOption(new Option("--classification <type>").choices([...CLASSIFICATIONS]))
    .option("--exclude-from-spending <boolean>", "true or false", bool).option("--note <text>")
    .option("-y, --yes", "skip confirmation")
    .action(async (id, options, command) => {
      const patch: OverridePatch = {};
      if (options.category !== undefined) patch.category = options.category;
      if (options.classification !== undefined) patch.classification = options.classification as Classification;
      if (options.excludeFromSpending !== undefined) patch.excludeFromSpending = options.excludeFromSpending;
      if (options.note !== undefined) patch.note = options.note;
      await confirm(`Edit transaction ${id}`, options.yes, json(command));
      print(applySingleChange(db(command), id, patch, "cli"), json(command));
    });
  transaction.command("reset").argument("<id>").option("-y, --yes", "skip confirmation")
    .action(async (id, options, command) => {
      await confirm(`Reset transaction ${id}`, options.yes, json(command));
      print(resetTransaction(db(command), id, "cli"), json(command));
    });

  const category = program.command("category").description("manage canonical categories");
  category.command("list").action((_options, command) => print(listCategories(db(command)), json(command)));
  category.command("create").argument("<name>").action((name, _options, command) => print(createCategory(db(command), name), json(command)));
  category.command("delete").argument("<name>").option("-y, --yes", "skip confirmation")
    .action(async (name, options, command) => {
      await confirm(`Delete unused category ${name}`, options.yes, json(command));
      print(deleteCategory(db(command), name, migrations), json(command));
    });
  dateOptions(category.command("summary")).action((options, command) => {
    const range = resolveDates(options); print(getCategorySummary(db(command), range.from, range.to), json(command));
  });

  const rule = program.command("rule").description("manage personal local classification rules");
  rule.command("add").description("classify or categorize every transaction with this exact description")
    .requiredOption("--description <text>", "exact description, compared case-insensitively after trimming")
    .option("--account-type <type>", `only this account type (${ACCOUNT_TYPES.join(", ")})`)
    .option("--direction <direction>", "only debit (out) or credit (in)")
    .option("--rail <rail>", "only this payment rail, such as PIX or TED")
    .addOption(new Option("--classification <type>").choices([...CLASSIFICATIONS]))
    .option("--category <name>", "existing canonical category")
    .action((options, command) => print(addLocalRule(db(command), {
      description: options.description, accountType: options.accountType, direction: options.direction,
      rail: options.rail, classification: options.classification, category: options.category,
    }), json(command)));
  rule.command("list").action((_options, command) => print(listLocalRules(db(command)), json(command)));
  rule.command("delete").argument("<id>", "rule ID", integer("<id>", 1)).option("-y, --yes", "skip confirmation")
    .action(async (id, options, command) => {
      await confirm(`Delete local rule ${id}`, options.yes, json(command));
      print(deleteLocalRule(db(command), id), json(command));
    });

  const ownerAlias = program.command("owner-alias").description("manage extra spellings of the account owner's name for self-transfer detection");
  ownerAlias.command("add").argument("<name>").action((name, _options, command) => print(addOwnerAlias(db(command), name), json(command)));
  ownerAlias.command("list").action((_options, command) => print(listOwnerAliases(db(command)), json(command)));
  ownerAlias.command("delete").argument("<name>").option("-y, --yes", "skip confirmation")
    .action(async (name, options, command) => {
      await confirm(`Delete owner alias ${name}`, options.yes, json(command));
      print(deleteOwnerAlias(db(command), name), json(command));
    });

  const merchant = program.command("merchant").description("summarize merchants");
  dateOptions(merchant.command("list"))
    .option("--category <name>", "category", (value) => textFilters("Category", value)[0]).option("--min-count <number>", "minimum occurrences", integer("--min-count", 1), 1).option("--limit <number>", "maximum rows", integer("--limit", 1, 500), 100)
    .action((options, command) => { const range = resolveDates(options); print(getMerchantSummary(db(command), { ...range, category: options.category, minCount: options.minCount, limit: options.limit }), json(command)); });

  program.command("portfolio").action((_options, command) => print(getPortfolio(db(command)), json(command)));
  const card = program.command("card").description("inspect credit cards");
  card.command("list").action((_options, command) => print(getCards(db(command)), json(command)));
  dateOptions(card.command("spending").description("analyze spending across every card"))
    .action((options, command) => { const range = resolveDates(options); print(getCardSpending(db(command), range), json(command)); });
  dateOptions(card.command("show").argument("<id>"))
    .action((id, options, command) => {
      const range = resolveDates(options);
      const found = getCardDetail(db(command), id, range);
      if (!found) throw new SaldoError("NOT_FOUND", `Card not found: ${id}`);
      print(found, json(command));
    });
  const pix = program.command("pix").description("inspect PIX/payment-rail activity");
  dateOptions(pix.command("summary").description("show PIX/payment-rail analysis"))
    .action((options, command) => { const range = resolveDates(options); print(getPayments(db(command), range), json(command)); });

  const spending = program.command("spending").description("audit spending coverage and classification quality");
  dateOptions(spending.command("audit").description("find uncategorized and potentially misclassified spending"))
    .option("--include-forecast")
    .action((options, command) => {
      const range = resolveDates(options);
      print(getSpendingAudit(db(command), { ...range, includeForecast: options.includeForecast }), json(command));
    });

  const enrichment = program.command("enrichment").description("manage optional transaction enrichment sources");
  const magie = enrichment.command("magie").description("preview and import Magie .xlsx statement exports");
  magie.command("preview").argument("<file>").action(async (file, _options, command) => {
    const filePath = resolve(file);
    if (!existsSync(filePath)) throw new SaldoError("NOT_FOUND", `Workbook not found: ${basename(filePath)}`);
    print(await previewMagieWorkbook(db(command), readFileSync(filePath), basename(filePath)), json(command));
  });
  magie.command("import").argument("<file>").option("-y, --yes", "skip confirmation").action(async (file, options, command) => {
    const filePath = resolve(file);
    if (!existsSync(filePath)) throw new SaldoError("NOT_FOUND", `Workbook not found: ${basename(filePath)}`);
    await confirm(`Import Magie enrichment from ${basename(filePath)}`, options.yes, json(command));
    print(await importMagieWorkbook(db(command), readFileSync(filePath), basename(filePath)), json(command));
  });
  enrichment.command("imports").description("list imported enrichment workbooks")
    .action((_options, command) => print(listEnrichmentImports(db(command)), json(command)));
  enrichment.command("rows").description("list matched and unresolved enrichment rows")
    .option("--import <id>", "import ID")
    .addOption(new Option("--status <status>").choices(["matched", "review", "unmatched", "dismissed"]))
    .option("--limit <number>", "maximum rows", integer("--limit", 1, 500), 100)
    .action((options, command) => print(listEnrichmentRows(db(command), { importId: options.import, status: options.status, limit: options.limit }), json(command)));
  enrichment.command("resolve").description("confirm a reviewed row's transaction match").argument("<row-id>")
    .requiredOption("--transaction <id>", "transaction ID").option("-y, --yes", "skip confirmation")
    .action(async (rowId, options, command) => {
      await confirm(`Match enrichment row ${rowId} to transaction ${options.transaction}`, options.yes, json(command));
      print(resolveEnrichmentRow(db(command), rowId, options.transaction), json(command));
    });
  enrichment.command("dismiss").description("dismiss an enrichment row").argument("<row-id>")
    .option("-y, --yes", "skip confirmation").action(async (rowId, options, command) => {
      await confirm(`Dismiss enrichment row ${rowId}`, options.yes, json(command));
      print(dismissEnrichmentRow(db(command), rowId), json(command));
    });
  enrichment.command("remove").description("remove an imported workbook and its active enrichments").argument("<import-id>")
    .option("-y, --yes", "skip confirmation").action(async (importId, options, command) => {
      await confirm(`Remove enrichment import ${importId}`, options.yes, json(command));
      print(removeEnrichmentImport(db(command), importId), json(command));
    });

  const batch = program.command("batch").description("preview, apply, and undo audited batches");
  batch.command("create").option("--file <path>", "read manifest from a JSON file")
    .action(async (options, command) => {
      let manifest: unknown;
      try { manifest = JSON.parse(await readInput(options.file)); } catch { throw validationError("Batch input must be valid JSON."); }
      const input = manifest as { title?: string; summary?: string; createCategories?: string[]; changes?: Array<{ transactionId: string } & OverridePatch> };
      print(createChangeBatch(db(command), { title: input.title ?? "CLI change batch", summary: input.summary, source: "cli", createCategories: input.createCategories, changes: input.changes ?? [] }), json(command));
    });
  batch.command("list")
    .addOption(new Option("--status <status>").choices(["draft", "applied", "undone", "discarded"]))
    .addOption(new Option("--source <source>").choices(["cli", "dashboard", "advisor"]))
    .option("--limit <number>", "maximum rows", integer("--limit", 1, 200), 50)
    .action((options, command) => print(listChangeBatches(db(command), options), json(command)));
  batch.command("show").argument("<id>").action((id, _options, command) => {
    const found = getChangeBatch(db(command), id); if (!found) throw new SaldoError("NOT_FOUND", `Change batch not found: ${id}`); print(found, json(command));
  });
  // A batch with rules is applied only with the revision `batch show` gave with its preview (see applyChangeBatch).
  batch.command("apply").argument("<id>").option("--revision <revision>", "the revision batch show gave, needed for a batch with rules").option("-y, --yes", "skip confirmation")
    .action(async (id, options, command) => {
      await confirm(`Apply change batch ${id}`, options.yes, json(command));
      print(applyChangeBatch(db(command), id, { revision: options.revision }), json(command));
    });
  // Undo and category delete check the tables of every owner this program migrates (the engine's plan, in the full
  // program) before deleting a category.
  for (const [name, action, verb] of [
    ["undo", (database: SqliteDatabase, id: string) => undoChangeBatch(database, id, { migrations }), "Undo"], ["discard", discardChangeBatch, "Discard"],
  ] as const) {
    batch.command(name).argument("<id>").option("-y, --yes", "skip confirmation").action(async (id, options, command) => {
      await confirm(`${verb} change batch ${id}`, options.yes, json(command));
      const result = action(db(command), id);
      print(result, json(command));
      const kept = result.keptCategories;
      if (kept.length && !json(command)) {
        // A batch applied before categories had a uid finds them by name, so it cannot say it created them.
        const named = `categor${kept.length === 1 ? "y" : "ies"} ${result.keptByName ? "named " : ""}${kept.join(", ")}`;
        printLine(`${result.keptByName ? `Left the ${named} in place.` : `Kept the ${named}, which this batch created.`} ${kept.length === 1 ? "It" : "Each"} can be deleted with saldo category delete if not needed.`);
      }
    });
  }

  const cli: SaldoCli = { program, db, writableDb, readCommands, migrations, doctorChecks, mcpCapabilities: [...coreCapabilities], json, closeDatabase, fail };
  registerMcpCommand(cli);
  return cli;
}

/** Parse the process arguments and run the selected command. */
export function runProgram(cli: SaldoCli) {
  return cli.program.parseAsync().catch(cli.fail).finally(cli.closeDatabase);
}
