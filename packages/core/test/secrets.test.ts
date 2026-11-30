import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memorySecretStore } from "../src/secrets.js";

describe("in-memory secret store", () => {
  it("returns null for a name it does not hold, and the latest value for one it does", async () => {
    const store = memorySecretStore({ pluggy: '{"clientId":"client-one"}' });
    assert.equal(await store.get("chatgpt"), null);
    assert.equal(await store.get("pluggy"), '{"clientId":"client-one"}');
    await store.set("pluggy", '{"clientId":"client-two"}');
    assert.equal(await store.get("pluggy"), '{"clientId":"client-two"}');
  });

  it("deletes a value, and deleting a name it does not hold is not an error", async () => {
    const store = memorySecretStore();
    await store.set("chatgpt", "session");
    await store.delete("chatgpt");
    await store.delete("chatgpt");
    assert.equal(await store.get("chatgpt"), null);
  });

  it("keeps separate stores apart, even when built from the same initial values", async () => {
    const initial = { pluggy: "first" };
    const one = memorySecretStore(initial), two = memorySecretStore(initial);
    await one.set("pluggy", "changed");
    assert.equal(await two.get("pluggy"), "first");
    assert.deepEqual(initial, { pluggy: "first" });
  });
});
