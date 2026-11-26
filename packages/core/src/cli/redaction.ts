import type { Command } from "commander";
import { config } from "../config.js";
import type { SqliteDatabase } from "../database.js";
import { createOutputRedactor, mergeRedactionNames, readRedactionNamesAt, redactionFromEnvironment } from "../ledger-redaction.js";
import { setOutputRedaction } from "./output.js";

/** Wire the global `--redact` flag and `SALDO_REDACT` to the output boundary.
 * The hook runs before every command's action on every layer (core, engine,
 * web), so commands added later are covered without doing anything. */
export function installOutputRedaction(program: Command, openDatabase: () => SqliteDatabase | undefined) {
  program.hook("preAction", (_root, action) => {
    if (!action.optsWithGlobals().redact && !redactionFromEnvironment()) return;
    const databasePath = action.optsWithGlobals().database ?? config.databasePath;
    // Names from before the action (a command may delete an alias or an
    // enrichment) and after it (a command may add them).
    const before = readRedactionNamesAt(databasePath);
    setOutputRedaction(() => createOutputRedactor(mergeRedactionNames(before, readRedactionNamesAt(databasePath, openDatabase()))));
  });
}
