import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { seedCategories } from "@saldo/core/categories";
import { captureBalanceSnapshots } from "@saldo/core/sync";
import { openEngineDatabase } from "@saldo/engine/database";
import { startServer } from "../../dist/src/app.js";
import { seed } from "./fixture.mjs";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-e2e-"));
const databasePath = path.join(dataDir, "finance.db");

// Seed through a throwaway connection, then derive categories and balance
// snapshots from the rows just inserted, exactly as a real sync does.
const db = openEngineDatabase(databasePath);
seed(db);
captureBalanceSnapshots(db);
seedCategories(db);
db.close();

const app = await startServer({ host: "127.0.0.1", port: Number(process.env.SALDO_E2E_PORT ?? 4312), database: databasePath });
const close = async () => {
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", close);
process.on("SIGTERM", close);
