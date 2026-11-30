import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

// The installer and the wrapper are bash scripts built on POSIX symlinks and tools (ln, readlink, dirname on PATH).
// On Windows the wrapper does not follow a linked skill directory back to its package, and the tools are .exe files
// of Git for Windows, so neither script is supported, or tested, there.
const posixShell = process.platform === "win32" ? "the skill installer and its wrapper are bash scripts that rely on POSIX symlinks" : false;

// The skill installer links ~/.claude/skills/saldo-cli to <package>/skills/saldo-cli.
// The wrapper must follow that link back to the package's built `saldo sync`.
describe("installed skill sync wrapper", { skip: posixShell }, () => {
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

// The installer writes into the user's skill directories, so it must only ever replace or remove its own link.
describe("skill installer", { skip: posixShell }, () => {
  const installer = path.resolve("scripts/install-skill.sh");
  const skillSource = fs.realpathSync(path.resolve("skills/saldo-cli"));
  // PATH holds only the tools the installer needs, so it cannot lean on realpath or readlink -f
  // (GNU-only, missing on macOS) without this suite noticing. Node reads a checkout's package.json;
  // toolsWithoutNode is the same PATH without it.
  const which = (tool: string) => (process.env.PATH ?? "/usr/bin:/bin").split(path.delimiter).map((dir) => path.join(dir, tool)).find((file) => fs.existsSync(file));
  const bash = which("bash") ?? "/bin/bash";
  let toolsDir: string;
  let toolsWithoutNode: string;
  let tempDir: string;
  let claudeLink: string;
  let codexLink: string;
  before(() => {
    toolsDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-skill-installer-tools-"));
    toolsWithoutNode = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-skill-installer-tools-"));
    for (const tool of ["dirname", "mkdir", "ln", "rm", "readlink"]) {
      for (const dir of [toolsDir, toolsWithoutNode]) fs.symlinkSync(which(tool) ?? assert.fail(`${tool} not found`), path.join(dir, tool));
    }
    fs.symlinkSync(process.execPath, path.join(toolsDir, "node"));
  });
  after(() => { fs.rmSync(toolsDir, { recursive: true, force: true }); fs.rmSync(toolsWithoutNode, { recursive: true, force: true }); });
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-skill-installer-test-"));
    claudeLink = path.join(tempDir, ".claude", "skills", "saldo-cli");
    codexLink = path.join(tempDir, "codex", "skills", "saldo-cli");
  });
  afterEach(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  let toolsPath = () => toolsDir;
  const run = (...args: string[]) => spawnSync(bash, [installer, ...args], {
    encoding: "utf8",
    env: { PATH: toolsPath(), HOME: tempDir, CODEX_HOME: path.join(tempDir, "codex") },
  });
  const plant = (link: string, target: string) => { fs.mkdirSync(path.dirname(link), { recursive: true }); fs.symlinkSync(target, link); };
  const plantBoth = (target: string) => { plant(claudeLink, target); plant(codexLink, target); };
  const gone = (link: string) => fs.lstatSync(link, { throwIfNoEntry: false }) === undefined;
  /** A skill directory at <checkout>/<skillPath>, with `manifest` as the package.json two levels above it (none when null). */
  const checkoutWithManifest = (skillPath: string, manifest: string | null) => {
    const dir = path.join(tempDir, skillPath);
    fs.mkdirSync(dir, { recursive: true });
    if (manifest !== null) fs.writeFileSync(path.join(dir, "..", "..", "package.json"), manifest);
    return dir;
  };
  /** A skill directory at <checkout>/<skillPath>, with a package.json named `name` two levels above it (none when null). */
  const checkout = (skillPath: string, name: string | null) => checkoutWithManifest(skillPath, name === null ? null : `${JSON.stringify({ name, version: "0.1.0" }, null, 2)}\n`);
  /** Install and uninstall each leave both destinations exactly as planted and print every one of `warnings`. */
  const assertSurvives = (target: string, warnings: string[]) => {
    plantBoth(target);
    for (const args of [[], ["--uninstall"]]) {
      const result = run(...args);
      assert.equal(result.status, 0, result.stderr);
      for (const warning of warnings) assert.ok(result.stderr.includes(warning), result.stderr);
      assert.equal(fs.readlinkSync(claudeLink), target);
      assert.equal(fs.readlinkSync(codexLink), target);
    }
  };

  it("runs without realpath on PATH", () => {
    assert.equal(spawnSync(bash, ["-c", "command -v realpath"], { env: { PATH: toolsDir } }).status, 1);
  });

  it("links the skill into both skill directories and relinks over its own link", () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = run();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.realpathSync(claudeLink), skillSource);
      assert.equal(fs.realpathSync(codexLink), skillSource);
    }
  });

  it("uninstall removes the links it made", () => {
    assert.equal(run().status, 0);
    const result = run("--uninstall");
    assert.equal(result.status, 0, result.stderr);
    assert.ok(gone(claudeLink));
    assert.ok(gone(codexLink));
  });

  for (const [layout, skillPath, name] of [["the older root layout", "old-checkout/skills/saldo-cli", "saldo"], ["the packages/core layout", "new-checkout/packages/core/skills/saldo-cli", "@saldo/core"]] as const) {
    it(`replaces and removes a live link to another checkout in ${layout}`, () => {
      const elsewhere = checkout(skillPath, name);
      plantBoth(elsewhere);
      const install = run();
      assert.equal(install.status, 0, install.stderr);
      assert.equal(fs.realpathSync(claudeLink), skillSource);
      assert.equal(fs.realpathSync(codexLink), skillSource);
      fs.rmSync(claudeLink); fs.rmSync(codexLink);
      plantBoth(elsewhere);
      const removal = run("--uninstall");
      assert.equal(removal.status, 0, removal.stderr);
      assert.ok(gone(claudeLink));
      assert.ok(gone(codexLink));
      assert.ok(fs.existsSync(elsewhere));
    });
  }

  it("leaves a live link whose path ends in skills/saldo-cli alone unless a Saldo package.json owns it", () => {
    assertSurvives(checkout("agents/skills/saldo-cli", null), ["is not a link to this skill; leaving it unchanged"]);
    fs.rmSync(claudeLink); fs.rmSync(codexLink);
    assertSurvives(checkout("other-project/skills/saldo-cli", "saldo-legacy"), ["is not a link to this skill; leaving it unchanged"]);
  });

  it("reads only the top-level name of the package.json, and leaves a link alone when that name is not Saldo's", () => {
    assertSurvives(checkoutWithManifest("other-project/skills/saldo-cli", `${JSON.stringify({ name: "other-project", author: { name: "saldo" }, workspaces: { name: "@saldo/core" } })}\n`), ["is not a link to this skill; leaving it unchanged"]);
  });

  it("leaves a link alone when its package.json is not valid JSON", () => {
    assertSurvives(checkoutWithManifest("half-written/skills/saldo-cli", '{\n  "name": "saldo",\n'), ["is not a link to this skill; leaving it unchanged"]);
  });

  it("leaves a link to another Saldo checkout alone when node is not on PATH", () => {
    toolsPath = () => toolsWithoutNode;
    try {
      assertSurvives(checkout("old-checkout/skills/saldo-cli", "saldo"), ["is not a link to this skill; leaving it unchanged"]);
    } finally { toolsPath = () => toolsDir; }
  });

  it("leaves a broken link alone, even one that ends in skills/saldo-cli, and says how to remove it", () => {
    const missing = path.join(tempDir, "deleted-checkout", "skills", "saldo-cli");
    assertSurvives(missing, [`${claudeLink} is a broken symlink; leaving it unchanged. Remove it yourself with: rm ${claudeLink}\n`, `rm ${codexLink}\n`]);
  });

  it("leaves an unrelated symlink alone on install and on uninstall", () => {
    const other = path.join(tempDir, "somewhere-else");
    fs.mkdirSync(other);
    assertSurvives(other, ["is not a link to this skill; leaving it unchanged"]);
  });

  it("leaves a regular directory at the destination alone", () => {
    for (const destination of [claudeLink, codexLink]) fs.mkdirSync(destination, { recursive: true });
    for (const args of [[], ["--uninstall"]]) {
      const result = run(...args);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stderr.includes(`${claudeLink} exists and is not a link to this skill; leaving it unchanged`), result.stderr);
      for (const destination of [claudeLink, codexLink]) assert.ok(fs.lstatSync(destination).isDirectory());
    }
  });
});
