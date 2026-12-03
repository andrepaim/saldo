import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

// The live check itself, in its dry-run mode: the demo ledger is seeded, the sign-in goes through the real loopback
// listener, and a scripted server answers in place of ChatGPT. No other network is used.
const script = fileURLToPath(new URL("../scripts/live-check.ts", import.meta.url));
const tsx = fileURLToPath(import.meta.resolve("tsx/cli"));
const run = (...args: string[]) => {
  const result = spawnSync(process.execPath, [tsx, "--conditions=@saldo/source", script, "--dry-run", ...args], { encoding: "utf8", timeout: 120_000 });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};
const noTokens = (output: string) => { for (const token of ["dry-run-access-token", "dry-run-refresh-token", "dry-run-id-token"]) assert.ok(!output.includes(token), token); };

describe("live check, dry run", () => {
  it("signs in, asks a question that needs a tool, prints every event and a passing verdict, and never prints a token", () => {
    const { status, output } = run();
    assert.equal(status, 0, output);
    assert.match(output, /event \{"type":"tool","name":"category_summary","status":"started"\}/);
    assert.match(output, /event \{"type":"done"\}/);
    assert.match(output, /request variant accepted: output \(/);
    assert.match(output, /tools accepted as: one "saldo" namespace in tools/);
    assert.match(output, /tool rounds: 1 \(category_summary\)/);
    assert.match(output, /reasoning items in the output: 1, with encrypted_content: 1/);
    assert.match(output, /Question: How much did I spend in each spending category in October 2026/);
    assert.match(output, /answer quotes an amount from a tool: yes \(3150\.00\)/);
    assert.match(output, /shipped default \(TOOL_PLACEMENT namespace, REPLAY_MODE output\): accepted/);
    assert.match(output, /RESULT: PASS/);
    noTokens(output);
  });

  it("tries the next variant when the server refuses replayed reasoning, says which one it accepted, and fails because the app does not ship it", () => {
    const { status, output } = run("--scenario", "reject-reasoning");
    assert.equal(status, 1, output);
    assert.match(output, /request 2 refused: status 400, code subscription_sharing_unsupported_capability, param input/);
    assert.match(output, /request variant accepted: calls \(/);
    assert.match(output, /shipped default \(TOOL_PLACEMENT namespace, REPLAY_MODE output\): refused/);
    assert.match(output, /RESULT: FAIL: only a fallback worked.*set TOOL_PLACEMENT to "namespace" and REPLAY_MODE to "calls"/);
    noTokens(output);
  });

  it("tries the additional_tools placement when the namespace is refused, and fails because the app does not ship it", () => {
    const { status, output } = run("--scenario", "reject-namespace");
    assert.equal(status, 1, output);
    assert.match(output, /tools accepted as: an additional_tools input item/);
    assert.match(output, /RESULT: FAIL: only a fallback worked.*set TOOL_PLACEMENT to "additional_tools" and REPLAY_MODE to "output"/);
  });

  it("does not take a year or a count in the answer for an amount a tool returned", () => {
    const { status, output } = run("--scenario", "no-amount");
    assert.equal(status, 1, output);
    assert.match(output, /answer quotes an amount from a tool: no/);
    assert.match(output, /RESULT: FAIL: the answer quotes no amount that a successful tool result contained/);
  });

  it("does not take a row count for an amount, even in a field named total", () => {
    const { status, output } = run("--scenario", "count-only");
    assert.equal(status, 1, output);
    assert.match(output, /tool rounds: 1 \(transaction_search\)/);
    const answer = [...output.matchAll(/event (\{"type":"text".*\})$/gm)].map((match) => JSON.parse(match[1]).delta).join("");
    const count = answer.match(/you made (\d+) transactions/)?.[1];
    assert.ok(count && Number(count) > 0, "the answer quotes the search's row count");
    assert.match(output, /answer quotes an amount from a tool: no/);
    assert.match(output, /RESULT: FAIL: the answer quotes no amount that a successful tool result contained/);
  });

  it("web-search: sends the sealed lookup for the fixed brand name and prints only its shapes", () => {
    const { status, output } = run("--scenario", "web-search");
    assert.equal(status, 0, output);
    assert.match(output, /accepted by the plan: yes/);
    assert.match(output, /output item types: \[web_search_call, web_search_call, message\]/);
    assert.match(output, /search action types: \[search, open_page\]/);
    assert.match(output, /searches: 2/);
    assert.match(output, /url_citation annotations: yes \(1\)/);
    assert.match(output, /https sources kept: 1/);
    assert.match(output, /RESULT: PASS/);
    assert.ok(!/coffee shop|brand\.example|About \(dry run\)/.test(output), "no answer text, URL or title is printed");
    assert.ok(!output.includes("Seeding"), "no ledger is involved");
    noTokens(output);
  });

  it("web-search-refused: prints the refusal's status, code and parameter, what the app would say, and fails", () => {
    const { status, output } = run("--scenario", "web-search-refused");
    assert.equal(status, 1, output);
    assert.match(output, /accepted by the plan: no \(rejected: status 400, code subscription_sharing_unsupported_capability, param tools\)/);
    assert.match(output, /the app would say: Web lookup is not available for this ChatGPT account\. It stops offering the web lookup until Saldo restarts\./);
    assert.match(output, /RESULT: FAIL: the plan refused web search/);
    noTokens(output);
  });

  it("exits non-zero with a readable reason when every variant is refused", () => {
    const { status, output } = run("--scenario", "reject-replay");
    assert.equal(status, 1, output);
    assert.match(output, /RESULT: FAIL: the server refused every way of offering tools and echoing calls/);
    noTokens(output);
    assert.equal(run("--scenario", "nonsense").status, 1);
  });
});
