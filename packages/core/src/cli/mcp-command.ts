import { config } from "../config.js";
import { validationError } from "../errors.js";
import { redactionFromEnvironment } from "../ledger-redaction.js";
import { runSaldoMcpServer } from "../mcp/server.js";
import { readOnlyMode } from "./open-mode.js";
import type { SaldoCli } from "./program.js";

/** `saldo mcp`. It serves `cli.mcpCapabilities` as they stand when the
 * command runs, so the engine's and web's additions are included; in
 * read-only mode only their read tools. */
export function registerMcpCommand(cli: SaldoCli) {
  cli.program.command("mcp").description("serve read tools and audited batch corrections to an MCP client over stdio (output redacted)")
    .option("--unredacted", "owner only: serve names and identifiers unmasked")
    .action(async (options, command) => {
      const globals = command.optsWithGlobals();
      if (options.unredacted && (globals.redact || redactionFromEnvironment())) throw validationError("--unredacted conflicts with --redact and SALDO_REDACT.");
      await runSaldoMcpServer({ databasePath: globals.database ?? config.databasePath, capabilities: cli.mcpCapabilities, migrations: cli.migrations,
        redact: !options.unredacted, readOnly: readOnlyMode(command), name: cli.program.name(), version: cli.program.version() });
    });
}
