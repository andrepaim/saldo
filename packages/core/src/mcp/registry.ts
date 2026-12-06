/**
 * The capabilities `saldo mcp` exposes, each defined once: name, description,
 * zod input schema, read or write, and a handler that calls the same service
 * function as the matching CLI command. The MCP tools are generated from this
 * list (see `server.ts`); the commander CLI is not.
 *
 * Exposed on purpose: reads, the safe SQL query, and audited batches (draft,
 * apply, undo, discard by ID). Nothing else writes, and nothing that needs the
 * network (sync, doctor --online) is here. Engine and web layers append their
 * own capabilities to `SaldoCli.mcpCapabilities`.
 */
import { z } from "zod";
import type { SqliteDatabase } from "../database.js";
import { ACTIVITY_SORT_FIELDS, getActivity, getCardDetail, getCards, getCardSpending, getOverview, getPayments, getPortfolio, getSpendingAudit, getTransaction } from "../analytics.js";
import { getCategorySummary, getMerchantSummary, listCategories } from "../categories.js";
import { applyChangeBatch, CLASSIFICATIONS, createChangeBatch, discardChangeBatch, getChangeBatch, listChangeBatches, undoChangeBatch } from "../changes.js";
import { parseRange } from "../dates.js";
import { SaldoError } from "../errors.js";
import { listLocalRules } from "../local-rules.js";
import { getSafeQuerySchema, runSafeQuery, SAFE_QUERY_DEFAULT_MAX_ROWS, SAFE_QUERY_DEFAULT_TIMEOUT_MS, SAFE_QUERY_MAX_ROWS, SAFE_QUERY_MAX_TIMEOUT_MS } from "../query.js";
import { getLedgerStatus } from "../status.js";

export interface CapabilityContext {
  /** The database for this call, opened for the capability's access. */
  db: () => SqliteDatabase;
  databasePath: string;
  /** Whether this server redacts its output (the safe query builds a redacted snapshot). */
  redact: boolean;
  /** What turned read-only mode on, when the server runs in it (`status` reports it). */
  readOnly?: string | null;
  /** Fires when the caller no longer wants the result (a chat answer was stopped); long work should give up. */
  signal?: AbortSignal;
}

export interface Capability<Input extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  input: Input;
  /** "read" tools are annotated read-only; "write" tools destructive, so the client asks first. */
  access: "read" | "write";
  handler: (args: z.infer<Input>, context: CapabilityContext) => unknown;
}

