import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { jsonCountSql } from "../src/provider-json.js";

describe("an installment number or count read from a provider payload", () => {
  const read = (value: unknown) => {
    const db = new Database(":memory:");
    try {
      return (db.prepare(`SELECT ${jsonCountSql("@json", "$.count")} AS count`).get({ json: JSON.stringify({ count: value }) }) as { count: unknown }).count;
    } finally { db.close(); }
  };

  it("is a number whether it was sent as an integer, an integral real or digits", () => {
    assert.equal(read(1), 1);
    assert.equal(read("1"), 1);
    assert.equal(read(3), 3);
    assert.equal(read("3"), 3);
    assert.equal(read(4.0), 4);
    assert.equal(read("012"), 12);
  });

  it("is missing when it is anything else", () => {
    for (const value of ["abc", "1.5x", "", " 3", "-2", "1.5", 1.5, { value: 3 }, [3], true, null]) assert.equal(read(value), null, JSON.stringify(value));
    assert.equal(read(undefined), null);
  });
});
