#!/usr/bin/env node
// Enforce the one-way package layering:
//
//   @saldo/core  <-  @saldo/engine  <-  @saldo/assistant  <-  @saldo/web  <-  @saldo/desktop
//
// npm workspaces link every package into the root node_modules, so an import
// the layering forbids would still resolve at run time. This script is what
// stops it. It fails when:
//   - a package imports a @saldo package that sits above it (core importing
//     anything, engine importing assistant, web or desktop, and so on up to
//     desktop, which nothing imports);
//   - a package imports another @saldo package it does not declare in its
//     package.json;
//   - any file reaches into another package (or, from a package, outside its
//     own directory) through a relative path.
//
//   node scripts/dev/check-boundaries.mjs [--root <dir>]   check a tree (default: this repository)
//   node scripts/dev/check-boundaries.mjs --self-test      prove planted violations are caught
//   node scripts/dev/check-boundaries.mjs --database-tables [--root <dir>]
//       also fail when any file under core's src, scripts or migrations names
//       a table the engine's migrations create (see checkDatabaseTables).
//       --core-tables is the older name for the same mode.
//
// Exit 1 on any violation, 0 otherwise.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Which @saldo packages each package may import (besides itself). */
export const ALLOWED = {
  "@saldo/core": [],
  "@saldo/engine": ["@saldo/core"],
  "@saldo/assistant": ["@saldo/core", "@saldo/engine"],
  "@saldo/web": ["@saldo/core", "@saldo/engine", "@saldo/assistant"],
  "@saldo/desktop": ["@saldo/core", "@saldo/engine", "@saldo/assistant", "@saldo/web"],
};
const LAYERING = Object.keys(ALLOWED).map((name) => name.replace("@saldo/", "")).join(" <- ");

const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_DIRS = new Set(["node_modules", "dist", "test-results", "playwright-report", "__pycache__"]);

// --- Database-level boundary --------------------------------------------------
// Imports alone do not stop core from reading engine state through SQL. The
// SQLite file is a contract in which each table has one owning package, so core
// must not name a table the engine owns anywhere: in code, SQL, scripts or
// comments.

/** Where core keeps code, scripts and SQL. Every file under them is checked. */
export const CORE_DATABASE_DIRS = ["packages/core/src", "packages/core/scripts", "packages/core/migrations"];
/** Where the engine creates the tables it owns. */
export const ENGINE_MIGRATIONS_DIR = "packages/engine/migrations";

const CREATE_TABLE = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z_][A-Za-z0-9_]*)/gi;

/** Every table the engine's migrations create, read from the SQL itself so a
 * new engine table is forbidden in core as soon as its migration exists. */
export function engineTables(root) {
  const directory = path.join(path.resolve(root), ENGINE_MIGRATIONS_DIR);
  if (!fs.existsSync(directory)) throw new Error(`${ENGINE_MIGRATIONS_DIR} is missing; cannot derive the engine's tables`);
  const tables = new Set();
  for (const file of fs.readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) {
    // Line comments may say "create table" in prose; only statements count.
    const text = fs.readFileSync(path.join(directory, file), "utf8").replace(/--[^\n]*/g, "");
    for (const match of text.matchAll(CREATE_TABLE)) tables.add(match[1].toLowerCase());
  }
  if (!tables.size) throw new Error(`${ENGINE_MIGRATIONS_DIR} creates no tables; cannot derive the engine's tables`);
  return [...tables].sort();
}

