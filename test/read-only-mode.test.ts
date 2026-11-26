// Read-only mode (`--read-only`, SALDO_READ_ONLY=1) on every binary: each
// command in each binary's tree, found by walking the program rather than
// listed by hand, either runs as a read or is refused with READ_ONLY, and the
// ledger file and its WAL keep their exact bytes. A command added later must
// get an entry in COMMANDS below, or this test fails. Every name and amount
// is invented.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { Command } from "commander";
import ExcelJS from "exceljs";
import { createCategory } from "@saldo/core/categories";
import { createChangeBatch } from "@saldo/core/changes";
import { createCoreProgram } from "@saldo/core/cli/program";
import { addEngineCommands } from "@saldo/engine/cli/program";
import { openEngineDatabase } from "@saldo/engine/database";
import { createPlanLine } from "@saldo/engine/plan";
import { createSaldoProgram } from "@saldo/web/cli/program";

const BINARIES = {
  core: { file: "packages/core/dist/src/cli/index.js", program: () => createCoreProgram().program },
  engine: { file: "packages/engine/dist/src/cli/index.js", program: () => addEngineCommands(createCoreProgram()).program },
  web: { file: "packages/web/dist/src/cli/index.js", program: () => createSaldoProgram().program },
  full: { file: "dist/src/cli/index.js", program: () => createSaldoProgram().program },
} as const;

type Expect = "read" | "refused";
/** Every leaf command of every binary: its arguments (placeholders in braces
 * are filled from the seeded ledger) and whether read-only mode runs it. A
 * read succeeds, or fails with its own `readError` after reading. */
const COMMANDS: Record<string, { args: string[]; expect: Expect; readError?: string }> = {
  "sync": { args: ["--item-id", "item-fictional", "--yes"], expect: "refused" },
  "reattach list": { args: [], expect: "read" },
  "reattach draft": { args: ["1"], expect: "refused" },
  "reattach dismiss": { args: ["1", "--yes"], expect: "refused" },
  "query schema": { args: [], expect: "read" },
  "query run": { args: ["--file", "{sql}"], expect: "read" },
  "query provenance": { args: [], expect: "read" },
  // The seeded ledger has no human reviews, so the export reads it and stops.
  "classifier export-reviewed": { args: ["--out", "{out}"], expect: "read", readError: "VALIDATION_ERROR" },
  "status": { args: [], expect: "read" },
  "doctor": { args: ["--local"], expect: "read" },
  "migrate": { args: [], expect: "refused" },
  "overview": { args: ["--from", "2026-08-01", "--to", "2026-08-31"], expect: "read" },
  "transaction list": { args: [], expect: "read" },
  "transaction show": { args: ["{tx}"], expect: "read" },
  "transaction edit": { args: ["{tx}", "--note", "Invented note", "--yes"], expect: "refused" },
  "transaction reset": { args: ["{tx}", "--yes"], expect: "refused" },
  "category list": { args: [], expect: "read" },
  "category create": { args: ["Invented Category"], expect: "refused" },
  "category delete": { args: ["Groceries", "--yes"], expect: "refused" },
  "category summary": { args: [], expect: "read" },
  "rule add": { args: ["--description", "MERCADO FICTICIO", "--category", "Groceries"], expect: "refused" },
  "rule list": { args: [], expect: "read" },
  "rule delete": { args: ["1", "--yes"], expect: "refused" },
  "owner-alias add": { args: ["Quillon Vantorp"], expect: "refused" },
  "owner-alias list": { args: [], expect: "read" },
  "owner-alias delete": { args: ["Quillon Vantorp", "--yes"], expect: "refused" },
  "merchant list": { args: [], expect: "read" },
  "portfolio": { args: [], expect: "read" },
  "card list": { args: [], expect: "read" },
  "card spending": { args: [], expect: "read" },
  "card show": { args: ["{card}"], expect: "read" },
  "pix summary": { args: [], expect: "read" },
  "spending audit": { args: [], expect: "read" },
  "enrichment magie preview": { args: ["{xlsx}"], expect: "read" },
  "enrichment magie import": { args: ["{xlsx}", "--yes"], expect: "refused" },
  "enrichment imports": { args: [], expect: "read" },
  "enrichment rows": { args: [], expect: "read" },
  "enrichment resolve": { args: ["row-fictional", "--transaction", "{tx}", "--yes"], expect: "refused" },
  "enrichment dismiss": { args: ["row-fictional", "--yes"], expect: "refused" },
  "enrichment remove": { args: ["import-fictional", "--yes"], expect: "refused" },
  "batch create": { args: ["--file", "{manifest}"], expect: "refused" },
  "batch list": { args: [], expect: "read" },
  "batch show": { args: ["{batch}"], expect: "read" },
  "batch apply": { args: ["{batch}", "--yes"], expect: "refused" },
  "batch undo": { args: ["{batch}", "--yes"], expect: "refused" },
  "batch discard": { args: ["{batch}", "--yes"], expect: "refused" },
  // Serves only read tools in read-only mode; stdin closes at once, so it exits.
  "mcp": { args: [], expect: "read" },
  ...Object.fromEntries(["show", "summary", "income", "expenses", "unplanned", "conflicts", "projects", "reserves", "ignored", "chart", "revisions", "item list"]
    .map((name) => [`plan ${name}`, { args: ["--month", "2026-08"], expect: "read" as Expect }])),
  "plan item show": { args: ["{line}"], expect: "read" },
  "plan item add": { args: ["--month", "2026-08", "--name", "Invented rent", "--direction", "expense", "--amount", "10"], expect: "refused" },
  "plan item edit": { args: ["{line}", "--amount", "5", "--yes"], expect: "refused" },
  "plan item delete": { args: ["{line}", "--yes"], expect: "refused" },
  "plan set-month": { args: ["{tx}", "--month", "2026-09", "--yes"], expect: "refused" },
  "plan assign": { args: ["{tx}", "--line", "{line}", "--yes"], expect: "refused" },
  "plan unassign": { args: ["{tx}", "--yes"], expect: "refused" },
  "plan assign-project": { args: ["{tx}", "--line", "{line}", "--yes"], expect: "refused" },
  "plan unassign-project": { args: ["{tx}", "--yes"], expect: "refused" },
  "plan ignore": { args: ["{tx}", "--yes"], expect: "refused" },
  "plan restore": { args: ["{tx}", "--yes"], expect: "refused" },
  "serve": { args: ["--port", "4399"], expect: "refused" },
};

