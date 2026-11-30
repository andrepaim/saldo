#!/usr/bin/env node
// Line coverage of the packages' src, from Node's built-in test coverage.
//
//   node scripts/dev/coverage.mjs run
//       run the Node test suites with coverage on, one lcov file per suite in
//       coverage/. The suites are the `test:unit` commands of the root and of
//       every workspace, read from their package.json files, so this runs
//       exactly what `npm run test:unit` runs. Exit 1 when a test fails.
//   node scripts/dev/coverage.mjs clean
//       remove the lcov files `run` writes, which `run` does first.
//   node scripts/dev/coverage.mjs report [--markdown]
//       summarise the lcov files `run` wrote.
//
// SALDO_COVERAGE_DIR replaces coverage/ as the directory of lcov files. Only
// the one lcov file per suite is ever removed from it, so any directory is safe.
//
// The denominator is every git-tracked .ts file under packages/*/src, so a file
// no test loads counts in full and is listed by name. Each package is measured
// by its own suite; the last row is the union of every suite. Lines only: a line
// counts when it ran at least once. Branches are left out because Node numbers
// them differently from one run to the next, so they cannot be merged.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = process.env.SALDO_COVERAGE_DIR ? path.resolve(process.env.SALDO_COVERAGE_DIR) : path.join(ROOT, "coverage");
const TSX_TEST = "tsx --conditions=@saldo/source --test ";
const ALL_WORKSPACES = "npm run test:unit --workspaces";

const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
const quote = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
const percent = (hit, total) => (total ? `${(100 * hit / total).toFixed(1)}%` : "n/a");

/** Every Node suite `npm run test:unit` runs: { name, dir, command }. */
function suites() {
  const root = readJson("package.json");
  const list = [];
  const add = (dir, script, fallback) => script.split(" && ").forEach((command, index, all) => {
    if (!command.startsWith(TSX_TEST)) throw new Error(`cannot add coverage to "${command}" in ${dir}/package.json; teach scripts/dev/coverage.mjs to run it`);
    list.push({ name: all.length > 1 ? `${fallback}-${index + 1}` : fallback, dir, command });
  });
  for (const command of root.scripts["test:unit"].split(" && ")) {
    if (command === ALL_WORKSPACES) for (const dir of root.workspaces) add(dir, readJson(`${dir}/package.json`).scripts["test:unit"], path.basename(dir));
    else add(".", command, "root");
  }
  return list;
}

const lcovFile = (suite) => path.join(OUT, `${suite.name}.lcov`);

/** Removes the lcov files the suites are about to write, so a suite that dies
 * before writing one is reported as missing rather than with stale figures. */
function clean(list) {
  fs.mkdirSync(OUT, { recursive: true });
  for (const suite of list) fs.rmSync(lcovFile(suite), { force: true });
}

function run() {
  const list = suites();
  clean(list);
  const failed = [];
  for (const suite of list) {
    // No --test-coverage-include: Node applies it before the source maps turn a
    // child's dist paths into src paths, so it would drop all child coverage.
    // The report picks out packages/*/src itself.
    const flags = ["--experimental-test-coverage", "--test-reporter=spec", "--test-reporter-destination=stdout", "--test-reporter=lcov", `--test-reporter-destination=${lcovFile(suite)}`];
    // The file patterns stay unquoted and the shell starts in the suite's own
    // directory, so they expand exactly as they do under npm.
    const command = `${TSX_TEST}${flags.map(quote).join(" ")} ${suite.command.slice(TSX_TEST.length)}`;
    const cwd = path.join(ROOT, suite.dir);
    const bin = [path.join(cwd, "node_modules/.bin"), path.join(ROOT, "node_modules/.bin"), process.env.PATH].join(path.delimiter);
    // Many tests run the built CLI (dist/**/*.js) in a child process. Node
    // collects that child's coverage too, but only maps it back to src/*.ts
    // through tsc's source maps when the child has them enabled; otherwise it
    // lands on dist files and the source looks never loaded.
    const nodeOptions = [process.env.NODE_OPTIONS, "--enable-source-maps"].filter(Boolean).join(" ");
    console.log(`\n== ${suite.name} (${suite.dir}): ${suite.command}`);
    const result = spawnSync("sh", ["-c", command], { cwd, stdio: "inherit", env: { ...process.env, PATH: bin, NODE_OPTIONS: nodeOptions } });
    if (result.status !== 0) failed.push(suite.name);
  }
  if (failed.length) { console.error(`\nTests failed in: ${failed.join(", ")}`); process.exit(1); }
}

/** lcov records as Map<repo-relative file, Map<line, hits>>, merged into `into`. */
function readLcov(file, dir, into) {
  let lines;
  for (const record of fs.readFileSync(file, "utf8").split("\n")) {
    if (record.startsWith("SF:")) {
      const source = path.relative(ROOT, path.resolve(ROOT, dir, record.slice(3)));
      lines = into.get(source) ?? new Map();
      into.set(source, lines);
    } else if (record.startsWith("DA:") && lines) {
      const [line, hits] = record.slice(3).split(",").map(Number);
      lines.set(line, (lines.get(line) ?? 0) + hits);
    } else if (record === "end_of_record") lines = undefined;
  }
  return into;
}

