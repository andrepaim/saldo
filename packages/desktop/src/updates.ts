// Only the main process handles updates. GitHub CLI uses the user's own
// credential store. No repository token enters the app, renderer or backend.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const repository = "andrepaim/saldo";
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
type Asset = { name: string; size: number; digest: string; state: string };
type Release = { tag_name: string; draft: boolean; prerelease: boolean; assets: Asset[] };

export function newerRelease(current: string, release: Release) {
  if (!stable.test(current) || release.draft !== false || release.prerelease !== false || !release.tag_name?.startsWith("v")) return null;
  const version = release.tag_name.slice(1);
  if (!stable.test(version)) throw new Error("Invalid release version");
  const parts = current.split(".").map(BigInt);
  const difference = version.split(".").map((part, i) => BigInt(part) - parts[i]).find((value) => value !== 0n);
  if (!difference || difference < 0n) return null;
  const name = `Saldo-Setup-${version}-x64.exe`;
  const matches = release.assets.filter((item) => item.name === name);
  const asset = matches[0];
  if (matches.length !== 1 || asset.state !== "uploaded" || !Number.isSafeInteger(asset.size) || asset.size < 1 ||
    asset.size > 512 * 1024 * 1024 || !/^sha256:[0-9a-f]{64}$/.test(asset.digest)) throw new Error("Invalid release asset");
  return { version, name, size: asset.size, digest: asset.digest };
}

type Candidate = NonNullable<ReturnType<typeof newerRelease>>;

interface UpdateHost {
  latest(): Promise<Release>;
  download(candidate: Candidate, directory: string): Promise<void>;
  authenticate(file: string, version: string): Promise<void>;
  confirm(version: string): Promise<boolean>;
  launch(file: string): Promise<void>;
  canInstall(): boolean;
}

export function updateController(current: string, directory: string, host: UpdateHost) {
  let busy = false;
  return async () => {
    if (busy) return "busy";
    busy = true;
    let scratch: string | undefined;
    try {
      const candidate = newerRelease(current, await host.latest());
      if (!candidate) return "current";
      const { version, name, size, digest } = candidate;
      fs.mkdirSync(directory, { recursive: true });
      scratch = fs.mkdtempSync(path.join(directory, "download-"));
      await host.download(candidate, scratch);
      const file = path.join(scratch, name);
      async function verify() {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size !== size) throw new Error("Invalid download size");
        const hash = createHash("sha256");
        for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
        if (`sha256:${hash.digest("hex")}` !== digest) throw new Error("Update digest mismatch");
        await host.authenticate(file, version);
      }
      await verify();
      if (!host.canInstall()) return "busy";
      if (!await host.confirm(version)) return "later";
      // The confirmation dialog can stay open indefinitely.
      await verify();
      if (!host.canInstall()) return "busy";
      await host.launch(file);
      scratch = undefined; // The installer owns the file until the next startup.
      return "installing";
    } finally {
      busy = false;
      if (scratch) fs.rmSync(scratch, { force: true, recursive: true });
    }
  };
}

type WindowsOptions = Pick<UpdateHost, "confirm" | "canInstall"> & { current: string; assets: string; userData: string };

export function windowsUpdates(options: WindowsOptions) {
  try {
    return initializeUpdates(options);
  } catch {
    // An inaccessible cache or broken installation must never block the ledger.
    console.error("saldo: app updates unavailable, check the installation and update folder");
    return null;
  }
}

function initializeUpdates(options: WindowsOptions) {
  const pin = path.join(options.assets, "update-certificate.sha256");
  if (!fs.existsSync(pin) || !stable.test(options.current)) return null;
  const fingerprint = fs.readFileSync(pin, "utf8").trim();
  if (!/^[a-f0-9]{64}$/i.test(fingerprint)) return null;
  const gh = path.join(process.env.ProgramFiles ?? "C:\\Program Files", "GitHub CLI", "gh.exe");
  const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = fs.readFileSync(path.join(options.assets, "verify-signature.ps1"), "utf8");
  const directory = path.join(options.userData, "updates");
  if (fs.existsSync(directory)) {
    if (!fs.lstatSync(directory).isDirectory()) return null;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && /^download-[a-zA-Z0-9]{6}$/.test(entry.name)) {
        void fs.promises.rm(path.join(directory, entry.name), { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  const env = { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
  const run = (args: string[]) => execute(gh, args, { windowsHide: true, timeout: 180_000, env });
  return updateController(options.current, directory, {
    async latest() {
      const result = await run(["api", "--hostname", "github.com", `repos/${repository}/releases/latest`]);
      return JSON.parse(result.stdout);
    },
    async download({ version, name }, destination) {
      await run(["release", "download", "v" + version, "--repo", "github.com/" + repository, "--pattern", name, "--dir", destination]);
    },
    async authenticate(file, version) {
      await execute(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
        timeout: 45_000, windowsHide: true,
        env: { ...process.env, SALDO_SIGNING_CERT_SHA256: fingerprint, SALDO_VERIFY_FILE: file, SALDO_VERIFY_VERSION: version },
      });
    },
    confirm: options.confirm,
    canInstall: options.canInstall,
    launch(file) {
      return new Promise<void>((resolve, reject) => {
        const child = spawn(file, ["--updated"], { detached: true, stdio: "ignore", cwd: path.dirname(file) });
        child.once("error", reject);
        child.once("spawn", () => { child.unref(); resolve(); });
      });
    },
  });
}
