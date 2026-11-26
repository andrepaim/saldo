import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { openEngineDatabase } from "../src/database.js";
import { createPlanLine } from "../src/plan.js";

// `saldo-engine mcp` adds the engine's read-only plan tools to core's through
// `SaldoCli.mcpCapabilities`. Invented data only.
const cliPath = fileURLToPath(new URL("../dist/src/cli/index.js", import.meta.url));

describe("saldo-engine mcp", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-engine-mcp-"));
  after(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("serves the plan tools as read-only, next to core's", async () => {
    const databasePath = path.join(directory, "finance.db");
    const db = openEngineDatabase(databasePath);
    createPlanLine(db, "2026-08", { name: "Invented rent", direction: "expense", amount: 500, matchRules: [] });
    db.close();
    const client = new Client({ name: "saldo-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, "--database", databasePath, "mcp"],
      env: { PATH: process.env.PATH ?? "", SALDO_HOME: path.join(directory, "home") }, stderr: "pipe" }));
    try {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      for (const name of ["plan_summary", "plan_show", "status", "batch_draft"]) assert.ok(names.includes(name), name);
      for (const tool of tools.filter((tool) => tool.name.startsWith("plan_"))) {
        assert.equal(tool.annotations?.readOnlyHint, true);
        assert.equal(tool.annotations?.destructiveHint, false);
      }
      const result = await client.callTool({ name: "plan_summary", arguments: { month: "2026-08" } });
      assert.equal(result.isError, undefined);
      const summary = JSON.parse((result.content as Array<{ text: string }>)[0].text);
      assert.equal(summary.month, "2026-08");
      assert.ok("status" in summary);
      const shown = await client.callTool({ name: "plan_show", arguments: { month: "2026-08" } });
      assert.ok(JSON.parse((shown.content as Array<{ text: string }>)[0].text).lines.length >= 1);
    } finally { await client.close(); }
  });
});
