import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The checkout this file lives in: the nearest ancestor with a .git entry or a workspace root manifest. */
export function repositoryRoot(from = path.dirname(fileURLToPath(import.meta.url))): string {
  let directory = from;
  for (;;) {
    const manifest = path.join(directory, "package.json");
    try {
      if (fs.existsSync(path.join(directory, ".git")) || (fs.existsSync(manifest) && Array.isArray(JSON.parse(fs.readFileSync(manifest, "utf8")).workspaces))) return directory;
    } catch { /* keep looking upward */ }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error("Cannot locate the repository root, so an output directory cannot be checked.");
    directory = parent;
  }
}

/** Resolve symlinks for the part of the path that exists, then append the rest. */
function realish(target: string): string {
  const missing: string[] = [];
  let current = path.resolve(target);
  while (!fs.existsSync(current)) {
    missing.unshift(path.basename(current));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...missing);
}

/** Refuse an output directory that is the repository or inside it. Returns the resolved path. */
export function assertOutsideRepository(output: string, root = repositoryRoot()): string {
  const resolved = realish(output), repository = realish(root);
  const relative = path.relative(repository, resolved);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("Output must be outside the repository: research artifacts can contain private data.");
  }
  return path.resolve(output);
}
