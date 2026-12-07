// The e2e server's control port (server.mjs), next to the seeded server's own: it drafts a proposal through the chat's
// real drafting tool, adds or removes a transaction as a later sync would, and adds, deletes or lists rules as the
// command line would. Loopback only, and only in this suite.
export const CONTROL_PORT_OFFSET = 1;

/** The control URL for `path`, for the server Playwright started on SALDO_E2E_PORT (4312 by default). */
export const controlUrl = (path) => `http://127.0.0.1:${Number(process.env.SALDO_E2E_PORT ?? 4312) + CONTROL_PORT_OFFSET}${path}`;
