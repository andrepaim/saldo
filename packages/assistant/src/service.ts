import type { SqliteDatabase } from "@saldo/core/database";
import type { Capability, CapabilityContext } from "@saldo/core/mcp/registry";
import type { SecretStore } from "@saldo/core/secrets";
import { createResponsesClient } from "./chatgpt/client.js";
import { createChatGptSession } from "./chatgpt/session.js";
import { type CompanyLookupOptions, withRegistryClient } from "./companies.js";
import { ACCOUNT_CHANGED, AssistantError, CONVERSATION_UNBOUND, errorEvent } from "./errors.js";
import { createOpenDrafts } from "./drafts.js";
import { buildInstructions } from "./instructions.js";
import { createToolBridge, ledgerCurrency } from "./tools.js";
import { runTurn } from "./turn.js";
import type { AssistantService, ChatMessage, TurnEvent } from "./types.js";
import { createWebSearch, NOT_AVAILABLE, type WebSearch } from "./web-lookup.js";

/** The name the ChatGPT account (registration and tokens) is stored under in a SecretStore. */
export const CHATGPT_SECRET = "chatgpt";

/** What a host supplies to run chat. */
export interface AssistantServiceOptions {
  /** Where the ChatGPT account lives (under CHATGPT_SECRET). */
  secrets: SecretStore;
  /** Every capability the host has; the service offers the model only the read ones. */
  capabilities: Capability[];
  /** The ledger for one tool call, asked for once per call. The service always runs tools unredacted. Each
   * `db()` must return a fresh connection that nothing else holds or closes: the service opens at most one per call
   * and closes it when the call ends, so the host must not close it, cache it or hand it to another call. */
  context: () => CapabilityContext;
  /** The ledger for one call of the drafting tool, opened for writing, with the same rules as `context`. Give it only
   * when the ledger may be written: without it (read-only mode) the model is offered no drafting tool and is told it
   * cannot propose anything. The model can only draft; applying is the person's, in the app. */
  proposals?: () => CapabilityContext;
  /** A fresh writable connection to the existing ledger, opened without migrating or checking its schema, for the one
   * write cleanup makes: marking a draft of this run discarded (status only). The service closes it. Without it,
   * cleanup goes through `proposals`, whose schema check can refuse it. */
  cleanup?: () => SqliteDatabase;
  /** Given, the model is offered company_lookup, which asks the public company registry about a CNPJ read from the
   * ledger. The host gives the network (`fetch`) and, only when the ledger may be written, the cache's connection. */
  companies?: CompanyLookupOptions;
  /** True: the model is offered company_web_lookup, which sends one name from the ledger (a card purchase's merchant, or a
   * person the owner paid by PIX or transfer) to a sealed web
   * search on the same ChatGPT plan (web-lookup.ts). Once the plan refuses web search, it is not offered again until
   * the service is made anew (the app restarts). */
  webLookup?: boolean;
  /** Opens the sign-in page in the user's browser. */
  openExternal: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** How long a turn waits for the one before it to end before it is refused as busy. */
  busyWaitMs?: number;
}

/** Long enough for a stopped turn to end (its stream to close, its drafts to be discarded), short enough that a
 * second question sent while an answer is really still arriving is refused promptly. */
const BUSY_WAIT_MS = 5_000;

