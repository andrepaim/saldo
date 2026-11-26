import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The web package directory holds the dashboard under frontend/. Walk up from
// this module so it resolves the same from src/ (under tsx) and from dist/src/.
function findPackageDir() {
  let current = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (fs.existsSync(path.join(current, "frontend")) && fs.existsSync(path.join(current, "package.json"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    current = parent;
  }
}

export const webConfig = {
  frontendPath: path.join(findPackageDir(), "frontend", "dist"),
  host: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 4310),
};
