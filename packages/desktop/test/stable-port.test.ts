import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listenOnRememberedPort, portToRemember, rememberablePort } from "../src/stable-port.js";

const taken = (code: string) => Object.assign(new Error(`listen ${code}`), { code });

/** A listener that refuses the ports in `refuse` with the given code and hands out 50123 for port 0. */
function listener(refuse: Record<number, string> = {}) {
  const tried: number[] = [];
  const listen = async (port: number) => {
    tried.push(port);
    if (refuse[port]) throw taken(refuse[port]);
    return port === 0 ? 50_123 : port;
  };
  return { tried, listen };
}

describe("stable port", () => {
  it("listens on the remembered port, and remembers nothing new", async () => {
    const { tried, listen } = listener();
    const used = await listenOnRememberedPort(listen, 41_000);
    assert.deepEqual([used, tried], [41_000, [41_000]]);
    assert.equal(portToRemember(41_000, used), null);
  });

  it("falls back to a free port when the remembered one is taken, and remembers the new one", async () => {
    for (const code of ["EADDRINUSE", "EACCES", "EADDRNOTAVAIL"]) {
      const { tried, listen } = listener({ 41_000: code });
      const used = await listenOnRememberedPort(listen, 41_000);
      assert.deepEqual([used, tried], [50_123, [41_000, 0]], code);
      assert.equal(portToRemember(41_000, used), 50_123);
    }
  });

  it("starts on a free port the first time, and remembers it", async () => {
    const { tried, listen } = listener();
    const used = await listenOnRememberedPort(listen, null);
    assert.deepEqual([used, tried], [50_123, [0]]);
    assert.equal(portToRemember(null, used), 50_123);
  });

  it("passes on a failure that is not about the port", async () => {
    const { tried, listen } = listener({ 41_000: "EMFILE" });
    await assert.rejects(listenOnRememberedPort(listen, 41_000), /EMFILE/);
    assert.deepEqual(tried, [41_000]);
  });

  it("ignores a saved value that is no usable port", async () => {
    for (const value of [0, 80, 1023, 65_536, 4.5, Number.NaN]) {
      const { tried, listen } = listener();
      await listenOnRememberedPort(listen, value);
      assert.deepEqual(tried, [0], String(value));
    }
    assert.deepEqual([rememberablePort("41000"), rememberablePort(41_000), portToRemember(null, 80)], [null, 41_000, null]);
  });
});
