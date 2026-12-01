import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createCoreProgram } from "@saldo/core/cli/program";
// @ts-expect-error plain ESM script, run by the release workflow with plain Node
import { assembleRelease, checkRelease, compareVersions, isPrerelease, publishRelease, setVersion } from "../scripts/dev/release.mjs";

const script = path.resolve("scripts/dev/release.mjs");
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file: string, value: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); };
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** A two-workspace tree at one version, shaped like this repository's. */
function writeTree(root: string, version: string) {
  writeJson(path.join(root, "package.json"), { name: "saldo", version, private: true, workspaces: ["packages/core", "packages/desktop"], dependencies: { "@saldo/core": version, zod: "^4.0.0" } });
  writeJson(path.join(root, "packages/core/package.json"), { name: "@saldo/core", version, dependencies: { zod: "^4.0.0" } });
  writeJson(path.join(root, "packages/desktop/package.json"), { name: "@saldo/desktop", version, dependencies: { "@saldo/core": version }, devDependencies: { electron: "45.5.0" } });
  writeJson(path.join(root, "package-lock.json"), {
    name: "saldo", version, lockfileVersion: 3, requires: true,
    packages: {
      "": { name: "saldo", version, workspaces: ["packages/core", "packages/desktop"], dependencies: { "@saldo/core": version, zod: "^4.0.0" } },
      "node_modules/@saldo/core": { resolved: "packages/core", link: true },
      "node_modules/zod": { version: "4.2.0" },
      "packages/core": { name: "@saldo/core", version, dependencies: { zod: "^4.0.0" } },
      "packages/desktop": { name: "@saldo/desktop", version, dependencies: { "@saldo/core": version }, devDependencies: { electron: "45.5.0" } },
    },
  });
  fs.mkdirSync(path.join(root, "docs/releases"), { recursive: true });
  fs.writeFileSync(path.join(root, `docs/releases/${version}.md`), `Saldo ${version}, invented notes.\n`);
}

describe("versions", () => {
  it("orders versions as semantic versioning does", () => {
    const ordered = ["0.1.0", "0.1.1", "0.2.0-alpha", "0.2.0-alpha.1", "0.2.0-alpha.beta", "0.2.0-beta", "0.2.0-beta.2", "0.2.0-beta.11", "0.2.0-rc.1", "0.2.0", "0.10.0", "1.0.0"];
    for (let i = 0; i + 1 < ordered.length; i++) {
      assert.ok(compareVersions(ordered[i], ordered[i + 1]) < 0, `${ordered[i]} < ${ordered[i + 1]}`);
      assert.ok(compareVersions(ordered[i + 1], ordered[i]) > 0, `${ordered[i + 1]} > ${ordered[i]}`);
    }
    assert.equal(compareVersions("1.2.3-beta.1", "1.2.3-beta.1"), 0);
  });

  it("calls a version with a suffix a prerelease", () => {
    assert.equal(isPrerelease("0.2.0"), false);
    assert.equal(isPrerelease("0.2.0-beta.1"), true);
  });

  it("refuses what is not a plain version", () => {
    for (const bad of ["0.2", "v0.2.0", "01.2.0", "0.2.0-", "0.2.0-beta..1", "0.2.0-01", "0.2.0+build.1", " 0.2.0", ""]) {
      assert.throws(() => isPrerelease(bad), /is not a version/, bad);
    }
  });
});