export function createAssistantService(options: AssistantServiceOptions): AssistantService {
  const now = options.now ?? (() => new Date());
  const session = createChatGptSession({ secrets: options.secrets, secretName: CHATGPT_SECRET, openExternal: options.openExternal, fetchImpl: options.fetchImpl, now });
  const provider = createResponsesClient({ session, fetchImpl: options.fetchImpl });
  // The drafts this run's turns made and no window may show any more; see drafts.ts. None in read-only mode.
  const proposals = options.proposals;
  const drafts = proposals ? createOpenDrafts(options.cleanup ?? (() => proposals().db())) : undefined;
  // One turn at a time; disconnecting stops it. `ended` settles once the turn has wound down completely.
  let active: { controller: AbortController; ended: Promise<void> } | null = null;
  // Set when the plan refused web search: for the rest of this run the tool is not offered and the model not told of it.
  let webRefused = false;
  // One registry client for the run, so every company_lookup call of every question waits at the same start gate.
  const companies = options.companies && withRegistryClient(options.companies);

  /** Until the active turn has ended, `input` is aborted or `ms` have passed, whichever comes first. */
  const settled = (ended: Promise<void>, signal: AbortSignal, ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
    void ended.then(done);
  });

  async function* turn(input: { history: ChatMessage[]; question: string; signal: AbortSignal; connectionId?: string; turn?: number; openProposals?: string[] }): AsyncGenerator<TurnEvent> {
    // A turn just stopped may still be ending when the next question arrives (a question handed over from another
    // page is sent as soon as the page has stopped the answer before it, and the server may not even have seen that
    // request close yet). Waiting a moment for it means such a question is answered instead of refused as busy.
    // One deadline for the whole wait: another question taking the slot first does not start the wait again.
    const deadline = Date.now() + (options.busyWaitMs ?? BUSY_WAIT_MS);
    while (active && !input.signal.aborted && Date.now() < deadline) {
      const before = active;
      await settled(before.ended, input.signal, deadline - Date.now());
      if (active === before) break;
    }
    if (input.signal.aborted) { yield errorEvent(new AssistantError("cancelled"), input.signal); return; }
    if (active) { yield { type: "error", code: "rejected", message: "Another answer is still in progress. Wait for it to finish or stop it first." }; return; }
    let end: () => void = () => undefined;
    const controller = new AbortController(), signal = AbortSignal.any([input.signal, controller.signal]);
    const mine = active = { controller, ended: new Promise<void>((resolve) => { end = resolve; }) };
    try {
      // The page names the undecided proposals it shows; any other open draft of an earlier turn (one whose event never
      // reached it, or from a conversation it has cleared) is discarded before this question is asked.
      if (input.openProposals && input.turn !== undefined) drafts?.start(input.turn, input.openProposals);
      let model: string, instructions: string, connectionId: string;
      const history = Array.isArray(input.history) ? input.history : [];
      try {
        // A conversation belongs to the account it began under, which its later questions name. A first question names
        // none and is pinned here to the account signed in now. Either way every token of the turn is that account's:
        // another account signed in at the start, or by any later token fetch, ends the turn before anything more is sent.
        if (input.connectionId === undefined && history.length) throw new AssistantError("rejected", CONVERSATION_UNBOUND);
        connectionId = await session.connectionId();
        if (input.connectionId !== undefined && connectionId !== input.connectionId) throw new AssistantError("not_connected", ACCOUNT_CHANGED);
        model = await session.model();
        instructions = buildInstructions({ now: now(), currency: await ledgerCurrency(options.context), proposals: Boolean(options.proposals), companies: Boolean(options.companies),
          webLookup: Boolean(options.webLookup) && !webRefused });
      } catch (error) { yield errorEvent(error, signal); return; }
      // The sealed search runs under this turn's account and model; a refusal is remembered, and a later call in the
      // same turn gets the same answer without a request.
      let webLookup: WebSearch | undefined;
      if (options.webLookup && !webRefused) {
        const search = createWebSearch({ provider, model, connectionId });
        webLookup = async (name, lookupSignal, subject) => {
          if (webRefused) return { ok: false, error: NOT_AVAILABLE, unsupported: true };
          const outcome = await search(name, lookupSignal, subject);
          if (!outcome.ok && outcome.unsupported) webRefused = true;
          return outcome;
        };
      }
      // A bridge per turn, since it counts the proposals one question drafts.
      const tools = createToolBridge(options.capabilities, options.context, { ...(proposals && drafts ? { proposals, drafts, ...(input.turn === undefined ? {} : { turn: input.turn }) } : {}),
        ...(companies ? { companies } : {}), ...(webLookup ? { webLookup } : {}) });
      yield* runTurn({ provider, tools, model, instructions, history, question: String(input.question ?? ""), signal, connectionId });
    } finally {
      if (active === mine) active = null;
      end();
    }
  }

  return {
    account: () => session.account(),
    connect: () => session.connect(),
    cancelConnect: () => session.cancelConnect(),
    disconnect: () => { active?.controller.abort(); return session.disconnect(); },
    selectModel: (id) => session.selectModel(id),
    turn,
    // Not waiting for a turn still active: only drafts already made can be swept, and a turn the page stopped
    // discards its own as it ends.
    sweepProposals: async (openProposals, through) => { drafts?.sweep(openProposals, through); },
  };
}
