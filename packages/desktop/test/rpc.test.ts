import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPeer, PublicError, publicError, RpcError } from "../src/rpc.js";

type Left = { add: { params: { a: number; b: number }; result: number }; fail: { params: null; result: null }; leak: { params: null; result: null }; slow: { params: null; result: null } };
type Right = { echo: { params: string; result: string } };

/** Two peers wired back to back, with each message passing through structured cloning like postMessage does. */
function pair(options: { leftTimeoutMs?: number; rightErrors?: unknown[] } = {}) {
  const right = createPeer<Left, Right, { ping: number }, { pong: string }>({
    send: (message) => queueMicrotask(() => left.receive(structuredClone(message))),
    handlers: {
      add: ({ a, b }) => a + b,
      fail: () => { throw new PublicError("That did not work.", "NOPE"); },
      leak: () => { throw new Error("EACCES: permission denied, open '/home/someone/private/file'"); },
      slow: () => new Promise(() => {}),
    },
    onHandlerError: (_method, error) => options.rightErrors?.push(error),
  });
  const left = createPeer<Right, Left, { pong: string }, { ping: number }>({
    send: (message) => queueMicrotask(() => right.receive(structuredClone(message))),
    handlers: { echo: (text) => text },
    defaultTimeoutMs: options.leftTimeoutMs ?? 1000,
  });
  return { left, right };
}

describe("rpc", () => {
  it("answers each call with its own result, whatever the order they finish in", async () => {
    const { left, right } = pair();
    const results = await Promise.all([left.call("add", { a: 1, b: 2 }), left.call("add", { a: 10, b: 20 }), right.call("echo", "hello")]);
    assert.deepEqual(results, [3, 30, "hello"]);
  });

  it("delivers events to every listener of that name only", async () => {
    const { left, right } = pair();
    const seen: unknown[] = [];
    right.on("pong", (value) => seen.push(["a", value]));
    right.on("pong", (value) => seen.push(["b", value]));
    left.on("ping", (value) => seen.push(["left", value]));
    left.emit("pong", "hi");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(seen, [["a", "hi"], ["b", "hi"]]);
  });

  it("passes a public error's message and code across", async () => {
    const { left } = pair();
    await assert.rejects(left.call("fail", null), (error: unknown) => error instanceof RpcError && error.message === "That did not work." && error.code === "NOPE");
  });

  it("never sends a stack trace or the message of an error not written for people", async () => {
    const errors: unknown[] = [];
    const sent: unknown[] = [];
    const right = createPeer<Left, Right>({ send: (message) => sent.push(message), handlers: { add: () => 0, fail: () => null, slow: () => null, leak: () => { throw new Error("EACCES '/home/someone/private/file'"); } }, onHandlerError: (_method, error) => errors.push(error) });
    right.receive({ saldo: 1, kind: "request", id: 1, method: "leak", params: null });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(errors.length, 1, "the serving side still sees the real error");
    assert.deepEqual(sent, [{ saldo: 1, kind: "response", id: 1, ok: false, error: { message: "Saldo could not complete this action. Try again.", code: "INTERNAL" } }]);
    assert.doesNotMatch(JSON.stringify(sent), /private|stack|at /);
  });

  it("keeps a SaldoError's message, which is written for the command line's users", () => {
    const saldo = Object.assign(new Error("The database schema is behind."), { name: "SaldoError", code: "CONFLICT" });
    assert.deepEqual(publicError(saldo), { message: "The database schema is behind.", code: "CONFLICT" });
    assert.deepEqual(publicError("a string"), { message: "Saldo could not complete this action. Try again.", code: "INTERNAL" });
  });

  it("times a call out and ignores the answer if it arrives later", async () => {
    const { left } = pair({ leftTimeoutMs: 30 });
    await assert.rejects(left.call("slow", null), (error: unknown) => error instanceof RpcError && error.code === "TIMEOUT");
  });

  it("uses the per-method timeout before the default", async () => {
    const left = createPeer<Record<string, never>, Left>({ send: () => {}, handlers: {}, timeouts: { slow: 20 }, defaultTimeoutMs: 60_000 });
    const started = Date.now();
    await assert.rejects(left.call("slow", null), /did not answer/);
    assert.ok(Date.now() - started < 1000);
  });

  it("refuses a method the other side does not serve", async () => {
    const { right } = pair();
    await assert.rejects((right.call as (method: string, params: unknown) => Promise<unknown>)("nothing", null), (error: unknown) => error instanceof RpcError && error.code === "UNKNOWN_METHOD");
  });

  it("rejects pending calls and refuses new ones once closed", async () => {
    const left = createPeer<Record<string, never>, Left>({ send: () => {}, handlers: {} });
    const pending = left.call("add", { a: 1, b: 1 });
    left.close();
    await assert.rejects(pending, (error: unknown) => error instanceof RpcError && error.code === "CLOSED");
    await assert.rejects(left.call("add", { a: 1, b: 1 }), (error: unknown) => error instanceof RpcError && error.code === "CLOSED");
  });

  it("ignores messages that are not its own envelopes", () => {
    const left = createPeer<Record<string, never>, Left>({ send: () => assert.fail("nothing should be answered"), handlers: {} });
    for (const message of [null, "text", 42, {}, { saldo: 2, kind: "request", id: 1, method: "x" }, { saldo: 1, kind: "request", id: "1", method: "x" }, { saldo: 1, kind: "response", id: 1, ok: false, error: {} }]) left.receive(message);
  });
});