/** The leaf commands below a program, as "group sub" paths. */
function leaves(command: Command, prefix: string[] = []): string[] {
  return command.commands.flatMap((child) => {
    const pathParts = [...prefix, child.name()];
    return child.commands.length ? leaves(child, pathParts) : [pathParts.join(" ")];
  });
}

const directories: string[] = [];
const scratch = () => { const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-read-only-mode-")); directories.push(directory); return directory; };
after(() => { for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true }); });

interface Seed { source: string; values: Record<string, string> }

/** A migrated ledger with a bank and a card account, transactions, a plan
 * month with one line, and a draft batch; plus the input files commands read. */
async function seed(): Promise<Seed> {
  const directory = scratch();
  const file = path.join(directory, "finance.db");
  const db = openEngineDatabase(file);
  db.exec(`
    INSERT INTO items (id, status, execution_status, raw_json, synced_at) VALUES ('item', 'UPDATED', 'SUCCESS', '{}', '2026-08-20T12:00:00.000Z');
    INSERT INTO accounts (id, item_id, type, name, balance, currency_code, raw_json, synced_at) VALUES
      ('bank', 'item', 'BANK', 'Invented Checking', 250, 'BRL', '{}', '2026-08-20T12:00:00.000Z'),
      ('card', 'item', 'CREDIT', 'Invented Card', -80, 'BRL', '{}', '2026-08-20T12:00:00.000Z');
    INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, raw_json, synced_at) VALUES
      ('tx-1', 'bank', '2026-08-12T10:00:00.000Z', 'MERCADO FICTICIO', -12.5, 'BRL', 'Groceries', 'DEBIT', 'POSTED', '{}', '2026-08-20T12:00:00.000Z'),
      ('tx-2', 'card', '2026-08-14T10:00:00.000Z', 'PADARIA INVENTADA', 30, 'BRL', 'Groceries', 'DEBIT', 'POSTED', '{}', '2026-08-20T12:00:00.000Z');
    INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES ('2026-08-20T11:59:00.000Z', '2026-08-20T12:00:00.000Z', 'completed', '["item"]');
  `);
  createCategory(db, "Groceries", "imported");
  const line = createPlanLine(db, "2026-08", { name: "Invented groceries", direction: "expense", amount: 300, matchRules: [{ category: "Groceries" }] }) as { id: string };
  const batch = createChangeBatch(db, { title: "Invented draft", source: "cli", changes: [{ transactionId: "tx-1", note: "Invented" }] }) as { id: string };
  db.close();
  assert.equal(fs.existsSync(`${file}-wal`), false, "the seeded ledger must be fully checkpointed");

  const sql = path.join(directory, "query.sql");
  fs.writeFileSync(sql, "SELECT COUNT(*) AS n FROM transactions");
  const manifest = path.join(directory, "manifest.json");
  fs.writeFileSync(manifest, JSON.stringify({ title: "Invented", changes: [{ transactionId: "tx-1", note: "Invented" }] }));
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Extrato Consolidado");
  sheet.getRow(9).values = ["Data da Transação", "Valor (R$)", "Descrição", "Banco", "Cartão", "Pago pela Magie?"];
  sheet.getRow(11).values = ["12/08/2026 10:00", "-12,50", "Mercado Ficticio", "Conta Inventada", "", "✓"];
  const xlsx = path.join(directory, "statement.xlsx");
  fs.writeFileSync(xlsx, Buffer.from(await book.xlsx.writeBuffer()));
  return { source: file, values: { tx: "tx-1", card: "card", line: line.id, batch: batch.id, sql, manifest, xlsx } };
}

