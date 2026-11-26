import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { assertOutsideRepository, repositoryRoot } from "../output-guard.js";
import { fitReviewedClassifier } from "../fit-reviewed-classification.js";
import { runTraining } from "../train-classification.js";

describe("research scripts refuse output inside the repository (B25)", () => {
  const root = repositoryRoot();
  const created: string[] = [];
  const inside = (name: string) => { const target = path.join(root, `.research-guard-${process.pid}-${name}`); created.push(target); return target; };
  afterEach(() => { for (const target of created.splice(0)) fs.rmSync(target, { recursive: true, force: true }); });

  it("finds the repository root and classifies paths", () => {
    assert.equal(fs.existsSync(path.join(root, "package.json")), true);
    assert.throws(() => assertOutsideRepository(root), /outside the repository/);
    assert.throws(() => assertOutsideRepository(path.join(root, "packages", "new-dir")), /outside the repository/);
    assert.throws(() => assertOutsideRepository(path.join(root, "x", "..", "y")), /outside the repository/);
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-guard-"));
    try { assert.equal(assertOutsideRepository(path.join(elsewhere, "new")), path.join(elsewhere, "new")); }
    finally { fs.rmSync(elsewhere, { recursive: true, force: true }); }
  });

  it("refuses a symlink that points into the repository", () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-guard-"));
    try {
      fs.symlinkSync(root, path.join(elsewhere, "link"));
      assert.throws(() => assertOutsideRepository(path.join(elsewhere, "link", "new")), /outside the repository/);
    } finally { fs.rmSync(elsewhere, { recursive: true, force: true }); }
  });

  it("train-classification --out inside the repository writes nothing", async () => {
    const target = inside("train");
    await assert.rejects(runTraining(["--out", target]), /outside the repository/);
    assert.equal(fs.existsSync(target), false);
  });

  it("fit-reviewed-classification --out inside the repository writes nothing", () => {
    const target = inside("fit");
    assert.throws(() => fitReviewedClassifier(path.join(os.tmpdir(), "does-not-need-to-exist.json"), target), /outside the repository/);
    assert.equal(fs.existsSync(target), false);
  });
});
