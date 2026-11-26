import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The core package directory holds migrations/ and scripts/. Walk up from this
// module so it resolves the same from src/ (under tsx) and from dist/src/.
function findPackageDir() {
  let current = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (fs.existsSync(path.join(current, "migrations")) && fs.existsSync(path.join(current, "package.json"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    current = parent;
  }
}

// The repository root is the npm workspace root that contains this package.
// Commands that must keep private output out of the repository compare
// against it, so it is never just this package's directory when a workspace
// root exists.
function findProjectRoot(packageDir: string) {
  if (process.env.FINANCE_APP_ROOT) return path.resolve(process.env.FINANCE_APP_ROOT);
  let current = path.dirname(packageDir);
  for (;;) {
    const manifest = path.join(current, "package.json");
    if (fs.existsSync(manifest)) {
      try {
        if ((JSON.parse(fs.readFileSync(manifest, "utf8")) as { workspaces?: unknown }).workspaces) return current;
      } catch { /* not a readable manifest; keep walking */ }
    }
    const parent = path.dirname(current);
    if (parent === current) return packageDir;
    current = parent;
  }
}

const packageDir = findPackageDir();
const rootDir = findProjectRoot(packageDir);

// Personal runtime data (the database) lives outside the repo, under ~/.saldo by
// default. The schema (migrations/) stays on the core package because it is application code.
const saldoHome = process.env.SALDO_HOME ?? path.join(os.homedir(), ".saldo");

export const config = {
  rootDir,
  packageDir,
  saldoHome,
  databasePath: process.env.FINANCE_DB_PATH ?? path.join(saldoHome, "finance.db"),
};
