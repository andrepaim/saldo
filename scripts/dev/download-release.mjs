// Independent read-back for the Windows upgrade and post-publication jobs.
// Compare with a digest from outside the download, never just its checksum file.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, isPrerelease } from "./release.mjs";

export async function downloadRelease({ directory, repository, version, sha256, run = execFileSync }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !/^[a-f0-9]{64}$/.test(sha256 ?? "")) throw new Error("Invalid repository or SHA-256");
  isPrerelease(version); // Parse the complete version before constructing a path.
  const name = `Saldo-Setup-${version}-x64.exe`;
  fs.mkdirSync(directory, { recursive: true });
  if (fs.readdirSync(directory).length) throw new Error("Release download directory must be empty");
  run("gh", ["release", "download", "v" + version, "--repo", repository, "--dir", directory], { stdio: "inherit", timeout: 300_000 });
  const files = fs.readdirSync(directory, { withFileTypes: true });
  if (files.length !== 2 || files.some((entry) => !entry.isFile() || ![name, "SHA256SUMS.txt"].includes(entry.name))) {
    throw new Error("Unexpected published asset set");
  }
  const file = path.join(directory, name);
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== sha256 || fs.readFileSync(path.join(directory, "SHA256SUMS.txt"), "utf8") !== `${sha256}  ${name}\n`) {
    throw new Error("Published installer or checksum differs from the expected build");
  }
  return file;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, directory] = process.argv.slice(2);
  const current = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
  const previous = JSON.parse(fs.readFileSync(new URL("./upgrade-baseline.json", import.meta.url), "utf8"));
  if (!["previous", "published"].includes(mode) || !directory) throw new Error("Expected previous|published <empty-directory>");
  if (mode === "previous" && (isPrerelease(previous.version) || compareVersions(previous.version, current) >= 0)) throw new Error("Expected an earlier stable installer");
  const target = mode === "previous" ? previous : { version: current, sha256: process.env.EXPECTED_SHA256 };
  const file = await downloadRelease({ directory, repository: process.env.GITHUB_REPOSITORY, ...target });
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `installer=${file}\n`);
  console.log(`Verified ${path.basename(file)} against SHA-256 ${target.sha256}`);
}