describe("release.mjs set", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-release-set-")); writeTree(root, "0.1.0"); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("writes the version into every manifest, internal pin and lockfile entry, and nothing else", () => {
    const written = setVersion(root, "0.2.0-beta.1");
    assert.deepEqual(written, ["package.json", "packages/core/package.json", "packages/desktop/package.json", "package-lock.json"]);
    const expected = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-release-expected-"));
    try {
      writeTree(expected, "0.2.0-beta.1");
      for (const file of written) assert.equal(fs.readFileSync(path.join(root, file), "utf8"), fs.readFileSync(path.join(expected, file), "utf8"), file);
    } finally {
      fs.rmSync(expected, { recursive: true, force: true });
    }
    assert.equal(readJson(path.join(root, "package.json")).dependencies.zod, "^4.0.0");
    assert.equal(readJson(path.join(root, "package-lock.json")).packages["node_modules/zod"].version, "4.2.0");
  });

  it("refuses a version that is not higher, or not a version, and then writes nothing", () => {
    const before = fs.readFileSync(path.join(root, "package-lock.json"), "utf8");
    assert.throws(() => setVersion(root, "0.1.0"), /not higher than the current version 0\.1\.0/);
    assert.throws(() => setVersion(root, "0.1.0-rc.1"), /not higher/);
    assert.throws(() => setVersion(root, "0.0.9"), /not higher/);
    assert.throws(() => setVersion(root, "0.2"), /is not a version/);
    assert.equal(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"), before);
    assert.equal(readJson(path.join(root, "packages/core/package.json")).version, "0.1.0");
  });

  it("leaves a tree that the check accepts once the notes are written", () => {
    setVersion(root, "0.2.0");
    assert.throws(() => checkRelease(root), /docs\/releases\/0\.2\.0\.md is missing/);
    fs.writeFileSync(path.join(root, "docs/releases/0.2.0.md"), "Invented notes.\n");
    assert.deepEqual(checkRelease(root, { tag: "v0.2.0" }), { version: "0.2.0", prerelease: false, notes: "docs/releases/0.2.0.md" });
  });
});

describe("release.mjs check", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-release-check-")); writeTree(root, "0.3.0-rc.1"); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("accepts one version everywhere, with notes, and its own tag", () => {
    assert.deepEqual(checkRelease(root, { tag: "v0.3.0-rc.1" }), { version: "0.3.0-rc.1", prerelease: true, notes: "docs/releases/0.3.0-rc.1.md" });
  });

  it("lists every disagreement at once", () => {
    const desktop = readJson(path.join(root, "packages/desktop/package.json"));
    desktop.dependencies["@saldo/core"] = "^0.3.0-rc.1";
    writeJson(path.join(root, "packages/desktop/package.json"), desktop);
    const core = readJson(path.join(root, "packages/core/package.json"));
    core.version = "0.2.0";
    writeJson(path.join(root, "packages/core/package.json"), core);
    const lock = readJson(path.join(root, "package-lock.json"));
    lock.packages["packages/desktop"].version = "0.2.0";
    lock.version = "0.2.0";
    writeJson(path.join(root, "package-lock.json"), lock);
    fs.writeFileSync(path.join(root, "docs/releases/0.3.0-rc.1.md"), " \n\n");
    assert.throws(() => checkRelease(root, { tag: "v0.3.0" }), (error: Error) => {
      assert.deepEqual(error.message.split("\n").slice(1).map((line) => line.trim()), [
        "packages/core/package.json: version 0.2.0, expected 0.3.0-rc.1",
        'packages/desktop/package.json: dependencies.@saldo/core is "^0.3.0-rc.1", expected "0.3.0-rc.1"',
        "package-lock.json: version 0.2.0, expected 0.3.0-rc.1",
        'package-lock.json packages["packages/desktop"]: version 0.2.0, expected 0.3.0-rc.1',
        "docs/releases/0.3.0-rc.1.md is empty",
        "tag v0.3.0 does not name version 0.3.0-rc.1; it must be v0.3.0-rc.1",
      ]);
      return true;
    });
  });

  it("writes the version and whether it is a prerelease for the workflow", () => {
    const output = path.join(root, "github-output");
    const result = spawnSync(process.execPath, [script, "check", "--tag", "v0.3.0-rc.1", "--root", root], { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(output, "utf8"), "version=0.3.0-rc.1\nprerelease=true\n");
    const wrong = spawnSync(process.execPath, [script, "check", "--tag", "v0.3.0", "--root", root], { encoding: "utf8" });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /tag v0\.3\.0 does not name version 0\.3\.0-rc\.1/);
  });

  it("passes on this repository", () => {
    const { version } = checkRelease(path.resolve("."));
    assert.equal(version, readJson(path.resolve("packages/desktop/package.json")).version);
  });

  it("is what the CLI reports as its version", () => {
    assert.equal(createCoreProgram().program.version(), readJson(path.resolve("packages/core/package.json")).version);
  });
});

