import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

const script = path.resolve("scripts/dev/coverage.mjs");

describe("coverage report", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-coverage-")); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = (files: Record<string, string>, ...args: string[]) => {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${name}.lcov`), text);
    return spawnSync(process.execPath, [script, "report", ...args], { encoding: "utf8", env: { ...process.env, SALDO_COVERAGE_DIR: dir } });
  };
  const record = (source: string) => `TN:\nSF:${source}\nDA:1,1\nDA:2,0\nLH:1\nLF:2\nend_of_record\n`;

  it("merges a suite whose records are all closed", () => {
    const result = report({ core: record("src/database.ts"), engine: record("src/plan.ts") + record("src/flexible.ts") });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /union of 2 suites/);
    assert.doesNotMatch(result.stdout, /Incomplete coverage/);
  });

  it("says the figures are a lower bound, in both forms", () => {
    for (const args of [[], ["--markdown"]]) {
      const result = report({ core: record("src/database.ts") }, ...args);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /^Figures can differ by several points between runs .*child processes.* lower bound\.$/m, args.join(" "));
    }
  });

  it("leaves out a suite whose file stops inside a record", () => {
    for (const truncated of ["TN:\nSF:src/query.ts\nDA:1,1\n", `${record("src/plan.ts")}TN:\nSF:src/query.ts\nDA:1,1`, `${record("src/plan.ts")}SF:src/query.ts\n`, "TN:\nSF:src/query.ts\nDA:1,1\nSF:src/plan.ts\nDA:1,1\nend_of_record\n", "", "TN:\n"]) {
      const result = report({ core: record("src/database.ts"), engine: truncated });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /union of 1 suite\b/, JSON.stringify(truncated));
      assert.match(result.stdout, /Incomplete coverage from suite\(s\) engine:/, JSON.stringify(truncated));
    }
  });

  it("cleans only the lcov files of the suites, whatever else the directory holds", () => {
    const write = (name: string, text = "keep\n") => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
    for (const name of ["notes.txt", "other.lcov", "nested/core.lcov", "nested/deeper/file.ts"]) write(name);
    for (const suite of ["core", "engine", "web", "root"]) write(`${suite}.lcov`, record("src/stale.ts"));
    const result = spawnSync(process.execPath, [script, "clean"], { encoding: "utf8", env: { ...process.env, SALDO_COVERAGE_DIR: dir } });
    assert.equal(result.status, 0, result.stderr);
    const left = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/")).sort();
    assert.deepEqual(left, ["nested/core.lcov", "nested/deeper/file.ts", "notes.txt", "other.lcov"]);
    const fresh = path.join(dir, "not-yet", "there");
    assert.equal(spawnSync(process.execPath, [script, "clean"], { env: { ...process.env, SALDO_COVERAGE_DIR: fresh } }).status, 0);
    assert.ok(fs.statSync(fresh).isDirectory());
  });
});
