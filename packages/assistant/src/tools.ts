/**
 * Saldo's read capabilities as model tools, and, when the host allows it, the one tool that drafts a proposal. The
 * bridge offers only `access === "read"` of the capabilities it is given, never a write one, validates the model's
 * arguments with the tool's own schema, runs the handler unredacted whatever the host asked for, so the model reads
 * names, counterparties and descriptions as the ledger stores them, sanitizes the result as `saldo mcp` does (no raw
 * provider payload, no file-system path), and caps what goes back into the request. Read tools run in the host's read
 * context; only the drafting tool runs in the separate writable one the host gives for it. When the host gives it the
 * network, it also offers company_lookup (companies.ts), which reads in the read context; when it gives a sealed web
 * search, company_web_lookup (web-lookup.ts), likewise.
 */
import { z } from "zod";
import type { SqliteDatabase } from "@saldo/core/database";
import { SaldoError } from "@saldo/core/errors";
import type { Capability, CapabilityContext } from "@saldo/core/mcp/registry";
import { sanitizeToolValue } from "@saldo/core/mcp/server";
import { type FunctionCall, type FunctionToolSpec, TOOL_NAMESPACE } from "./chatgpt/protocol.js";
import { COMPANY_LOOKUP_TOOL, type CompanyLookupOptions, companyLookupTool, lookupTransactionCompanies, MAX_LOOKUPS_PER_TURN } from "./companies.js";
import { createOpenDrafts, type OpenDrafts } from "./drafts.js";
import { MAX_PROPOSALS_PER_TURN, draftProposal, proposalTool } from "./proposals.js";
import { COMPANY_WEB_LOOKUP_TOOL, lookupCompanyOnWeb, MAX_WEB_LOOKUPS_PER_TURN, type WebSearch, type WebSource, webLookupTool, webSource } from "./web-lookup.js";

/** Characters of one serialised result; beyond it the text is cut with a marker the model can read. */
export const MAX_TOOL_RESULT_CHARS = 24_000;

export interface ToolResult {
  ok: boolean;
  output: string;
  /** The ID of the draft this call created: set by the bridge from what the ledger returned, never from the model's
   * arguments or output, and only for the drafting tool. */
  proposal?: string;
  /** The web pages a company_web_lookup answer cites, for the person to see: set by the bridge from what the sealed
   * lookup returned (its citations, never its text), https only, and only for that tool. */
  sources?: WebSource[];
  /** The tool answered without doing its work: a web lookup Saldo declined for that transaction, which sent nothing. */
  declined?: boolean;
  /** A web lookup that searched the name of a person the owner paid, not a card purchase's merchant: done or failed. */
  person?: boolean;
}

export interface ToolBridgeOptions {
  maxResultChars?: number;
  /** The ledger for one drafting call, opened for writing: given, the bridge offers the drafting tool; absent (the
   * ledger is in read-only mode, or the host offers no proposals), it does not. The same rules as the read context
   * apply: a fresh connection per `db()`, which the bridge closes. */
  proposals?: () => CapabilityContext;
  /** The host's list of open drafts, which every draft this bridge makes joins and through which it discards them.
   * Without it the bridge keeps its own, cleaned up through the drafting context. */
  drafts?: OpenDrafts;
  /** The number the page gave this turn, which each draft carries into `drafts`. */
  turn?: number;
  /** Given, the bridge offers `company_lookup` (companies.ts), which makes requests to the public company registry, so
   * it is not a registry capability. It reads in the read context; it saves answers only through `cache`. */
  companies?: CompanyLookupOptions;
  /** Given, the bridge offers `company_web_lookup` (web-lookup.ts), which sends one name from the ledger (a card purchase's
   * merchant, or a person the owner paid by PIX or transfer) to this sealed search. Not a registry capability either. */
  webLookup?: WebSearch;
}

export interface ToolBridge {
  tools: FunctionToolSpec[];
  /** The capability name a call refers to, or null when it names no offered tool. */
  resolve(call: Pick<FunctionCall, "name" | "namespace">): string | null;
  /** Runs one call. When `signal` fires the call is told and its result is no longer waited for. */
  run(call: FunctionCall, signal?: AbortSignal): Promise<ToolResult>;
  /** Discards every draft this bridge made that is still a draft, for a turn that ended without finishing: the page
   * may never have heard of them. A batch the person applied, or one already discarded, is left as it is. It never
   * throws; a draft it could not discard stays open in the drafts list, for a later cleanup to retry. */
  discardDrafts(): Promise<void>;
}

/** The same conversion the MCP SDK applies to these schemas, minus the `$schema` marker. */
export function toolParameters(schema: z.ZodObject): Record<string, unknown> {
  const { $schema: _ignored, ...parameters } = z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" }) as Record<string, unknown>;
  return { type: "object", ...parameters };
}

/** The host's context for one call, with redaction forced off and the database opened at most once and closed after,
 * as the MCP server does around each tool call. */
