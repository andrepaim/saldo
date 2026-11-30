import fs from "node:fs";
import readline from "node:readline";
import type { HolderReply } from "./sync-lock-holder.js";

/** The sync lock of the released command-line tool, as it is: `<database>.sync-lock` created exclusively with the
 * holder's PID, held while that process is alive, and removed by path when it is not. It obeys the same lines as
 * sync-lock-holder.ts, so the tests can run an earlier version's sync beside the current one. */
const file = `${process.argv[2]}.sync-lock`;
const alive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};
const holder = () => {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: unknown };
    const pid = Number(value.pid);
    return alive(pid) ? pid : null;
  } catch { return null; }
};
function acquire(): () => void {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: "wx", mode: 0o600 });
      return () => { try { fs.unlinkSync(file); } catch { /* already gone */ } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const pid = holder();
      if (pid) throw new Error(`Another sync of this database is running (process ${pid}).`);
      try { fs.unlinkSync(file); } catch { /* raced with another remover */ }
    }
  }
  throw new Error("Could not take the sync lock for this database.");
}

const say = (reply: HolderReply) => process.stdout.write(`${reply}\n`);
let release: (() => void) | null = null;
try { release = acquire(); say("held"); } catch (error) { say(`conflict ${(error as Error).message}`); }
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "release") { release?.(); release = null; say("released"); }
  if (line === "exit") process.exit(0);
});
