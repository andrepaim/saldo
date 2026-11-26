import { api } from "./api";

const DEFAULT_TIMEOUT_MS = 15_000;

/** Review requests have an independent UI deadline. Aborting fetch alone is not
 * enough: a browser extension, test double, or stalled response parser may ignore
 * the signal. This race always settles and never retries a possible write. */
export async function reviewRequest<T>(url: string, options: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  const caller = options.signal;
  if (caller?.aborted) throw caller.reason ?? new DOMException("The request was aborted.", "AbortError");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new Error("Review request deadline must be between 1 and 60000 milliseconds.");
  }
  const controller = new AbortController();
  const mutation = !["GET", "HEAD", "OPTIONS"].includes((options.method ?? "GET").toUpperCase());
  const timeoutError = () => new Error(mutation
    ? "This request timed out and may have been saved. Refresh to check before retrying the same action."
    : "Loading the review data timed out. Refresh to try again.");
  const interruptedError = () => new Error(mutation
    ? "The connection was interrupted and this action may have been saved. Refresh to check before retrying the same action."
    : "Could not load the review data. Refresh to try again.");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  let deadlineExpired = false;
  try {
    const boundary = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        deadlineExpired = true;
        const error = timeoutError();
        reject(error);
        controller.abort(error);
      }, timeoutMs);
      abortListener = () => {
        const error = mutation ? interruptedError() : caller?.reason ?? new DOMException("The request was aborted.", "AbortError");
        reject(error);
        controller.abort(error);
      };
      caller?.addEventListener("abort", abortListener, { once: true });
      // Recheck after registration so no caller cancellation can fall between
      // the initial check and installation of the composed signal listener.
      if (caller?.aborted) abortListener();
    });
    const request = Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
      return api<T>(url, { ...options, signal: controller.signal });
    }).catch((error: unknown) => {
      if (deadlineExpired) throw timeoutError();
      // Fetch rejects network failures as TypeError (or NetworkError in some
      // clients). api() reports HTTP rejections as ordinary Error objects; keep
      // those server messages intact instead of misreporting an accepted write.
      if (error instanceof TypeError || (error instanceof Error && error.name === "NetworkError")) throw interruptedError();
      throw error;
    });
    // Promise.race attaches rejection handlers to both branches. An underlying
    // request which settles after timeout cannot create an unhandled rejection.
    return await Promise.race([request, boundary]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abortListener) caller?.removeEventListener("abort", abortListener);
    // Also stop any response work still running after a server rejection.
    controller.abort();
  }
}
