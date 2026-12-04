/**
 * The ChatGPT account: sign-in through the system browser and a loopback callback, the tokens and their refresh,
 * the model list and the selected model. Everything is kept as one JSON value in the host's SecretStore; nothing
 * this module returns or logs holds a token.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import type { SecretStore } from "@saldo/core/secrets";
import { ACCOUNT_CHANGED, AssistantError } from "../errors.js";
import type { AssistantAccount } from "../types.js";
import {
  AUTH_ORIGIN, authorizationUrl, CALLBACK_PATH, DISCOVERY_URL, JWKS_URL, loopbackRedirect, MODELS_URL, oauthErrorCode, parseCallback, parseModels,
  parseTokenResponse, PLAN_SCOPE, refreshForm, revocationEndpoint, revocationForm, type SignInAttempt, TERMINAL_REFRESH_ERRORS, tokenExchangeForm, TOKEN_URL,
} from "./protocol.js";

/** What is stored under CHATGPT_SECRET. The host ID outlives a disconnect, as the host it names does. */
interface StoredAccount {
  version: 1;
  hostId: string;
  clientId?: string;
  subject?: string;
  /** Random, and kept while the same subject stays signed in on the same registration; the page's AssistantAccount.connectionId. */
  connectionId?: string;
  label?: string | null;
  accessToken?: string;
  refreshToken?: string | null;
  idToken?: string | null;
  /** Milliseconds since the epoch. */
  expiresAt?: number;
  scopes?: string[];
  models?: Array<{ id: string; label: string }>;
  model?: string | null;
}

export type IdTokenVerifier = (idToken: string, expected: { clientId: string; nonce: string }) => Promise<{ subject: string; email: string | null }>;

