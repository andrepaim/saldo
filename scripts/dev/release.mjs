#!/usr/bin/env node
// The version of Saldo and the GitHub release of its Windows installer
// (docs/releasing.md).
//
// One version covers the whole repository: the root package.json, every
// workspace's package.json, the exact pins one @saldo package has on another,
// and package-lock.json all carry it. The installer takes its version from
// packages/desktop/package.json, and a release is the tag v<version> with the
// notes in docs/releases/<version>.md.
//
//   node scripts/dev/release.mjs set <version>
//       write the version everywhere it is kept; it must be a valid version
//       higher than the current one.
//   node scripts/dev/release.mjs check [--tag v<version>]
//       fail unless every package, pin and the lockfile agree on one version,
//       its release notes exist and, with --tag, the tag names that version.
//       Writes version= and prerelease= to $GITHUB_OUTPUT when that is set.
//   node scripts/dev/release.mjs assemble <dir>
//       require <dir> to hold exactly the installer for the current version,
//       then write SHA256SUMS.txt beside it.
//   node scripts/dev/release.mjs publish <dir> --tag v<version>
//       assemble <dir>, then create the GitHub release for the tag as a draft
//       with both files, check the digests GitHub reports for them and only
//       then publish it. Needs gh, GH_TOKEN, GITHUB_REPOSITORY and GITHUB_SHA.
//
// Every mode takes --root <dir> (default: this repository).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Semantic versioning without build metadata: a "+build" part has no place in
// a tag or a file name, and its precedence is undefined. Numbers have no
// leading zeros, as the specification requires.
const NUMBER = "0|[1-9]\\d*";
const IDENTIFIER = `(?:${NUMBER}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const VERSION = new RegExp(`^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?$`);

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const CHECKSUMS = "SHA256SUMS.txt";

/** The parts of a version, or an error naming what is wrong with it. */
function parseVersion(version) {
  const match = typeof version === "string" ? VERSION.exec(version) : null;
  if (!match) throw new Error(`"${version}" is not a version such as 1.2.3 or 1.2.3-beta.1`);
  return { core: match.slice(1, 4).map(Number), prerelease: match[4] ? match[4].split(".") : [] };
}

/** Whether a version is a prerelease: one with a "-suffix", published as such. */
export function isPrerelease(version) {
  return parseVersion(version).prerelease.length > 0;
}

/** Negative, zero or positive as a is lower than, equal to or higher than b, in
 * semantic-versioning precedence: 1.0.0-alpha < 1.0.0-alpha.1 < 1.0.0-beta < 1.0.0. */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i++) if (left.core[i] !== right.core[i]) return left.core[i] - right.core[i];
  if (!left.prerelease.length || !right.prerelease.length) return right.prerelease.length - left.prerelease.length;
  for (let i = 0; i < Math.min(left.prerelease.length, right.prerelease.length); i++) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) - Number(y);
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return left.prerelease.length - right.prerelease.length;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
// npm writes these files with two spaces and a final newline; so does this.
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

/** The manifests that carry the version: the root's, then each workspace's in
 * the order the root lists them, with the workspace package names. */
function manifests(root) {
  const rootManifest = readJson(path.join(root, "package.json"));
  const workspaces = (rootManifest.workspaces ?? []).map((directory) => {
    const file = path.join(root, directory, "package.json");
    return { directory, file, manifest: readJson(file) };
  });
  return {
    root: { directory: "", file: path.join(root, "package.json"), manifest: rootManifest },
    workspaces,
    names: new Set(workspaces.map((workspace) => workspace.manifest.name)),
  };
}

/** Each pin on a workspace package in a manifest or lockfile entry. */
function* internalPins(entry, names) {
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, range] of Object.entries(entry[field] ?? {})) if (names.has(name)) yield { field, name, range };
  }
}

/** A file's path from the root with forward slashes, as git and the lockfile write it, on Windows too. */
const fromRoot = (root, file) => path.relative(root, file).split(path.sep).join("/");

/** The notes file of a version, relative to the repository root. */
const notesPath = (version) => `docs/releases/${version}.md`;

/**
 * Write `version` into the root and every workspace package.json, into every
 * pin one workspace package has on another, and into package-lock.json's
 * entries for them. Refuses a malformed version and one that is not higher
 * than the root's current version. Returns the files it wrote.
 */
export function setVersion(root, version) {
  parseVersion(version);
  const { root: top, workspaces, names } = manifests(root);
  const current = top.manifest.version;
  if (compareVersions(version, current) <= 0) throw new Error(`${version} is not higher than the current version ${current}; a version is never reused`);
  const written = [];
  for (const { file, manifest } of [top, ...workspaces]) {
    manifest.version = version;
    for (const { field, name } of internalPins(manifest, names)) manifest[field][name] = version;
    writeJson(file, manifest);
    written.push(fromRoot(root, file));
  }
  const lockFile = path.join(root, "package-lock.json");
  const lock = readJson(lockFile);
  lock.version = version;
  for (const { directory } of [top, ...workspaces]) {
    const entry = lock.packages?.[directory];
    if (!entry) throw new Error(`package-lock.json has no entry for "${directory || "the root"}"; run npm install first`);
    entry.version = version;
    for (const { field, name } of internalPins(entry, names)) entry[field][name] = version;
  }
  writeJson(lockFile, lock);
  written.push("package-lock.json");
  return written;
}

/**
 * Everything a release of the current version needs from the tree: one
 * version in every package.json, every internal pin and the lockfile; its
 * notes file, not empty; and, when `tag` is given, that it is exactly
 * v<version>. Throws an error listing every problem; returns the version, whether
 * it is a prerelease, and the notes file.
 */
export function checkRelease(root, { tag } = {}) {
  const { root: top, workspaces, names } = manifests(root);
  const version = top.manifest.version;
  const problems = [];
  try { parseVersion(version); } catch (error) { problems.push(`package.json: ${error.message}`); }
  for (const { file, manifest } of [top, ...workspaces]) {
    const where = fromRoot(root, file);
    if (manifest.version !== version) problems.push(`${where}: version ${manifest.version}, expected ${version}`);
    for (const { field, name, range } of internalPins(manifest, names)) if (range !== version) problems.push(`${where}: ${field}.${name} is "${range}", expected "${version}"`);
  }
  const lock = readJson(path.join(root, "package-lock.json"));
  if (lock.version !== version) problems.push(`package-lock.json: version ${lock.version}, expected ${version}`);
  for (const { directory } of [top, ...workspaces]) {
    const where = `package-lock.json packages["${directory}"]`;
    const entry = lock.packages?.[directory];
    if (!entry) { problems.push(`${where} is missing`); continue; }
    if (entry.version !== version) problems.push(`${where}: version ${entry.version}, expected ${version}`);
    for (const { field, name, range } of internalPins(entry, names)) if (range !== version) problems.push(`${where}: ${field}.${name} is "${range}", expected "${version}"`);
  }
  const notes = notesPath(version);
  const notesFile = path.join(root, notes);
  if (!fs.existsSync(notesFile)) problems.push(`${notes} is missing: every version has release notes`);
  else if (!fs.readFileSync(notesFile, "utf8").trim()) problems.push(`${notes} is empty`);
  if (tag !== undefined && tag !== `v${version}`) problems.push(`tag ${tag} does not name version ${version}; it must be v${version}`);
  if (problems.length) throw new Error(`release check failed:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
  return { version, prerelease: isPrerelease(version), notes };
}

