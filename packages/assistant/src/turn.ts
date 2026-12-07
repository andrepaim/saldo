/**
 * One user turn: ask the model, stream its text, run the tools it asks for (the read tools, and the one that drafts a
 * proposal when it is offered), send their results back with the whole history, and repeat until it answers. Every
 * request carries the full context, since nothing is stored upstream. A turn ends with exactly one `done` or one
 * `error` event. A turn that ends any other way than with `done` (stopped, failed, or no longer read because its
 * stream closed) discards the drafts it made that are still drafts: the page may never have heard of one, and none
 * is left in the ledger for a person who cannot see it. A finished turn keeps its drafts for the person to decide.
 */
import type { ResponsesProvider } from "./chatgpt/client.js";
import {
  assistantMessage, classifyStreamFailure, cleanCode, developerMessage, failureMessage, type FunctionCall, functionCall, functionCallOutput, type InputItem,
  type OutputItem, REPLAY_MODE, type ReplayMode, replayItems, responsesRequest, type ToolPlacement, userMessage,
} from "./chatgpt/protocol.js";
import { AssistantError, type ErrorDetail, errorEvent } from "./errors.js";
import { type ToolBridge, type ToolResult, truncate } from "./tools.js";
import type { ChatMessage, TurnEvent } from "./types.js";
import type { WebSource } from "./web-lookup.js";

export const MAX_TOOL_ROUNDS = 8;
/** Calls beyond this in one response get an error result instead of running. */
export const MAX_CALLS_PER_ROUND = 8;
/** A response asking for more calls than this ends the turn: each call needs an output, even a refusal, so this
 * bounds how many refusals a request can carry. */
export const MAX_CALLS_PER_RESPONSE = 32;
export const MAX_QUESTION_CHARS = 8_000;
export const MAX_HISTORY_MESSAGES = 20;
export const MAX_HISTORY_CHARS = 40_000;
/** Characters of tool results one question may gather, across every round: four full results. Each result is cut to
 * fit what is left, its truncation note included, so the results in a request never add up to more. */
export const MAX_TURN_TOOL_CHARS = 96_000;
/** Below this much of the budget left a call is not run, since its result could not fit with its truncation note. */
const MIN_RESULT_ROOM = 1_000;
const OUTPUT_LIMIT = "The tool results for this question have reached the limit for one question. Answer with what the results so far show.";
// What a call that is not run gets instead of a result: short and fixed, so their total is bounded by the call limits.
const TOO_MANY_CALLS = JSON.stringify({ error: { code: "TOO_MANY_CALLS", message: "Not run: too many calls at once." } });
const OVER_BUDGET = JSON.stringify({ error: { code: "TOOL_OUTPUT_LIMIT", message: "Not run: answer with the results so far." } });
/** The most tool output, results and refusals, that any request of a turn carries: the results' budget, plus a refusal
 * for every call that can be answered without running, at most MAX_CALLS_PER_RESPONSE in each of MAX_TOOL_ROUNDS rounds
 * (calls in a request past the last round, or past the budget, are never answered: that request asks for the answer). */
export const MAX_REQUEST_TOOL_CHARS = MAX_TURN_TOOL_CHARS + MAX_TOOL_ROUNDS * MAX_CALLS_PER_RESPONSE * Math.max(TOO_MANY_CALLS.length, OVER_BUDGET.length);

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

/** A result fitted to the `room` left in the question's budget, and the pages the person may be shown with it: exactly
 * those the model's copy lists. A result that fits is kept whole. A web lookup's that does not loses its sources from
 * the last until it fits, and if even none fits it is cut, as any other result is, with none. */
function fitResult(result: ToolResult, room: number): { output: string; sources: WebSource[] } {
  const sources = result.sources ?? [];
  let value: object | null = null;
  // A copy that does not read as an object (one the bridge cut, say) lists no source.
  try { const parsed: unknown = sources.length ? JSON.parse(result.output) : null; if (parsed && typeof parsed === "object") value = parsed; } catch { value = null; }
  const listed: unknown[] = value && Array.isArray((value as { sources?: unknown }).sources) ? (value as { sources: unknown[] }).sources : [];
  const shown = (kept: number) => sources.filter((source) => listed.slice(0, kept).some((item) => {
    const given = item as { title?: unknown; url?: unknown } | null;
    return given?.title === source.title && given?.url === source.url;
  }));
  if (result.output.length <= room) return { output: result.output, sources: shown(listed.length) };
  for (let kept = listed.length - 1; kept >= 0; kept--) {
    const output = JSON.stringify({ ...value, sources: listed.slice(0, kept) });
    if (output.length <= room) return { output, sources: shown(kept) };
  }
  return { output: truncate(listed.length ? JSON.stringify({ ...value, sources: [] }) : result.output, room, OUTPUT_LIMIT), sources: [] };
}

