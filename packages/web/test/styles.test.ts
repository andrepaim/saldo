import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

const css = fs.readFileSync(new URL("../frontend/src/styles.css", import.meta.url), "utf8");
const KEYWORDS = new Set(["none", "linear", "ease", "ease-in", "ease-out", "ease-in-out", "step-start", "step-end", "infinite", "normal", "reverse",
  "alternate", "alternate-reverse", "forwards", "backwards", "both", "running", "paused", "initial", "inherit", "unset"]);

describe("dashboard styles", () => {
  it("defines every animation it uses, and one spinner animation", () => {
    const defined = new Set([...css.matchAll(/@keyframes\s+([\w-]+)/g)].map((match) => match[1]));
    const used = new Set([...css.matchAll(/animation(?:-name)?\s*:\s*([^;}]+)/g)]
      .flatMap((match) => match[1].split(",").flatMap((part) => part.trim().split(/\s+/)))
      .filter((token) => /^-?[a-z_][\w-]*$/i.test(token) && !KEYWORDS.has(token) && !/^(cubic-bezier|steps)\(/.test(token)));
    assert.ok(used.size > 0);
    assert.deepEqual([...used].filter((name) => !defined.has(name)), [], "animations without keyframes");
    assert.deepEqual([...defined].filter((name) => /spin/.test(name)), ["spin"]);
  });
});
