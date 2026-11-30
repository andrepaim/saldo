import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "./config.js";

/** The one Pluggy HTTP client and the one credential reader, shared by sync
 * and doctor. Nothing here logs, stores or echoes a response body or a
 * credential: errors carry a code, the HTTP status and the endpoint with its
 * IDs replaced, never the text Pluggy sent back. */

export const PLUGGY_API_BASE_URL = "https://api.pluggy.ai";
const ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 10_000;
const REQUEST_TIMEOUT_MS = 60_000;

export type PluggyErrorCode =
  | "PLUGGY_HTTP_ERROR"
  | "PLUGGY_UNREACHABLE"
  | "PLUGGY_INVALID_RESPONSE"
  | "PLUGGY_AUTH_FAILED"
  | "INTERRUPTED";

export class PluggyError extends Error {
  constructor(
    public readonly code: PluggyErrorCode,
    message: string,
    public readonly status?: number,
    public readonly endpoint?: string,
  ) {
    super(message);
    this.name = "PluggyError";
  }
}

const RESOURCE_SEGMENTS = new Set(["", "v2", "auth", "items", "accounts", "transactions", "bills", "consents", "identity", "investments", "loans"]);

/** The request path with every ID segment replaced, safe to show or store. */
export function endpointTemplate(pathname: string): string {
  return pathname.split("/").map((segment) => (RESOURCE_SEGMENTS.has(segment) ? segment : ":id")).join("/");
}

/** Milliseconds a Retry-After header asks for, in either of its two forms
 * (delay-seconds or an HTTP date), or null when absent or unreadable. */
export function retryAfterMs(value: string | null | undefined, now = Date.now()): number | null {
  if (value === null || value === undefined) return null;
  const text = value.trim();
  if (!text) return null;
  if (/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(text)) return Math.max(0, Number(text) * 1000);
  const date = Date.parse(text);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - now);
}

export type Sleep = (milliseconds: number, signal?: AbortSignal) => Promise<void>;
const defaultSleep: Sleep = async (milliseconds, signal) => { await delay(milliseconds, undefined, { signal }); };

export interface PluggyClientOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  /** Aborts every request and retry wait, for an interrupted sync. */
  signal?: AbortSignal;
  sleep?: Sleep;
  /** Decodes a response body. Sync passes the Python-compatible decoder so
   * stored payloads keep their number forms; doctor uses plain JSON. */
  parseJson?: (text: string) => unknown;
  timeoutMs?: number;
}

type Params = Record<string, string | number | undefined | null>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat);

function interrupted() {
  return new PluggyError("INTERRUPTED", "The Pluggy request was interrupted");
}

