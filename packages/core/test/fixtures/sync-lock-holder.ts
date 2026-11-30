import readline from "node:readline";
import { acquireSyncLock } from "../../src/sync.js";

/** A second process for the sync lock tests: it takes the lock of the database named in argv, prints `held` (or
 * `conflict` with the message), then obeys `release` and `exit` lines on stdin. Killing it is the crash case. */
export type HolderReply = "held" | "released" | `conflict ${string}`;

const say = (reply: HolderReply) => process.stdout.write(`${reply}\n`);
let release: (() => void) | null = null;
try { release = acquireSyncLock(process.argv[2]); say("held"); } catch (error) { say(`conflict ${(error as Error).message}`); }
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "release") { release?.(); release = null; say("released"); }
  // Ends without releasing: the operating system drops the lock with the process.
  if (line === "exit") process.exit(0);
});