function walkAll(dir, files = []) {
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkAll(full, files);
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

/** A file's path from the root, with / between its parts on every platform, as findings and the self-test name it. */
const fromRoot = (root, file) => path.relative(root, file).split(path.sep).join("/");

/** Every engine table name under CORE_DATABASE_DIRS. A name counts only as a
 * whole identifier (any case): `plan_month` (no such table), an index such as
 * `idx_plan_series_active` and a `classification` column are not findings. */
export function checkDatabaseTables(root) {
  root = path.resolve(root);
  const tables = engineTables(root);
  const pattern = new RegExp(`(?<![A-Za-z0-9_])(?:${tables.join("|")})(?![A-Za-z0-9_])`, "gi");
  const files = CORE_DATABASE_DIRS.flatMap((dir) => walkAll(path.join(root, dir)));
  const violations = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(pattern)) {
      const line = text.slice(0, match.index).split("\n").length;
      violations.push(`${fromRoot(root, file)}:${line}: core must not name engine table "${match[0]}"`);
    }
  }
  return { files: files.length, tables: tables.length, violations };
}
const PATTERNS = [
  /\bfrom\s*(['"])([^'"\n]+)\1/g,                 // import x from "y"; export { x } from "y"
  /\bimport\s*(['"])([^'"\n]+)\1/g,               // import "y"
  /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,     // import("y")
  /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,    // require("y")
];

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && SOURCE.test(entry.name)) files.push(full);
  }
  return files;
}

function specifiers(text) {
  const found = [];
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      found.push({ specifier: match[2], line: text.slice(0, match.index).split("\n").length });
    }
  }
  return found;
}

const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

function readPackages(root) {
  const packagesDir = path.join(root, "packages");
  if (!fs.existsSync(packagesDir)) return [];
  return fs.readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(packagesDir, entry.name, "package.json")))
    .map((entry) => {
      const dir = path.join(packagesDir, entry.name);
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      const declared = new Set(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies }));
      return { dir, name: manifest.name, declared };
    });
}

/** Return every violation under `root`, plus the number of files checked. */
export function checkTree(root) {
  root = path.resolve(root);
  const packages = readPackages(root);
  const files = walk(root);
  const violations = [];
  for (const file of files) {
    const owner = packages.find((pkg) => inside(pkg.dir, file));
    const text = fs.readFileSync(file, "utf8");
    for (const { specifier, line } of specifiers(text)) {
      const where = `${fromRoot(root, file)}:${line}`;
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const target = path.resolve(path.dirname(file), specifier);
        if (owner && !inside(owner.dir, target)) {
          violations.push(`${where}: relative import "${specifier}" leaves ${owner.name}; import another package by its name`);
        } else if (!owner) {
          const reached = packages.find((pkg) => inside(pkg.dir, target));
          if (reached) violations.push(`${where}: relative import "${specifier}" reaches into ${reached.name}; import it by its name`);
        }
        continue;
      }
      const match = /^(@saldo\/[^/]+)/.exec(specifier);
      if (!match || !owner) continue;
      const target = match[1];
      if (target === owner.name) continue;
      const allowed = ALLOWED[owner.name];
      if (!allowed || !allowed.includes(target)) {
        violations.push(`${where}: ${owner.name} must not import ${target} (layering is ${LAYERING})`);
      } else if (!owner.declared.has(target)) {
        violations.push(`${where}: ${owner.name} imports ${target} without declaring it in package.json`);
      }
    }
  }
  return { files: files.length, violations };
}

