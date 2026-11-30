/**
 * One user turn: ask the model, stream its text, run the read tools it asks for, send their results back with the
 * whole history, and repeat until it answers. Every request carries the full context, since nothing is stored
 * upstream. A turn ends with exactly one `done` or one `error` event.
 */
import type { ResponsesProvider } from "./chatgpt/client.js";
import {
  assistantMessage, classifyStreamFailure, cleanCode, developerMessage, failureMessage, type FunctionCall, functionCall, functionCallOutput, type InputItem,
  type OutputItem, REPLAY_MODE, type ReplayMode, replayItems, responsesRequest, type ToolPlacement, userMessage,
} from "./chatgpt/protocol.js";
import { AssistantError, type ErrorDetail, errorEvent } from "./errors.js";
import { type ToolBridge, truncate } from "./tools.js";
import type { ChatMessage, TurnEvent } from "./types.js";

export const MAX_TOOL_ROUNDS = 8;
/** Calls beyond this in one response get an error result instead of running. */
export const MAX_CALLS_PER_ROUND = 8;
/** A response asking for more calls than this ends the turn: each call needs an output, even a refusal, and so many
 * would add up to more than the question's budget. */
export const MAX_CALLS_PER_RESPONSE = 32;
export const MAX_QUESTION_CHARS = 8_000;
export const MAX_HISTORY_MESSAGES = 20;
export const MAX_HISTORY_CHARS = 40_000;
/** Characters of tool output one question may gather, across every round: four full results. */
export const MAX_TURN_TOOL_CHARS = 96_000;
const OUTPUT_LIMIT = "The tool results for this question have reached the limit for one question. Answer with what the results so far show.";
const TOO_MANY_CALLS = JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "Too many tool calls at once. Make fewer calls." } });
const OVER_BUDGET = JSON.stringify({ error: { code: "TOOL_OUTPUT_LIMIT", message: OUTPUT_LIMIT } });

const FINAL_ROUND = "You have used every tool call this question allows. Do not call tools again. Answer now with what the results so far show, and say what is missing.";

/** What one request did, for the live check's report: shapes and counts only, never content. */
export interface RoundReport {
  round: number;
  replay: ReplayMode;
  /** Output item types in order, such as reasoning, function_call, message. */
  outputTypes: string[];
  reasoningItems: number;
  /** Reasoning items that came with `encrypted_content`. */
  encryptedReasoning: number;
  calls: Array<{ name: string; namespace: string | null }>;
  failure?: ErrorDetail & { kind: string };
}

export interface TurnOptions {
  provider: ResponsesProvider;
  tools: ToolBridge;
  model: string;
  instructions: string;
  history: ChatMessage[];
  question: string;
  signal: AbortSignal;
  replay?: ReplayMode;
  placement?: ToolPlacement;
  maxToolRounds?: number;
  /** The connection the conversation belongs to; every request of the turn is sent under it or not at all. */
  connectionId?: string;
  onRound?: (report: RoundReport) => void;
}

/** The most recent messages that fit the caps, oldest first. */
export function capHistory(history: ChatMessage[]): InputItem[] {
  const kept: ChatMessage[] = [];
  let size = 0;
  for (let index = history.length - 1; index >= 0 && kept.length < MAX_HISTORY_MESSAGES; index--) {
    const message = history[index];
    if (!message || (message.role !== "user" && message.role !== "assistant") || typeof message.text !== "string" || !message.text.trim()) continue;
    if ((size += message.text.length) > MAX_HISTORY_CHARS) break;
    kept.unshift(message);
  }
  return kept.map((message) => message.role === "user" ? userMessage(message.text) : assistantMessage(message.text));
}

const cancelled = () => new AssistantError("cancelled");

