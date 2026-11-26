// Golden digest harness. Prints one SHA-256 per check and nothing else: never
// rows, descriptions, names or amounts. Never mutates the given database: it
// works on a temporary online-backup copy that is deleted afterwards.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { openEngineDatabase } from "@saldo/engine/database";
import { getPlan } from "@saldo/engine/plan";
import { getFlexibleSpending } from "@saldo/engine/flexible";
import { getOverview, getCardSpending } from "@saldo/core/analytics";
import { getCategorySummary } from "@saldo/core/categories";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable((value as Record<string, unknown>)[key])]));
  }
  return value === undefined ? null : value;
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");

function attempt(fn: () => unknown) {
  try { return { ok: fn() }; } catch (error) { return { error: (error as { code?: string }).code ?? "ERROR" }; }
}

export async function computeGolden(databasePath: string, asOf: string) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-golden-"));
  const copy = path.join(tmp, "finance.db");
  try {
    const source = new Database(databasePath, { readonly: true, fileMustExist: true });
    try { await source.backup(copy); } finally { source.close(); }
    const db = openEngineDatabase(copy);
    try {
      const checks: Record<string, string> = {};
      const classified = (columns: string) => db.prepare(`SELECT ${columns} FROM classified_transactions ORDER BY id`).all();
      checks["classified_transactions"] = digest(classified("id, classification, effective_category, excluded_from_spending"));
      checks["classified_transactions_with_forecast"] = digest(classified("id, classification, effective_category, excluded_from_spending, is_forecast"));

      const months = (db.prepare("SELECT month FROM plan_months ORDER BY month").all() as Array<{ month: string }>).map((row) => row.month);
      for (const month of months) {
        checks[`plan:${month}`] = digest(attempt(() => getPlan(db, month, { asOf })));
        checks[`flexible:${month}`] = digest(attempt(() => getFlexibleSpending(db, month, { asOf })));
      }

      const range = db.prepare("SELECT date(MIN(transaction_date)) AS min, date(MAX(transaction_date)) AS max FROM transactions").get() as { min: string | null; max: string | null };
      const from = range.min ?? asOf, to = range.max ?? asOf;
      checks["overview"] = digest(getOverview(db, { from, to }));
      checks["card_spending"] = digest(getCardSpending(db, { from, to }));
      checks["category_summary"] = digest(getCategorySummary(db, from, to));
      return { asOf, checks };
    } finally { db.close(); }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function compareGolden(current: Record<string, string>, baseline: Record<string, string>) {
  const names = (a: Record<string, string>, b: Record<string, string>) => Object.keys(a).filter((key) => !(key in b)).sort();
  return {
    differing: Object.keys(current).filter((key) => key in baseline && current[key] !== baseline[key]).sort(),
    missing: names(baseline, current),
    extra: names(current, baseline),
  };
}

function canonical(target: string) {
  let current = path.resolve(target);
  const pending: string[] = [];
  while (!fs.existsSync(current)) { pending.unshift(path.basename(current)); current = path.dirname(current); }
  return path.join(fs.realpathSync(current), ...pending);
}

async function main() {
  const { values } = parseArgs({ options: {
    database: { type: "string" }, "as-of": { type: "string" }, out: { type: "string" }, compare: { type: "string" },
  }, strict: true });
  if (!values.database) { console.error("--database <path> is required."); process.exit(2); }
  const asOf = values["as-of"] ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) { console.error("--as-of must be YYYY-MM-DD."); process.exit(2); }
  if (values.out) {
    const rel = path.relative(canonical(repoRoot), canonical(values.out));
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) { console.error("--out must be outside the repository."); process.exit(2); }
  }
  const result = await computeGolden(path.resolve(values.database), asOf);
  const json = JSON.stringify(result, null, 2);
  if (values.out) fs.writeFileSync(values.out, json + "\n", { mode: 0o600 });
  if (values.compare) {
    const baseline = JSON.parse(fs.readFileSync(values.compare, "utf8")) as { asOf?: string; checks: Record<string, string> };
    const diff = compareGolden(result.checks, baseline.checks);
    const lines = [
      ...(baseline.asOf !== result.asOf ? [`asOf differs: ${baseline.asOf} vs ${result.asOf}`] : []),
      ...diff.differing.map((name) => `differs: ${name}`), ...diff.missing.map((name) => `missing: ${name}`), ...diff.extra.map((name) => `extra: ${name}`),
    ];
    if (lines.length) { console.log(lines.join("\n")); process.exit(1); }
    console.log("OK: all checks match.");
    return;
  }
  console.log(json);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error((error as Error).message); process.exit(2); });
}