export class PluggyClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly sleep: Sleep;
  private readonly parseJson: (text: string) => unknown;
  private readonly timeoutMs: number;

  constructor(private readonly options: PluggyClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.baseUrl = options.baseUrl ?? PLUGGY_API_BASE_URL;
    this.sleep = options.sleep ?? defaultSleep;
    this.parseJson = options.parseJson ?? JSON.parse;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  private async wait(milliseconds: number) {
    try { await this.sleep(Math.min(milliseconds, MAX_RETRY_DELAY_MS), this.options.signal); } catch {
      throw interrupted();
    }
  }

  /** GET with up to three attempts. 429 and 5xx are retried, honouring
   * Retry-After; a 404 is null when allowNotFound is set. */
  async get(pathname: string, params: Params = {}, options: { allowNotFound?: boolean } = {}): Promise<unknown> {
    const url = new URL(pathname, this.baseUrl);
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    const endpoint = endpointTemplate(url.pathname);
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      if (this.options.signal?.aborted) throw interrupted();
      let response: Response;
      try {
        const timeout = AbortSignal.timeout(this.timeoutMs);
        // A redirect would carry the API key header to wherever it points.
        response = await this.fetchImpl(url, {
          redirect: "error",
          headers: { Accept: "application/json", "User-Agent": "saldo-pluggy-sync/2.0", "X-API-KEY": this.options.apiKey },
          signal: this.options.signal ? AbortSignal.any([this.options.signal, timeout]) : timeout,
        });
      } catch {
        if (this.options.signal?.aborted) throw interrupted();
        if (attempt < ATTEMPTS - 1) { await this.wait(2 ** attempt * 1000); continue; }
        throw new PluggyError("PLUGGY_UNREACHABLE", `Could not reach Pluggy (${endpoint})`, undefined, endpoint);
      }
      if (response.ok) {
        let text: string;
        try { text = await response.text(); } catch {
          if (this.options.signal?.aborted) throw interrupted();
          throw new PluggyError("PLUGGY_UNREACHABLE", `Pluggy closed the connection (${endpoint})`, undefined, endpoint);
        }
        if (!text) return null;
        try { return this.parseJson(text); } catch {
          throw new PluggyError("PLUGGY_INVALID_RESPONSE", `Pluggy returned a response that is not JSON (${endpoint})`, response.status, endpoint);
        }
      }
      // The body is never read into an error: it can carry personal data.
      await response.body?.cancel().catch(() => undefined);
      if (options.allowNotFound && response.status === 404) return null;
      if ((response.status === 429 || response.status >= 500) && attempt < ATTEMPTS - 1) {
        await this.wait(retryAfterMs(response.headers.get("Retry-After")) ?? 2 ** attempt * 1000);
        continue;
      }
      throw new PluggyError("PLUGGY_HTTP_ERROR", `Pluggy returned HTTP ${response.status} (${endpoint})`, response.status, endpoint);
    }
    throw new PluggyError("PLUGGY_UNREACHABLE", `Pluggy request failed after retries (${endpoint})`, undefined, endpoint);
  }

  /** Every result of a page-numbered list. Page 1 carries no page parameter
   * unless the endpoint takes a page size. */
  async listResults(pathname: string, params: Params, options: { supportsPageSize?: boolean } = {}): Promise<unknown[]> {
    const results: unknown[] = [];
    for (let page = 1; ; page += 1) {
      const pageParams: Params = { ...params };
      if (page > 1 || options.supportsPageSize) pageParams.page = page;
      if (options.supportsPageSize) pageParams.pageSize = 500;
      const payload = await this.get(pathname, pageParams);
      const endpoint = endpointTemplate(pathname);
      if (!isRecord(payload)) throw new PluggyError("PLUGGY_INVALID_RESPONSE", `Unexpected response from ${endpoint}`, undefined, endpoint);
      const pageResults = "results" in payload ? payload.results : [];
      if (!Array.isArray(pageResults)) throw new PluggyError("PLUGGY_INVALID_RESPONSE", `Unexpected results from ${endpoint}`, undefined, endpoint);
      results.push(...pageResults);
      const totalPages = Math.trunc(Number(numberValue(truthy(payload.totalPages) ? payload.totalPages : 1)));
      if (!Number.isFinite(totalPages)) throw new PluggyError("PLUGGY_INVALID_RESPONSE", `Unexpected page count from ${endpoint}`, undefined, endpoint);
      if (page >= totalPages) return results;
    }
  }

  /** Every transaction of an account, following the v2 cursor. */
  async transactionResults(accountId: string, dateFrom?: string | null): Promise<unknown[]> {
    const results: unknown[] = [];
    const seen = new Set<string>();
    let after: string | undefined;
    for (;;) {
      const payload = await this.get("/v2/transactions", { accountId, dateFrom, after });
      if (!isRecord(payload) || !Array.isArray(payload.results)) throw new PluggyError("PLUGGY_INVALID_RESPONSE", "Unexpected response from /v2/transactions", undefined, "/v2/transactions");
      results.push(...payload.results);
      let next: unknown = payload.next;
      if (!truthy(next)) return results;
      if (typeof next === "string" && /^(https?:\/\/|\/|\?)/.test(next)) {
        next = new URL(next, `${this.baseUrl}/v2/transactions`).searchParams.get("after") || null;
      }
      if (typeof next !== "string" || seen.has(next)) throw new PluggyError("PLUGGY_INVALID_RESPONSE", "Pluggy returned an invalid or repeated transaction cursor", undefined, "/v2/transactions");
      seen.add(next);
      after = next;
    }
  }
}

