// A small request/response channel between the main process and the backend over `postMessage`. Each side serves
// some methods, calls the other's, and can push events. Only a message and a code ever cross: an error's stack, and
// the message of an error that was not written for people, stay in the process that raised them.

export type MethodMap = Record<string, { params: unknown; result: unknown }>;
export type EventMap = Record<string, unknown>;

type Envelope =
  | { saldo: 1; kind: "request"; id: number; method: string; params: unknown }
  | { saldo: 1; kind: "response"; id: number; ok: true; result: unknown }
  | { saldo: 1; kind: "response"; id: number; ok: false; error: { message: string; code: string } }
  | { saldo: 1; kind: "event"; name: string; payload: unknown };

/** An error whose message is written for people, so it may cross to the other process and reach the app. */
export class PublicError extends Error {
  constructor(message: string, readonly code = "FAILED") {
    super(message);
    this.name = "PublicError";
  }
}

/** What a call rejects with: the other side's public message and code, or a timeout or a closed channel. */
export class RpcError extends PublicError {
  constructor(message: string, code: string) {
    super(message, code);
    this.name = "RpcError";
  }
}

const UNEXPECTED = "Saldo could not complete this action. Try again.";

/** The message and code that may leave this process. SaldoError messages are already written for the CLI's users. */
export function publicError(error: unknown): { message: string; code: string } {
  if (error instanceof PublicError) return { message: error.message, code: error.code };
  const { name, code, message } = (error ?? {}) as { name?: unknown; code?: unknown; message?: unknown };
  if (name === "SaldoError" && typeof code === "string" && typeof message === "string") return { message, code };
  return { message: UNEXPECTED, code: "INTERNAL" };
}

function isEnvelope(value: unknown): value is Envelope {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  if (message.saldo !== 1) return false;
  if (message.kind === "event") return typeof message.name === "string";
  if (!Number.isSafeInteger(message.id)) return false;
  if (message.kind === "request") return typeof message.method === "string";
  if (message.kind !== "response") return false;
  if (message.ok === true) return true;
  const error = message.error as Record<string, unknown> | undefined;
  return message.ok === false && typeof error?.message === "string" && typeof error.code === "string";
}

export type Handlers<Serve extends MethodMap> = { [M in keyof Serve]: (params: Serve[M]["params"]) => Serve[M]["result"] | Promise<Serve[M]["result"]> };

export interface Peer<Call extends MethodMap, Emit extends EventMap, Hear extends EventMap> {
  call<M extends keyof Call & string>(method: M, params: Call[M]["params"]): Promise<Call[M]["result"]>;
  emit<E extends keyof Emit & string>(name: E, payload: Emit[E]): void;
  on<E extends keyof Hear & string>(name: E, listener: (payload: Hear[E]) => void): void;
  /** Feed every message that arrives from the other side; anything that is not one of ours is ignored. */
  receive(message: unknown): void;
  /** Rejects every pending call and refuses new ones (the other process exited). */
  close(): void;
}

export interface PeerOptions<Serve extends MethodMap, Call extends MethodMap> {
  send: (message: unknown) => void;
  handlers: Handlers<Serve>;
  /** Milliseconds a call may wait for its answer, per method; `defaultTimeoutMs` for the rest. */
  timeouts?: Partial<Record<keyof Call, number>>;
  defaultTimeoutMs?: number;
  /** Sees every error a handler raised, with its stack, before only its public part is sent back. */
  onHandlerError?: (method: string, error: unknown) => void;
}

export function createPeer<Serve extends MethodMap, Call extends MethodMap, Emit extends EventMap = EventMap, Hear extends EventMap = EventMap>(options: PeerOptions<Serve, Call>): Peer<Call, Emit, Hear> {
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  let nextId = 1;
  let closed = false;
  const send = (envelope: Envelope) => { if (!closed) options.send(envelope); };

  async function serve(id: number, method: string, params: unknown) {
    const handler = Object.hasOwn(options.handlers, method) ? (options.handlers as Record<string, (params: unknown) => unknown>)[method] : undefined;
    try {
      if (!handler) throw new RpcError("This action is not available.", "UNKNOWN_METHOD");
      const result = await handler(params);
      send({ saldo: 1, kind: "response", id, ok: true, result: result === undefined ? null : result });
    } catch (error) {
      options.onHandlerError?.(method, error);
      send({ saldo: 1, kind: "response", id, ok: false, error: publicError(error) });
    }
  }

  return {
    call(method, params) {
      if (closed) return Promise.reject(new RpcError("Saldo's background service is not running.", "CLOSED"));
      const id = nextId++;
      const timeoutMs = options.timeouts?.[method] ?? options.defaultTimeoutMs ?? 15_000;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new RpcError("Saldo's background service did not answer in time.", "TIMEOUT")); }, timeoutMs);
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
        send({ saldo: 1, kind: "request", id, method, params: params === undefined ? null : params });
      });
    },
    emit(name, payload) { send({ saldo: 1, kind: "event", name, payload }); },
    on(name, listener) { listeners.set(name, [...listeners.get(name) ?? [], listener as (payload: unknown) => void]); },
    receive(message) {
      if (closed || !isEnvelope(message)) return;
      if (message.kind === "request") { void serve(message.id, message.method, message.params); return; }
      if (message.kind === "event") {
        for (const listener of listeners.get(message.name) ?? []) {
          try { listener(message.payload); } catch (error) { options.onHandlerError?.(message.name, error); }
        }
        return;
      }
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.ok) request.resolve(message.result);
      else request.reject(new RpcError(message.error.message, message.error.code));
    },
    close() {
      closed = true;
      for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new RpcError("Saldo's background service stopped.", "CLOSED")); }
      pending.clear();
    },
  };
}
