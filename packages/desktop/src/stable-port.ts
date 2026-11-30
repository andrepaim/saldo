// The dashboard keeps its theme, its sidebar state and the acceptance of the chat notice in the browser storage of
// its origin, and the origin includes the backend's port. A port that changed on every launch would lose all of it,
// so the backend listens where it did last time whenever it can.

/** A port worth remembering: one a user process may listen on. */
export const rememberablePort = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 1024 && value <= 65_535 ? value : null;

/** Another process holds the port, or this one may not use it: a free port will do instead. */
const unavailable = (error: unknown) => ["EADDRINUSE", "EACCES", "EADDRNOTAVAIL"].includes((error as { code?: unknown })?.code as string);

/** Listens on the remembered port, or on any free one when there is none or it is unavailable. `listen` resolves with
 * the port it got; a failure that is not about the port is passed on. */
export async function listenOnRememberedPort(listen: (port: number) => Promise<number>, remembered: number | null): Promise<number> {
  const port = rememberablePort(remembered);
  if (port !== null) {
    try { return await listen(port); } catch (error) { if (!unavailable(error)) throw error; }
  }
  return listen(0);
}

/** The port to save after a start: the one in use when it is not the one saved already, else null. */
export const portToRemember = (remembered: number | null, used: number): number | null => {
  const port = rememberablePort(used);
  return port === null || port === remembered ? null : port;
};
