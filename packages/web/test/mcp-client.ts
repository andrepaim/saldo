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
}

export async function connectMcp(cliPath: string, databasePath: string, home: string, ...extra: string[]) {
  const client = new Client({ name: "saldo-canary", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, "--database", databasePath, "mcp", ...extra],
    env: { PATH: process.env.PATH ?? "", SALDO_HOME: home }, stderr: "pipe" }));
  return client;
}

/** Call every listed tool; fails when a tool has no canary arguments here. */
export async function callEveryTool(client: Client, fixture: ToolFixture): Promise<Array<{ name: string; text: string; isError: boolean }>> {
  const range = { from: fixture.from, to: fixture.to };
  const results: Array<{ name: string; text: string; isError: boolean }> = [];
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ type: string; text?: string }>).map((block) => block.text ?? "").join("\n");
    results.push({ name, text, isError: Boolean(result.isError) });
    return { text, isError: Boolean(result.isError) };
  };
  const draft = JSON.parse((await call("batch_draft", { title: "Canary batch", changes: [{ transactionId: fixture.transactionId, ...fixture.change }] })).text);
  const second = JSON.parse((await call("batch_draft", { title: "Canary discard", changes: [{ transactionId: fixture.transactionId, ...fixture.change }] })).text);
  const args: Record<string, Record<string, unknown>> = {
    status: {}, overview: range, transaction_search: { ...range, includeForecast: true, limit: 500 }, transaction_show: { id: fixture.transactionId },
    category_list: {}, category_summary: range, merchant_list: range, card_list: {}, card_spending: range, card_show: { id: fixture.cardId, ...range },
    pix_summary: range, spending_audit: { ...range, includeForecast: true }, portfolio: {}, query_schema: {},
    query_run: { sql: "SELECT * FROM transactions" }, batch_list: {}, batch_show: { id: draft.id },
    batch_apply: { id: draft.id }, batch_undo: { id: draft.id }, batch_discard: { id: second.id },
    plan_summary: { month: fixture.month }, plan_show: { month: fixture.month },
  };
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.deepEqual(names.filter((name) => name !== "batch_draft" && !args[name]), [], "every MCP tool needs canary arguments");
  // Reads first, then the batch lifecycle in order.
  for (const name of Object.keys(args)) if (names.includes(name)) await call(name, args[name]);
  await call("transaction_show", { id: "CANARY_PROBE_missing" });
  await call("query_run", { sql: "SELECT * FROM transactions UNION SELECT * FROM transactions" });
  return results;
}