export async function withLedger<T>(context: () => CapabilityContext, run: (context: CapabilityContext) => T | Promise<T>): Promise<T> {
  const base = context();
  let db: SqliteDatabase | undefined;
  try {
    return await run({ ...base, redact: false, db: () => db ??= base.db() });
  } finally {
    if (db?.open) db.close();
  }
}

/** `text` in at most `max` characters, the note saying where it was cut included: the note for a shorter cut is never
 * longer. Only a `max` shorter than the note itself is exceeded, by the note. */
export function truncate(text: string, max = MAX_TOOL_RESULT_CHARS, advice = "Ask again with a narrower period, a filter or a smaller limit."): string {
  if (text.length <= max) return text;
  const note = (cut: number) => `\n[TRUNCATED: the result has ${text.length} characters and only the first ${cut} are shown. ${advice}]`;
  let cut = Math.max(0, max - note(max).length);
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  return `${text.slice(0, cut)}${note(cut)}`;
}

const failure = (code: string, message: string) => ({ error: { code, message } });
const STOPPED = Symbol("stopped");
/** The work's result, or STOPPED thrown as soon as the signal fires; the work itself is told through the context.
 * The work keeps its handlers either way, so a rejection after the turn stopped waiting is never unhandled. */
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) { work.catch(() => undefined); return Promise.reject(STOPPED); }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(STOPPED);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
const issues = (error: z.ZodError) => error.issues.slice(0, 10).map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; ");

/** One offered tool: its schema, the context it runs in and what it does. `proposal` marks the drafting tool. `failed`
 * marks a result that is the tool's own structured error (a lookup that got no answer): the model reads it as it is,
 * and the call is reported as failed. `declined` marks one the tool chose not to do (a web lookup Saldo would not run),
 * reported as such, the model again reading the result as it is. */
interface OfferedTool {
  title: string; description: string; input: z.ZodObject; context: () => CapabilityContext; proposal: boolean;
  run(args: unknown, context: CapabilityContext): Promise<{ value: unknown; proposal?: string; sources?: WebSource[]; failed?: boolean; declined?: boolean; person?: boolean }>;
}

