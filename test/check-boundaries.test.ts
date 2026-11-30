import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

const script = path.resolve("scripts/dev/check-boundaries.mjs");
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

describe("package boundary check", () => {
  it("catches every planted layering and relative-path violation", () => {
    const result = run("--self-test");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /all 13 planted violations caught/);
    assert.match(result.stdout, /all 5 planted engine table names caught/);
  });

  it("keeps assistant below web and desktop above everything, and nothing importing desktop", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-layers-"));
    const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
    try {
      write("packages/assistant/package.json", JSON.stringify({ name: "@saldo/assistant", dependencies: { "@saldo/core": "*", "@saldo/web": "*" } }));
      write("packages/web/package.json", JSON.stringify({ name: "@saldo/web", dependencies: { "@saldo/assistant": "*", "@saldo/desktop": "*" } }));
      write("packages/desktop/package.json", JSON.stringify({ name: "@saldo/desktop", dependencies: { "@saldo/core": "*", "@saldo/assistant": "*", "@saldo/web": "*" } }));
      write("packages/assistant/src/bridge.ts", 'import { openDatabase } from "@saldo/core/database";\nimport { createApp } from "@saldo/web/app";\n');
      write("packages/web/src/host.ts", 'import type { AssistantService } from "@saldo/assistant/types";\nimport { vault } from "@saldo/desktop/vault";\n');
      write("packages/desktop/src/backend.ts", 'import { createApp } from "@saldo/web/app";\nimport type { TurnEvent } from "@saldo/assistant/types";\n');
      write("packages/desktop/src/preload.cts", 'const { createApp } = require("../../web/src/app.js");\n');
      const result = run("--root", root);
      assert.equal(result.status, 1);
      assert.deepEqual(result.stderr.trim().split("\n").sort(), [
        "packages/assistant/src/bridge.ts:2: @saldo/assistant must not import @saldo/web (layering is core <- engine <- assistant <- web <- desktop)",
        'packages/desktop/src/preload.cts:1: relative import "../../web/src/app.js" leaves @saldo/desktop; import another package by its name',
        "packages/web/src/host.ts:2: @saldo/web must not import @saldo/desktop (layering is core <- engine <- assistant <- web <- desktop)",
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds no violations in this repository", () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /, 0 violations/);
  });

  it("finds no engine table name anywhere in core's src, scripts and migrations", () => {
    const result = run("--database-tables");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /database tables: \d+ core files checked against \d+ engine tables, 0 violations/);
    // npm run check:boundaries (and CI) runs this mode.
    assert.match(JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")).scripts["check:boundaries"], /--database-tables/);
  });

  it("flags an engine table named in a core module, using the engine's own migrations", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-core-tables-"));
    try {
      fs.mkdirSync(path.join(root, "packages/core/src"), { recursive: true });
      fs.mkdirSync(path.join(root, "packages/engine/migrations"), { recursive: true });
      fs.copyFileSync(path.resolve("packages/engine/migrations/0001_baseline.sql"), path.join(root, "packages/engine/migrations/0001_baseline.sql"));
      fs.writeFileSync(path.join(root, "packages/core/src/decisions.ts"), "// the plan_month of a transaction\nexport const ok = 1;\n");
      fs.writeFileSync(path.join(root, "packages/core/src/changes.ts"), "const sql = 'SELECT * FROM transaction_overrides';\nconst other = 'SELECT * FROM plan_project_assignments';\n");
      for (const flag of ["--database-tables", "--core-tables"]) {
        const result = run(flag, "--root", root);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /changes\.ts:2: core must not name engine table "plan_project_assignments"/);
        assert.match(result.stdout, /database tables: 2 core files checked against 16 engine tables, 1 violation\b/);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
