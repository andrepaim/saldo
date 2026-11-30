import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { openDatabase } from "../src/database.js";
import { diagnoseSaldo } from "../src/doctor.js";
import { backupDatabase, chmodCommands, findLooseModes } from "../src/private-files.js";

const temporaryDirectories: string[] = [];
afterEach(() => {
  while (temporaryDirectories.length) fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
});

function scratch() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-modes-test-"));
  temporaryDirectories.push(directory);
  return directory;
}
const posixOnly = process.platform === "win32" ? "Windows has no POSIX file modes" : false;
const mode = (target: string) => (fs.statSync(target).mode & 0o777).toString(8);

describe("private file modes", () => {
  it("creates the data directory as 700 and the database, WAL and SHM files as 600", { skip: posixOnly }, () => {
    const previous = process.umask(0o022);
    try {
      const databasePath = path.join(scratch(), "home", "nested", "finance.db");
      const db = openDatabase(databasePath);
      db.prepare("INSERT INTO categories (name,source,created_at) VALUES ('Probe','user','2026-01-01')").run();
      assert.equal(mode(path.dirname(databasePath)), "700");
      assert.equal(mode(path.dirname(path.dirname(databasePath))), "700");
      assert.equal(mode(databasePath), "600");
      for (const suffix of ["-wal", "-shm"]) {
        if (fs.existsSync(databasePath + suffix)) assert.equal(mode(databasePath + suffix), "600");
      }
      assert.ok(fs.existsSync(databasePath + "-wal"), "the WAL file exists while the database is open");
      db.close();
    } finally {
      process.umask(previous);
    }
  });

  it("does not change the modes of an install that already exists", { skip: posixOnly }, () => {
    const directory = scratch();
    fs.chmodSync(directory, 0o755);
    const databasePath = path.join(directory, "finance.db");
    fs.writeFileSync(databasePath, "", { mode: 0o644 });
    fs.chmodSync(databasePath, 0o644);
    openDatabase(databasePath).close();
    assert.equal(mode(directory), "755");
    assert.equal(mode(databasePath), "644");
  });

  it("creates backups as 600", { skip: posixOnly }, async () => {
    const previous = process.umask(0o022);
    try {
      const directory = scratch();
      const db = openDatabase(path.join(directory, "finance.db"));
      const backup = path.join(directory, "backups", "copy.db");
      await backupDatabase(db, backup);
      db.close();
      assert.equal(mode(backup), "600");
      assert.equal(mode(path.dirname(backup)), "700");
      await assert.rejects(() => backupDatabase(openDatabase(path.join(directory, "finance.db")), backup));
    } finally {
      process.umask(previous);
    }
  });

  it("reports nothing to fix on Windows, where every path reports group and other bits", () => {
    const directory = scratch();
    const databasePath = path.join(directory, "finance.db");
    openDatabase(databasePath).close();
    fs.chmodSync(directory, 0o755);
    fs.chmodSync(databasePath, 0o644);
    const loose = findLooseModes(databasePath, "linux");
    assert.deepEqual(loose.map((entry) => [entry.path, entry.wanted]), [[directory, "700"], [databasePath, "600"]]);
    assert.match(chmodCommands(loose, "linux"), /^chmod 700 '.*' && chmod 600 '.*'$/);
    assert.deepEqual(findLooseModes(databasePath, "win32"), []);
    assert.equal(chmodCommands(loose, "win32"), "");
  });

  it("doctor fails on loose modes and names the exact chmod commands", { skip: posixOnly }, async () => {
    const directory = scratch();
    const databasePath = path.join(directory, "finance.db");
    openDatabase(databasePath).close();
    fs.chmodSync(directory, 0o700);
    fs.chmodSync(databasePath, 0o600);
    const clean = await diagnoseSaldo({ databasePath, mode: "local" });
    assert.equal(clean.checks.find((entry) => entry.id === "files.private_modes")?.status, "pass");

    fs.chmodSync(directory, 0o755);
    fs.chmodSync(databasePath, 0o644);
    const loose = await diagnoseSaldo({ databasePath, mode: "local" });
    const entry = loose.checks.find((candidate) => candidate.id === "files.private_modes");
    assert.equal(entry?.status, "fail");
    assert.match(entry?.remediation ?? "", new RegExp(`chmod 700 '${directory}'`));
    assert.match(entry?.remediation ?? "", new RegExp(`chmod 600 '${databasePath}'`));
  });
});