export interface PluggyCredentials { apiKey?: string; clientId?: string; clientSecret?: string }

/** An API key: the environment's, or one exchanged for the client ID and
 * secret. The secret travels only in the request body. */
export async function authenticate(credentials: PluggyCredentials, options: { fetchImpl?: typeof fetch; baseUrl?: string; signal?: AbortSignal } = {}): Promise<string> {
  if (credentials.apiKey) return credentials.apiKey;
  if (!credentials.clientId || !credentials.clientSecret) throw new PluggyError("PLUGGY_AUTH_FAILED", "Pluggy credentials are unavailable");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(new URL("/auth", options.baseUrl ?? PLUGGY_API_BASE_URL), {
      method: "POST",
      // A 307 or 308 would resend the secret in the body to wherever it points.
      redirect: "error",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ clientId: credentials.clientId, clientSecret: credentials.clientSecret }),
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
  } catch {
    if (options.signal?.aborted) throw interrupted();
    throw new PluggyError("PLUGGY_UNREACHABLE", "Could not reach Pluggy authentication", undefined, "/auth");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    // Only these refuse the credentials themselves. Anything else (a timeout, a rate limit, an outage) says nothing
    // about them, so it must not read as a rejection that stops automatic sync.
    if (response.status === 401 || response.status === 403) throw new PluggyError("PLUGGY_AUTH_FAILED", `Pluggy refused the client ID and client secret (HTTP ${response.status})`, response.status, "/auth");
    throw new PluggyError("PLUGGY_HTTP_ERROR", `Pluggy authentication returned HTTP ${response.status}`, response.status, "/auth");
  }
  let text: string;
  try { text = await response.text(); } catch {
    if (options.signal?.aborted) throw interrupted();
    throw new PluggyError("PLUGGY_UNREACHABLE", "Pluggy closed the connection during authentication", undefined, "/auth");
  }
  let payload: unknown = null;
  try { payload = JSON.parse(text); } catch { /* reported below as a reply without a key */ }
  const apiKey = isRecord(payload) ? payload.apiKey : undefined;
  if (typeof apiKey !== "string" || !apiKey) throw new PluggyError("PLUGGY_INVALID_RESPONSE", "Pluggy authentication returned no API key", undefined, "/auth");
  return apiKey;
}

// ---------------------------------------------------------------------------
// Credential file
// ---------------------------------------------------------------------------

const REQUIRED_KEYS = ["PLUGGY_CLIENT_ID", "PLUGGY_CLIENT_SECRET"] as const;
const ALLOWED_KEYS = new Set<string>([...REQUIRED_KEYS, "PLUGGY_ITEM_IDS"]);
const PLACEHOLDER_PREFIXES = ["replace-", "example-", "your-", "item-id-"];
const isPlaceholder = (value: string) => PLACEHOLDER_PREFIXES.some((prefix) => value.toLowerCase().startsWith(prefix));

export class PluggyConfigError extends Error {
  constructor(message: string) { super(message); this.name = "PluggyConfigError"; }
}

/** The credential file's default location: PLUGGY_CONFIG_FILE, else
 * pluggy_config under SALDO_HOME. */
export function defaultPluggyConfigFile(environment: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(environment.PLUGGY_CONFIG_FILE || path.join(config.saldoHome, "pluggy_config"));
}

/** A clean, de-duplicated list of Item IDs. Every entry is trimmed; an entry
 * with inner whitespace or an example value is rejected. */
export function parseItemIds(values: string | string[], source = "PLUGGY_ITEM_IDS"): string[] {
  const entries = (Array.isArray(values) ? values : values.split(",")).flatMap((value) => value.split(",")).map((entry) => entry.trim()).filter(Boolean);
  for (const entry of entries) {
    if (/\s/.test(entry)) throw new PluggyConfigError(`Invalid item ID in ${source} (contains whitespace)`);
    if (isPlaceholder(entry)) throw new PluggyConfigError(`Replace the example value in ${source}`);
  }
  return [...new Set(entries)];
}

/** Read the private credential file without executing it. It must be a
 * regular file owned by the current user with no group or other access.
 * Credentials may be absent here (the environment can supply them). On
 * Windows the owner and mode are not checked: every file reports group and
 * other bits there and has no uid, and NTFS permissions are not inspected. */
