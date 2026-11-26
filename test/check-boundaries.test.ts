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
    assert.match(result.stdout, /all 7 planted violations caught/);
    assert.match(result.stdout, /all 5 planted engine table names caught/);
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
