import { randomBytes } from "node:crypto";
import type { UtilityProcess, utilityProcess } from "electron";
import type { SyncStatus } from "@saldo/core/sync-service";
import { type BackendEvents, type BackendMethods, MAIN_TIMEOUTS, type MainEvents, type MainMethods } from "./protocol.js";
import { createPeer, type Handlers, type Peer } from "./rpc.js";

// Main's handle on the backend: forks it, sends `init`, and reports an exit nobody asked for, so main can restart
// it or show the error page.

export interface BackendOptions {
  modulePath: string;
  /** Electron's utilityProcess.fork; a parameter so the lifecycle is tested without Electron. */
  fork: typeof utilityProcess.fork;
  env: NodeJS.ProcessEnv;
  version: string;
  smoke: boolean;
  /** The port the backend tries first on each start. */
  port: () => number | null;
  handlers: Handlers<MainMethods>;
  onStatus: (status: SyncStatus) => void;
  /** The running backend exited without being asked to. */
  onCrash: (code: number) => void;
  /** Where the backend's own output goes: everything in development, only stderr in a smoke run. */
  output: { stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream };
}

export interface Backend {
  /** Forks and initialises a backend; resolves with its port, rejects when it fails or exits first. */
  start(): Promise<number>;
  /** Asks the backend to close the server and the ledger, and kills it if it has not exited after a few seconds. */
  stop(): Promise<void>;
  peer(): Peer<BackendMethods, MainEvents, BackendEvents> | undefined;
  /** The API token of the running backend, or null. Each start draws a new one, so a token that left with a
   * backend that is gone (in a request sent to its port) opens nothing on the next. */
  token(): string | null;
  /** The running backend's process ID, while there is one. */
  pid(): number | undefined;
  /** True while the backend's process exists: asked of the OS, so an exit counts before its event arrives. */
  alive(): boolean;
}

/** Whether a process with this ID exists (signal 0 only checks; EPERM means it exists but is not ours to signal). */
function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export function createBackend(options: BackendOptions): Backend {
  let child: UtilityProcess | undefined;
  let current: Peer<BackendMethods, MainEvents, BackendEvents> | undefined;
  let token: string | null = null;
  let stopping = false;

  function start(): Promise<number> {
    stopping = false;
    const forked = options.fork(options.modulePath, [], { env: options.env, stdio: "pipe", serviceName: "Saldo background service" });
    const own = randomBytes(32).toString("hex");
    const peer = createPeer<MainMethods, BackendMethods, MainEvents, BackendEvents>({
      send: (message) => forked.postMessage(message),
      handlers: options.handlers,
      timeouts: MAIN_TIMEOUTS,
      onHandlerError: (method, error) => console.error(`saldo: ${method} failed:`, error),
    });
    child = forked;
    current = peer;
    token = own;
    if (options.output.stdout) forked.stdout?.pipe(options.output.stdout, { end: false }); else forked.stdout?.resume();
    if (options.output.stderr) forked.stderr?.pipe(options.output.stderr, { end: false }); else forked.stderr?.resume();
    forked.on("message", (message) => peer.receive(message));
    peer.on("sync.status", options.onStatus);
    let ready = false;
    return new Promise<number>((resolve, reject) => {
      forked.once("exit", (code) => {
        peer.close();
        if (child === forked) { child = undefined; current = undefined; token = null; }
        if (!ready) reject(new Error(`the background service exited during startup (code ${code})`));
        else if (!stopping) options.onCrash(code);
      });
      forked.once("spawn", () => {
        peer.call("init", { token: own, version: options.version, smoke: options.smoke, port: options.port() }).then(({ port }) => { ready = true; resolve(port); }, (error) => {
          reject(error);
          forked.kill();
        });
      });
    });
  }

  async function stop() {
    const forked = child;
    const peer = current;
    if (!forked) return;
    stopping = true;
    const exited = new Promise<void>((resolve) => forked.once("exit", () => resolve()));
    const timer = setTimeout(() => forked.kill(), 8_000);
    await peer?.call("stop", null).catch(() => forked.kill());
    await exited;
    clearTimeout(timer);
  }

  return { start, stop, peer: () => current, token: () => token, pid: () => child?.pid, alive: () => child?.pid !== undefined && running(child.pid) };
}
