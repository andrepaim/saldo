import { Command, Option } from "commander";
import type { SqliteDatabase } from "@saldo/core/database";
import { SaldoError, validationError } from "@saldo/core/errors";
import { jsonTextSql } from "@saldo/core/provider-json";
import { collect, currentMonth, decimal, findCommand, integer, moveCommand, type SaldoCli } from "@saldo/core/cli/program";
import { confirm, print, readInput } from "@saldo/core/cli/output";
import { engineMigrations } from "../database.js";
import { engineDoctorChecks } from "../doctor.js";
import { setPlanTransactionMonth, assignPlanProject, assignPlanTransaction, createPlanLine, deletePlanLine, getPlan, ignorePlanTransaction, removePlanAssignment, removePlanProjectAssignment, restorePlanTransaction, updatePlanLine, type MatchRule, type PlanLineInput } from "../plan.js";
import { getClassificationReadiness } from "../classification-readiness.js";
import { exportReviewedTrainingDataset } from "../classification-dataset.js";
import { engineCapabilities, planSummary } from "../mcp.js";

/** Engine commands that open the ledger read-only (see core's open-mode.ts).
 * The plan views write only to materialize a month that does not exist yet.
 * `query provenance` and `classifier export-reviewed` open the file
 * themselves, read-only. */
export const ENGINE_READ_COMMANDS = [
  "query provenance", "classifier export-reviewed", "plan show", "plan summary", "plan income", "plan expenses", "plan unplanned", "plan conflicts", "plan projects",
  "plan reserves", "plan ignored", "plan chart", "plan revisions", "plan item list", "plan item show",
] as const;

/** Add the engine commands (planning and `query provenance`) to a core
 * program. */
