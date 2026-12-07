import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createToolBridge } from "@saldo/assistant/tools";
import { seedCategories } from "@saldo/core/categories";
import { connectDatabase, openLedgerForWriting } from "@saldo/core/database";
import { addLocalRule, deleteLocalRule, listLocalRules } from "@saldo/core/local-rules";
import { captureBalanceSnapshots } from "@saldo/core/sync";
import { engineMigrations, openEngineDatabase } from "@saldo/engine/database";
import { startServer } from "../../dist/src/app.js";
import { seed } from "./fixture.mjs";
import { CONTROL_PORT_OFFSET } from "./control.mjs";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-e2e-"));
const databasePath = path.join(dataDir, "finance.db");
const port = Number(process.env.SALDO_E2E_PORT ?? 4312);

// Seed through a throwaway connection, then derive categories and balance
// snapshots from the rows just inserted, exactly as a real sync does.
const db = openEngineDatabase(databasePath);
seed(db);
captureBalanceSnapshots(db);
seedCategories(db);
db.close();

const app = await startServer({ host: "127.0.0.1", port, database: databasePath });

// What the specs cannot do through the dashboard's API, on the loopback only: draft a proposal exactly as the chat's
// drafting tool does (the real tool, its schema and its checks), add or remove a transaction, as a later sync
// would, and add, delete or list rules, as the command line would. See control.mjs.
const control = http.createServer((request, response) => {
  let raw = "";
  request.on("data", (chunk) => { raw += chunk; });
  request.on("end", async () => {
    const reply = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    try {
      const body = raw ? JSON.parse(raw) : null;
      const route = `${request.method} ${new URL(request.url, "http://control").pathname}`;
      if (route === "POST /proposals") {
        const context = () => ({ databasePath, redact: false, readOnly: null, db: () => openLedgerForWriting(databasePath, { migrations: [engineMigrations] }) });
        const result = await createToolBridge([], context, { proposals: context }).run({ callId: "e2e", name: "propose_corrections", namespace: "saldo", arguments: JSON.stringify(body) });
        return reply(result.ok ? 200 : 400, { batchId: result.proposal ?? null, output: JSON.parse(result.output) });
      }
      if (route === "POST /transactions" || route === "DELETE /transactions") {
        const ledger = connectDatabase(databasePath);
        try {
          if (route === "DELETE /transactions") ledger.prepare("DELETE FROM transactions WHERE id = ?").run(body.id);
          else ledger.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, operation_type, status, raw_json, synced_at)
            VALUES (@id, @account, @date, @description, @amount, 'BRL', @category, @type, @rail, 'POSTED', '{}', @date)`).run(body);
        } finally { ledger.close(); }
        return reply(200, { ok: true });
      }
      // A rule added or deleted, as from the command line (`saldo rule add`, `saldo rule delete`), and the rules stored.
      if (route === "POST /rules" || route === "DELETE /rules" || route === "GET /rules") {
        const ledger = openLedgerForWriting(databasePath, { migrations: [engineMigrations] });
        try {
          return reply(200, route === "POST /rules" ? addLocalRule(ledger, body) : route === "DELETE /rules" ? deleteLocalRule(ledger, body.id) : listLocalRules(ledger));
        } finally { ledger.close(); }
      }
      return reply(404, { error: "Not found" });
    } catch (error) { return reply(500, { error: error instanceof Error ? error.message : String(error) }); }
  });
});
await new Promise((resolve) => control.listen(port + CONTROL_PORT_OFFSET, "127.0.0.1", resolve));

const close = async () => {
  control.close();
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", close);
process.on("SIGTERM", close);