describe("release.mjs assemble", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-release-files-")); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("writes SHA256SUMS.txt for the installer, in sha256sum's format", async () => {
    fs.writeFileSync(path.join(dir, "Saldo-Setup-0.2.0-x64.exe"), "invented installer");
    const files = await assembleRelease(dir, "0.2.0");
    const sums = `${sha256("invented installer")}  Saldo-Setup-0.2.0-x64.exe\n`;
    assert.equal(fs.readFileSync(path.join(dir, "SHA256SUMS.txt"), "utf8"), sums);
    assert.deepEqual(files.map(({ name, size, sha256: digest }: { name: string; size: number; sha256: string }) => ({ name, size, digest })), [
      { name: "Saldo-Setup-0.2.0-x64.exe", size: 18, digest: sha256("invented installer") },
      { name: "SHA256SUMS.txt", size: Buffer.byteLength(sums), digest: sha256(sums) },
    ]);
    // Again, over its own SHA256SUMS.txt, as a re-run does.
    assert.equal((await assembleRelease(dir, "0.2.0")).length, 2);
  });

  it("refuses anything but exactly the installer of this version", async () => {
    await assert.rejects(assembleRelease(dir, "0.2.0"), /expected only Saldo-Setup-0\.2\.0-x64\.exe .*found: nothing/);
    fs.writeFileSync(path.join(dir, "Saldo-Setup-0.1.0-x64.exe"), "old");
    await assert.rejects(assembleRelease(dir, "0.2.0"), /found: Saldo-Setup-0\.1\.0-x64\.exe/);
    fs.writeFileSync(path.join(dir, "Saldo-Setup-0.2.0-x64.exe"), "new");
    await assert.rejects(assembleRelease(dir, "0.2.0"), /found: Saldo-Setup-0\.1\.0-x64\.exe, Saldo-Setup-0\.2\.0-x64\.exe/);
    fs.rmSync(path.join(dir, "Saldo-Setup-0.1.0-x64.exe"));
    fs.writeFileSync(path.join(dir, "Saldo-Setup-0.2.0-x64.exe"), "");
    await assert.rejects(assembleRelease(dir, "0.2.0"), /not a file with contents/);
  });
});

interface FakeAsset { name: string; size: number; digest: string | null; state: string }
interface FakeRelease { id: number; tag_name: string; draft: boolean; prerelease: boolean; html_url: string; name: string; assets: FakeAsset[] }

/** Enough of GitHub's REST API and of gh release create for publishRelease,
 * over an in-memory repository. `corrupt` changes what an upload stores;
 * `digestsAfter` holds digests back for that many reads of a release. */
