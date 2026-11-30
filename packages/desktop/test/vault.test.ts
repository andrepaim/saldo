import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { PublicError } from "../src/rpc.js";
import { createVault, type Encryption, PLAINTEXT_OVERRIDE, plaintextAllowed } from "../src/vault.js";

/** Stands in for safeStorage: a reversible transform, so a test can tell encrypted bytes from plain JSON. */
/** `failing` makes every decryption fail, as the system's can for a while; `broken` every encryption. */
function fakeEncryption(available = true): Encryption & { available: boolean; rotated: boolean; failing: boolean; broken: boolean } {
  return {
    available,
    rotated: false,
    failing: false,
    broken: false,
    async isAsyncEncryptionAvailable() { return this.available; },
    async encryptStringAsync(plain) {
      if (this.broken) throw new Error("Error while encrypting the text provided to safeStorage.encryptString.");
      return Buffer.from(`enc:${Buffer.from(plain).toString("base64")}`);
    },
    async decryptStringAsync(bytes) {
      const text = bytes.toString("utf8");
      if (this.failing || !text.startsWith("enc:")) throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptString.");
      return { result: Buffer.from(text.slice(4), "base64").toString("utf8"), shouldReEncrypt: this.rotated };
    },
  };
}

describe("vault", () => {
  let directory: string;
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-vault-")); });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("stores, reads back across instances and deletes values, with nothing readable on disk", async () => {
    const encryption = fakeEncryption();
    const vault = createVault({ directory, encryption });
    assert.equal(await vault.get("pluggy"), null);
    await vault.set("pluggy", '{"clientId":"client-1"}');
    await vault.set("chatgpt", "token-abc");
    const reopened = createVault({ directory, encryption });
    assert.equal(await reopened.get("pluggy"), '{"clientId":"client-1"}');
    assert.equal(await reopened.get("chatgpt"), "token-abc");
    const bytes = fs.readFileSync(path.join(directory, "secrets.bin"), "utf8");
    assert.doesNotMatch(bytes, /client-1|token-abc/);
    await reopened.delete("pluggy");
    await reopened.delete("never-stored");
    assert.equal(await createVault({ directory, encryption }).get("pluggy"), null);
    assert.equal(await createVault({ directory, encryption }).get("chatgpt"), "token-abc");
    assert.deepEqual(fs.readdirSync(directory).sort(), ["secrets.bin"], "no temporary file is left behind");
  });

  const unreadable = (error: unknown) => error instanceof PublicError && error.code === "VAULT_UNREADABLE" && /could not read the keys saved/.test(error.message);
  const file = () => path.join(directory, "secrets.bin");

  it("leaves a file it cannot decrypt for now as it is, and reads it once decryption works again", async () => {
    const encryption = fakeEncryption();
    await createVault({ directory, encryption }).set("pluggy", "secret");
    const stored = fs.readFileSync(file());
    encryption.failing = true;
    const warnings: string[] = [];
    const vault = createVault({ directory, encryption, warn: (message) => warnings.push(message) });
    for (const read of [() => vault.get("pluggy"), () => vault.get("chatgpt"), () => vault.delete("pluggy")]) await assert.rejects(read(), unreadable);
    assert.deepEqual(fs.readdirSync(directory), ["secrets.bin"], "nothing is moved, copied or added");
    assert.deepEqual(fs.readFileSync(file()), stored);
    assert.equal(warnings.length, 1, "one warning, not one per read");
    encryption.failing = false;
    assert.equal(await vault.get("pluggy"), "secret", "the same vault reads the file once decryption works");
    await vault.set("chatgpt", "token-abc");
    assert.equal(await createVault({ directory, encryption }).get("pluggy"), "secret", "a later change keeps what was stored");
  });

  it("replaces a file it can never read only when a key is saved, keeping the old file beside the new one", async () => {
    fs.writeFileSync(file(), "not encrypted by this user");
    const vault = createVault({ directory, encryption: fakeEncryption(), warn: () => {} });
    await assert.rejects(vault.get("pluggy"), unreadable);
    await assert.rejects(vault.get("pluggy"), unreadable, "and keeps saying so");
    await vault.set("pluggy", "new");
    const backups = fs.readdirSync(directory).filter((name) => name !== "secrets.bin");
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^secrets\.bin\.unreadable-\d+$/);
    assert.equal(fs.readFileSync(path.join(directory, backups[0]), "utf8"), "not encrypted by this user", "the backup is the old file, byte for byte");
    const reopened = createVault({ directory, encryption: fakeEncryption() });
    assert.equal(await reopened.get("pluggy"), "new");
    assert.equal(await reopened.get("chatgpt"), null);
  });

  it("treats a decrypted value that is not a map as unreadable, and leaves it", async () => {
    const encryption = fakeEncryption();
    fs.writeFileSync(file(), await encryption.encryptStringAsync("[1,2]"));
    await assert.rejects(createVault({ directory, encryption, warn: () => {} }).get("x"), unreadable);
    assert.deepEqual(fs.readdirSync(directory), ["secrets.bin"]);
  });

  it("removes nothing when the new vault or the copy of the old one cannot be written", async () => {
    const encryption = fakeEncryption();
    fs.writeFileSync(file(), "not encrypted by this user");
    encryption.broken = true;
    const vault = createVault({ directory, encryption, warn: () => {} });
    await assert.rejects(vault.set("pluggy", "new"), (error: unknown) => error instanceof PublicError && error.code === "VAULT_WRITE_FAILED");
    assert.deepEqual(fs.readdirSync(directory), ["secrets.bin"]);
    assert.equal(fs.readFileSync(file(), "utf8"), "not encrypted by this user");
    // A vault path that cannot be read as a file (here a folder) cannot be copied either, so it is not replaced.
    fs.rmSync(file());
    fs.mkdirSync(file());
    fs.writeFileSync(path.join(file(), "kept.txt"), "kept");
    encryption.broken = false;
    await assert.rejects(vault.get("pluggy"), unreadable);
    await assert.rejects(vault.set("pluggy", "new"), (error: unknown) => error instanceof PublicError && error.code === "VAULT_WRITE_FAILED");
    assert.equal(fs.readFileSync(path.join(file(), "kept.txt"), "utf8"), "kept");
    assert.deepEqual(fs.readdirSync(directory), ["secrets.bin"]);
  });

  it("refuses to store when the system cannot encrypt, with a message for people", async () => {
    const vault = createVault({ directory, encryption: fakeEncryption(false) });
    assert.equal(await vault.get("pluggy"), null, "reading with nothing stored is fine");
    await assert.rejects(vault.set("pluggy", "secret"), (error: unknown) => error instanceof PublicError && error.code === "VAULT_UNAVAILABLE" && /cannot keep your keys safe/.test(error.message));
    assert.deepEqual(fs.readdirSync(directory), [], "nothing is written");
  });

  it("refuses to read an encrypted file it can no longer decrypt, instead of discarding it", async () => {
    const encryption = fakeEncryption();
    await createVault({ directory, encryption }).set("pluggy", "secret");
    encryption.available = false;
    await assert.rejects(createVault({ directory, encryption }).get("pluggy"), (error: unknown) => error instanceof PublicError && error.code === "VAULT_UNAVAILABLE");
    assert.ok(fs.existsSync(path.join(directory, "secrets.bin")));
  });

  it("keeps every change when several are made at once", async () => {
    const vault = createVault({ directory, encryption: fakeEncryption() });
    await Promise.all(["a", "b", "c", "d"].map((name) => vault.set(name, `value-${name}`)));
    const reopened = createVault({ directory, encryption: fakeEncryption() });
    assert.deepEqual(await Promise.all(["a", "b", "c", "d"].map((name) => reopened.get(name))), ["value-a", "value-b", "value-c", "value-d"]);
  });

  it("writes the values again when the system rotated its key", async () => {
    const encryption = fakeEncryption();
    await createVault({ directory, encryption }).set("pluggy", "secret");
    const before = fs.statSync(path.join(directory, "secrets.bin")).mtimeMs;
    fs.utimesSync(path.join(directory, "secrets.bin"), new Date(0), new Date(0));
    encryption.rotated = true;
    assert.equal(await createVault({ directory, encryption }).get("pluggy"), "secret");
    assert.ok(fs.statSync(path.join(directory, "secrets.bin")).mtimeMs >= before);
  });

  it("treats obfuscation-only storage (Linux basic_text) as no encryption", async () => {
    const vault = createVault({ directory, encryption: fakeEncryption(true), weak: () => true });
    await assert.rejects(vault.set("pluggy", "secret"), (error: unknown) => error instanceof PublicError && error.code === "VAULT_UNAVAILABLE");
  });

  it("stores unencrypted under the development override, warning when it does, and only when encryption is missing", async () => {
    const warnings: string[] = [];
    const vault = createVault({ directory, encryption: fakeEncryption(false), allowPlaintext: true, warn: (message) => warnings.push(message) });
    await vault.set("pluggy", "secret");
    await vault.set("chatgpt", "other");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /UNENCRYPTED/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, "secrets.insecure-development.json"), "utf8")), { pluggy: "secret", chatgpt: "other" });
    assert.ok(!fs.existsSync(path.join(directory, "secrets.bin")));

    const encrypted = createVault({ directory, encryption: fakeEncryption(true), allowPlaintext: true, warn: (message) => warnings.push(message) });
    await encrypted.set("pluggy", "secure");
    assert.equal(warnings.length, 1, "with encryption available the override is ignored");
    assert.ok(fs.existsSync(path.join(directory, "secrets.bin")));
  });

  it("never writes values loaded from the encrypted file in plain text when encryption goes away", async () => {
    const encryption = fakeEncryption();
    await createVault({ directory, encryption }).set("pluggy", "secret");
    const vault = createVault({ directory, encryption, allowPlaintext: true, warn: () => {} });
    assert.equal(await vault.get("pluggy"), "secret");
    encryption.available = false;
    for (const change of [() => vault.set("chatgpt", "other"), () => vault.delete("pluggy")]) {
      await assert.rejects(change(), (error: unknown) => error instanceof PublicError && error.code === "VAULT_UNAVAILABLE" && /cannot keep your keys safe/.test(error.message));
    }
    assert.ok(!fs.existsSync(path.join(directory, "secrets.insecure-development.json")), "no plaintext file appears");
    assert.deepEqual(fs.readdirSync(directory), ["secrets.bin"]);
    encryption.available = true;
    await vault.set("chatgpt", "other");
    assert.equal(await createVault({ directory, encryption }).get("pluggy"), "secret", "once encryption is back, changes go to the encrypted file again");
  });

  it("starts encrypting once encryption appears, when nothing was stored while it was missing", async () => {
    const encryption = fakeEncryption(false);
    const vault = createVault({ directory, encryption });
    assert.equal(await vault.get("pluggy"), null);
    await assert.rejects(vault.set("pluggy", "secret"), (error: unknown) => error instanceof PublicError && error.code === "VAULT_UNAVAILABLE");
    encryption.available = true;
    await vault.set("pluggy", "secret");
    assert.equal(await vault.get("pluggy"), "secret");
    assert.deepEqual(fs.readdirSync(directory), ["secrets.bin"]);
    assert.doesNotMatch(fs.readFileSync(path.join(directory, "secrets.bin"), "utf8"), /secret"/);
    assert.equal(await createVault({ directory, encryption }).get("pluggy"), "secret");
  });

  it("reads an encrypted file it could not open while encryption was missing, once encryption is back", async () => {
    const encryption = fakeEncryption();
    await createVault({ directory, encryption }).set("pluggy", "secret");
    encryption.available = false;
    const vault = createVault({ directory, encryption });
    await assert.rejects(vault.get("pluggy"), (error: unknown) => error instanceof PublicError && error.code === "VAULT_UNAVAILABLE");
    encryption.available = true;
    await vault.set("chatgpt", "other");
    assert.equal(await vault.get("pluggy"), "secret", "the change kept what the file held");
  });

  it("does not move values loaded in plain text into the encrypted file when encryption appears", async () => {
    const encryption = fakeEncryption(false);
    const vault = createVault({ directory, encryption, allowPlaintext: true, warn: () => {} });
    await vault.set("pluggy", "secret");
    encryption.available = true;
    await assert.rejects(vault.set("chatgpt", "other"), (error: unknown) => error instanceof PublicError && error.code === "VAULT_UNAVAILABLE");
    assert.ok(!fs.existsSync(path.join(directory, "secrets.bin")));
  });

  it("honours the plaintext override only in an unpackaged app, and only for the exact value 1", () => {
    assert.equal(plaintextAllowed(false, { [PLAINTEXT_OVERRIDE]: "1" }), true);
    for (const [packaged, env] of [[true, { [PLAINTEXT_OVERRIDE]: "1" }], [false, {}], [false, { [PLAINTEXT_OVERRIDE]: "true" }], [true, {}]] as const) {
      assert.equal(plaintextAllowed(packaged, env), false, JSON.stringify({ packaged, env }));
    }
  });
});
