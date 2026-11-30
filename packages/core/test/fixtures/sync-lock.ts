import { type ChildProcess, spawn } from "node:child_process";
import { after } from "node:test";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { HolderReply } from "./sync-lock-holder.js";

const HOLDER = fileURLToPath(new URL("./sync-lock-holder.ts", import.meta.url));
const LEGACY_HOLDER = fileURLToPath(new URL("./legacy-sync-lock-holder.ts", import.meta.url));
// A test that fails midway must not leave a holder behind, which would also keep the test process waiting for it.
const running = new Set<ChildProcess>();
after(() => { for (const child of running) child.kill(); });

/** Another process contending for the sync lock of `file`, by this version's lock or, with `legacy`, by the released
 * version's. It answers with its first reply once it has tried. */
export async function lockProcess(file: string, options: { legacy?: boolean } = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "--conditions=@saldo/source", options.legacy ? LEGACY_HOLDER : HOLDER, file], { stdio: ["pipe", "pipe", "inherit"] });
  running.add(child);
  const exited = new Promise<void>((resolve) => child.once("exit", () => { running.delete(child); resolve(); }));
  const replies = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const reply = await replies.next();
    if (reply.done) throw new Error("the lock process ended without answering");
    return reply.value as HolderReply;
  };
  const first = await next();
  return {
    pid: child.pid!, first,
    async release() { child.stdin.write("release\n"); return next(); },
    /** Ends normally, without releasing. */
    async exit() { child.stdin.write("exit\n"); await exited; },
    async kill() { child.kill("SIGKILL"); await exited; },
  };
}
