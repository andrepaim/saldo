import { type UtilityProcess, utilityProcess } from "electron";
import type { SyncStatus } from "@saldo/core/sync-service";
import { type BackendEvents, type BackendMethods, MAIN_TIMEOUTS, type MainEvents, type MainMethods } from "./protocol.js";
import { createPeer, type Handlers, type Peer } from "./rpc.js";

// Main's handle on the backend: forks it, sends `init`, and reports an exit nobody asked for, so main can restart
// it or show the error page.

export interface BackendOptions {
  modulePath: string;
  env: NodeJS.ProcessEnv;
  token: string;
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
}

export function createBackend(options: BackendOptions): Backend {
  let child: UtilityProcess | undefined;
  let current: Peer<BackendMethods, MainEvents, BackendEvents> | undefined;
  let stopping = false;

  function start(): Promise<number> {
    stopping = false;
    const forked = utilityProcess.fork(options.modulePath, [], { env: options.env, stdio: "pipe", serviceName: "Saldo background service" });
    const peer = createPeer<MainMethods, BackendMethods, MainEvents, BackendEvents>({
      send: (message) => forked.postMessage(message),
      handlers: options.handlers,
      timeouts: MAIN_TIMEOUTS,
      onHandlerError: (method, error) => console.error(`saldo: ${method} failed:`, error),
    });
    child = forked;
    current = peer;
    if (options.output.stdout) forked.stdout?.pipe(options.output.stdout, { end: false }); else forked.stdout?.resume();
    if (options.output.stderr) forked.stderr?.pipe(options.output.stderr, { end: false }); else forked.stderr?.resume();
    forked.on("message", (message) => peer.receive(message));
    peer.on("sync.status", options.onStatus);
    let ready = false;
    return new Promise<number>((resolve, reject) => {
      forked.once("exit", (code) => {
        peer.close();
        if (child === forked) { child = undefined; current = undefined; }
        if (!ready) reject(new Error(`the background service exited during startup (code ${code})`));
        else if (!stopping) options.onCrash(code);
      });
      forked.once("spawn", () => {
        peer.call("init", { token: options.token, version: options.version, smoke: options.smoke, port: options.port() }).then(({ port }) => { ready = true; resolve(port); }, (error) => {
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

  return { start, stop, peer: () => current };
}