export function addEngineCommands(cli: SaldoCli): SaldoCli {
  const { program, db, json } = cli;
  // Opening, `migrate` and `doctor` now cover the engine's tables too.
  if (!cli.migrations.includes(engineMigrations)) cli.migrations.push(engineMigrations);
  for (const check of engineDoctorChecks) if (!cli.doctorChecks.includes(check)) cli.doctorChecks.push(check);
  for (const path of ENGINE_READ_COMMANDS) cli.readCommands.add(path);
  // The plan views read an existing month read-only. A month that has never
  // been shown is first materialized from the recurring series, since its
  // line IDs must persist for later edits and assignments: only then do they
  // open the ledger for writing.
  const planDb = (command: Command, month: string) => {
    const local = db(command);
    return !/^\d{4}-\d{2}$/.test(month) || local.prepare("SELECT 1 FROM plan_months WHERE month=?").get(month) ? local : cli.writableDb(command);
  };
  // `saldo-engine mcp` and the full `saldo mcp` serve the read-only plan tools too.
  for (const capability of engineCapabilities) if (!cli.mcpCapabilities.includes(capability)) cli.mcpCapabilities.push(capability);

  const query = findCommand(program, "query");
  query.command("provenance").description("report aggregate-only classification label provenance without migrations or writes")
    .action((_options, command) => print(getClassificationReadiness(command.optsWithGlobals().database), json(command)));
  const classifier = program.command("classifier").description("prepare private reviewed classification data");
  classifier.command("export-reviewed").description("export source-fresh explicit human reviews from this database (read-only) for local training")
    .requiredOption("--out <directory>", "new private output directory outside the repository")
    .option("--include-context", "include private source-only benchmark context and write the owner's names to a separate redaction-names.json")
    .action((options, command) => print(exportReviewedTrainingDataset({ databasePath: command.optsWithGlobals().database, outputDirectory: options.out, includeContext: options.includeContext }), json(command)));

  const plan = program.command("plan").description("inspect and manage monthly plans");
  plan.command("show").description("show the complete plan dashboard data")
    .option("--month <month>", "month (YYYY-MM)", currentMonth())
    .action((options, command) => print(getPlan(planDb(command, options.month), options.month), json(command)));
  for (const [name, description, select] of [
    ["summary", "show plan status and headline totals", planSummary],
    ["income", "list named income items and residual category groups", (result: ReturnType<typeof getPlan>) => ({ namedItems: result.namedItems.filter((line) => line.direction === "income"), flexibleCategories: result.incomeCategories })],
    ["expenses", "list named expenses, flexible groups, and category details", (result: ReturnType<typeof getPlan>) => ({ namedItems: result.namedItems.filter((line) => line.direction === "expense" && line.mode !== "reserve"), flexibleGroups: result.flexibleExpenseGroups, categoryDetails: result.expenseCategories })],
    ["unplanned", "list unbudgeted flexible groups", (result: ReturnType<typeof getPlan>) => result.zeroBudgetFlexibleGroups],
    ["conflicts", "list matching and classification conflicts", (result: ReturnType<typeof getPlan>) => result.conflicts],
    ["projects", "list project plan rows", (result: ReturnType<typeof getPlan>) => result.projects],
    ["reserves", "list reserve plan rows", (result: ReturnType<typeof getPlan>) => result.lines.filter((line) => line.mode === "reserve")],
    ["ignored", "list movements excluded from plan matching", (result: ReturnType<typeof getPlan>) => result.ignoredTransactions],
    ["chart", "show daily plan, actual, and projection series", (result: ReturnType<typeof getPlan>) => result.chart],
    ["revisions", "list plan revision history", (result: ReturnType<typeof getPlan>) => result.revisions],
  ] as const) {
    plan.command(name).description(description).option("--month <month>", "month (YYYY-MM)", currentMonth())
      .action((options, command) => print(select(getPlan(planDb(command, options.month), options.month)), json(command)));
  }

  const planItem = plan.command("item").description("create, inspect, revise, and remove plan rows");
  planItem.command("list").option("--month <month>", "month (YYYY-MM)", currentMonth())
    .action((options, command) => print(getPlan(planDb(command, options.month), options.month).lines, json(command)));
  planItem.command("show").argument("<id>").action((id, _options, command) => {
    const local = db(command);
    const row = local.prepare("SELECT month FROM plan_month_lines WHERE id=?").get(id) as { month: string } | undefined;
    if (!row) throw new SaldoError("NOT_FOUND", `Plan item not found: ${id}`);
    const found = getPlan(local, row.month).lines.find((line) => line.id === id);
    if (!found) throw new SaldoError("NOT_FOUND", `Plan item not found: ${id}`);
    print(found, json(command));
  });
  planLineOptions(planItem.command("add").description("add a monthly plan row"), true)
    .option("--month <month>", "first month (YYYY-MM)", currentMonth())
    .option("--one-off", "do not repeat in future months")
    .action(async (options, command) => {
      const input = await planLineInput(options, true) as PlanLineInput;
      print(createPlanLine(db(command), options.month, { ...input, recurring: !options.oneOff }), json(command));
    });
  planLineOptions(planItem.command("edit").description("revise a monthly plan row").argument("<id>"), false)
    .addOption(new Option("--apply-to <scope>", "revision propagation").choices(["month", "future"]).default("month"))
    .option("-y, --yes", "skip confirmation")
    .action(async (id, options, command) => {
      const patch = await planLineInput(options, false);
      if (Object.keys(patch).length === 0) throw validationError("Provide at least one plan item field to edit.");
      const local = db(command);
      const current = local.prepare(`SELECT l.scope, l.budget_category AS budgetCategory
        FROM plan_month_lines l JOIN plan_months m ON m.month=l.month WHERE l.id=?`).get(id) as { scope: "household" | "project"; budgetCategory: string | null } | undefined;
      if (!current) throw new SaldoError("NOT_FOUND", `Plan item not found: ${id}`);
      const nextScope = patch.scope ?? current.scope, nextCategory = patch.budgetCategory === undefined ? current.budgetCategory : patch.budgetCategory;
      if (nextScope === "project" && nextCategory) throw validationError("Project items do not use --budget-category.");
      await confirm(`Edit plan item ${id}`, options.yes, json(command));
      print(updatePlanLine(local, id, patch, options.applyTo), json(command));
    });
  planItem.command("delete").argument("<id>")
    .addOption(new Option("--apply-to <scope>", "delete this month or this and future months").choices(["month", "future"]).default("month"))
    .option("-y, --yes", "skip confirmation")
    .action(async (id, options, command) => {
      await confirm(`Delete plan item ${id}`, options.yes, json(command));
      print(deletePlanLine(db(command), id, options.applyTo), json(command));
    });

  plan.command("set-month").description("set a planning month without changing the bank posting date").argument("<transaction-id>")
    .option("--month <month>", "planning month (YYYY-MM)").option("--clear", "restore the original planning date")
    .option("--note <text>").option("-y, --yes", "skip confirmation")
    .action(async (transactionId, options, command) => {
      if (Boolean(options.month) === Boolean(options.clear)) throw new SaldoError("VALIDATION_ERROR", "Choose either --month or --clear.");
      await confirm(`Change planning month for transaction ${transactionId}`, options.yes, json(command));
      print(setPlanTransactionMonth(db(command), transactionId, options.clear ? null : options.month, options.note), json(command));
    });

  plan.command("assign").description("manually assign a transaction to a plan row").argument("<transaction-id>")
    .requiredOption("--line <id>", "plan row ID").option("--month <month>", "month (YYYY-MM)")
    .option("-y, --yes", "skip confirmation")
    .action(async (transactionId, options, command) => {
      const local = db(command), month = options.month ?? monthForTransaction(local, transactionId);
      await confirm(`Assign transaction ${transactionId} to plan item ${options.line}`, options.yes, json(command));
      print(assignPlanTransaction(local, month, transactionId, options.line), json(command));
    });
  plan.command("unassign").description("remove a manual transaction assignment").argument("<transaction-id>")
    .option("-y, --yes", "skip confirmation")
    .action(async (transactionId, options, command) => {
      await confirm(`Remove plan assignment for transaction ${transactionId}`, options.yes, json(command));
      print(removePlanAssignment(db(command), transactionId), json(command));
    });
  plan.command("assign-project").description("tag a transaction with one project").argument("<transaction-id>")
    .requiredOption("--line <id>", "project row ID").option("--month <month>", "month (YYYY-MM)")
    .option("-y, --yes", "skip confirmation")
    .action(async (transactionId, options, command) => {
      const local = db(command), month = options.month ?? monthForTransaction(local, transactionId);
      await confirm(`Assign transaction ${transactionId} to project ${options.line}`, options.yes, json(command));
      print(assignPlanProject(local, month, transactionId, options.line), json(command));
    });
  plan.command("unassign-project").description("remove a transaction's project tag").argument("<transaction-id>")
    .option("-y, --yes", "skip confirmation")
    .action(async (transactionId, options, command) => {
      await confirm(`Remove project assignment for transaction ${transactionId}`, options.yes, json(command));
      print(removePlanProjectAssignment(db(command), transactionId), json(command));
    });
  plan.command("ignore").description("hide a transaction from plan matching").argument("<transaction-id>")
    .option("--month <month>", "month (YYYY-MM)").option("-y, --yes", "skip confirmation")
    .action(async (transactionId, options, command) => {
      const local = db(command), month = options.month ?? monthForTransaction(local, transactionId);
      await confirm(`Ignore transaction ${transactionId} in the ${month} plan`, options.yes, json(command));
      print(ignorePlanTransaction(local, month, transactionId), json(command));
    });
  plan.command("restore").description("restore an ignored transaction to plan matching").argument("<transaction-id>")
    .option("-y, --yes", "skip confirmation")
    .action(async (transactionId, options, command) => {
      await confirm(`Restore transaction ${transactionId} to plan matching`, options.yes, json(command));
      print(restorePlanTransaction(db(command), transactionId), json(command));
    });


  // Keep help listing every command where the single program listed it.
  moveCommand(query, "provenance", null);
  moveCommand(program, "classifier", "query");
  moveCommand(program, "plan", "spending");
  return cli;
}