/** The file name electron-builder gives the installer (electron-builder.yml). */
const installerName = (version) => `Saldo-Setup-${version}-x64.exe`;

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Require `directory` to hold the installer for `version` and nothing else (a
 * SHA256SUMS.txt from an earlier attempt aside), then write SHA256SUMS.txt in
 * the format sha256sum reads. Returns the two files with their size and SHA-256.
 */
export async function assembleRelease(directory, version) {
  const installer = installerName(version);
  const present = fs.readdirSync(directory).filter((name) => name !== CHECKSUMS).sort();
  if (present.length !== 1 || present[0] !== installer) {
    throw new Error(`expected only ${installer} in ${directory}, found: ${present.length ? present.join(", ") : "nothing"}`);
  }
  const installerPath = path.join(directory, installer);
  if (!fs.statSync(installerPath).isFile() || fs.statSync(installerPath).size === 0) throw new Error(`${installer} is not a file with contents`);
  const installerDigest = await sha256(installerPath);
  fs.writeFileSync(path.join(directory, CHECKSUMS), `${installerDigest}  ${installer}\n`);
  const files = [];
  for (const name of [installer, CHECKSUMS]) {
    const file = path.join(directory, name);
    files.push({ name, path: file, size: fs.statSync(file).size, sha256: name === installer ? installerDigest : await sha256(file) });
  }
  return files;
}

