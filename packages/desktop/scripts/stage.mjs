#!/usr/bin/env node
// Assembles stage/: the self-contained app folder electron-builder packages. It holds the desktop shell's built
// output and assets, and a node_modules/ with the built workspaces and their production dependencies only.
//
//   node scripts/stage.mjs      (after `npm ci` and `npm run build` at the repository root)
//
// Nothing is installed or downloaded: the dependency tree is read from the root package-lock.json, resolved the way
// Node resolves it, and copied from the root node_modules, after checking each copy is the version the lockfile
// names. So the app ships exactly the locked versions, and nothing needs a compiler: better-sqlite3 13 carries a
// prebuilt N-API binary for every platform in its npm tarball, and the stage keeps only the one for its target.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, STAGE, platformEntry } from "./layout.mjs";

// Declared by a workspace but never loaded at run time, so the stage leaves them (and what only they need) out.
const NOT_SHIPPED = {
  react: "bundled into the dashboard's built files by Vite",
  "react-dom": "bundled into the dashboard's built files by Vite",
  recharts: "bundled into the dashboard's built files by Vite",
  "@types/better-sqlite3": "type declarations only",
};
// What each workspace contributes besides its manifest: its built src (the code locates migrations/ and
// frontend/dist by walking up from its own module, so they keep their place next to package.json).
const WORKSPACE_FILES = {
  "packages/core": ["dist/src", "migrations"],
  "packages/engine": ["dist/src", "migrations"],
  "packages/assistant": ["dist/src"],
  "packages/web": ["dist/src", "frontend/dist"],
  "packages/desktop": ["dist/src", "assets"],
};
const BUILD_ONLY = /\.d\.[cm]?ts$|\.map$|\.tsbuildinfo$/;
const RELATIVE_IMPORT = /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;
// better-sqlite3's tarball also carries the SQLite and addon sources and the binaries of seven other platforms; the
// stage keeps its loader and the binaries the target can pick (on Linux, the glibc and the musl one).
const betterSqlite3Files = (platform, arch) => {
  const binaries = (platform === "linux" ? [`linux-${arch}`, `linuxmusl-${arch}`] : [`${platform}-${arch}`]).map((name) => path.join("prebuilds", `${name}.node`));
  return (relative) => ["", "package.json", "LICENSE", "lib", "prebuilds", ...binaries].includes(relative) || relative.startsWith(`lib${path.sep}`);
};

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const fromKey = (base, key) => path.join(base, ...key.split("/").filter(Boolean));