function selfTest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-boundaries-"));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  try {
    write("packages/core/package.json", JSON.stringify({ name: "@saldo/core" }));
    write("packages/engine/package.json", JSON.stringify({ name: "@saldo/engine", dependencies: { "@saldo/core": "*" } }));
    write("packages/assistant/package.json", JSON.stringify({ name: "@saldo/assistant", dependencies: { "@saldo/core": "*", "@saldo/engine": "*" } }));
    write("packages/web/package.json", JSON.stringify({ name: "@saldo/web", dependencies: { "@saldo/core": "*", "@saldo/assistant": "*" } }));
    write("packages/desktop/package.json", JSON.stringify({ name: "@saldo/desktop", dependencies: { "@saldo/core": "*", "@saldo/web": "*" } }));
    // Allowed imports.
    write("packages/core/src/database.ts", 'import { helper } from "./helper.js";\nimport type { Self } from "@saldo/core/self";\n');
    write("packages/engine/src/plan.ts", 'import { openDatabase } from "@saldo/core/database";\nimport { flexible } from "./flexible.js";\n');
    write("packages/assistant/src/tools.ts", 'import { openDatabase } from "@saldo/core/database";\nimport type { PlanLine } from "@saldo/engine/plan";\n');
    write("packages/web/src/app.ts", 'import { getOverview } from "@saldo/core/analytics";\nimport type { AssistantService } from "@saldo/assistant/types";\n');
    write("packages/desktop/src/backend.ts", 'import { createApp } from "@saldo/web/app";\nimport { openDatabase } from "@saldo/core/database";\n');
    write("packages/desktop/src/preload.cts", 'const { contextBridge } = require("electron");\n');
    write("scripts/dev/tool.ts", 'import { getPlan } from "@saldo/engine/plan";\n');
    const clean = checkTree(root);
    if (clean.violations.length) throw new Error(`clean tree reported violations:\n${clean.violations.join("\n")}`);

    // Planted violations, one per rule.
    const planted = {
      "packages/core/src/up-engine.ts": 'import { getPlan } from "@saldo/engine/plan";\n',
      "packages/core/src/up-web.ts": 'export { createApp } from "@saldo/web/app";\n',
      "packages/engine/src/up-web.ts": 'const app = await import("@saldo/web/app");\n',
      "packages/engine/src/relative.ts": 'import { openDatabase } from "../../core/src/database.js";\n',
      "packages/web/src/undeclared.ts": 'import type { PlanLine } from "@saldo/engine/plan";\n',
      "packages/web/frontend/e2e/server.mjs": 'import { getPlan } from "../../../engine/dist/src/plan.js";\n',
      "packages/engine/src/up-assistant.ts": 'import type { TurnEvent } from "@saldo/assistant/types";\n',
      "packages/assistant/src/up-web.ts": 'import { createApp } from "@saldo/web/app";\n',
      "packages/web/src/up-desktop.ts": 'const vault = require("@saldo/desktop/vault");\n',
      "packages/core/src/up-desktop.ts": 'export type { Vault } from "@saldo/desktop/vault";\n',
      "packages/desktop/src/undeclared.ts": 'import type { AssistantService } from "@saldo/assistant/types";\n',
      "packages/desktop/src/relative.cts": 'const { createApp } = require("../../web/src/app.js");\n',
      // Joined at run time so this file does not trip its own check.
      "scripts/dev/reach.ts": ["import", JSON.stringify("../../packages/core/src/database.js")].join(" ") + ";\n",
    };
    for (const [file, text] of Object.entries(planted)) write(file, text);
    const dirty = checkTree(root);
    const flagged = new Set(dirty.violations.map((violation) => violation.split(":")[0]));
    const missed = Object.keys(planted).filter((file) => !flagged.has(file));
    if (missed.length) throw new Error(`planted violations not caught: ${missed.join(", ")}`);
    if (dirty.violations.length !== Object.keys(planted).length) throw new Error(`expected ${Object.keys(planted).length} violations, got:\n${dirty.violations.join("\n")}`);
    console.log(`check-boundaries self-test: clean tree passes; all ${dirty.violations.length} planted violations caught`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  selfTestDatabaseTables();
}

