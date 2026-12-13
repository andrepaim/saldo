// Replay specific financial mistakes in isolated source copies. A compiler
// error, timeout, broken baseline or missing edit is a harness failure.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-mutations-"));
const mutations = [
  ["core", "dates", "dates", "from > to", "false", "allow reversed dates"],
  ["core", "dates", "dates", "to.slice(0, 7)", 'to.slice(0, 4) + "-01"', "ignore historical end month"],
  ["core", "currency", "currency", "code(transaction)", "code(account)", "ignore explicit currency"],
  ["core", "currency", "currency", `ROUND(ABS(\${column}), 2)`, `ABS(\${column})`, "round after aggregation"],
  ["core", "analytics", "currency", 'inClause("upper(ct.operation_type)"', 'inClause("ct.operation_type"', "case-sensitive rails"],
  ["engine", "plan", "plan", "transaction.classification !== line.direction", "false", "allow wrong assignment direction"],
  ["engine", "plan", "plan", "change.month > month", "change.month >= month", "delay recurring change"],
  ["engine", "plan", "plan", "if (occurs(input, later))", "if (false)", "omit bills in previews"],
];

function run(workspace, suite) {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--conditions=@saldo/source", "--test", "--test-reporter=tap",
    `packages/${workspace}/test/${suite}.test.ts`], { cwd: sandbox, encoding: "utf8", timeout: 90_000, maxBuffer: 4 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0 && !(result.status === 1 && result.stdout.includes("ERR_ASSERTION"))) {
    throw new Error(`Mutation runner failed outside an assertion in ${suite}: ${result.stderr} ${result.stdout.slice(-2000)}`);
  }
  if (!/^# tests [1-9]/m.test(result.stdout)) throw new Error(`No tests in ${suite}`);
  return result.status === 0;
}

try {
  // @saldo imports must resolve back into the copies. Only third-party
  // modules are shared with the checkout, and tests run in fresh processes.
  fs.symlinkSync(path.join(root, "node_modules"), path.join(sandbox, "node_modules"), "junction");
  const scope = path.join(sandbox, "packages/node_modules/@saldo");
  fs.mkdirSync(scope, { recursive: true });
  for (const workspace of ["core", "engine"]) {
    const relative = `packages/${workspace}`;
    const copy = path.join(sandbox, relative);
    for (const part of ["src", "test", "dist/src", "migrations", "package.json"]) {
      fs.cpSync(path.join(root, relative, part), path.join(copy, part), { recursive: true });
    }
    fs.symlinkSync(copy, path.join(scope, workspace), "junction");
  }
  const checked = new Set();
  let survived = 0;
  for (const [workspace, source, suite, before, after, label] of mutations) {
    const key = workspace + "/" + suite;
    if (!checked.has(key) && !run(workspace, suite)) throw new Error(`Baseline suite failed: ${key}`);
    checked.add(key);
    const file = path.join(sandbox, "packages", workspace, "src", source + ".ts");
    const original = fs.readFileSync(file, "utf8");
    if (original.split(before).length !== 2) throw new Error(`Update the mutation for ${label}: expected a unique match in ${source}`);
    fs.writeFileSync(file, original.replace(before, after));
    const passed = run(workspace, suite);
    fs.writeFileSync(file, original);
    if (passed) survived++;
    console.log(`${passed ? "SURVIVED" : "detected"}: ${label}`);
  }
  console.log(`${mutations.length - survived}/${mutations.length} targeted mutations detected`);
  if (survived) process.exitCode = 1;
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}