/** The production closure of the desktop workspace, as lockfile keys: Map<real key, staged key>. */
export function closure(lock) {
  const packages = lock.packages;
  // A workspace is linked into node_modules; its staged place is the link's, except desktop, which is the stage root.
  const linkOf = new Map(Object.entries(packages).filter(([, entry]) => entry.link).map(([key, entry]) => [entry.resolved, key]));
  linkOf.set("packages/desktop", "");
  const workspaceOf = (key) => [...linkOf.keys()].find((workspace) => key === workspace || key.startsWith(`${workspace}/`));
  const stagedKey = (key) => {
    const workspace = workspaceOf(key);
    if (workspace === undefined) return key;
    const rest = key.slice(workspace.length).replace(/^\//, "");
    return [linkOf.get(workspace), rest].filter(Boolean).join("/");
  };
  /** Node's lookup: <dir>/node_modules/<name>, then each enclosing package's, then the root's. */
  const resolve = (from, name) => {
    for (let dir = from; ; dir = dir.includes("/node_modules/") ? dir.slice(0, dir.lastIndexOf("/node_modules/")) : "") {
      const key = `${dir ? `${dir}/` : ""}node_modules/${name}`;
      if (packages[key]) return packages[key].link ? packages[key].resolved : key;
      if (!dir) return null;
    }
  };
  const result = new Map();
  const visit = (key) => {
    if (result.has(key)) return;
    const entry = packages[key];
    if (entry.dev) throw new Error(`${key} is a development dependency in package-lock.json but the app needs it; check the manifests' dependencies`);
    const staged = stagedKey(key);
    if ([...result.values()].includes(staged)) throw new Error(`two packages would be staged at ${staged}; the stage cannot reproduce this tree`);
    result.set(key, staged);
    const workspace = workspaceOf(key) === key;
    const optional = new Set([...Object.keys(entry.optionalDependencies ?? {}), ...Object.entries(entry.peerDependenciesMeta ?? {}).filter(([, meta]) => meta.optional).map(([name]) => name)]);
    for (const name of new Set([...Object.keys(entry.dependencies ?? {}), ...Object.keys(entry.optionalDependencies ?? {}), ...Object.keys(entry.peerDependencies ?? {})])) {
      if (workspace && NOT_SHIPPED[name]) continue;
      const target = resolve(key, name);
      if (target === null || (optional.has(name) && !fs.existsSync(fromKey(ROOT, target)))) {
        if (optional.has(name)) continue;
        throw new Error(`${key} needs ${name}, which package-lock.json does not have; run npm install`);
      }
      visit(target);
    }
  };
  visit("packages/desktop");
  return result;
}

/** Copies the built modules that the staged ones import from outside the folders above (the engine's src uses one
 * module of its research/ folder), so nothing else of those folders is shipped. */
function copyImported(source, destination) {
  const pending = fs.readdirSync(destination, { recursive: true }).filter((file) => /\.[cm]?js$/.test(file) && !file.split(path.sep).includes("node_modules")).map((file) => path.join(destination, file));
  while (pending.length) {
    const file = pending.pop();
    for (const [, specifier] of fs.readFileSync(file, "utf8").matchAll(RELATIVE_IMPORT)) {
      const target = path.resolve(path.dirname(file), specifier);
      if (fs.existsSync(target)) continue;
      const relative = path.relative(destination, target);
      if (relative.startsWith("..") || !fs.existsSync(path.join(source, relative))) throw new Error(`${path.relative(STAGE, file)} imports ${specifier}, which its package does not build`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(source, relative), target);
      pending.push(target);
    }
  }
}

/** The staged manifest of a workspace: what Node and electron-builder read, without the source-only parts. */
function workspaceManifest(manifest, extra = {}) {
  const exports = manifest.exports && Object.fromEntries(Object.entries(manifest.exports).map(([subpath, target]) => [subpath, typeof target === "string" ? target : target.default]));
  const dependencies = Object.fromEntries(Object.entries(manifest.dependencies ?? {}).filter(([name]) => !NOT_SHIPPED[name]));
  return { name: manifest.name, version: manifest.version, private: true, license: manifest.license, description: manifest.description, type: manifest.type, ...(manifest.main ? { main: manifest.main } : {}), ...(exports ? { exports } : {}), dependencies, ...extra };
}

export function stage({ platform = process.platform, arch = process.arch } = {}) {
  platformEntry(platform, arch);
  const target = `${platform}-${arch}`;
  const lock = readJson(path.join(ROOT, "package-lock.json"));
  const missing = Object.entries(WORKSPACE_FILES).flatMap(([workspace, parts]) => parts.map((part) => path.join(workspace, part))).filter((part) => !fs.existsSync(path.join(ROOT, part)));
  if (missing.length) throw new Error(`not built: ${missing.join(", ")}; run npm run build at the repository root first`);
  fs.rmSync(STAGE, { recursive: true, force: true });
  const counts = { workspaces: 0, packages: 0 };
  for (const [key, staged] of closure(lock)) {
    const source = fromKey(ROOT, key), destination = fromKey(STAGE, staged);
    const entry = lock.packages[key];
    if (WORKSPACE_FILES[key]) {
      const manifest = readJson(path.join(source, "package.json"));
      // The desktop manifest becomes the app's: electron-builder reads the product's name, version and author here.
      // A one-click per-user installer names its folder (%LOCALAPPDATA%\Programs\<name>) after `name`, not the
      // product name, so it is "Saldo" too. Electron names the app after productName, and main.ts sets the name and
      // the userData folder itself, so neither depends on `name`.
      const extra = key === "packages/desktop" ? { name: "Saldo", productName: "Saldo", author: "Saldo contributors", exports: undefined } : {};
      fs.mkdirSync(destination, { recursive: true });
      fs.writeFileSync(path.join(destination, "package.json"), `${JSON.stringify(workspaceManifest(manifest, extra), null, 2)}\n`);
      for (const part of WORKSPACE_FILES[key]) fs.cpSync(path.join(source, part), path.join(destination, part), { recursive: true, filter: (file) => !BUILD_ONLY.test(file) });
      copyImported(source, destination);
      counts.workspaces += 1;
      continue;
    }
    const installed = readJson(path.join(source, "package.json")).version;
    if (installed !== entry.version) throw new Error(`node_modules has ${key} ${installed}, package-lock.json ${entry.version}; run npm ci`);
    // Nested node_modules are packages of their own in the closure; only those it names are copied. Links are
    // copied as files, because creating symlinks on Windows needs a privilege most users do not have.
    const keep = key === "node_modules/better-sqlite3" ? betterSqlite3Files(platform, arch) : () => true;
    fs.cpSync(source, destination, { recursive: true, dereference: true, filter: (file) => {
      const relative = path.relative(source, file);
      return !relative.split(path.sep).includes("node_modules") && keep(relative);
    } });
    counts.packages += 1;
  }
  const binary = path.join(STAGE, "node_modules", "better-sqlite3", "prebuilds", `${target}.node`);
  if (!fs.existsSync(binary)) throw new Error(`better-sqlite3 has no prebuilt binary for ${target}; the app would need a compiler`);
  fs.copyFileSync(path.join(ROOT, "LICENSE"), path.join(STAGE, "LICENSE"));
  return { ...counts, binary };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { workspaces, packages, binary } = stage();
  console.log(`staged ${workspaces} workspaces and ${packages} packages in ${STAGE}; SQLite binary ${path.relative(STAGE, binary)}`);
}
