// Fakes shared by the assistant tests: an event-stream builder, a recording fetch, a connected account and a small
// invented ledger. Nothing here reaches the network.
import fs from "node:fs";
import path from "node:path";
import { openForReadTool } from "@saldo/core/mcp/server";
import type { CapabilityContext } from "@saldo/core/mcp/registry";
import { memorySecretStore } from "@saldo/core/secrets";
import { engineMigrations, openEngineDatabase } from "@saldo/engine/database";

export const encoder = new TextEncoder();

/** Server-sent event frames for a list of Responses events. */
export const frames = (events: unknown[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

/** A stream that delivers `text` in pieces of `size` bytes. */
export function chunked(text: string, size = Number.POSITIVE_INFINITY): ReadableStream<Uint8Array> {
  const bytes = encoder.encode(text);
  return new ReadableStream({ start(controller) {
    for (let offset = 0; offset < bytes.length; offset += Math.min(size, bytes.length)) controller.enqueue(bytes.slice(offset, offset + Math.min(size, bytes.length)));
    controller.close();
  } });
}

export const sseResponse = (events: unknown[], size?: number) => new Response(chunked(frames(events), size), { status: 200, headers: { "content-type": "text/event-stream" } });

export const textDelta = (delta: string) => ({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta });
export const completed = (output: unknown[] = []) => ({ type: "response.completed", response: { id: "resp_1", status: "completed", output } });
export const reasoningItem = (id = "rs_1") => ({ type: "reasoning", id, summary: [], encrypted_content: `opaque-${id}` });
export const callItem = (name: string, args: unknown, callId = "call_1") => ({ type: "function_call", id: `fc_${callId}`, call_id: callId, name, namespace: "saldo", arguments: JSON.stringify(args), status: "completed" });
export const itemDone = (item: unknown, index = 0) => ({ type: "response.output_item.done", output_index: index, item });
export const messageItem = (text: string) => ({ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });

/** A text-only response. */
export const answer = (...deltas: string[]) => [...deltas.map(textDelta), itemDone(messageItem(deltas.join(""))), completed([messageItem(deltas.join(""))])];
/** A response that asks for tools: reasoning, then each call. */
export const toolRequest = (...calls: Array<ReturnType<typeof callItem>>) => {
  const output = [reasoningItem(), ...calls];
  return [...output.map((item, index) => itemDone(item, index)), completed(output)];
};

export interface Recorded { url: string; method: string; headers: Headers; body: string; signal?: AbortSignal }

/** A fetch that records each request and answers from `handler`; anything it does not answer is a test failure. */
export function recordingFetch(handler: (request: Recorded, index: number) => Response | Promise<Response>) {
  const requests: Recorded[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const body = init.body instanceof URLSearchParams ? init.body.toString() : typeof init.body === "string" ? init.body : "";
    const request: Recorded = { url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers), body, ...(init.signal ? { signal: init.signal } : {}) };
    requests.push(request);
    if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return handler(request, requests.length - 1);
  }) as typeof fetch;
  return { fetchImpl, requests, responses: () => requests.filter((request) => request.url.endsWith("/v1/responses")).map((request) => JSON.parse(request.body)) };
}

export const RESPONSES = "https://api.openai.com/v1/responses";
export const TOKEN = "https://auth.openai.com/api/accounts/oauth/token";

/** A stored account that is signed in with plan use, its token valid for an hour after `at`. */
export function connectedAccount(at: Date, overrides: Record<string, unknown> = {}) {
  return { version: 1, hostId: "urn:uuid:00000000-0000-4000-8000-000000000001", clientId: "oaiapp_invented", subject: "subject-invented", label: "someone@example.test",
    accessToken: "access-one", refreshToken: "refresh-one", idToken: "id-one", expiresAt: at.valueOf() + 3_600_000,
    scopes: ["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"],
    models: [{ id: "model-a", label: "Model A" }, { id: "model-b", label: "Model B" }], model: "model-a", ...overrides };
}

export const connectedStore = (at: Date, overrides: Record<string, unknown> = {}) => memorySecretStore({ chatgpt: JSON.stringify(connectedAccount(at, overrides)) });

/** Names and identifiers planted in the ledger. Chat sends them to the model as the ledger stores them; a file path
 * that holds one is still masked. */
export const CANARIES = ["Quillon", "Vantorp", "Zorbina", "Plimth", "Oswaldine", "123.456.789-01", "name@host.com", "99999-8888"];

/** An invented ledger in a file, opened read-only per call the way `saldo mcp` opens it for a read tool. */
export function inventedLedger(directory: string): { databasePath: string; context: (redact?: boolean) => () => CapabilityContext; opened: () => number } {
  const databasePath = path.join(directory, "finance.db");
  fs.mkdirSync(directory, { recursive: true });
  const db = openEngineDatabase(databasePath);
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item-1', '{}', '2026-08-20')").run();
  db.prepare("INSERT INTO identities (id, item_id, full_name, raw_json, synced_at) VALUES ('identity-1', 'item-1', 'Quillon Zebedee Vantorp', '{}', '2026-08-20')").run();
  db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES
    ('bank', 'item-1', 'BANK', 'CHECKING_ACCOUNT', 'Everyday Checking', 1000, 'BRL', '{}', '2026-08-20')`).run();
  const insert = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name,
    transaction_type, operation_type, status, payment_data_json, raw_json, synced_at) VALUES (?, 'bank', ?, ?, ?, 'BRL', ?, 'DEBIT', ?, 'POSTED', ?, '{}', '2026-08-20')`);
  const party = (payer: string, receiver: string) => JSON.stringify({ payer: { name: payer }, receiver: { name: receiver } });
  insert.run("t-pix", "2026-08-03T12:00:00.000Z", "PIX ENVIADO ZORBINA QUUXWELL PLIMTH", -150, "Transfer - PIX", "PIX", party("Quillon Zebedee Vantorp", "Zorbina Quuxwell Plimth"));
  insert.run("t-in", "2026-08-04T12:00:00.000Z", "Pix recebido Oswaldine Sorrel 123.456.789-01", 200, "Transfer - PIX", "PIX", party("Oswaldine Sorrel", "Quillon Zebedee Vantorp"));
  insert.run("t-mail", "2026-08-07T12:00:00.000Z", "Pix chave name@host.com", -10, "Transfer - PIX", "PIX", "{}");
  insert.run("t-phone", "2026-08-08T12:00:00.000Z", "Pix chave +55 (11) 99999-8888", -11, "Transfer - PIX", "PIX", "{}");
  insert.run("t-shop", "2026-08-09T12:00:00.000Z", "MERCADO INVENTADO", -87.65, "Groceries", null, "{}");
  db.close();
  let opens = 0;
  return {
    databasePath,
    opened: () => opens,
    context: (redact = false) => () => ({ databasePath, redact, readOnly: null, db: () => { opens++; return openForReadTool(databasePath, [engineMigrations]); } }),
  };
}