function planLineOptions(command: Command, required: boolean) {
  const named = required ? command.requiredOption("--name <name>") : command.option("--name <name>");
  const directed = required
    ? named.addOption(new Option("--direction <direction>").choices(["income", "expense"]).makeOptionMandatory())
    : named.addOption(new Option("--direction <direction>").choices(["income", "expense"]));
  const amounted = required
    ? directed.requiredOption("--amount <amount>", "planned amount", decimal("--amount", 0))
    : directed.option("--amount <amount>", "planned amount", decimal("--amount", 0));
  return amounted
    .addOption(new Option("--scope <scope>").choices(["household", "project"]))
    .addOption(new Option("--mode <mode>").choices(["fixed", "variable", "reserve"]))
    .option("--due-day <day>", "expected day of month", integer("--due-day", 1, 31))
    .option("--clear-due-day", "remove the expected day")
    .addOption(new Option("--cadence <cadence>").choices(["monthly", "quarterly", "annual"]))
    .option("--cadence-month <month>", "active calendar month number; repeatable", collect, [])
    .option("--clear-cadence-months", "remove configured cadence months")
    .option("--budget-category <name>", "economic category for a flexible household bucket")
    .option("--match-category <name>", "exact category for a named item or project matching rule")
    .option("--match-description <text>", "merchant or description matching text")
    .option("--rules-file <path>", "read an array of matching rules from JSON")
    .option("--clear-rules", "remove all automatic matching rules")
    .option("--sort-order <number>", "row ordering value", integer("--sort-order"));
}