/** Runs gh with arguments; returns its exit status and output. */
function runGh(args) {
  const result = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw new Error(`could not start gh: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Why a release's assets differ from the files, or null when they are exactly
 * those files, uploaded, with the sizes and SHA-256 digests GitHub reports. */
function assetMismatch(release, files) {
  const assets = release.assets ?? [];
  const expected = new Set(files.map((file) => file.name));
  const extra = assets.filter((asset) => !expected.has(asset.name)).map((asset) => asset.name);
  if (extra.length) return `unexpected assets: ${extra.join(", ")}`;
  for (const file of files) {
    const asset = assets.find((candidate) => candidate.name === file.name);
    if (!asset) return `${file.name} is missing`;
    if (asset.state !== "uploaded") return `${file.name} is in state ${asset.state}`;
    if (asset.size !== file.size) return `${file.name} has ${asset.size} bytes on GitHub, ${file.size} here`;
    if (typeof asset.digest !== "string") return `GitHub reports no digest for ${file.name}`;
    if (asset.digest.toLowerCase() !== `sha256:${file.sha256}`) return `${file.name} has digest ${asset.digest} on GitHub, sha256:${file.sha256} here`;
  }
  return null;
}

/**
 * Publish the release of `tag` with the files in `directory`, or confirm that
 * it is already published with exactly these files.
 *
 * A published release is never replaced or edited: if one exists for the tag
 * with other files, this fails. A draft for the tag, left by an earlier
 * attempt, holds nothing anyone can download, so it is deleted and made
 * again. The new release is a draft until GitHub reports, for each file, the
 * size and SHA-256 computed here; only then is it published.
 *
 * `gh(args)` runs gh and returns { status, stdout, stderr }; `sleep(ms)` waits
 * while GitHub computes the digests. Both are parameters so tests can stand in
 * for GitHub.
 */
export async function publishRelease({ root, directory, tag, repository, commit, gh = runGh, sleep = delay, digestAttempts = 12 }) {
  const { version, prerelease, notes } = checkRelease(root, { tag });
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? "")) throw new Error(`"${repository}" is not an owner/name repository`);
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) throw new Error(`"${commit}" is not a full commit SHA`);
  const files = await assembleRelease(directory, version);
  const call = (args) => {
    const result = gh(args);
    if (result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed (${result.status}): ${(result.stderr ?? "").trim().slice(0, 500)}`);
    return result.stdout;
  };
  const api = (endpoint, ...extra) => JSON.parse(call(["api", ...extra, `repos/${repository}/${endpoint}`]));

  // The tag must still name the commit this run built: an annotated tag points
  // to a tag object, which points to the commit.
  let target = api(`git/ref/tags/${tag}`).object;
  for (let depth = 0; target?.type === "tag" && depth < 5; depth++) target = api(`git/tags/${target.sha}`).object;
  if (target?.type !== "commit" || target.sha !== commit) throw new Error(`tag ${tag} names ${target?.type} ${target?.sha}, not the commit this run built (${commit})`);

  // The listing includes drafts for a token that can push; a lookup by tag
  // returns only a published release.
  const releasesOfTag = () => call(["api", "--paginate", `repos/${repository}/releases?per_page=100`, "--jq", `.[] | select(.tag_name == "${tag}") | .id`])
    .split("\n").filter(Boolean).map((id) => api(`releases/${id}`));
  const existing = releasesOfTag();
  const published = existing.find((release) => !release.draft);
  if (published) {
    const mismatch = assetMismatch(published, files);
    if (mismatch) throw new Error(`${tag} is already published with other files (${mismatch}); a published release is never replaced. Release the next version instead`);
    return { state: "already-published", url: published.html_url, files };
  }
  for (const draft of existing) call(["api", "--method", "DELETE", `repos/${repository}/releases/${draft.id}`]);

  call(["release", "create", tag, "--repo", repository, "--verify-tag", "--draft", "--title", `Saldo ${version}`,
    "--notes-file", path.join(root, notes), ...(prerelease ? ["--prerelease"] : []), ...files.map((file) => file.path)]);
  const drafts = releasesOfTag();
  if (drafts.length !== 1 || !drafts[0].draft) throw new Error(`expected one draft release for ${tag} after creating it, found ${drafts.length}`);
  const { id } = drafts[0];

  // GitHub may report an asset before its digest; wait for it a little.
  let draft = drafts[0];
  let mismatch = assetMismatch(draft, files);
  for (let attempt = 1; mismatch && attempt < digestAttempts && /no digest|state open/.test(mismatch); attempt++) {
    await sleep(5000);
    draft = api(`releases/${id}`);
    mismatch = assetMismatch(draft, files);
  }
  if (mismatch) throw new Error(`the draft release for ${tag} does not hold the files built here (${mismatch}); it stays a draft`);
  if (draft.prerelease !== prerelease) throw new Error(`the draft release for ${tag} has prerelease ${draft.prerelease}, expected ${prerelease}`);

  const release = api(`releases/${id}`, "--method", "PATCH", "-F", "draft=false");
  if (release.draft) throw new Error(`release ${tag} is still a draft after publishing it`);
  const after = assetMismatch(release, files);
  if (after) throw new Error(`release ${tag} was published but its files no longer match (${after})`);
  return { state: "published", url: release.html_url, files };
}

