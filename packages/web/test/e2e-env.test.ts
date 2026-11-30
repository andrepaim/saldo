import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
// @ts-expect-error plain ESM helper shared with the Playwright launcher
import { isolatedServerEnv } from "../frontend/e2e/isolated-env.mjs";

test("the e2e server environment ignores the developer's shell", () => {
  const shell = {
    PATH: "/usr/bin",
    HOME: "/home/someone",
    SALDO_HOME: "/home/someone/.saldo",
    SALDO_JEV_COMMAND: "jev",
    SALDO_REVIEW_WORKSPACE: "/somewhere",
    AWS_SECRET_ACCESS_KEY: "secret",
  };
  const env = isolatedServerEnv(shell, "/scratch", 4999) as Record<string, string>;
  assert.equal(env.HOME, "/scratch");
  assert.equal(env.SALDO_HOME, path.join("/scratch", ".saldo"));
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.SALDO_JEV_COMMAND, undefined);
  assert.equal(env.SALDO_REVIEW_WORKSPACE, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.deepEqual(Object.keys(env).filter((key) => key.startsWith("SALDO_")).sort(), ["SALDO_E2E_PORT", "SALDO_HOME"]);
});
