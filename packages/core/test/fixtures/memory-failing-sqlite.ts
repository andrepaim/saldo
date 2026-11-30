import Database from "better-sqlite3";

/** better-sqlite3 as the safe-query probe hands it to the query module when an
 * in-memory database must fail to open, as it would when memory runs out. */
const failing: typeof Database = new Proxy(Database, {
  construct(target, args: ConstructorParameters<typeof Database>, newTarget) {
    if (args[0] === ":memory:") throw Object.assign(new Error("out of memory"), { code: "SQLITE_NOMEM" });
    return Reflect.construct(target, args, newTarget);
  },
});
export default failing;