/** The ledger's bytes and its WAL's. A read-only open of a WAL-mode file may
 * leave an empty `-wal`, which holds the same (no) bytes as a missing one. */
const fingerprint = (file: string) => ["", "-wal"].map((suffix) =>
  createHash("sha256").update(fs.existsSync(file + suffix) ? fs.readFileSync(file + suffix) : Buffer.alloc(0)).digest("hex")).join(" ");

function run(cli: string, args: string[], environment: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env: environment });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end();
  });
}

describe("read-only mode walks every command of every binary", { concurrency: true }, () => {
  let seeded: Seed;
  before(async () => { seeded = await seed(); });

  for (const [binary, { file: cli, program }] of Object.entries(BINARIES)) {
    // The full binary is switched on through the environment, the others by flag.
    const byEnvironment = binary === "full";
    it(`${binary}: ${byEnvironment ? "SALDO_READ_ONLY=1" : "--read-only"}`, async () => {
      const paths = leaves(program());
      assert.deepEqual(paths.filter((name) => !COMMANDS[name]), [], `every ${binary} command needs an entry in COMMANDS`);
      const directory = scratch();
      const file = path.join(directory, "finance.db");
      fs.copyFileSync(seeded.source, file);
      const environment = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: directory, SALDO_HOME: directory, TZ: "UTC",
        PLUGGY_CLIENT_ID: "invented-id", PLUGGY_CLIENT_SECRET: "invented-secret", ...(byEnvironment ? { SALDO_READ_ONLY: "1" } : {}) };
      const before = fingerprint(file);
      const outcomes: Record<Expect, string[]> = { read: [], refused: [] };
      let outputs = 0;
      for (const name of paths) {
        const values: Record<string, string> = { ...seeded.values, out: path.join(directory, `export-${outputs += 1}`) };
        const args = COMMANDS[name].args.map((arg) => arg.replace(/^\{(\w+)\}$/, (_match, key: string) => values[key] ?? arg));
        const result = await run(cli, ["--json", ...(byEnvironment ? [] : ["--read-only"]), "--database", file, ...name.split(" "), ...args], environment);
        let code: string | undefined;
        try { code = JSON.parse(result.stderr).error.code; } catch { /* reported below */ }
        if (result.status === 0 || (code && code === COMMANDS[name].readError)) outcomes.read.push(name);
        else {
          assert.equal(code, "READ_ONLY", `${binary} ${name} neither read nor was refused: exit ${result.status} ${result.stderr}`);
          assert.equal(result.status, 2, `${binary} ${name}`);
          assert.match(JSON.parse(result.stderr).error.message, new RegExp(`read-only mode \\(turned on by ${byEnvironment ? "SALDO_READ_ONLY" : "--read-only"}\\)`));
          outcomes.refused.push(name);
        }
        assert.equal(fingerprint(file), before, `${binary} ${name} changed the ledger`);
      }
      for (const expect of ["read", "refused"] as const) {
        assert.deepEqual(outcomes[expect], paths.filter((name) => COMMANDS[name].expect === expect), `${binary}: ${expect}`);
      }
      // Viewing a plan month for the first time materializes it, a write.
      if (binary !== "core") {
        const first = await run(cli, ["--json", ...(byEnvironment ? [] : ["--read-only"]), "--database", file, "plan", "show", "--month", "2026-12"], environment);
        assert.equal(JSON.parse(first.stderr).error.code, "READ_ONLY", first.stderr);
      }
      assert.equal(fingerprint(file), before);
    });
  }
});
