import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRestartPolicy } from "../src/restart-policy.js";
import { runChecks } from "../src/smoke-checks.js";

describe("backend restart policy", () => {
  it("restarts once, gives up on a second exit soon after, and starts over after Try again or a quiet spell", () => {
    const policy = createRestartPolicy(60_000);
    assert.equal(policy.onCrash(0), "restart");
    assert.equal(policy.onCrash(10_000), "give-up");
    policy.reset();
    assert.equal(policy.onCrash(20_000), "restart");
    assert.equal(policy.onCrash(200_000), "restart");
  });
});

describe("smoke checks", () => {
  it("prints one line per check and passes when all pass", async () => {
    const lines: string[] = [];
    const result = await runChecks([{ name: "one", run: () => {} }, { name: "two", run: async () => {} }], { deadlineMs: 1000, log: (line) => lines.push(line) });
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(lines, ["ok   one", "ok   two"]);
  });

  it("stops at the first failure and names it", async () => {
    const lines: string[] = [];
    let ran = false;
    const result = await runChecks([{ name: "one", run: () => {} }, { name: "two", run: () => { throw new Error("status 500"); } }, { name: "three", run: () => { ran = true; } }], { deadlineMs: 1000, log: (line) => lines.push(line) });
    assert.deepEqual(result, { ok: false, failed: "two" });
    assert.deepEqual(lines, ["ok   one", "FAIL two: status 500"]);
    assert.equal(ran, false);
  });

  it("ends a check that hangs at the deadline, with its name", async () => {
    const lines: string[] = [];
    const result = await runChecks([{ name: "hangs", run: () => new Promise(() => {}) }], { deadlineMs: 30, log: (line) => lines.push(line) });
    assert.deepEqual(result, { ok: false, failed: "hangs" });
    assert.match(lines[0], /^FAIL hangs: did not finish within 30 ms$/);
  });
});
