// Shared by the canary suites: drive the full `saldo mcp` over stdio and call
// every tool it lists once. Not a test file itself.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export interface ToolFixture {
  /** The transaction the read and batch tools use. */
  transactionId: string;
  cardId: string;
  month: string;
  from: string;
  to: string;
  /** A change for batch_draft. */
  change: Record<string, unknown>;
  /** What the seeded ledger holds, so that each tool's check fails on an empty or zeroed payload. */
  expected: {
    /** Every seeded transaction, all of them dated inside from..to. */
    transactions: number;
    /** Account ID to balance. */
    balances: Record<string, number>;
    /** Spending in from..to, and the uncategorized spending transactions among it. */
    spending: number; uncategorized: number;
    netWorth: number;
    portfolio: { cash: number; investments: number; loanDebt: number };
    /** The transactionId transaction. */
    transaction: { date: string; amount: number };
    /** The cardId card in from..to. */
    card: { creditLimit: number; spending: number; statements: number };
    pix: { sent: number; count: number };
    /** The local rules, and the transactions they match in all. */
    rules: { count: number; matched: number };
    /** The month's plan: its one household expense line and the month's spending. */
    plan: { plannedExpenses: number; actualExpenses: number };
  };
}

export async function connectMcp(cliPath: string, databasePath: string, home: string, ...extra: string[]) {
  const client = new Client({ name: "saldo-canary", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, "--database", databasePath, "mcp", ...extra],
    env: { PATH: process.env.PATH ?? "", SALDO_HOME: home }, stderr: "pipe" }));
  return client;
}

type Body = ReturnType<typeof JSON.parse>;

export type ToolCheck = [Record<string, unknown> | (() => Record<string, unknown>), (body: Body) => boolean];

/** For every tool but batch_draft: its canary arguments and a check that its result holds the seeded values. `ids`
 * names the two draft batches the batch tools work on. */
export function toolChecks(fixture: ToolFixture, ids: { draft: () => string; second: () => string }): Record<string, ToolCheck> {
  const range = { from: fixture.from, to: fixture.to };
  const seed = fixture.expected;
  const isDraft = (body: Body) => body.status === "draft" && body.items?.length === 1 && body.items[0].transactionId === fixture.transactionId;
  const inRange = (body: Body) => body.period?.from === fixture.from && body.period?.to === fixture.to;
  const batch = (id: () => string, status: string) => (body: Body) => body.id === id() && body.status === status && body.items?.[0]?.transactionId === fixture.transactionId;
  const sum = (rows: Array<Record<string, number>>, key: string) => Math.round(rows.reduce((total, row) => total + row[key], 0) * 100) / 100;
  const balances = (rows: Array<{ id: string; balance: number }>) => rows.length === Object.keys(seed.balances).length && rows.every((row) => seed.balances[row.id] === row.balance);
  const plan = (summary: Body) => summary.plannedExpenses === seed.plan.plannedExpenses && summary.actualExpenses === seed.plan.actualExpenses;
  return {
    status: [{}, (body) => body.database === "finance.db" && body.transactions === seed.transactions && body.accounts === Object.keys(seed.balances).length],
    overview: [range, (body) => inRange(body) && body.totals.spending === seed.spending && body.totals.netWorth === seed.netWorth && balances(body.accounts)],
    transaction_search: [{ ...range, includeForecast: true, limit: 500 }, (body) => inRange(body) && body.total === seed.transactions && body.rows.length === seed.transactions
      && body.rows.some((row: { id: string }) => row.id === fixture.transactionId)],
    transaction_show: [{ id: fixture.transactionId }, (body) => body.id === fixture.transactionId && body.date === seed.transaction.date && body.amount === seed.transaction.amount],
    category_list: [{}, (body) => sum(body, "transactionCount") === seed.transactions && sum(body, "spending") === seed.spending],
    category_summary: [range, (body) => sum(body, "count") === seed.transactions && sum(body, "spendingAmount") === seed.spending],
    merchant_list: [range, (body) => sum(body, "count") === seed.transactions && sum(body, "spendingAmount") === seed.spending],
    card_list: [{}, (body) => body.cards.some((card: { id: string; creditLimit: number }) => card.id === fixture.cardId && card.creditLimit === seed.card.creditLimit)],
    card_spending: [range, (body) => inRange(body) && body.totals.spending === seed.card.spending
      && body.cards.some((card: { id: string; spending: number }) => card.id === fixture.cardId && card.spending === seed.card.spending)],
    card_show: [{ id: fixture.cardId, ...range }, (body) => body.card.id === fixture.cardId && body.totals.spending === seed.card.spending && body.statements.length === seed.card.statements],
    pix_summary: [range, (body) => inRange(body) && body.totals.sent === seed.pix.sent && body.totals.count === seed.pix.count],
    spending_audit: [{ ...range, includeForecast: true }, (body) => inRange(body) && body.issues.uncategorized.count === seed.uncategorized
      && body.issues.uncategorized.sample.length === seed.uncategorized],
    portfolio: [{}, (body) => body.summary.cash === seed.portfolio.cash && body.summary.investments === seed.portfolio.investments
      && body.summary.loanDebt === seed.portfolio.loanDebt && body.summary.netWorth === seed.netWorth && body.investments.length > 0 && body.loans.length > 0 && balances(body.accounts)],
    // The schema is static, the same for every ledger.
    query_schema: [{}, (body) => body.tables.some((table: { name: string }) => table.name === "transactions")],
    query_run: [{ sql: "SELECT * FROM transactions" }, (body) => body.rowCount === seed.transactions && body.rows.some((row: { id: string }) => row.id === fixture.transactionId)],
    rule_list: [{}, (body) => body.length === seed.rules.count && sum(body, "matchedTransactions") === seed.rules.matched],
    batch_list: [{}, (body) => body.some((row: { id: string }) => row.id === ids.draft()) && body.some((row: { id: string }) => row.id === ids.second())],
    batch_show: [() => ({ id: ids.draft() }), (body) => body.id === ids.draft() && isDraft(body)],
    batch_apply: [() => ({ id: ids.draft() }), batch(ids.draft, "applied")],
    batch_undo: [() => ({ id: ids.draft() }), batch(ids.draft, "undone")],
    batch_discard: [() => ({ id: ids.second() }), batch(ids.second, "discarded")],
    plan_summary: [{ month: fixture.month }, (body) => body.month === fixture.month && plan(body)],
    plan_show: [{ month: fixture.month }, (body) => body.month === fixture.month && plan(body.summary)
      && body.lines.some((line: { direction: string; currentAmount: number }) => line.direction === "expense" && line.currentAmount === seed.plan.plannedExpenses)],
  };
}