async function planLineInput(options: Record<string, unknown>, required: boolean): Promise<Partial<PlanLineInput>> {
  const result: Partial<PlanLineInput> = {};
  for (const key of ["name", "direction", "scope", "mode", "amount", "cadence", "sortOrder", "budgetCategory"] as const) {
    if (options[key] !== undefined) Object.assign(result, { [key]: options[key] });
  }
  if (options.clearDueDay && options.dueDay !== undefined) throw validationError("Use either --due-day or --clear-due-day, not both.");
  if (options.clearDueDay) result.dueDay = null;
  else if (options.dueDay !== undefined) result.dueDay = options.dueDay as number;

  const cadenceMonths = (options.cadenceMonth as string[] | undefined) ?? [];
  if (options.clearCadenceMonths && cadenceMonths.length) throw validationError("Use either --cadence-month or --clear-cadence-months, not both.");
  if (options.clearCadenceMonths) result.cadenceMonths = [];
  else if (cadenceMonths.length) result.cadenceMonths = cadenceMonths.map((value) => integer("--cadence-month", 1, 12)(value));

  const inline: MatchRule = {
    ...(options.matchCategory ? { category: String(options.matchCategory) } : {}),
    ...(options.matchDescription ? { description: String(options.matchDescription) } : {}),
  };
  const hasInline = Object.keys(inline).length > 0;
  if (options.clearRules && (hasInline || options.rulesFile)) throw validationError("Use --clear-rules by itself, without matching flags or --rules-file.");
  if (hasInline && options.rulesFile) throw validationError("Use inline matching flags or --rules-file, not both.");
  if (options.clearRules) result.matchRules = [];
  else if (options.rulesFile) {
    let parsed: unknown;
    try { parsed = JSON.parse(await readInput(String(options.rulesFile))); } catch { throw validationError("Matching rules file must contain valid JSON."); }
    result.matchRules = validateMatchRules(parsed);
  } else if (hasInline) result.matchRules = [inline];
  else if (required) result.matchRules = [];
  if (required || options.scope !== undefined) {
    const scope = (result.scope ?? options.scope ?? "household") as string;
    if (scope === "project" && result.budgetCategory) throw validationError("Project items do not use --budget-category.");
  }
  return result;
}

function validateMatchRules(value: unknown): MatchRule[] {
  if (!Array.isArray(value)) throw validationError("Matching rules JSON must be an array.");
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw validationError(`Matching rule ${index + 1} must be an object.`);
    const raw = entry as Record<string, unknown>, allowed = new Set(["category", "description"]);
    if (Object.keys(raw).some((key) => !allowed.has(key))) throw validationError(`Matching rule ${index + 1} contains an unknown field.`);
    if (!Object.keys(raw).length) throw validationError(`Matching rule ${index + 1} cannot be empty.`);
    for (const key of ["category", "description"] as const) if (raw[key] !== undefined && (typeof raw[key] !== "string" || !raw[key].trim())) throw validationError(`Matching rule ${index + 1} field ${key} must be a non-empty string.`);
    return raw as MatchRule;
  });
}

function monthForTransaction(local: SqliteDatabase, transactionId: string) {
  const row = local.prepare(`SELECT COALESCE((SELECT month FROM plan_transaction_months WHERE transaction_id=t.id), substr(CASE WHEN a.type='CREDIT' THEN COALESCE(
      ${jsonTextSql("t.raw_json", "$.creditCardMetadata.purchaseDate")}, ${jsonTextSql("t.raw_json", "$.creditCardMetadata.purchase_date")}, t.transaction_date
    ) ELSE t.transaction_date END,1,7)) AS month
    FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE t.id=?`).get(transactionId) as { month: string | null } | undefined;
  if (!row?.month) throw new SaldoError("NOT_FOUND", `Transaction not found: ${transactionId}`);
  return row.month;
}