/** A bridge for one turn: it counts the proposals it drafted, so a host makes a new one for each question. */
export function createToolBridge(capabilities: Capability[], context: () => CapabilityContext, options: ToolBridgeOptions = {}): ToolBridge {
  const offered = new Map<string, OfferedTool>(capabilities.filter((capability) => capability.access === "read").map((capability) => [capability.name, {
    title: capability.title, description: capability.description, input: capability.input, context, proposal: false,
    run: async (args, ledger) => ({ value: await capability.handler(args as never, ledger) }),
  }]));
  if (options.proposals && !offered.has(proposalTool.name)) offered.set(proposalTool.name, { ...proposalTool, context: options.proposals, proposal: true,
    run: async (args, ledger) => { const { batchId, result } = draftProposal(ledger.db(), args as never); return { value: result, proposal: batchId }; } });
  const companies = options.companies;
  if (companies && !offered.has(COMPANY_LOOKUP_TOOL)) offered.set(COMPANY_LOOKUP_TOOL, { ...companyLookupTool, context, proposal: false,
    run: (args, ledger) => lookupTransactionCompanies(ledger.db(), args as never, companies, ledger.signal) });
  const webLookup = options.webLookup;
  if (webLookup && !offered.has(COMPANY_WEB_LOOKUP_TOOL)) offered.set(COMPANY_WEB_LOOKUP_TOOL, { ...webLookupTool, context, proposal: false,
    run: (args, ledger) => lookupCompanyOnWeb(ledger.db(), args as never, webLookup, ledger.signal) });
  let lookups = 0, webLookups = 0;
  // The IDs of the drafts this bridge made, as the ledger returned them, and the list they are cleaned up through.
  const drafts: string[] = [];
  const open = options.drafts ?? (options.proposals ? createOpenDrafts(() => options.proposals!().db()) : undefined);
  const tools = [...offered].map(([name, tool]) => ({ name, description: `${tool.title}. ${tool.description}`, parameters: toolParameters(tool.input) }));
  const resolve = (call: Pick<FunctionCall, "name" | "namespace">) => {
    if (call.namespace && call.namespace !== TOOL_NAMESPACE) return null;
    // The name may come back qualified with the namespace.
    const name = call.name.replace(new RegExp(`^${TOOL_NAMESPACE}(?:\\.|__)`), "");
    return offered.has(name) ? name : null;
  };

  async function run(call: FunctionCall, signal?: AbortSignal): Promise<ToolResult> {
    // A stopped answer starts nothing: no ledger is opened and no handler runs.
    if (signal?.aborted) return { ok: false, output: JSON.stringify(failure("INTERRUPTED", "The tool was stopped.")) };
    const name = resolve(call), tool = name ? offered.get(name) : undefined;
    // An unknown name is answered in the read context: it opens nothing for writing.
    const base = tool?.context ?? context;
    const ledgerContext = signal ? () => ({ ...base(), signal }) : base;
    return withLedger(ledgerContext, async (ledger): Promise<ToolResult> => {
      const finish = (value: unknown, ok: boolean, proposal?: string): ToolResult => {
        let body: unknown;
        try { body = sanitizeToolValue(value); } catch {
          return { ok: false, output: JSON.stringify(failure("UNEXPECTED_ERROR", "The tool failed, and its result could not be sanitized.")), ...(proposal ? { proposal } : {}) };
        }
        return { ok, output: truncate(JSON.stringify(body) ?? "null", options.maxResultChars), ...(proposal ? { proposal } : {}) };
      };
      if (!tool) return finish(failure("NOT_FOUND", `There is no tool named ${call.name}. Use one of the tools offered.`), false);
      if (tool.proposal && drafts.length >= MAX_PROPOSALS_PER_TURN) {
        return finish(failure("TOO_MANY_PROPOSALS", `Not drafted: one question may draft at most ${MAX_PROPOSALS_PER_TURN} proposals. Tell the person what else you would propose.`), false);
      }
      let args: unknown;
      try { args = call.arguments.trim() ? JSON.parse(call.arguments) : {}; } catch { return finish(failure("VALIDATION_ERROR", "The arguments are not valid JSON."), false); }
      const parsed = tool.input.safeParse(args);
      if (!parsed.success) return finish(failure("VALIDATION_ERROR", `Invalid arguments. ${issues(parsed.error)}`), false);
      if (name === COMPANY_LOOKUP_TOOL && ++lookups > MAX_LOOKUPS_PER_TURN) {
        return finish(failure("TOO_MANY_LOOKUPS", `Not looked up: one question may look up companies at most ${MAX_LOOKUPS_PER_TURN} times. Ask the person about the rest.`), false);
      }
      if (name === COMPANY_WEB_LOOKUP_TOOL && ++webLookups > MAX_WEB_LOOKUPS_PER_TURN) {
        return finish(failure("TOO_MANY_WEB_LOOKUPS", `Not looked up: one question may look on the web at most ${MAX_WEB_LOOKUPS_PER_TURN} times. Ask the person about the rest.`), false);
      }
      // Opening the ledger or parsing may have taken long enough for the answer to be stopped.
      if (signal?.aborted) return { ok: false, output: JSON.stringify(failure("INTERRUPTED", "The tool was stopped.")) };
      try {
        // A draft is written before its call returns, so its ID is always waited for: the app must hear of every draft.
        const work = tool.run(parsed.data, ledger);
        const { value, proposal, sources, failed, declined, person } = tool.proposal ? await work : await untilAborted(work, signal);
        if (proposal) { drafts.push(proposal); open?.add(proposal, options.turn); }
        const result = finish(value, !failed, proposal);
        // Checked again here, so whatever a tool returns, the page is only ever given https sources of bounded size.
        const shown = name === COMPANY_WEB_LOOKUP_TOOL && result.ok && Array.isArray(sources)
          ? sources.flatMap((source) => { const kept = typeof source?.url === "string" ? webSource(source.url, typeof source.title === "string" ? source.title : null) : null; return kept ? [kept] : []; }) : [];
        return { ...result, ...(shown.length ? { sources: shown } : {}), ...(result.ok && declined ? { declined: true } : {}),
          ...(name === COMPANY_WEB_LOOKUP_TOOL && person === true && !declined ? { person: true } : {}) };
      } catch (error) {
        if (error === STOPPED) return { ok: false, output: JSON.stringify(failure("INTERRUPTED", "The tool was stopped.")) };
        // A Saldo error is meant for the caller; anything else may carry internals, so it is not echoed.
        return finish(error instanceof SaldoError ? failure(error.code, error.message) : failure("UNEXPECTED_ERROR", "The tool failed."), false);
      }
    }).catch(() => ({ ok: false, output: JSON.stringify(failure("UNEXPECTED_ERROR", "The ledger could not be opened for this tool.")) }));
  }

  async function discardDrafts() { open?.discard(drafts); }

  return { tools, resolve, run, discardDrafts };
}

/** The ledger's main currency (the one most accounts use), for the standing instructions. */
export async function ledgerCurrency(context: () => CapabilityContext): Promise<string | null> {
  try {
    return await withLedger(context, (ledger) => {
      const row = ledger.db().prepare("SELECT currency_code FROM accounts WHERE currency_code IS NOT NULL AND currency_code <> '' GROUP BY currency_code ORDER BY COUNT(*) DESC, currency_code LIMIT 1").get() as { currency_code?: string } | undefined;
      return row?.currency_code && /^[A-Z]{3}$/.test(row.currency_code) ? row.currency_code : null;
    });
  } catch { return null; }
}