/** True when the lcov text holds at least one line record and every record,
 * the last one included, is closed: an interrupted run stops mid-record. */
function isComplete(text) {
  let open = false, lines = 0, last;
  for (const record of text.split("\n")) {
    if (!record.trim()) continue;
    last = record;
    if (record.startsWith("SF:")) { if (open) return false; open = true; }
    else if (record === "end_of_record") { if (!open) return false; open = false; }
    else if (record.startsWith("DA:")) { if (!open) return false; lines += 1; }
  }
  return !open && last === "end_of_record" && lines > 0;
}

function lineCount(file) {
  const text = fs.readFileSync(path.join(ROOT, file), "utf8");
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function measure(files, covered) {
  let hit = 0, total = 0;
  const unloaded = [];
  for (const file of files) {
    const lines = covered.get(file);
    if (!lines) { total += lineCount(file); unloaded.push(file); continue; }
    total += lines.size;
    for (const hits of lines.values()) if (hits > 0) hit += 1;
  }
  return { hit, total, unloaded };
}

function report(markdown) {
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ":(glob)packages/*/src/**/*.ts"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  const byPackage = new Map();
  for (const file of tracked) { const name = file.split("/")[1]; byPackage.set(name, [...(byPackage.get(name) ?? []), file]); }
  const all = suites(), union = new Map(), own = new Map(), missing = [], incomplete = [];
  for (const suite of all) {
    const file = lcovFile(suite);
    if (!fs.existsSync(file)) { missing.push(suite); continue; }
    // An interrupted run leaves an empty or truncated file, whose records would
    // undercount the suite, so it counts as no data.
    if (!isComplete(fs.readFileSync(file, "utf8"))) { incomplete.push(suite); continue; }
    readLcov(file, suite.dir, union);
    if (suite.dir !== ".") readLcov(file, suite.dir, own.get(suite.dir) ?? own.set(suite.dir, new Map()).get(suite.dir));
  }
  const used = all.length - missing.length - incomplete.length;
  if (!used) {
    console.error(missing.length === all.length ? "no coverage found; run `node scripts/dev/coverage.mjs run` first" : `no usable coverage: incomplete lcov file(s) from ${incomplete.map((suite) => suite.name).join(", ")}; run \`node scripts/dev/coverage.mjs run\` again`);
    process.exit(1);
  }
  const lacking = new Set([...missing, ...incomplete].map((suite) => suite.dir));
  const rows = [...byPackage].map(([name, files]) => ({ name, scope: `${name}'s own suite${lacking.has(`packages/${name}`) ? " (no data)" : ""}`, ...measure(files, own.get(`packages/${name}`) ?? new Map()) }));
  rows.push({ name: "all", scope: `union of ${used} suite${used === 1 ? "" : "s"}`, ...measure(tracked, union) });
  const names = (list) => list.map((suite) => suite.name).join(", ");
  const notes = [
    "Lines hit at least once, over every git-tracked .ts file under packages/*/src. Branch coverage is not reported.",
    "The frontend (packages/web/frontend/src) is out of scope: only the Playwright suite exercises it.",
    "Figures can differ by several points between runs of the same code, because coverage from the CLI child processes the tests start is not always captured, so they are a lower bound.",
    ...(missing.length ? [`No coverage from suite(s) ${names(missing)}: they did not finish.`] : []),
    ...(incomplete.length ? [`Incomplete coverage from suite(s) ${names(incomplete)}: the lcov file has no line records or ends inside a record (an interrupted run?), so it is left out.`] : []),
  ];
  const unloaded = rows.filter((row) => row.unloaded.length);
  const out = [];
  if (markdown) {
    out.push("## Line coverage", "", "| Package | Measured by | Lines | Hit / total |", "| --- | --- | ---: | ---: |");
    for (const row of rows) out.push(`| ${row.name} | ${row.scope} | ${percent(row.hit, row.total)} | ${row.hit} / ${row.total} |`);
    out.push("");
    if (unloaded.length) out.push("Never loaded:", "", ...unloaded.map((row) => `- ${row.name === "all" ? "by any suite" : `${row.name}, by its own suite`}: ${row.unloaded.map((file) => `\`${file}\``).join(", ")}`), "");
    out.push(...notes);
  } else {
    const width = Math.max(...rows.map((row) => row.scope.length)), nameWidth = Math.max(...rows.map((row) => row.name.length));
    out.push("Line coverage of packages/*/src", "");
    for (const row of rows) out.push(`${row.name.padEnd(nameWidth)} ${row.scope.padEnd(width)}  ${percent(row.hit, row.total).padStart(6)}  ${row.hit}/${row.total}`);
    out.push("");
    if (unloaded.length) out.push("Never loaded:", ...unloaded.map((row) => `  ${row.name === "all" ? "by any suite" : `${row.name}, by its own suite`}: ${row.unloaded.join(", ")}`), "");
    out.push(...notes);
  }
  console.log(out.join("\n"));
}

const [mode, ...options] = process.argv.slice(2);
if (mode === "run") run();
else if (mode === "clean") clean(suites());
else if (mode === "report") report(options.includes("--markdown"));
else { console.error("usage: node scripts/dev/coverage.mjs run | clean | report [--markdown]"); process.exit(2); }