function fakeGitHub(options: { commit: string; tagCommit?: string; releases?: FakeRelease[]; corrupt?: boolean; digestsAfter?: number }) {
  const repo = "octo/saldo";
  const releases: FakeRelease[] = options.releases ?? [];
  const calls: string[][] = [];
  let nextId = 100;
  let reads = 0;
  const ok = (value: unknown) => ({ status: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const notFound = { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
  const view = (release: FakeRelease) => {
    reads++;
    const hidden = options.digestsAfter !== undefined && reads <= options.digestsAfter;
    return { ...release, assets: release.assets.map((asset) => ({ ...asset, digest: hidden ? null : asset.digest })) };
  };
  const gh = (args: string[]) => {
    calls.push(args);
    const endpoint = args.find((arg) => arg.startsWith(`repos/${repo}/`))?.slice(`repos/${repo}/`.length);
    if (args[0] === "release" && args[1] === "create") {
      const files = args.filter((arg) => path.isAbsolute(arg) && fs.existsSync(arg) && !arg.endsWith(".md"));
      const release: FakeRelease = {
        id: nextId++, tag_name: args[2], draft: args.includes("--draft"), prerelease: args.includes("--prerelease"), name: args[args.indexOf("--title") + 1],
        html_url: `https://github.example.test/${repo}/releases/tag/${args[2]}`,
        assets: files.map((file) => {
          const data = fs.readFileSync(file);
          return { name: path.basename(file), size: data.length, state: "uploaded", digest: `sha256:${sha256(options.corrupt ? Buffer.concat([data, Buffer.from("!")]) : data)}` };
        }),
      };
      releases.push(release);
      return ok(release.html_url);
    }
    if (args[0] !== "api" || endpoint === undefined) throw new Error(`unexpected gh call: ${args.join(" ")}`);
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
    // Both tags are annotated: the ref names a tag object, which names the commit.
    if (endpoint.startsWith("git/ref/tags/")) return ["git/ref/tags/v0.2.0", "git/ref/tags/v0.3.0-beta.1"].includes(endpoint) ? ok({ object: { type: "tag", sha: "a".repeat(40) } }) : notFound;
    if (endpoint === `git/tags/${"a".repeat(40)}`) return ok({ object: { type: "commit", sha: options.tagCommit ?? options.commit } });
    if (endpoint.startsWith("releases?")) {
      const tag = /tag_name == "([^"]+)"/.exec(args[args.indexOf("--jq") + 1])?.[1];
      return ok(releases.filter((release) => release.tag_name === tag).map((release) => `${release.id}\n`).join(""));
    }
    const id = Number(/^releases\/(\d+)$/.exec(endpoint)?.[1]);
    const index = releases.findIndex((release) => release.id === id);
    if (index < 0) return notFound;
    if (method === "DELETE") { releases.splice(index, 1); return ok(""); }
    if (method === "PATCH") { assert.deepEqual(args.slice(args.indexOf("-F"), args.indexOf("-F") + 2), ["-F", "draft=false"]); releases[index].draft = false; }
    return ok(view(releases[index]));
  };
  return { gh, calls, releases, repo };
}

describe("release.mjs publish", () => {
  let root: string;
  let dir: string;
  const commit = "c".repeat(40);
  const sleep = async () => {};
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-release-publish-"));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-release-upload-"));
    writeTree(root, "0.2.0");
    fs.writeFileSync(path.join(dir, "Saldo-Setup-0.2.0-x64.exe"), "invented installer");
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); });
  const mutations = (calls: string[][]) => calls.filter((args) => args[0] === "release" || args.includes("DELETE") || args.includes("PATCH")).map((args) => args.includes("DELETE") ? "delete" : args.includes("PATCH") ? "publish" : "create");

  it("creates a draft, checks GitHub's digests, then publishes it", async () => {
    const github = fakeGitHub({ commit });
    const result = await publishRelease({ root, directory: dir, tag: "v0.2.0", repository: github.repo, commit, gh: github.gh, sleep });
    assert.equal(result.state, "published");
    assert.deepEqual(mutations(github.calls), ["create", "publish"]);
    const create = github.calls.find((args) => args[0] === "release") ?? [];
    assert.deepEqual(create.slice(0, 11), ["release", "create", "v0.2.0", "--repo", "octo/saldo", "--verify-tag", "--draft", "--title", "Saldo 0.2.0", "--notes-file", path.join(root, "docs/releases/0.2.0.md")]);
    assert.ok(!create.includes("--prerelease"));
    assert.equal(github.releases.length, 1);
    assert.equal(github.releases[0].draft, false);
    assert.deepEqual(github.releases[0].assets.map((asset) => asset.name), ["Saldo-Setup-0.2.0-x64.exe", "SHA256SUMS.txt"]);
  });

  it("marks a suffixed version as a prerelease", async () => {
    fs.rmSync(root, { recursive: true, force: true });
    writeTree(root, "0.3.0-beta.1");
    fs.renameSync(path.join(dir, "Saldo-Setup-0.2.0-x64.exe"), path.join(dir, "Saldo-Setup-0.3.0-beta.1-x64.exe"));
    const github = fakeGitHub({ commit });
    await publishRelease({ root, directory: dir, tag: "v0.3.0-beta.1", repository: github.repo, commit, gh: github.gh, sleep });
    assert.equal(github.releases[0].prerelease, true);
    assert.equal(github.releases[0].name, "Saldo 0.3.0-beta.1");
  });

  it("waits for GitHub to report the digests", async () => {
    const github = fakeGitHub({ commit, digestsAfter: 3 });
    let waits = 0;
    const result = await publishRelease({ root, directory: dir, tag: "v0.2.0", repository: github.repo, commit, gh: github.gh, sleep: async () => { waits++; } });
    assert.equal(result.state, "published");
    // The first read after the upload and the next two have no digests yet.
    assert.equal(waits, 3);
  });

  it("leaves the release a draft when GitHub holds other bytes", async () => {
    const github = fakeGitHub({ commit, corrupt: true });
    await assert.rejects(publishRelease({ root, directory: dir, tag: "v0.2.0", repository: github.repo, commit, gh: github.gh, sleep }), /has digest sha256:[0-9a-f]+ on GitHub, sha256:[0-9a-f]+ here\); it stays a draft/);
    assert.deepEqual(mutations(github.calls), ["create"]);
    assert.equal(github.releases[0].draft, true);
  });

  it("deletes a draft an earlier attempt left and makes it again", async () => {
    const leftover: FakeRelease = { id: 7, tag_name: "v0.2.0", draft: true, prerelease: false, name: "Saldo 0.2.0", html_url: "https://github.example.test/draft", assets: [{ name: "Saldo-Setup-0.2.0-x64.exe", size: 3, state: "open", digest: null }] };
    const github = fakeGitHub({ commit, releases: [leftover] });
    await publishRelease({ root, directory: dir, tag: "v0.2.0", repository: github.repo, commit, gh: github.gh, sleep });
    assert.deepEqual(mutations(github.calls), ["delete", "create", "publish"]);
    assert.deepEqual(github.releases.map((release) => [release.id, release.draft]), [[100, false]]);
  });

  it("changes nothing when the tag names another commit", async () => {
    const github = fakeGitHub({ commit, tagCommit: "d".repeat(40) });
    await assert.rejects(publishRelease({ root, directory: dir, tag: "v0.2.0", repository: github.repo, commit, gh: github.gh, sleep }), /names commit d{40}, not the commit this run built/);
    assert.deepEqual(mutations(github.calls), []);
  });

  it("confirms a release already published with the same files, and never replaces one with others", async () => {
    const first = fakeGitHub({ commit });
    await publishRelease({ root, directory: dir, tag: "v0.2.0", repository: first.repo, commit, gh: first.gh, sleep });
    const again = fakeGitHub({ commit, releases: first.releases });
    const result = await publishRelease({ root, directory: dir, tag: "v0.2.0", repository: again.repo, commit, gh: again.gh, sleep });
    assert.equal(result.state, "already-published");
    assert.deepEqual(mutations(again.calls), []);

    fs.writeFileSync(path.join(dir, "Saldo-Setup-0.2.0-x64.exe"), "a rebuilt installer");
    const rebuilt = fakeGitHub({ commit, releases: first.releases });
    await assert.rejects(publishRelease({ root, directory: dir, tag: "v0.2.0", repository: rebuilt.repo, commit, gh: rebuilt.gh, sleep }), /already published with other files .* never replaced/);
    assert.deepEqual(mutations(rebuilt.calls), []);
  });

  it("refuses a tag that does not name the version before calling GitHub", async () => {
    const github = fakeGitHub({ commit });
    await assert.rejects(publishRelease({ root, directory: dir, tag: "v0.2.1", repository: github.repo, commit, gh: github.gh, sleep }), /tag v0\.2\.1 does not name version 0\.2\.0/);
    assert.deepEqual(github.calls, []);
  });
});
