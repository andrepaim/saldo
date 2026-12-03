import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { SaldoError, validationError } from "@saldo/core/errors";
import type { AssistantService, TurnEvent } from "@saldo/assistant/types";

// A question is something a person types; the history is resent whole with every turn, so it is bounded by count and
// by total length, well inside what a model's context holds.
const MAX_QUESTION = 4_000, MAX_HISTORY_MESSAGES = 50, MAX_HISTORY_TEXT = 200_000;
const HEARTBEAT_MS = 15_000;
// The host's own opaque ID of a ChatGPT sign-in; far shorter than this in practice.
const MAX_CONNECTION_ID = 200;
// The undecided proposals the page shows, by batch ID: each one keeps its draft from the cleanup a turn or a sweep
// makes, and that is all it can do. Bounded like any input; only the shape of an ID gets through. The page keeps the
// undecided cards it shows within the same number (MAX_SHOWN_PROPOSALS in frontend/src/ChatPage.tsx, which is built on
// its own and cannot import this): change both together.
const MAX_OPEN_PROPOSALS = 100;
const openProposals = z.array(z.string().regex(/^[A-Za-z0-9-]{1,64}$/)).max(MAX_OPEN_PROPOSALS);
// The page numbers its turn requests, each higher than the last (see the assistant's OpenDrafts): a turn's drafts carry
// its number, and a sweep names the last one the page had asked, so it never reaches a later question's drafts.
const turnNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const turnInput = z.object({
  question: z.string().trim().min(1).max(MAX_QUESTION),
  history: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(MAX_HISTORY_TEXT) })).default([]),
  // The account the conversation began under, so a turn is never answered under another. Only a first question may
  // leave it out; the assistant then pins the turn to the account signed in when it starts.
  connectionId: z.string().min(1).max(MAX_CONNECTION_ID).optional(),
  turn: turnNumber.optional(),
  openProposals: openProposals.optional(),
});
const sweepInput = z.object({ openProposals, through: turnNumber }).strict();
const ENDED_EARLY: TurnEvent = { type: "error", code: "internal", message: "The answer stopped before it was finished. Try again." };
const FAILED: TurnEvent = { type: "error", code: "internal", message: "Something went wrong while answering. Try again." };
const frame = (event: TurnEvent) => `data: ${JSON.stringify(event)}\n\n`;

function parseTurn(body: unknown) {
  const input = turnInput.parse(body);
  if (input.history.length > MAX_HISTORY_MESSAGES || input.history.reduce((total, message) => total + message.text.length, 0) > MAX_HISTORY_TEXT) {
    throw validationError("This conversation is too long to continue. Start a new one.");
  }
  if (input.history.length && input.connectionId === undefined) throw validationError("This conversation cannot continue. Start a new chat.");
  return input;
}

/** `POST /api/assistant/turns`: one turn as a server-sent event stream, one `data:` line of JSON per TurnEvent, ending
 * after `done` or `error`. A bad body is refused as JSON before the stream opens; once it is open every failure is an
 * `error` event. The reply is hijacked, so Fastify's onSend hooks and error handler never see it: this handler sets
 * its own headers, never throws after the hijack, and logs a failure by its code only, because a turn's question and
 * the model's text must not reach the log. */
export function registerTurnRoute(app: FastifyInstance, assistant: AssistantService) {
  app.post("/api/assistant/turns", { bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    const { question, history, connectionId, turn, openProposals: shown } = parseTurn(request.body);
    const controller = new AbortController();
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const write = (chunk: string) => { if (!res.destroyed && !res.writableEnded) res.write(chunk); };
    // The response closes before it ends only when the client went away: stop the turn.
    const closed = () => { if (!res.writableEnded) controller.abort(); };
    res.on("close", closed);
    res.on("error", closed);
    // A comment line every few seconds keeps proxies and the browser from closing a stream the model is silent on.
    const heartbeat = setInterval(() => write(": keep-alive\n\n"), HEARTBEAT_MS);
    try {
      let ended = false;
      for await (const event of assistant.turn({ history, question, signal: controller.signal, ...(connectionId === undefined ? {} : { connectionId }), ...(turn === undefined ? {} : { turn }), ...(shown ? { openProposals: shown } : {}) })) {
        if (controller.signal.aborted) break;
        write(frame(event));
        if (event.type === "done" || event.type === "error") { ended = true; break; }
      }
      if (!ended && !controller.signal.aborted) write(frame(ENDED_EARLY));
    } catch (error) {
      if (!controller.signal.aborted) {
        request.log.error({ method: request.method, route: request.routeOptions.url, statusCode: 200, code: error instanceof SaldoError ? error.code : "TURN_FAILED" }, "Assistant turn failed");
        write(frame(FAILED));
      }
    } finally {
      clearInterval(heartbeat);
      if (!res.destroyed && !res.writableEnded) res.end();
    }
  });
  // `POST /api/assistant/proposals/sweep`: the page stopped an answer or cleared the conversation, and names the
  // undecided proposals it still shows and the last turn it had asked; every other draft those turns made is discarded.
  app.post("/api/assistant/proposals/sweep", async (request) => {
    const { openProposals: shown, through } = sweepInput.parse(request.body);
    await assistant.sweepProposals(shown, through);
    return { ok: true };
  });
}
