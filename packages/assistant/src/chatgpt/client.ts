import { AssistantError } from "../errors.js";
import { carriesHostedTool, classifyHttpFailure, errorInfo, failureMessage, isSealedLookup, readResponseStream, RESPONSES_URL, type StreamEvent } from "./protocol.js";
import type { ChatGptSession } from "./session.js";

/** Sends one Responses request and streams its events. The turn loop talks only to this. */
export interface ResponsesProvider {
  /** With `connectionId`, every token it sends is that connection's (see ChatGptSession.accessToken). With
   * `refresh: false` the sign-in is never refreshed nor changed: the current token is used only while it is valid (else
   * the request is not sent and it fails `unavailable`), and a 401 is reported as it is. */
  stream(body: unknown, signal: AbortSignal, options?: { connectionId?: string; refresh?: false }): AsyncGenerator<StreamEvent>;
}

const REQUEST_TIMEOUT = 5 * 60_000;

/** The plan channel: the account's bearer token, one forced refresh and retry on a 401, and each failure mapped to
 * the contract's codes with a safe diagnostic (status, error code, parameter; never the body). A body that offers a
 * hosted tool (web search) is sent only when it is a sealed lookup that webLookupRequest built: a request that carries
 * the ledger tools or the conversation can never reach the web. */
export function createResponsesClient(options: { session: Pick<ChatGptSession, "accessToken">; fetchImpl?: typeof fetch; timeoutMs?: number }): ResponsesProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const cancelled = () => new AssistantError("cancelled");
  return {
    async *stream(body, signal, bound = {}) {
      if (carriesHostedTool(body) && !isSealedLookup(body)) throw new AssistantError("internal", undefined, { code: "hosted_tool_refused" });
      const payload = JSON.stringify(body);
      let rejected: string | undefined;
      for (let attempt = 0; ; attempt++) {
        if (signal.aborted) throw cancelled();
        // Each attempt fetches its token, so a retry after a refresh is checked against the expected account too.
        const token = await options.session.accessToken({ ...(rejected ? { rejected } : {}), ...(bound.connectionId === undefined ? {} : { connectionId: bound.connectionId }),
          ...(bound.refresh === false ? { refresh: false } : {}) });
        if (signal.aborted) throw cancelled();
        let response: Response;
        try {
          // A redirect would forward the token and the ledger context to wherever it points.
          response = await fetchImpl(RESPONSES_URL, { method: "POST", body: payload, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT)]),
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "text/event-stream" } });
        } catch { throw signal.aborted ? cancelled() : new AssistantError("unavailable"); }
        if (response.status === 401 && attempt === 0 && bound.refresh !== false) {
          await response.body?.cancel().catch(() => undefined);
          rejected = token;
          continue;
        }
        if (!response.ok) {
          const { code, param } = errorInfo(await response.text().catch(() => ""));
          const kind = classifyHttpFailure(response.status, code);
          throw new AssistantError(kind, failureMessage(kind, code, response.status), { status: response.status, code, param });
        }
        try { yield* readResponseStream(response.body); } catch (error) {
          if (error instanceof AssistantError) throw error;
          throw signal.aborted ? cancelled() : new AssistantError("unavailable");
        }
        return;
      }
    },
  };
}