export async function* runTurn(options: TurnOptions): AsyncGenerator<TurnEvent> {
  // Never more rounds than MAX_REQUEST_TOOL_CHARS allows for.
  const { signal, provider, tools } = options, replay = options.replay ?? REPLAY_MODE, maxRounds = Math.min(options.maxToolRounds ?? MAX_TOOL_ROUNDS, MAX_TOOL_ROUNDS);
  let round = 0, finished = false;
  try {
    const question = options.question.trim();
    if (!question) throw new AssistantError("rejected", "Type a question to get an answer.");
    if (question.length > MAX_QUESTION_CHARS) throw new AssistantError("rejected", "That question is too long for one answer. Shorten it and try again.");
    const input: InputItem[] = [...capHistory(options.history), userMessage(question)];
    let toolRounds = 0, wrote = false, tail = "", budget = MAX_TURN_TOOL_CHARS;
    for (;; round++) {
      if (signal.aborted) throw cancelled();
      const last = toolRounds >= maxRounds || budget < MIN_RESULT_ROOM;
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
        // A hosted search's progress: the chat's own request never offers one, so there is nothing to keep.
        else if (event.type === "search") continue;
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
      if (!calls.length) { finished = true; yield { type: "done" }; return; }
      if (last) {
        if (wrote) { finished = true; yield { type: "done" }; return; }
        throw new AssistantError("rejected", "This question needed more lookups than one answer allows. Try a narrower question.");
      }
      if (calls.length > MAX_CALLS_PER_RESPONSE) throw new AssistantError("rejected", "This question needed more lookups than one answer allows. Try a narrower question.");
      toolRounds++;
      input.push(...replayItems(output, replay));
      const send = (callId: string, text: string) => input.push(functionCallOutput(callId, text));
      for (const [index, call] of calls.entries()) {
        if (signal.aborted) throw cancelled();
        if (index >= MAX_CALLS_PER_ROUND) { send(call.callId, TOO_MANY_CALLS); continue; }
        if (budget < MIN_RESULT_ROOM) { send(call.callId, OVER_BUDGET); continue; }
        const name = tools.resolve(call) ?? cleanCode(call.name) ?? "unknown";
        yield { type: "tool", name, status: "started" };
        const result = await tools.run(call, signal);
        if (signal.aborted) throw cancelled();
        yield { type: "tool", name, status: !result.ok ? "failed" : result.declined ? "declined" : "done", ...(result.person ? { about: "person" as const } : {}) };
        // Only the ID: the page reads the draft from the ledger itself, so no ledger text and nothing the model wrote
        // reaches it this way.
        if (result.proposal) yield { type: "proposal", batchId: result.proposal };
        // The result fitted to the budget first, so the person is shown exactly the pages the model is given: those a web
        // lookup cites, as the bridge checked them, never anything the chat's model wrote.
        const { output, sources } = fitResult(result, budget);
        if (sources.length) yield { type: "sources", sources: sources.map(({ title, url }) => ({ title, url })) };
        budget -= output.length;
        send(call.callId, output);
      }
    }
  } catch (error) {
    // An unexpected error is reported by its class name only: its message may hold anything.
    const failure = error instanceof AssistantError ? { kind: error.code, ...error.detail } : { kind: "internal", code: cleanCode(error instanceof Error ? error.name : typeof error) };
    if (failure.kind !== "cancelled" && !signal.aborted) options.onRound?.({ round, replay, outputTypes: [], reasoningItems: 0, encryptedReasoning: 0, calls: [], failure });
    // Before the page hears that the turn ended, so the ledger already says what became of its drafts.
    await tools.discardDrafts();
    yield errorEvent(error, signal);
  } finally {
    // Also when the stream closed while an event was being delivered, a proposal's included.
    if (!finished) await tools.discardDrafts();
  }
}