function selfTestDatabaseTables() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-database-tables-"));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  // Names are joined at run time so this file never spells an engine table out.
  const t = (...parts) => parts.join("_");
  try {
    write(`${ENGINE_MIGRATIONS_DIR}/0001_baseline.sql`, [
      "-- create table prose_in_a_comment is not a table",
      `CREATE TABLE IF NOT EXISTS ${t("plan", "months")} (month TEXT PRIMARY KEY);`,
      `CREATE TABLE ${t("classification", "reviews")} (id TEXT PRIMARY KEY, classification TEXT);`,
      `CREATE TABLE IF NOT EXISTS ${t("manual", "review", "promotion", "runs")}(id TEXT PRIMARY KEY);`,
      `create table ${t("insight", "runs")} (id TEXT);`,
      `CREATE INDEX IF NOT EXISTS idx_${t("plan", "months")}_x ON ${t("plan", "months")}(month);`,
      "",
    ].join("\n"));
    // A later engine migration: its table is forbidden without editing this script.
    write(`${ENGINE_MIGRATIONS_DIR}/0002_later.sql`, `CREATE TABLE IF NOT EXISTS ${t("plan", "future", "table")} (id TEXT);\n`);
    // Core text that must pass: core tables, and words that only look similar.
    write("packages/core/src/clean.ts", [
      `// the ${t("plan", "month")} of a transaction, its classification, the classification layer, prose_in_a_comment`,
      `const sql = "SELECT classification FROM transaction_overrides WHERE id = ?";`,
      `const index = "idx_${t("plan", "months")}_x", longer = "${t("plan", "months")}_extra", sessions = "chat_sessions";`,
      "",
    ].join("\n"));
    write("packages/core/migrations/0001_baseline.sql", "CREATE TABLE IF NOT EXISTS change_batches (id TEXT PRIMARY KEY);\n");
    const clean = checkDatabaseTables(root);
    if (clean.violations.length) throw new Error(`clean core tree reported database violations:\n${clean.violations.join("\n")}`);
    if (clean.tables !== 5) throw new Error(`expected 5 engine tables derived from the migrations, got ${clean.tables}`);

    // Planted violations: one per directory and file kind, in code, a comment and SQL.
    const planted = {
      "packages/core/src/query.ts": `db.prepare("SELECT * FROM ${t("plan", "months")}");\n`,
      "packages/core/src/nested/comment.ts": `// reads ${t("classification", "reviews")} for undo\n`,
      "packages/core/scripts/sync.py": `TABLES = ("${t("manual", "review", "promotion", "runs")}",)\n`,
      "packages/core/scripts/resync.sh": `for table in ${t("insight", "runs").toUpperCase()}; do :; done\n`,
      "packages/core/migrations/0002_bad.sql": `ALTER TABLE ${t("plan", "future", "table")} ADD COLUMN x TEXT;\n`,
    };
    for (const [file, text] of Object.entries(planted)) write(file, text);
    const dirty = checkDatabaseTables(root);
    const flagged = new Set(dirty.violations.map((violation) => violation.split(":")[0]));
    const missed = Object.keys(planted).filter((file) => !flagged.has(file));
    if (missed.length) throw new Error(`planted engine table names not caught: ${missed.join(", ")}`);
    if (dirty.violations.length !== Object.keys(planted).length) throw new Error(`expected ${Object.keys(planted).length} database violations, got:\n${dirty.violations.join("\n")}`);
    console.log(`check-boundaries self-test: clean core tree passes; all ${dirty.violations.length} planted engine table names caught`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function main(argv) {
  if (argv.includes("--self-test")) {
    try { selfTest(); } catch (error) { console.error(`check-boundaries self-test failed: ${error.message}`); process.exit(1); }
    return;
  }
  const rootIndex = argv.indexOf("--root");
  const root = rootIndex >= 0 ? argv[rootIndex + 1] : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const { files, violations } = checkTree(root);
  for (const violation of violations) console.error(violation);
  console.log(`check-boundaries: ${files} files checked, ${violations.length} violation${violations.length === 1 ? "" : "s"}`);
  let failed = violations.length > 0;
  if (argv.includes("--database-tables") || argv.includes("--core-tables")) {
    const tables = checkDatabaseTables(root);
    for (const violation of tables.violations) console.error(violation);
    console.log(`check-boundaries database tables: ${tables.files} core files checked against ${tables.tables} engine tables, ${tables.violations.length} violation${tables.violations.length === 1 ? "" : "s"}`);
    failed ||= tables.violations.length > 0;
  }
  if (failed) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
