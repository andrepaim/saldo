import fs from "node:fs/promises";
import path from "node:path";
import type { SecretStore } from "@saldo/core/secrets";
import { PublicError } from "./rpc.js";

/** The part of Electron's safeStorage the vault uses (DPAPI on Windows, the keyring on Linux). */
export interface Encryption {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plain: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

/** Development only: stores secrets unencrypted where the system offers no encryption (a Linux machine without a
 * keyring). Honoured only in an unpackaged app and only while encryption is unavailable. */
export const PLAINTEXT_OVERRIDE = "SALDO_DESKTOP_INSECURE_PLAINTEXT_SECRETS";

/** Whether the override applies: never in a packaged app, whatever its environment says. */
export const plaintextAllowed = (packaged: boolean, env: NodeJS.ProcessEnv) => !packaged && env[PLAINTEXT_OVERRIDE] === "1";

const UNAVAILABLE = "Saldo cannot keep your keys safe on this computer because the system's credential protection is not available.";
const UNREADABLE = "Saldo could not read the keys saved on this computer. Enter them again in Settings.";

export interface VaultOptions {
  /** The directory the vault file lives in (Electron's userData). */
  directory: string;
  encryption: Encryption;
  /** True when the system's encryption is only obfuscation (Linux's `basic_text` store, a fixed key): treated as none. */
  weak?: () => boolean;
  /** True only when the development override is set and the app is not packaged. */
  allowPlaintext?: boolean;
  warn?: (message: string) => void;
}

const exists = (file: string) => fs.access(file).then(() => true, () => false);

/** One JSON map of name to value, encrypted as a whole and replaced atomically on every change. */
export function createVault(options: VaultOptions): SecretStore {
  const encrypted = path.join(options.directory, "secrets.bin");
  const plaintext = path.join(options.directory, "secrets.insecure-development.json");
  const warn = options.warn ?? ((message: string) => console.warn(message));
  let warned = false;
  // The values are bound to the file they came from: a change of mode after loading (encryption lost or gained)
  // refuses to save rather than writing what was read from one file into the other.
  type Mode = "encrypted" | "plaintext" | "unavailable";
  let cache: { mode: Mode; values: Map<string, string> } | undefined;
  // Operations run one after another, so two changes made at once cannot overwrite each other.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  };

  // Encryption decides the file: an encrypted vault is never read or written in plain text, and the other way round.
  async function mode(): Promise<Mode> {
    if (await options.encryption.isAsyncEncryptionAvailable() && !options.weak?.()) return "encrypted";
    if (!options.allowPlaintext) return "unavailable";
    if (!warned) { warned = true; warn(`WARNING: ${PLAINTEXT_OVERRIDE} is set and this system cannot encrypt, so secrets are stored UNENCRYPTED in ${plaintext}. Use this only for development.`); }
    return "plaintext";
  }

  function parse(text: string): Map<string, string> {
    const value = JSON.parse(text) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not a map");
    return new Map(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  }

  async function load(): Promise<Map<string, string>> {
    if (cache) return cache.values;
    const current = await mode();
    const loaded = (values: Map<string, string>) => (cache = { mode: current, values }).values;
    if (current === "unavailable") {
      if (await exists(encrypted)) throw new PublicError(UNAVAILABLE, "VAULT_UNAVAILABLE");
      return loaded(new Map());
    }
    const file = current === "encrypted" ? encrypted : plaintext;
    let bytes: Buffer;
    try { bytes = await fs.readFile(file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return loaded(new Map());
      throw new PublicError(UNREADABLE, "VAULT_UNREADABLE");
    }
    let values: Map<string, string>;
    let reencrypt = false;
    try {
      if (current === "encrypted") {
        const decrypted = await options.encryption.decryptStringAsync(bytes);
        reencrypt = decrypted.shouldReEncrypt;
        values = parse(decrypted.result);
      } else values = parse(bytes.toString("utf8"));
    } catch {
      // A file this user cannot decrypt (copied from another account or machine, or damaged) is kept beside the new
      // one rather than deleted, and the vault starts empty so the keys can be entered again.
      const aside = `${file}.unreadable-${Date.now()}`;
      try { await fs.rename(file, aside); } catch { throw new PublicError(UNREADABLE, "VAULT_UNREADABLE"); }
      warn(`The secrets file could not be read; it was moved to ${aside} and Saldo starts with no saved keys.`);
      return loaded(new Map());
    }
    loaded(values);
    // The system rotated its key: write the same values again under the new one.
    if (reencrypt) await save(values).catch(() => {});
    return values;
  }

  async function save(values: Map<string, string>) {
    const current = await mode();
    if (current === "unavailable" || current !== cache?.mode) throw new PublicError(UNAVAILABLE, "VAULT_UNAVAILABLE");
    const text = JSON.stringify(Object.fromEntries(values));
    const file = current === "encrypted" ? encrypted : plaintext;
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      const bytes = current === "encrypted" ? await options.encryption.encryptStringAsync(text) : text;
      await fs.mkdir(options.directory, { recursive: true, mode: 0o700 });
      await fs.writeFile(temporary, bytes, { mode: 0o600 });
      await fs.rename(temporary, file);
    } catch {
      await fs.rm(temporary, { force: true });
      throw new PublicError("Saldo could not save your keys. Check that there is free disk space, then try again.", "VAULT_WRITE_FAILED");
    }
    cache = { mode: current, values };
  }

  return {
    get: (name) => serial(async () => (await load()).get(name) ?? null),
    set: (name, value) => serial(async () => { await save(new Map(await load()).set(name, value)); }),
    delete: (name) => serial(async () => {
      const values = await load();
      if (!values.has(name)) return;
      const next = new Map(values);
      next.delete(name);
      await save(next);
    }),
  };
}
