import path from "node:path";

// The environment the e2e server starts with. It is built from scratch rather
// than copied from the caller, so a shell that sets SALDO_* variables (a Jev
// provider, a review workspace, a data directory) or has a real home directory
// cannot change what the tests exercise or touch the owner's ledger.
export function isolatedServerEnv(parent, scratchDir, port) {
  return {
    PATH: parent.PATH ?? "",
    HOME: scratchDir,
    // The seeded ledger and the browser must agree on the local day, including on CI.
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    SALDO_HOME: path.join(scratchDir, ".saldo"),
    TMPDIR: scratchDir,
    SALDO_E2E_PORT: String(port),
  };
}
