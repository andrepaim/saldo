import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { UtilityProcess } from "electron";
import { type BackendOptions, createBackend } from "../src/backend-host.js";

/** A stand-in for the forked backend: answers `init` with a port and records the parameters it got. */
function fakeFork() {
  const inits: Array<{ token: string }> = [];
  const children: Array<EventEmitter & { pid?: number; exit(code: number): void }> = [];
  const fork = (() => {
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid as number | undefined, stdout: null, stderr: null,
      postMessage(message: { kind: string; id: number; method: string; params: { token: string } }) {
        if (message.kind !== "request" || message.method !== "init") return;
        inits.push(message.params);
        queueMicrotask(() => child.emit("message", { saldo: 1, kind: "response", id: message.id, ok: true, result: { port: 50_000 + inits.length } }));
      },
      kill() { child.exit(1); return true; },
      exit(code: number) { child.pid = undefined; child.emit("exit", code); },
    });
    children.push(child);
    queueMicrotask(() => child.emit("spawn"));
    return child as unknown as UtilityProcess;
  }) as BackendOptions["fork"];
  return { fork, inits, children };
}

function backendWith(fork: BackendOptions["fork"], crashes: number[] = []) {
  return createBackend({
    modulePath: "backend.js", fork, env: {}, version: "1.0.0", smoke: false, port: () => null, handlers: {} as BackendOptions["handlers"],
    onStatus: () => {}, onCrash: (code) => crashes.push(code), output: {},
  });
}

describe("backend host", () => {
  it("gives every backend it starts a new token, and none while no backend runs", async () => {
    const { fork, inits, children } = fakeFork();
    const crashes: number[] = [];
    const backend = backendWith(fork, crashes);
    assert.equal(backend.token(), null);
    assert.equal(await backend.start(), 50_001);
    const first = backend.token();
    assert.match(first ?? "", /^[0-9a-f]{64}$/);
    assert.equal(inits[0].token, first, "the backend checks the token main attaches");
    assert.equal(backend.alive(), true);

    children[0].exit(9);
    assert.deepEqual(crashes, [9]);
    assert.equal(backend.token(), null, "nothing is attached between the exit and the next start");
    assert.equal(backend.alive(), false);

    await backend.start();
    const second = backend.token();
    assert.match(second ?? "", /^[0-9a-f]{64}$/);
    assert.notEqual(second, first);
    assert.equal(inits[1].token, second);
  });

  it("asks the OS whether the process still exists rather than waiting for its exit event", async () => {
    const { fork, children } = fakeFork();
    const backend = backendWith(fork);
    await backend.start();
    assert.equal(backend.pid(), process.pid);
    // A process ID no process can have: the highest Linux allows is 2^22, and Windows IDs are multiples of 4.
    children[0].pid = 2 ** 30 + 1;
    assert.equal(backend.alive(), false);
  });
});
