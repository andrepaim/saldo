import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
// @ts-expect-error plain ESM script, also run before npm ci
import { downloadRelease } from "../scripts/dev/download-release.mjs";

it("pins downloaded bytes independently of a release's own checksum", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-download-"));
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const name = "Saldo-Setup-0.1.0-x64.exe";
  try {
    for (const variant of ["valid", "replaced", "checksum", "extra"]) {
      const directory = path.join(parent, variant);
      const run = (executable: string, args: string[]) => {
        assert.equal(executable, "gh");
        assert.deepEqual(args, ["release", "download", "v0.1.0", "--repo", "test/saldo", "--dir", directory]);
        const bytes = variant === "replaced" ? "other" : "example";
        fs.writeFileSync(path.join(directory, name), bytes);
        fs.writeFileSync(path.join(directory, "SHA256SUMS.txt"), `${hash(variant === "checksum" ? "changed" : bytes)}  ${name}\n`);
        if (variant === "extra") fs.writeFileSync(path.join(directory, "other.exe"), bytes);
      };
      const result = downloadRelease({ directory, repository: "test/saldo", version: "0.1.0", sha256: hash("example"), run });
      if (variant === "valid") assert.equal(await result, path.join(directory, name));
      else await assert.rejects(result, /asset set|expected build/);
    }
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});
