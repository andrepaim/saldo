import type { TurnEvent } from "./types.js";

export type AssistantErrorCode = Extract<TurnEvent, { type: "error" }>["code"];

/** What went wrong upstream, for diagnostics only: never shown to the user, never holds a token or a body. */
export interface ErrorDetail { status?: number; code?: string | null; param?: string | null }

/** A failure with one of the contract's codes and a short message the app can show as it is. */
export class AssistantError extends Error {
  constructor(public readonly code: AssistantErrorCode, message: string = DEFAULT_MESSAGES[code], public readonly detail: ErrorDetail = {}) {
    super(message);
    this.name = "AssistantError";
  }
}

export const DEFAULT_MESSAGES: Record<AssistantErrorCode, string> = {
  not_connected: "Connect your ChatGPT account to ask questions.",
  quota: "Your ChatGPT plan's usage limit for apps has been reached. You can check it in ChatGPT settings under Usage.",
  entitlement: "ChatGPT plan use is not available for this account. It needs a ChatGPT Plus or Pro plan.",
  unavailable: "ChatGPT is not reachable right now. Try again in a few minutes.",
  cancelled: "Stopped.",
  rejected: "ChatGPT could not take this request.",
  internal: "Something went wrong while answering. Try again.",
};

/** Why a turn bound to one ChatGPT account stopped: another account is signed in now. */
export const ACCOUNT_CHANGED = "The ChatGPT account changed. Start a new chat.";

/** Why a conversation's later question was refused: it did not say which account the conversation began under. */
export const CONVERSATION_UNBOUND = "This conversation cannot continue. Start a new chat.";

/** The error event for anything a turn throws; unknown errors are not echoed. */
export function errorEvent(error: unknown, signal?: AbortSignal): Extract<TurnEvent, { type: "error" }> {
  if (signal?.aborted || (error instanceof AssistantError && error.code === "cancelled")) return { type: "error", code: "cancelled", message: DEFAULT_MESSAGES.cancelled };
  if (error instanceof AssistantError) return { type: "error", code: error.code, message: error.message };
  return { type: "error", code: "internal", message: DEFAULT_MESSAGES.internal };
}
