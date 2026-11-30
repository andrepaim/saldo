export type SaldoErrorCode =
  | "VALIDATION_ERROR"
  | "CONFIRMATION_REQUIRED"
  | "NOT_FOUND"
  | "CONFLICT"
  /** The run was stopped (Ctrl-C or SIGTERM) before anything was written. */
  | "INTERRUPTED"
  /** Read-only mode (`--read-only`, SALDO_READ_ONLY) refused a command that writes. */
  | "READ_ONLY"
  | "UNEXPECTED_ERROR";

export class SaldoError extends Error {
  /** A local file the error is about. Only the command line's own stderr shows it: the message never names a path,
   * because it also reaches tool callers (a model, an MCP client). */
  localPath?: string;
  constructor(
    public readonly code: SaldoErrorCode,
    message: string,
    public readonly exitCode = code === "NOT_FOUND" ? 3 : code === "CONFLICT" ? 4 : code === "VALIDATION_ERROR" || code === "CONFIRMATION_REQUIRED" || code === "READ_ONLY" ? 2 : code === "INTERRUPTED" ? 130 : 1,
    public readonly statusCode = code === "NOT_FOUND" ? 404 : code === "CONFLICT" ? 409 : code === "VALIDATION_ERROR" || code === "CONFIRMATION_REQUIRED" ? 400 : code === "READ_ONLY" ? 403 : 500,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "SaldoError";
  }
}

export const validationError = (message: string, details?: unknown) =>
  new SaldoError("VALIDATION_ERROR", message, 2, 400, details);
