import { createCoreProgram, integer, moveCommand, type SaldoCli } from "@saldo/core/cli/program";
import { addEngineCommands } from "@saldo/engine/cli/program";
import { startServer } from "../app.js";

/** Add `serve` to an engine program. */
export function addWebCommands(cli: SaldoCli): SaldoCli {
  const { program } = cli;
  program.command("serve").description("start the local dashboard")
    .option("--host <host>").option("--port <number>", "port to bind", integer("--port", 1, 65535))
    .action(async (options) => {
      const app = await startServer({ ...options, database: program.opts().database });
      const close = async () => app.close();
      process.on("SIGINT", close); process.on("SIGTERM", close);
    });
  moveCommand(program, "serve", "query");
  return cli;
}

/** The full `saldo` command set: core, engine and web. */
export function createSaldoProgram(): SaldoCli {
  return addWebCommands(addEngineCommands(createCoreProgram()));
}