export async function* runTurn(options: TurnOptions): AsyncGenerator<TurnEvent> {
  const { signal, provider, tools } = options, replay = options.replay ?? REPLAY_MODE, maxRounds = options.maxToolRounds ?? MAX_TOOL_ROUNDS;
  let round = 0;
  try {
    const question = options.question.trim();
    if (!question) throw new AssistantError("rejected", "Type a question to get an answer.");
    if (question.length > MAX_QUESTION_CHARS) throw new AssistantError("rejected", "That question is too long for one answer. Shorten it and try again.");
    const input: InputItem[] = [...capHistory(options.history), userMessage(question)];
    let toolRounds = 0, wrote = false, tail = "", budget = MAX_TURN_TOOL_CHARS;
    for (;; round++) {
      if (signal.aborted) throw cancelled();
      const last = toolRounds >= maxRounds || budget <= 0;
      const body = responsesRequest({ model: options.model, instructions: options.instructions, input: last ? [...input, developerMessage(FINAL_ROUND)] : input,
        tools: tools.tools, placement: options.placement, replay });
      const output: OutputItem[] = [], calls: FunctionCall[] = [];
      let completed: OutputItem[] | null = null, separated = false;
      for await (const event of provider.stream(body, signal, options.connectionId === undefined ? {} : { connectionId: options.connectionId })) {
        if (signal.aborted) throw cancelled();
        if (event.type === "text") {
          // Text from a later request continues the answer as a new paragraph.
          const delta = !separated && wrote && !/\s$/.test(tail) ? `\n\n${event.delta}` : event.delta;
          separated = wrote = true;
          tail = delta.slice(-1);
          yield { type: "text", delta };
        } else if (event.type === "call") { calls.push(event.call); output.push(event.item); }
        else if (event.type === "item") output.push(event.item);
        else if (event.type === "completed") completed = event.output;
        else if (event.type === "failed") {
          const kind = classifyStreamFailure(event.code);
          throw new AssistantError(kind, failureMessage(kind, event.code), { code: event.code });
        } else if (event.type === "incomplete") throw new AssistantError(event.reason === "content_filter" ? "rejected" : "unavailable", "ChatGPT stopped before finishing the answer. Try again.", { code: event.reason });
        else throw new AssistantError("unavailable", "The answer was cut off. Try again.");
      }
      if (signal.aborted) throw cancelled();
      if (!completed) throw new AssistantError("unavailable", "The answer was cut off. Try again.");
      // A stream that did not announce its items one by one still lists them in the completed response.
      if (!output.length && completed.length) for (const item of completed) {
        output.push(item);
        const call = functionCall(item);
        if (call) calls.push(call);
      }
      const reasoning = output.filter((item) => item.type === "reasoning");
      options.onRound?.({ round, replay, outputTypes: output.map((item) => cleanCode(item.type) ?? "unknown"), reasoningItems: reasoning.length,
        encryptedReasoning: reasoning.filter((item) => typeof item.encrypted_content === "string" && item.encrypted_content).length,
        calls: calls.map((call) => ({ name: cleanCode(call.name) ?? "unknown", namespace: cleanCode(call.namespace) })) });
      if (!calls.length) { yield { type: "done" }; return; }
      if (last) {
        if (wrote) { yield { type: "done" }; return; }
        throw new AssistantError("rejected", "This question needed more lookups than one answer allows. Try a narrower question.");
      }
      if (calls.length > MAX_CALLS_PER_RESPONSE) throw new AssistantError("rejected", "This question needed more lookups than one answer allows. Try a narrower question.");
      toolRounds++;
      input.push(...replayItems(output, replay));
      // Every output counts against the budget, refusals included, since each one is sent with every later request.
      const send = (callId: string, text: string) => { budget -= text.length; input.push(functionCallOutput(callId, text)); };
      for (const [index, call] of calls.entries()) {
        if (signal.aborted) throw cancelled();
        if (index >= MAX_CALLS_PER_ROUND) { send(call.callId, TOO_MANY_CALLS); continue; }
        if (budget <= 0) { send(call.callId, OVER_BUDGET); continue; }
        const name = tools.resolve(call) ?? cleanCode(call.name) ?? "unknown";
        yield { type: "tool", name, status: "started" };
        const result = await tools.run(call, signal);
        if (signal.aborted) throw cancelled();
        yield { type: "tool", name, status: result.ok ? "done" : "failed" };
        send(call.callId, truncate(result.output, budget, OUTPUT_LIMIT));
      }
    }
  } catch (error) {
    // An unexpected error is reported by its class name only: its message may hold anything.
    const failure = error instanceof AssistantError ? { kind: error.code, ...error.detail } : { kind: "internal", code: cleanCode(error instanceof Error ? error.name : typeof error) };
    if (failure.kind !== "cancelled" && !signal.aborted) options.onRound?.({ round, replay, outputTypes: [], reasoningItems: 0, encryptedReasoning: 0, calls: [], failure });
    yield errorEvent(error, signal);
  }
}