function option(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
  argv.splice(index, 2);
  return value;
}

async function main(argv) {
  const args = [...argv];
  const root = path.resolve(option(args, "--root") ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));
  const tag = option(args, "--tag");
  const [mode, target, ...rest] = args;
  const usage = "usage: release.mjs set <version> | check [--tag v<version>] | assemble <dir> | publish <dir> --tag v<version>  [--root <dir>]";
  if (rest.length || args.some((arg) => arg.startsWith("--"))) throw new Error(usage);
  if (mode === "set" && target && tag === undefined) {
    for (const file of setVersion(root, target)) console.log(`wrote ${file}`);
    console.log(`Now write ${notesPath(target)}: the notes of the release, for the person who installs it.`);
  } else if (mode === "check" && !target) {
    const result = checkRelease(root, { tag });
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${result.version}\nprerelease=${result.prerelease}\n`);
    console.log(`release check: version ${result.version}${result.prerelease ? " (a prerelease)" : ""}, notes in ${result.notes}${tag ? `, tag ${tag}` : ""}`);
  } else if (mode === "assemble" && target && tag === undefined) {
    const { version } = checkRelease(root);
    for (const file of await assembleRelease(path.resolve(target), version)) console.log(`${file.sha256}  ${file.size}  ${file.name}`);
  } else if (mode === "publish" && target && tag) {
    const result = await publishRelease({ root, directory: path.resolve(target), tag, repository: process.env.GITHUB_REPOSITORY, commit: process.env.GITHUB_SHA });
    for (const file of result.files) console.log(`${file.sha256}  ${file.size}  ${file.name}`);
    console.log(`${result.state === "published" ? "published" : "already published, with these files"}: ${result.url}`);
  } else {
    throw new Error(usage);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
