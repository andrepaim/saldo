import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { newerRelease, updateController, windowsUpdates } from "../src/updates.js";

const data = "synthetic installer";
const digest = "sha256:" + createHash("sha256").update(data).digest("hex");
const asset = { name: "Saldo-Setup-0.10.0-x64.exe", size: data.length, state: "uploaded", digest };
const release = { tag_name: "v0.10.0", draft: false, prerelease: false, assets: [asset] };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-updates-"));
  dirs.push(directory);
  const events: string[] = [];
  let file = "";
  const host = {
    latest: async () => release,
    download: async ({ name }: {name: string}, dir: string) => {
      events.push("download");
      file = path.join(dir, name);
      fs.writeFileSync(file, data);
    },
    authenticate: async (target: string, version: string) => {
      assert.equal(target, file);
      assert.equal(version, "0.10.0");
      events.push("authenticate");
    },
    canInstall: () => true,
    confirm: async () => { events.push("confirm"); return true; },
    launch: async (target: string) => { assert.equal(target, file); events.push("launch"); },
  };
  return { directory, host, events, file: () => file, run: updateController("0.2.0", directory, host) };
}

describe("private Windows releases", () => {
  it("allows only a newer stable tag and one complete x64 installer", () => {
    assert.equal(newerRelease("0.9.9", release)?.version, "0.10.0");
    for (const current of ["1.0.0", "0.10.0", "0.2.0-beta.1"]) assert.equal(newerRelease(current, release), null);
    for (const change of [{ draft: true }, { prerelease: true }]) assert.equal(newerRelease("0.2.0", { ...release, ...change }), null);
    assert.throws(() => newerRelease("0.2.0", { ...release, tag_name: "v../app" }), /version/);
    for (const assets of [[], [asset, asset], [{ ...asset, size: -1 }], [{ ...asset, state: "open" }],
      [{ ...asset, digest: "sha256:no" }], [{ ...asset, name: "../setup.exe" }]]) {
      assert.throws(() => newerRelease("0.2.0", { ...release, assets }), /asset/);
    }
  });

  it("disables downloads in unsigned builds", () => {
    const { directory, host } = fixture();
    assert.equal(windowsUpdates({ ...host, assets: directory, userData: directory, current: "0.2.0" }), null);
  });

  it("keeps startup available if the verifier is missing or the cache is a file", () => {
    const { directory, host } = fixture();
    const options = { ...host, assets: directory, userData: directory, current: "0.2.0" };
    fs.writeFileSync(path.join(directory, "update-certificate.sha256"), "f".repeat(64));
    const before = console.error;
    try {
      console.error = () => {};
      assert.equal(windowsUpdates(options), null);
    } finally { console.error = before; }
    fs.writeFileSync(path.join(directory, "verify-signature.ps1"), "test");
    fs.writeFileSync(path.join(directory, "updates"), "keep");
    assert.equal(windowsUpdates(options), null);
    assert.equal(fs.readFileSync(path.join(directory, "updates"), "utf8"), "keep");
  });

  it("serializes checks and verifies the signed file again after user consent", async () => {
    const { events, run } = fixture();
    const pending = run();
    assert.equal(await run(), "busy");
    assert.equal(await pending, "installing");
    assert.deepEqual(events, ["download", "authenticate", "confirm", "authenticate", "launch"]);
  });

  it("refuses a corrupt download or a different signing identity before prompting", async () => {
    for (const corrupt of [true, false]) {
      const { host, events, run, directory } = fixture();
      if (corrupt) host.latest = async () => ({ ...release, assets: [{ ...asset, digest: "sha256:" + "0".repeat(64) }] });
      else host.authenticate = async () => { throw new Error("Untrusted signer"); };
      await assert.rejects(run, corrupt ? /digest/ : /signer/);
      assert.deepEqual(events, ["download"]);
      assert.deepEqual(fs.readdirSync(directory), []);
    }
  });

  it("refuses a file replaced while the dialog is open", async () => {
    const { host, run, file, events } = fixture();
    host.confirm = async () => { fs.writeFileSync(file(), data.toUpperCase()); return true; };
    await assert.rejects(run, /digest/);
    assert.ok(!events.includes("launch"));
  });

  it("defers a busy sync, supports cancellation and can retry", async () => {
    const { host, run, events, directory } = fixture();
    host.confirm = async () => false;
    assert.equal(await run(), "later");
    host.confirm = async () => { host.canInstall = () => false; return true; };
    assert.equal(await run(), "busy");
    assert.ok(!events.includes("launch"));
    assert.deepEqual(fs.readdirSync(directory), []);
  });
});
