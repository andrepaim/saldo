import type { Capability, CapabilityContext } from "@saldo/core/mcp/registry";
import type { SecretStore } from "@saldo/core/secrets";
import { createResponsesClient } from "./chatgpt/client.js";
import { createChatGptSession } from "./chatgpt/session.js";
import { ACCOUNT_CHANGED, AssistantError, CONVERSATION_UNBOUND, errorEvent } from "./errors.js";
import { buildInstructions } from "./instructions.js";
import { createToolBridge, ledgerCurrency } from "./tools.js";
import { runTurn } from "./turn.js";
import type { AssistantService, ChatMessage, TurnEvent } from "./types.js";

/** The name the ChatGPT account (registration and tokens) is stored under in a SecretStore. */
export const CHATGPT_SECRET = "chatgpt";

/** What a host supplies to run chat. */
export interface AssistantServiceOptions {
  /** Where the ChatGPT account lives (under CHATGPT_SECRET). */
  secrets: SecretStore;
  /** Every capability the host has; the service offers the model only the read ones. */
  capabilities: Capability[];
  /** The ledger for one tool call, asked for once per call. The service always runs tools with redaction on. Each
   * `db()` must return a fresh connection that nothing else holds or closes: the service opens at most one per call
   * and closes it when the call ends, so the host must not close it, cache it or hand it to another call. */
  context: () => CapabilityContext;
  /** The ledger for one call of the drafting tool, opened for writing, with the same rules as `context`. Give it only
   * when the ledger may be written: without it (read-only mode) the model is offered no drafting tool and is told it
   * cannot propose anything. The model can only draft; applying is the person's, in the app. */
  proposals?: () => CapabilityContext;
  /** Opens the sign-in page in the user's browser. */
  openExternal: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export function createAssistantService(options: AssistantServiceOptions): AssistantService {
  const now = options.now ?? (() => new Date());
  const session = createChatGptSession({ secrets: options.secrets, secretName: CHATGPT_SECRET, openExternal: options.openExternal, fetchImpl: options.fetchImpl, now });
  const provider = createResponsesClient({ session, fetchImpl: options.fetchImpl });
  // One turn at a time; disconnecting stops it.
  let active: AbortController | null = null;

  async function* turn(input: { history: ChatMessage[]; question: string; signal: AbortSignal; connectionId?: string }): AsyncGenerator<TurnEvent> {
    if (active) { yield { type: "error", code: "rejected", message: "Another answer is still in progress. Wait for it to finish or stop it first." }; return; }
    const controller = active = new AbortController(), signal = AbortSignal.any([input.signal, controller.signal]);
    try {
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
        instructions = buildInstructions({ now: now(), currency: await ledgerCurrency(options.context), proposals: Boolean(options.proposals) });
      } catch (error) { yield errorEvent(error, signal); return; }
      // A bridge per turn, since it counts the proposals one question drafts.
      const tools = createToolBridge(options.capabilities, options.context, options.proposals ? { proposals: options.proposals } : {});
      yield* runTurn({ provider, tools, model, instructions, history, question: String(input.question ?? ""), signal, connectionId });
    } finally {
      if (active === controller) active = null;
    }
  }

  return {
    account: () => session.account(),
    connect: () => session.connect(),
    cancelConnect: () => session.cancelConnect(),
    disconnect: () => { active?.abort(); return session.disconnect(); },
    selectModel: (id) => session.selectModel(id),
    turn,
  };
}
