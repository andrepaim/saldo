import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const scanScript = path.resolve("scripts/dev/pii-scan.sh");
const realAllowlist = path.resolve("scripts/dev/pii-allowlist.txt");

// Built at run time so this file never contains a CPF-shaped literal itself.
const plantedCpf = ["987", "654", "321"].join(".") + "-00";
const plantedTerm = "Zzyzx Invented Tester";

// A bash script that hands its scan to python3, run by contributors and by CI on Linux.
describe("scripts/dev/pii-scan.sh", { skip: process.platform === "win32" ? "the PII scan is a bash script that runs python3" : false }, () => {
  let tempDir: string;
  let repo: string;
  let saldoHome: string;

  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  const scan = (...args: string[]) =>
    spawnSync("bash", [scanScript, ...args], {
      cwd: repo, encoding: "utf8",
      env: { ...process.env, SALDO_HOME: saldoHome, PII_ALLOWLIST: realAllowlist },
    });
  const write = (name: string, text: string) => fs.writeFileSync(path.join(repo, name), text);

  before(() => { tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-pii-scan-")); });
  after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(tempDir, "repo-"));
    saldoHome = fs.mkdtempSync(path.join(tempDir, "home-"));
    git("init", "-q");
    git("config", "user.email", "name@example.com");
    git("config", "user.name", "Tester");
  });

  it("fails on a planted CPF and reports file and line only", () => {
    write("notes.txt", `first line\nowner doc ${plantedCpf}\n`);
    git("add", "notes.txt");
    const result = scan();
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^notes\.txt:2: CPF$/m);
    assert.ok(!(result.stdout + result.stderr).includes(plantedCpf));
  });

  it("passes on an allowlisted fixture and on clean files", () => {
    write("fixture.txt", "CPF 123.456.789-01 mail noreply@anthropic.com\n");
    write("clean.txt", "nothing personal here\n");
    git("add", ".");
    const result = scan();
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  it("fails on a planted denylist term without printing it", () => {
    // Case and accents differ from the denylist entry on purpose.
    fs.writeFileSync(path.join(saldoHome, "pii_denylist"), `# private\n\n${plantedTerm}\n`);
    write("doc.md", "Hello\nSent to ZZÝZX invented TÉSTER yesterday\nZzyzx Invented Tester\n");
    write("other.md", "zzyzx invented tester\n");
    git("add", ".");
    const result = scan();
    assert.equal(result.status, 1);
    const output = result.stdout + result.stderr;
    assert.match(result.stdout, /^doc\.md:2: denylist entry at line 3$/m);
    assert.match(result.stdout, /^doc\.md:3: denylist entry at line 3$/m);
    assert.match(result.stdout, /^other\.md:1: denylist entry at line 3$/m);
    assert.ok(!/zzyzx|invented|tester/i.test(output), output);
  });

  it("--generic-only skips the denylist and --staged reads the index", () => {
    fs.writeFileSync(path.join(saldoHome, "pii_denylist"), `${plantedTerm}\n`);
    write("doc.md", `${plantedTerm}\n`);
    git("add", "doc.md");
    assert.equal(scan("--generic-only").status, 0);
    assert.equal(scan("--staged").status, 1);
    git("commit", "-q", "-m", "x");
    write("doc.md", `${plantedTerm} edited\n`); // unstaged change must not matter for --staged
    assert.equal(scan("--staged").status, 0);
  });
});