export function readPluggyConfig(file: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  let metadata: fs.Stats;
  try { metadata = fs.statSync(file); } catch { throw new PluggyConfigError("Pluggy config not found"); }
  if (!metadata.isFile()) throw new PluggyConfigError("Pluggy config is not a regular file");
  if (platform !== "win32") {
    if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) throw new PluggyConfigError("Pluggy config must be owned by the current user");
    if ((metadata.mode & 0o077) !== 0) throw new PluggyConfigError("Pluggy config must not be readable by group or others (chmod 600 the file)");
  }
  const values: Record<string, string> = {};
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch { throw new PluggyConfigError("Pluggy config could not be read"); }
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim(), number = index + 1;
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator < 0) throw new PluggyConfigError(`Invalid Pluggy config line ${number}: expected KEY=value`);
    const key = line.slice(0, separator).trim(), value = line.slice(separator + 1).trim();
    if (!ALLOWED_KEYS.has(key)) throw new PluggyConfigError(`Unknown Pluggy config key on line ${number}`);
    if (key in values) throw new PluggyConfigError(`Duplicate Pluggy config key on line ${number}: ${key}`);
    if (!value) throw new PluggyConfigError(`Pluggy config value cannot be empty: ${key}`);
    if (key === "PLUGGY_ITEM_IDS") {
      const ids = parseItemIds(value, "Pluggy config: PLUGGY_ITEM_IDS");
      if (!ids.length) throw new PluggyConfigError("PLUGGY_ITEM_IDS is set but lists no item IDs");
      values[key] = ids.join(",");
      continue;
    }
    if (isPlaceholder(value)) throw new PluggyConfigError(`Replace the example value in Pluggy config: ${key}`);
    values[key] = value;
  }
  return values;
}

/** readPluggyConfig, also requiring both credentials (`sync --check-config`). */
export function checkPluggyConfig(file: string): Record<string, string> {
  const values = readPluggyConfig(file);
  const missing = REQUIRED_KEYS.filter((key) => !(key in values));
  if (missing.length) throw new PluggyConfigError(`Missing Pluggy config key(s): ${missing.join(", ")}`);
  return values;
}

export type ItemIdSource = "arguments" | "environment" | "config" | "database" | "none";

export interface PluggySettings extends PluggyCredentials {
  itemIds: string[];
  itemIdSource: ItemIdSource;
  /** Set when the credential file exists but is invalid. */
  configError?: string;
  /** Set when an Item ID list (arguments, environment or file) is invalid. */
  itemError?: string;
  /** Whether the credentials came entirely from the environment. */
  credentialsFromEnvironment: boolean;
}

/** Item IDs: explicit ones replace every other source; then PLUGGY_ITEM_IDS,
 * the credential file, and finally IDs this database already knows.
 * Credentials: PLUGGY_API_KEY, else the client ID and secret from the
 * environment, each falling back to the credential file. */
