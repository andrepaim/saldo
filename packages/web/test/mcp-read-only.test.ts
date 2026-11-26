import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { openEngineDatabase } from "@saldo/engine/database";
import { connectMcp } from "./mcp-client.js";

// The full `saldo-web mcp` in read-only mode lists core's and the engine's
// read tools and no write tool. Invented data only.
const WRITE_TOOLS = ["batch_draft", "batch_apply", "batch_undo", "batch_discard"];

describe("saldo-web mcp in read-only mode", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-web-mcp-read-only-"));
  after(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("lists only read tools, plan tools included", async () => {
    const databasePath = path.join(directory, "finance.db");
    openEngineDatabase(databasePath).close();
    const client = await connectMcp(path.resolve("dist/src/cli/index.js"), databasePath, path.join(directory, "home"), "--read-only");
    try {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      for (const name of ["status", "query_run", "batch_show", "plan_summary", "plan_show"]) assert.ok(names.includes(name), name);
      assert.deepEqual(names.filter((name) => WRITE_TOOLS.includes(name)), []);
      for (const tool of tools) assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
    } finally {
      await client.close();
    }
  });
});