export interface ChatGptSessionOptions {
  secrets: SecretStore;
  /** The name the account is stored under. */
  secretName: string;
  openExternal: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  verifyIdToken?: IdTokenVerifier;
  /** How long an abandoned sign-in keeps its listener open. */
  signInTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface ChatGptSession {
  account(): Promise<AssistantAccount>;
  connect(): Promise<AssistantAccount>;
  cancelConnect(): Promise<AssistantAccount>;
  disconnect(): Promise<AssistantAccount>;
  selectModel(id: string): Promise<AssistantAccount>;
  refreshModels(): Promise<AssistantAccount>;
  /** A usable access token, refreshed first when it is about to expire. `rejected` is a token the server just
   * refused: a different current token is returned as it is, otherwise one refresh is forced. With `connectionId` the
   * token is only ever one of that connection's: any other signed-in account, before or after a refresh, is refused.
   * With `refresh: false` nothing is refreshed and nothing about the session changes: the current token is returned
   * only while it is valid and not due for a refresh, and no refresh is under way; otherwise it fails `unavailable`
   * with code `sign_in_not_current`. */
  accessToken(options?: { rejected?: string; connectionId?: string; refresh?: false }): Promise<string>;
  /** The selected model's ID; loads the list once when none is selected yet. */
  model(): Promise<string>;
  /** The signed-in account's AssistantAccount.connectionId; `not_connected` when none can answer questions. */
  connectionId(): Promise<string>;
}

const SIGN_IN_TIMEOUT = 5 * 60_000;
const REQUEST_TIMEOUT = 30_000;
/** Refresh this long before the access token expires, so a request never starts with a dying token. */
const REFRESH_MARGIN = 2 * 60_000;
const ISSUER = AUTH_ORIGIN;

const MESSAGES = {
  waiting: "Finish signing in in your browser.",
  connected: "Connected to ChatGPT.",
  noPlanScope: "You are signed in, but ChatGPT plan use was not allowed. Continue with ChatGPT again and allow it to ask questions.",
  declined: "ChatGPT access was not allowed. You can try again at any time.",
  failed: "Sign-in did not finish. Try again.",
  timedOut: "Sign-in timed out. Try again.",
  notOpened: "The sign-in page could not be opened. Try again.",
  otherAccount: "That is a different ChatGPT account. Disconnect first to switch accounts.",
  expired: "Your ChatGPT sign-in has ended. Continue with ChatGPT to reconnect.",
  modelsFailed: "Connected, but the list of models could not be loaded. It will be tried again before the next question.",
  noModel: "That model is not available for this account.",
  disconnected: "Disconnected from ChatGPT.",
  disconnectedLocally: "Disconnected on this computer. To remove Saldo's access completely, open ChatGPT settings.",
  unreadable: "Saldo could not read its ChatGPT sign-in on this computer. Try again in a moment.",
} as const;

const page = (body: string) => `<!doctype html><meta charset="utf-8"><title>Saldo</title><p style="font:16px system-ui;margin:3rem">${body}</p>`;

/** The default check of an ID token: OpenAI's published keys, issuer, audience (the issued client), expiry, nonce. */
export function joseVerifier(fetchImpl: typeof fetch): IdTokenVerifier {
  const keys = createRemoteJWKSet(new URL(JWKS_URL), { [customFetch]: fetchImpl, timeoutDuration: 10_000 });
  return async (idToken, expected) => {
    const { payload } = await jwtVerify(idToken, keys, { issuer: ISSUER, audience: expected.clientId, requiredClaims: ["sub", "exp", "iat"] });
    if (payload.nonce !== expected.nonce) throw new Error("The sign-in nonce does not match.");
    return { subject: String(payload.sub), email: typeof payload.email === "string" ? payload.email : null };
  };
}

interface Pending { server: Server; attempt: SignInAttempt; timer: NodeJS.Timeout; claimed: boolean }

export function createChatGptSession(options: ChatGptSessionOptions): ChatGptSession {
  const fetchImpl = options.fetchImpl ?? fetch, now = () => (options.now ?? (() => new Date()))().valueOf();
  const verify = options.verifyIdToken ?? joseVerifier(fetchImpl);
  const requestTimeout = options.requestTimeoutMs ?? REQUEST_TIMEOUT;
  let data: StoredAccount | null = null, pending: Pending | null = null, message: string | null = null;
  let refreshing: Promise<string> | null = null, modelsLoaded = false;
  // Bumped whenever the stored account is replaced or forgotten, so a late refresh or sign-in cannot write over it.
  let generation = 0;
  let writes: Promise<void> = Promise.resolve();
  // The Connect being started, and a count that Cancel and Disconnect bump so a Connect still starting gives up.
  let starting: Promise<unknown> = Promise.resolve(), attempts = 0;

  /** The stored account, or a new one only when the store answered that it holds none (or nothing usable). A store
   * that fails to answer is a failure: a new account would later be saved over the registration and refresh token. */
  async function load(): Promise<StoredAccount> {
    if (data) return data;
    let raw: string | null;
    try { raw = await options.secrets.get(options.secretName); } catch { throw new AssistantError("unavailable", MESSAGES.unreadable); }
    let stored: StoredAccount | null = null;
    try {
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed.hostId === "string") stored = parsed;
    } catch { stored = null; }
    // An account saved before connections had IDs, or saved without one for any reason, gets one here and keeps it:
    // whatever holds a registration or a token has an ID, so a connected account can always be told from another.
    const named = !!stored && (!!stored.clientId || !!stored.accessToken || !!stored.refreshToken) && !(typeof stored.connectionId === "string" && stored.connectionId);
    if (named && stored) stored.connectionId = randomUUID();
    if (message === MESSAGES.unreadable) message = null;
    if (data) return data;
    data = stored ?? { version: 1, hostId: `urn:uuid:${randomUUID()}` };
    // Saved now, so the ID survives a restart; a failed write only means a new ID, and a conversation open across it ends.
    if (named) save().catch(() => undefined);
    return data;
  }
  /** An action that answers with the account: when the store cannot be read it says so, and does nothing. */
  const readable = <A extends unknown[]>(action: (...args: A) => Promise<AssistantAccount>) => async (...args: A): Promise<AssistantAccount> => {
    try { return await action(...args); } catch (error) {
      if (!(error instanceof AssistantError) || error.message !== MESSAGES.unreadable) throw error;
      message = MESSAGES.unreadable;
      return snapshot();
    }
  };
  const save = () => { const value = JSON.stringify(data); return writes = writes.catch(() => undefined).then(() => options.secrets.set(options.secretName, value)); };