export function resolvePluggySettings(options: {
  environment?: NodeJS.ProcessEnv;
  configFile?: string;
  itemIds?: string[];
  fallbackItemIds?: () => string[];
}): PluggySettings {
  const environment = options.environment ?? process.env;
  const configFile = options.configFile ?? defaultPluggyConfigFile(environment);
  let fileValues: Record<string, string> = {};
  let configError: string | undefined;
  if (fs.existsSync(configFile)) {
    try { fileValues = readPluggyConfig(configFile); } catch (error) { configError = error instanceof Error ? error.message : String(error); }
  }
  const apiKey = environment.PLUGGY_API_KEY?.trim() || undefined;
  const environmentClientId = environment.PLUGGY_CLIENT_ID?.trim() || undefined;
  const environmentClientSecret = environment.PLUGGY_CLIENT_SECRET?.trim() || undefined;
  const clientId = environmentClientId || fileValues.PLUGGY_CLIENT_ID;
  const clientSecret = environmentClientSecret || fileValues.PLUGGY_CLIENT_SECRET;

  let itemIds: string[] = [];
  let itemIdSource: ItemIdSource = "none";
  let itemError: string | undefined;
  try {
    if (options.itemIds?.length) {
      itemIds = parseItemIds(options.itemIds, "--item-id");
      if (!itemIds.length) throw new PluggyConfigError("--item-id cannot be empty");
      itemIdSource = "arguments";
    } else if (environment.PLUGGY_ITEM_IDS?.trim()) {
      itemIds = parseItemIds(environment.PLUGGY_ITEM_IDS);
      itemIdSource = "environment";
    } else if (fileValues.PLUGGY_ITEM_IDS) {
      itemIds = parseItemIds(fileValues.PLUGGY_ITEM_IDS);
      itemIdSource = "config";
    }
  } catch (error) { itemError = error instanceof Error ? error.message : String(error); itemIds = []; }
  if (!itemIds.length && !itemError && options.fallbackItemIds) {
    itemIds = [...new Set(options.fallbackItemIds().map((id) => id.trim()).filter(Boolean))];
    if (itemIds.length) itemIdSource = "database";
  }
  return {
    ...(apiKey ? { apiKey } : {}),
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    itemIds, itemIdSource,
    ...(configError ? { configError } : {}),
    ...(itemError ? { itemError } : {}),
    credentialsFromEnvironment: Boolean(apiKey || (environmentClientId && environmentClientSecret)),
  };
}

// ---------------------------------------------------------------------------
// Python-compatible JSON
// ---------------------------------------------------------------------------
// The importer stored payloads with Python's json.dumps(sort_keys=True,
// ensure_ascii=False, separators=(",", ":")). Keeping that exact text, and
// keeping integers and floats apart when binding to SQLite, means a sync from
// this port writes the same bytes the Python importer did.

/** A JSON number written with a fraction or exponent: Python's float. */
export class PyFloat {
  constructor(public readonly value: number) {}
}

export type PyJson = null | boolean | number | bigint | string | PyFloat | PyJson[] | { [key: string]: PyJson };

/** Decode JSON keeping float-ness (PyFloat) and exact big integers (bigint).
 * Plain numbers are integers. */
export function parsePythonJson(text: string): PyJson {
  return JSON.parse(text, function reviver(this: unknown, _key: string, value: unknown, context?: { source?: string }) {
    if (typeof value !== "number") return value;
    const source = context?.source ?? String(value);
    if (/[.eE]/.test(source)) return new PyFloat(value);
    if (Number.isSafeInteger(value)) return value === 0 ? 0 : value;
    return BigInt(source);
  } as (key: string, value: unknown) => unknown) as PyJson;
}

/** Python's repr() of a float. */
export function pyFloatRepr(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
  if (value === 0) return Object.is(value, -0) ? "-0.0" : "0.0";
  const sign = value < 0 ? "-" : "";
  const [mantissa, exponentText] = Math.abs(value).toExponential().split("e");
  const digits = mantissa.replace(".", ""), exponent = Number(exponentText);
  if (exponent >= -4 && exponent < 16) {
    if (exponent >= 0) {
      const whole = digits.padEnd(exponent + 1, "0").slice(0, exponent + 1);
      return `${sign}${whole}.${digits.slice(exponent + 1) || "0"}`;
    }
    return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
  }
  const lead = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return `${sign}${lead}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
}

/** json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")). */
export function pythonJsonText(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return Number.isInteger(value) ? (value === 0 ? "0" : String(value)) : pyFloatRepr(value);
  if (value instanceof PyFloat) return pyFloatRepr(value.value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pythonJsonText).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${pythonJsonText(child)}`).join(",")}}`;
  }
  throw new TypeError(`Cannot encode ${typeof value} as JSON`);
}

/** Python truthiness of a decoded JSON value. */
export function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "bigint") return value !== 0n;
  if (value instanceof PyFloat) return value.value !== 0;
  if (typeof value === "string" || Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/** Python's `a or b or ...`. */
export function pyOr(...values: unknown[]): unknown {
  for (const value of values.slice(0, -1)) if (truthy(value)) return value;
  return values.at(-1);
}

function numberValue(value: unknown): number {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") return Number(value);
  return Number(value);
}

export const isPyDict = isRecord;