/** Type a capability's handler against its schema, then erase it for the list. */
export function defineCapability<Input extends z.ZodObject>(capability: Capability<Input>): Capability {
  return capability as unknown as Capability;
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");
const range = { from: date.optional().describe("start date (YYYY-MM-DD)"), to: date.optional().describe("end date (YYYY-MM-DD)") };
const id = (what: string) => z.string().min(1).max(200).describe(`${what} ID`);
const dates = (args: { from?: string; to?: string }) => parseRange({ ...(args.from ? { from: args.from } : {}), ...(args.to ? { to: args.to } : {}) });
/** As the CLI's summaries: the month to date unless a range is given. */
const monthToDate = (args: { from?: string; to?: string }) => {
  const { from, to } = dates(args);
  const end = to ?? new Date().toISOString().slice(0, 10);
  return { from: from ?? `${end.slice(0, 7)}-01`, to: end };
};
const found = <T>(value: T | null | undefined, what: string, key: string): T => {
  if (value == null) throw new SaldoError("NOT_FOUND", `${what} not found: ${key}`);
  return value;
};

const change = z.object({
  transactionId: id("transaction"),
  category: z.string().max(80).nullable().optional().describe("existing (or declared) canonical category; null clears the override"),
  classification: z.enum(CLASSIFICATIONS).nullable().optional(),
  excludeFromSpending: z.boolean().nullable().optional(),
  note: z.string().max(500).nullable().optional().describe("factual note; null clears it"),
}).strict();

export const coreCapabilities: Capability[] = [
  defineCapability({ name: "status", title: "Ledger status", access: "read", input: z.object({}),
    description: "Row counts and the latest sync run of the local ledger.",
    handler: (_args, context) => getLedgerStatus(context.db(), context.databasePath, context.readOnly) }),
  defineCapability({ name: "overview", title: "Overview", access: "read", input: z.object(range),
    description: "Income, spending, balances and category totals for a period (saldo overview).",
    handler: (args, context) => getOverview(context.db(), dates(args)) }),
  defineCapability({ name: "transaction_search", title: "Search transactions", access: "read",
    description: "List exact transaction evidence with filters, sorting and paging (saldo transaction list).",
    input: z.object({ ...range,
      account: z.array(z.string()).optional(), category: z.array(z.string()).optional(),
      classification: z.array(z.enum(CLASSIFICATIONS)).optional(), rail: z.array(z.enum(["PIX", "TED", "BOLETO", "DOC"])).optional(),
      search: z.string().max(200).optional(), includeForecast: z.boolean().optional(),
      limit: z.number().int().min(1).max(500).optional(), offset: z.number().int().min(0).optional(),
      sort: z.enum(ACTIVITY_SORT_FIELDS as [string, ...string[]]).optional(), dir: z.enum(["asc", "desc"]).optional() }),
    handler: (args, context) => getActivity(context.db(), { ...dates(args), accountId: args.account, category: args.category, classification: args.classification,
      rail: args.rail, search: args.search, includeForecast: args.includeForecast, limit: args.limit ?? 100, offset: args.offset ?? 0,
      sort: args.sort as never, dir: args.dir }) }),
  defineCapability({ name: "transaction_show", title: "Transaction detail", access: "read", input: z.object({ id: id("transaction") }),
    description: "One transaction's full evidence (saldo transaction show).",
    handler: (args, context) => found(getTransaction(context.db(), args.id), "Transaction", args.id) }),
  defineCapability({ name: "category_list", title: "Categories", access: "read", input: z.object({}),
    description: "Canonical categories with usage counts (saldo category list).",
    handler: (_args, context) => listCategories(context.db()) }),
  defineCapability({ name: "category_summary", title: "Category summary", access: "read", input: z.object(range),
    description: "Spending by category for a period; the month to date by default (saldo category summary).",
    handler: (args, context) => { const period = monthToDate(args); return getCategorySummary(context.db(), period.from, period.to); } }),
  defineCapability({ name: "merchant_list", title: "Merchant summary", access: "read",
    input: z.object({ ...range, category: z.string().optional(), minCount: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(500).optional() }),
    description: "Spending grouped by merchant for a period; the month to date by default (saldo merchant list).",
    handler: (args, context) => getMerchantSummary(context.db(), { ...monthToDate(args), category: args.category, minCount: args.minCount ?? 1, limit: args.limit ?? 100 }) }),
  defineCapability({ name: "card_list", title: "Credit cards", access: "read", input: z.object({}),
    description: "Credit cards with limits and current statements (saldo card list).",
    handler: (_args, context) => getCards(context.db()) }),
  defineCapability({ name: "card_spending", title: "Card spending", access: "read", input: z.object(range),
    description: "Spending across every card for a period (saldo card spending).",
    handler: (args, context) => getCardSpending(context.db(), dates(args)) }),
  defineCapability({ name: "card_show", title: "Card detail", access: "read", input: z.object({ id: id("card account"), ...range }),
    description: "One card's statements and spending (saldo card show).",
    handler: (args, context) => found(getCardDetail(context.db(), args.id, dates(args)), "Card", args.id) }),
  defineCapability({ name: "pix_summary", title: "PIX summary", access: "read", input: z.object(range),
    description: "PIX and payment-rail activity for a period (saldo pix summary).",
    handler: (args, context) => getPayments(context.db(), dates(args)) }),
  defineCapability({ name: "spending_audit", title: "Spending audit", access: "read", input: z.object({ ...range, includeForecast: z.boolean().optional() }),
    description: "Uncategorized and possibly misclassified spending for a period (saldo spending audit).",
    handler: (args, context) => getSpendingAudit(context.db(), { ...dates(args), includeForecast: args.includeForecast }) }),
  defineCapability({ name: "portfolio", title: "Portfolio", access: "read", input: z.object({}),
    description: "Accounts, investments and loans with current balances (saldo portfolio).",
    handler: (_args, context) => getPortfolio(context.db()) }),
  defineCapability({ name: "query_schema", title: "Safe SQL schema", access: "read", input: z.object({}),
    description: "Tables, columns and rules of the sanitized snapshot that query_run reads (saldo query schema).",
    handler: () => getSafeQuerySchema() }),
  defineCapability({ name: "query_run", title: "Safe SQL query", access: "read",
    description: "Run one SELECT or WITH query against a short-lived sanitized read-only snapshot (saldo query run). Never touches the ledger file.",
    input: z.object({ sql: z.string().min(1).max(100 * 1024),
      maxRows: z.number().int().min(1).max(SAFE_QUERY_MAX_ROWS).optional().describe(`default ${SAFE_QUERY_DEFAULT_MAX_ROWS}`),
      timeoutMs: z.number().int().min(100).max(SAFE_QUERY_MAX_TIMEOUT_MS).optional().describe(`default ${SAFE_QUERY_DEFAULT_TIMEOUT_MS}`) }),
    handler: (args, context) => runSafeQuery({ databasePath: context.databasePath, sql: args.sql, maxRows: args.maxRows, timeoutMs: args.timeoutMs, redact: context.redact, signal: context.signal }) }),
  defineCapability({ name: "rule_list", title: "Local rules", access: "read", input: z.object({}),
    description: "The rules Saldo applies to every transaction, past and future, whose description matches one exactly (trimmed, case-insensitive), within the rule's optional account type, direction and rail: each sets a category, a classification, or both, unless the transaction has its own. With how many transactions each matches now (saldo rule list).",
    handler: (_args, context) => listLocalRules(context.db()) }),
  defineCapability({ name: "batch_list", title: "Change batches", access: "read",
    input: z.object({ status: z.enum(["draft", "applied", "undone", "discarded"]).optional(), limit: z.number().int().min(1).max(200).optional() }),
    description: "Audited change batches, newest first (saldo batch list).",
    handler: (args, context) => listChangeBatches(context.db(), { status: args.status, limit: args.limit ?? 50 }) }),
  defineCapability({ name: "batch_show", title: "Change batch detail", access: "read", input: z.object({ id: id("change batch") }),
    description: "One batch with every item's before, after and preview (saldo batch show).",
    handler: (args, context) => found(getChangeBatch(context.db(), args.id), "Change batch", args.id) }),
  defineCapability({ name: "batch_draft", title: "Draft a change batch", access: "write",
    description: "Preview corrections as a DRAFT batch. Nothing changes until batch_apply. Returns the draft with each item's before and after (saldo batch create).",
    input: z.object({ title: z.string().min(1).max(120), summary: z.string().max(2000).optional(),
      createCategories: z.array(z.string().min(1).max(80)).max(50).optional().describe("new canonical categories the changes use"),
      changes: z.array(change).min(1).max(500) }),
    handler: (args, context) => createChangeBatch(context.db(), { title: args.title, summary: args.summary, source: "cli", createCategories: args.createCategories, changes: args.changes }) }),
  defineCapability({ name: "batch_apply", title: "Apply a change batch", access: "write",
    input: z.object({ id: id("draft change batch"), revision: z.string().min(1).max(200).optional().describe("the revision batch_show gave; a batch with rules is applied only with it") }),
    description: "Apply a draft batch's corrections to the ledger (saldo batch apply). Reversible with batch_undo.",
    handler: (args, context) => applyChangeBatch(context.db(), args.id, { revision: args.revision }) }),
  defineCapability({ name: "batch_undo", title: "Undo a change batch", access: "write", input: z.object({ id: id("applied change batch") }),
    description: "Restore what an applied batch changed (saldo batch undo).",
    handler: (args, context) => undoChangeBatch(context.db(), args.id) }),
  defineCapability({ name: "batch_discard", title: "Discard a draft batch", access: "write", input: z.object({ id: id("draft change batch") }),
    description: "Discard a draft batch without applying it (saldo batch discard).",
    handler: (args, context) => discardChangeBatch(context.db(), args.id) }),
];
