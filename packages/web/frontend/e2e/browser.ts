import { expect, test as base, type Request } from "@playwright/test";

export { expect };
export type { APIRequestContext, Page, Route } from "@playwright/test";

type AllowFailure = (endpoint: string, failure: number | string, count?: number) => void;

// Every browser test checks the whole visit, including background reads. Negative tests
// can allow one exact method, pathname and status (or Chromium network error) at a time.
// Do not include query strings, response bodies or request payloads in diagnostics.
export const test = base.extend<{ allowFailure: AllowFailure }>({
  allowFailure: [async ({ page, baseURL }, use) => {
    const origin = new URL(baseURL!).origin;
    const allowed = new Map<string, number>();
    const problems: string[] = [];
    const record = (request: Request, failure: number | string) => {
      const url = new URL(request.url());
      // The streaming chat fixture rewrites the request to its own ephemeral loopback origin.
      const target = url.origin === origin ? url.pathname : url.origin + url.pathname;
      const endpoint = `${request.method()} ${target}`;
      // Plain saldo serve deliberately has no desktop host. The client probes on boot.
      if (url.origin === origin && endpoint === "GET /api/host" && failure === 404) return;
      const key = `${endpoint} ${failure}`;
      const remaining = allowed.get(key) ?? 0;
      if (remaining > 0) allowed.set(key, remaining - 1);
      else problems.push(key);
    };

    const context = page.context();
    context.on("weberror", (event) => problems.push(event.error().stack ?? event.error().message));
    context.on("response", (response) => {
      if (response.status() >= 400) record(response.request(), response.status());
    });
    // Reloading a document can cancel its outstanding reads. Only excuse the old
    // document's aborted GETs, never failed writes or transport failures.
    let document = 0;
    const started = new WeakMap<Request, number>();
    page.on("request", (request) => {
      if (request.isNavigationRequest()) document++;
      started.set(request, document);
    });
    context.on("requestfailed", (request) => {
      const reason = request.failure()?.errorText ?? "unknown network failure";
      if (reason === "net::ERR_ABORTED" && request.method() === "GET" && (started.get(request) ?? document) < document) return;
      record(request, reason);
    });
    await use((endpoint, failure, count = 1) => {
      const key = `${endpoint} ${failure}`;
      allowed.set(key, (allowed.get(key) ?? 0) + count);
    });
    expect(problems, "Uncaught browser exceptions and unexpected request failures").toEqual([]);
  }, { auto: true }],
});