/** Call every listed tool once and check that each succeeded with the seeded
 * values (or failed with the intended code), so a leak check on the results
 * reads real data. Fails when the listed tools and the tools with
 * canary arguments here differ in either direction. */
export async function callEveryTool(client: Client, fixture: ToolFixture): Promise<Array<{ name: string; text: string; isError: boolean }>> {
  const results: Array<{ name: string; text: string; isError: boolean }> = [];
  /** Messages name the tool and the error code only: a body could hold the data under test. */
  const call = async (name: string, args: Record<string, unknown>, expected: ((body: Body) => boolean) | { errorCode: string }) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ type: string; text?: string }>).map((block) => block.text ?? "").join("\n");
    const isError = Boolean(result.isError);
    results.push({ name, text, isError });
    let body: Body;
    try { body = JSON.parse(text); } catch { assert.fail(`MCP ${name} did not return JSON`); }
    if (typeof expected === "function") {
      assert.equal(isError, false, `MCP ${name} failed: ${body?.error?.code}`);
      assert.ok(expected(body), `MCP ${name} returned an unexpected shape`);
    } else {
      assert.equal(isError, true, `MCP ${name} should have failed`);
      assert.equal(body?.error?.code, expected.errorCode, `MCP ${name} failed with the wrong code`);
    }
    return body;
  };
  const isDraft = (body: Body) => body.status === "draft" && body.items?.length === 1 && body.items[0].transactionId === fixture.transactionId;
  let draft = "", second = "";
  const tools = toolChecks(fixture, { draft: () => draft, second: () => second });
  const listed = (await client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(listed, ["batch_draft", ...Object.keys(tools)].sort(), "the listed MCP tools and the tools with canary arguments differ");
  const change = { changes: [{ transactionId: fixture.transactionId, ...fixture.change }] };
  draft = (await call("batch_draft", { title: "Canary batch", ...change }, isDraft)).id;
  second = (await call("batch_draft", { title: "Canary discard", ...change }, isDraft)).id;
  // Reads first, then the batch lifecycle in order.
  for (const [name, [args, expected]] of Object.entries(tools)) await call(name, typeof args === "function" ? args() : args, expected);
  await call("transaction_show", { id: "CANARY_PROBE_missing" }, { errorCode: "NOT_FOUND" });
  await call("query_run", { sql: "SELECT * FROM transactions UNION SELECT * FROM transactions" }, (body) => body.rowCount === fixture.expected.transactions);
  return results;
}
