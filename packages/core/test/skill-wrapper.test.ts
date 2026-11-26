import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";

// The skill installer links ~/.claude/skills/saldo-cli to <package>/skills/saldo-cli.
// The wrapper must follow that link back to the package's built `saldo sync`.
describe("installed skill sync wrapper", () => {
  const skillSource = path.resolve("skills/saldo-cli");
  let tempDir: string;
  before(() => { tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-skill-wrapper-test-")); });
  after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  // --help prints usage and exits before reading configuration, the database or the network.
  // It needs the built CLI (npm test builds first).
  const runHelp = (wrapper: string) => spawnSync("bash", [wrapper, "--help"], {
    cwd: tempDir, encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tempDir, SALDO_HOME: path.join(tempDir, "saldo-home") },
  });

  it("reaches saldo sync through an installed skill directory symlink", () => {
    const skillsDir = path.join(tempDir, "home", ".claude", "skills");
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.symlinkSync(skillSource, path.join(skillsDir, "saldo-cli"));

    const result = runHelp(path.join(skillsDir, "saldo-cli", "scripts", "sync.sh"));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: saldo sync \[options\]/);
  });

  it("reaches saldo sync when the wrapper file itself is a relative symlink", () => {
    const linkDir = path.join(tempDir, "bin");
    fs.mkdirSync(linkDir, { recursive: true });
    const link = path.join(linkDir, "saldo-sync");
    fs.symlinkSync(path.relative(linkDir, path.join(skillSource, "scripts", "sync.sh")), link);

    const result = runHelp(link);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: saldo sync \[options\]/);
  });
});