  // A connection without its ID could not be told from another, so it never counts as one (load gives every account one).
  const hasPlan = (account: StoredAccount) => !!account.accessToken && !!account.scopes?.includes(PLAN_SCOPE) && !!account.connectionId;
  const snapshot = (): AssistantAccount => {
    const account = data, connected = !!account && hasPlan(account);
    // A registration stays bound to its ChatGPT account after plan use was refused or the sign-in ended; Disconnect
    // forgets it, which is also how another account can sign in.
    const canDisconnect = !!account && (!!account.clientId || !!account.accessToken || !!account.refreshToken);
    return { connected, busy: !!pending, label: connected ? account?.label || "ChatGPT account" : null, models: connected ? [...(account?.models ?? [])] : [],
      model: connected ? account?.model ?? null : null, message, canDisconnect, connectionId: connected ? account?.connectionId ?? null : null };
  };
  const forgetTokens = (account: StoredAccount) => {
    for (const key of ["accessToken", "refreshToken", "idToken", "expiresAt", "scopes", "models", "model", "label"] as const) delete account[key];
  };

  /** Every request here carries a token or leads to one; a redirect could forward it to another origin, so none is followed. */
  async function request(url: string, init: RequestInit = {}): Promise<Response> {
    try { return await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(requestTimeout) }); } catch {
      throw new AssistantError("unavailable");
    }
  }
  async function postForm(url: string, form: URLSearchParams): Promise<{ ok: true; json: unknown } | { ok: false; status: number; code: string | null }> {
    const response = await request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: form });
    const json = await response.json().catch(() => null);
    return response.ok ? { ok: true, json } : { ok: false, status: response.status, code: oauthErrorCode(json) };
  }

  /** Close an attempt's listener, whether or not it is still the current one; only the current one reports an outcome. */
  function stop(target: Pending | null, outcome: string | null) {
    if (!target) return;
    clearTimeout(target.timer);
    target.server.close();
    target.server.closeAllConnections();
    if (pending !== target) return;
    pending = null;
    message = outcome;
  }

  async function finish(target: Pending, result: { code: string; clientId: string }) {
    const { attempt } = target;
    try {
      const exchanged = await postForm(TOKEN_URL, tokenExchangeForm({ clientId: result.clientId, code: result.code, verifier: attempt.verifier, redirectUri: attempt.redirectUri }));
      if (!exchanged.ok) return stop(target, MESSAGES.failed);
      const tokens = parseTokenResponse(exchanged.json);
      if (!tokens.idToken) return stop(target, MESSAGES.failed);
      const identity = await verify(tokens.idToken, { clientId: result.clientId, nonce: attempt.nonce });
      const account = await load();
      if (pending !== target) return;
      if (account.clientId === result.clientId && account.subject && account.subject !== identity.subject) return stop(target, MESSAGES.otherAccount);
      const keep = account.clientId === result.clientId && account.subject === identity.subject;
      generation++;
      data = { version: 1, hostId: account.hostId, clientId: result.clientId, subject: identity.subject, connectionId: (keep && account.connectionId) || randomUUID(), label: identity.email,
        accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, idToken: tokens.idToken, expiresAt: now() + tokens.expiresInSeconds * 1000,
        // Only the scopes the token endpoint granted decide plan use; the callback's are not a grant.
        scopes: tokens.scopes ?? [], models: keep ? account.models ?? [] : [], model: keep ? account.model ?? null : null };
      await save();
      if (!hasPlan(data)) return stop(target, MESSAGES.noPlanScope);
      modelsLoaded = false;
      let outcome: string = MESSAGES.connected;
      try { await loadModels(); } catch { outcome = MESSAGES.modelsFailed; }
      stop(target, outcome);
    } catch {
      stop(target, MESSAGES.failed);
    }
  }

  /** Any local program can reach the listener, so nothing it sends may throw out of here: that would end the host. */
  function onRequest(target: Pending, request: IncomingMessage, response: ServerResponse) {
    const reply = (status: number, body: string) => response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(page(body));
    try { handle(target, request, reply); } catch {
      if (!response.headersSent) reply(400, "Not available.");
      else response.destroy();
    }
  }

  function handle(target: Pending, request: IncomingMessage, reply: (status: number, body: string) => void) {
    if (request.method !== "GET" || !request.url || request.url.length > 16_000) return reply(405, "Not available.");
    const expected = new URL(target.attempt.redirectUri);
    // Only the path form a browser sends to this address; another Host is a page that rebound its name to it.
    if (!request.url.startsWith("/") || request.url.startsWith("//") || request.headers.host !== expected.host) return reply(400, "Not available.");
    let url: URL;
    try { url = new URL(request.url, expected.origin); } catch { return reply(400, "Not available."); }
    if (url.origin !== expected.origin) return reply(400, "Not available.");
    if (url.pathname !== CALLBACK_PATH) return reply(404, "Not found.");
    const result = parseCallback(target.attempt, url.href);
    if (result.kind === "invalid") return reply(400, "This sign-in link does not belong to the current sign-in. Return to Saldo and try again.");
    if (target.claimed || pending !== target) return reply(409, "This sign-in has already been handled. Return to Saldo.");
    target.claimed = true;
    if (result.kind === "declined") { reply(200, "ChatGPT access was not allowed. You can close this tab."); return stop(target, MESSAGES.declined); }
    if (result.kind === "failed") { reply(200, "Sign-in did not finish. Return to Saldo and try again."); return stop(target, MESSAGES.failed); }
    reply(200, "Saldo is finishing the connection. You can close this tab and return to Saldo.");
    void finish(target, result);
  }

  /** One Connect at a time, each after the one before has started: two at once would each open a listener. */
  function connect(): Promise<AssistantAccount> {
    const started = attempts;
    const run = starting.then(() => started === attempts ? begin(started) : snapshot());
    starting = run.catch(() => undefined);
    return run;
  }

  async function begin(started: number): Promise<AssistantAccount> {
    const account = await load();
    stop(pending, null);
    await save();
    const server = createServer();
    server.headersTimeout = 10_000;
    server.requestTimeout = 15_000;
    try {
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
    } catch {
      message = MESSAGES.notOpened;
      return snapshot();
    }
    // Cancelled or disconnected while it started.
    if (started !== attempts) { server.close(); return snapshot(); }
    const attempt: SignInAttempt = {
      state: randomBytes(32).toString("base64url"), nonce: randomBytes(32).toString("base64url"), verifier: randomBytes(32).toString("base64url"),
      redirectUri: loopbackRedirect((server.address() as AddressInfo).port), clientId: account.clientId ?? null,
      // Signed in before without plan use: ask for consent again.
      consent: !!account.accessToken && !account.scopes?.includes(PLAN_SCOPE),
    };
    const target: Pending = { server, attempt, claimed: false, timer: setTimeout(() => stop(target, MESSAGES.timedOut), options.signInTimeoutMs ?? SIGN_IN_TIMEOUT) };
    target.timer.unref();
    server.on("request", (request, response) => onRequest(target, request, response));
    pending = target;
    message = MESSAGES.waiting;
    try { await options.openExternal(authorizationUrl(attempt, account.hostId)); } catch { stop(target, MESSAGES.notOpened); }
    return snapshot();
  }

  async function refresh(account: StoredAccount): Promise<string> {
    const started = generation;
    if (!account.clientId || !account.refreshToken) throw await expire(account, false);
    const result = await postForm(TOKEN_URL, refreshForm({ clientId: account.clientId, refreshToken: account.refreshToken }));
    if (generation !== started) throw new AssistantError("not_connected");
    if (!result.ok) {
      if (result.code === "invalid_client") throw await expire(account, true);
      if (result.code && TERMINAL_REFRESH_ERRORS.has(result.code)) throw await expire(account, false);
      throw new AssistantError("unavailable", undefined, { status: result.status, code: result.code });
    }
    let tokens;
    try { tokens = parseTokenResponse(result.json); } catch { throw new AssistantError("unavailable"); }
    // A refresh that comes back without plan use cannot answer questions.
    if (tokens.scopes && !tokens.scopes.includes(PLAN_SCOPE)) throw await expire(account, false);
    Object.assign(account, { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? account.refreshToken, idToken: tokens.idToken ?? account.idToken,
      expiresAt: now() + tokens.expiresInSeconds * 1000, scopes: tokens.scopes ?? account.scopes });
    await save();
    return tokens.accessToken;
  }

  /** Tokens that can never work again: forget them (and the registration, when the client itself was refused). */
  async function expire(account: StoredAccount, client: boolean): Promise<AssistantError> {
    generation++;
    forgetTokens(account);
    if (client) { delete account.clientId; delete account.subject; delete account.connectionId; }
    message = MESSAGES.expired;
    await save();
    return new AssistantError("not_connected", MESSAGES.expired);
  }

  async function currentToken(account: StoredAccount, rejected: string | undefined): Promise<string> {
    if (refreshing) return refreshing;
    const current = account.accessToken as string;
    if (rejected ? rejected !== current : (account.expiresAt ?? 0) - REFRESH_MARGIN > now()) return current;
    return refreshing ??= refresh(account).finally(() => { refreshing = null; });
  }

  async function accessToken(input: { rejected?: string; connectionId?: string; refresh?: false } = {}): Promise<string> {
    const account = await load();
    if (!hasPlan(account)) throw new AssistantError("not_connected");
    const expected = input.connectionId;
    // `data` is whatever account is signed in now; a sign-in or Disconnect replaces it while a refresh is under way.
    const changed = () => expected !== undefined && data?.connectionId !== expected;
    if (changed()) throw new AssistantError("not_connected", ACCOUNT_CHANGED);
    // Nothing is awaited from the check above to the return, so the token is the expected account's, and the session is
    // only read.
    if (input.refresh === false) {
      if (refreshing || (account.expiresAt ?? 0) - REFRESH_MARGIN <= now()) throw new AssistantError("unavailable", undefined, { code: "sign_in_not_current" });
      return account.accessToken as string;
    }
    let token: string;
    try { token = await currentToken(account, input.rejected); } catch (error) { throw changed() ? new AssistantError("not_connected", ACCOUNT_CHANGED) : error; }
    // Nothing is awaited between this check and the return, so the token is the expected account's.
    if (changed()) throw new AssistantError("not_connected", ACCOUNT_CHANGED);
    return token;
  }

  async function loadModels(): Promise<void> {
    const started = generation, token = await accessToken();
    const response = await request(MODELS_URL, { headers: { authorization: `Bearer ${token}`, accept: "application/json" } });
    if (!response.ok) throw new AssistantError(response.status >= 500 ? "unavailable" : "rejected", undefined, { status: response.status });
    const models = parseModels(await response.json().catch(() => null));
    const account = await load();
    if (generation !== started) return;
    account.models = models;
    if (!models.some((model) => model.id === account.model)) account.model = models[0]?.id ?? null;
    modelsLoaded = true;
    await save();
  }

  async function disconnect(): Promise<AssistantAccount> {
    attempts++;
    stop(pending, null);
    await refreshing?.catch(() => undefined);
    const account = await load();
    let revoked = false;
    if (account.refreshToken && account.clientId) {
      try {
        const discovery = await request(DISCOVERY_URL, { headers: { accept: "application/json" } });
        const endpoint = discovery.ok ? revocationEndpoint(await discovery.json()) : null;
        if (endpoint) revoked = (await request(endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
          body: revocationForm({ clientId: account.clientId, refreshToken: account.refreshToken }) })).ok;
      } catch { revoked = false; }
    }
    const signedIn = !!account.accessToken || !!account.refreshToken;
    generation++;
    data = { version: 1, hostId: account.hostId };
    await save();
    message = !signedIn || revoked ? MESSAGES.disconnected : MESSAGES.disconnectedLocally;
    return snapshot();
  }

  return {
    account: readable(async () => { await load(); return snapshot(); }),
    connect: readable(connect),
    cancelConnect: async () => { attempts++; stop(pending, null); return snapshot(); },
    disconnect: readable(disconnect),
    selectModel: readable(async (id: string) => {
      const account = await load();
      if (!hasPlan(account) || !account.models?.some((model) => model.id === id)) { message = MESSAGES.noModel; return snapshot(); }
      account.model = id;
      message = null;
      await save();
      return snapshot();
    }),
    async refreshModels() { await loadModels(); return snapshot(); },
    accessToken,
    async model() {
      const account = await load();
      if (!hasPlan(account)) throw new AssistantError("not_connected");
      if (!account.model && !modelsLoaded) await loadModels();
      if (!account.model) throw new AssistantError("rejected", "No ChatGPT model is available for this account.");
      return account.model;
    },
    async connectionId() {
      const account = await load();
      if (!hasPlan(account)) throw new AssistantError("not_connected");
      return account.connectionId as string;
    },
  };
}
