import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { allowNavigation, allowRequest, attachToken, backendOrigin, externalUrl, headersToSend, isRetryRequest, onBackend, openOutside, pageToShow, TOKEN_HEADER } from "../src/guards.js";
import { loginArguments } from "../src/login-item.js";

const origin = backendOrigin(51234);
const errorPage = "file:///opt/saldo/resources/app/assets/error.html";

describe("token header rule", () => {
  it("attaches the token to every request on the backend's origin", () => {
    for (const url of [`${origin}/`, `${origin}/api/health`, `${origin}/api/assistant/turns?x=1`, `${origin}/assets/index.js`]) assert.equal(attachToken(url, origin), true, url);
  });

  it("never attaches it anywhere else", () => {
    for (const url of [
      "http://127.0.0.1:51235/api/health", "http://localhost:51234/api/health", "https://127.0.0.1:51234/api/health", "http://127.0.0.1/api/health",
      "http://127.0.0.1.example.com:51234/api", "http://user:pass@127.0.0.1:51234/api/health", "https://api.openai.com/v1/responses", errorPage, "not a url",
    ]) assert.equal(attachToken(url, origin), false, url);
  });

  it("attaches nothing while the backend has no origin", () => {
    assert.equal(attachToken(`${origin}/api/health`, null), false);
  });
});

describe("request filter", () => {
  const oldOrigin = backendOrigin(51200);

  it("lets the window reach the running backend's origin and the local error page", () => {
    for (const url of [`${origin}/`, `${origin}/api/settings/pluggy`, `${origin}/assets/index.js`, errorPage, `${errorPage}#restarting`, `${errorPage}?retry=1`]) {
      assert.equal(allowRequest(url, origin, errorPage), true, url);
    }
  });

  it("lets through what never leaves the renderer", () => {
    for (const url of ["data:image/svg+xml,<svg/>", `blob:${origin}/0c4e2d6a-8f1b-4c3a-9e57-2b6d1f0a7c9e`, "devtools://devtools/bundled/devtools_app.html"]) assert.equal(allowRequest(url, null, errorPage), true, url);
  });

  it("cancels a request to the origin of a backend that is gone, and everything while none runs", () => {
    assert.equal(allowRequest(`${oldOrigin}/api/settings/pluggy`, origin, errorPage), false);
    assert.equal(allowRequest(`${origin}/api/assistant/turns`, null, errorPage), false);
    assert.equal(allowRequest(`${origin}/`, null, errorPage), false);
  });

  it("cancels every other loopback port and host, and every external address", () => {
    for (const url of [
      "http://127.0.0.1:51235/api/health", "http://localhost:51234/api/health", "https://127.0.0.1:51234/", "http://[::1]:51234/", "ws://127.0.0.1:51234/",
      "http://user:pass@127.0.0.1:51234/api/health", "https://api.openai.com/v1/responses", "https://fonts.example.com/font.woff2", "file:///etc/passwd",
      "file:///opt/saldo/resources/app/assets/other.html", "javascript:alert(1)", "not a url",
    ]) assert.equal(allowRequest(url, origin, errorPage), false, url);
  });
});

describe("the last check before a request leaves", () => {
  const oldOrigin = backendOrigin(51200);
  const headers = { "Content-Type": "application/json", Accept: "*/*" };
  const urls = [
    `${origin}/`, `${origin}/api/settings/pluggy`, `${oldOrigin}/api/settings/pluggy`, errorPage, `${errorPage}#restarting`, "data:image/svg+xml,<svg/>",
    `blob:${origin}/0c4e2d6a-8f1b-4c3a-9e57-2b6d1f0a7c9e`, "devtools://devtools/bundled/devtools_app.html", "http://127.0.0.1:51235/api/health",
    "http://localhost:51234/api/health", "http://user:pass@127.0.0.1:51234/api/health", "https://api.openai.com/v1/responses", "file:///etc/passwd", "not a url",
  ];

  it("cancels a request that passed the first check while the backend ran, once it is gone or replaced", () => {
    for (const now of [null, backendOrigin(51300)]) {
      assert.deepEqual(headersToSend(`${origin}/api/settings/pluggy`, headers, now, "new-token", errorPage), { cancel: true }, String(now));
      assert.deepEqual(headersToSend(`${origin}/api/settings/pluggy`, headers, now, null, errorPage), { cancel: true }, String(now));
    }
  });

  it("adds the token on the live backend's origin only, and sends what else it allows unchanged", () => {
    assert.deepEqual(headersToSend(`${origin}/api/health`, headers, origin, "token-1", errorPage), { requestHeaders: { ...headers, [TOKEN_HEADER]: "token-1" } });
    assert.deepEqual(headersToSend(`${origin}/api/health`, headers, origin, null, errorPage), { requestHeaders: headers });
    for (const url of [errorPage, "data:image/svg+xml,<svg/>", "devtools://devtools/bundled/devtools_app.html"]) assert.deepEqual(headersToSend(url, headers, origin, "token-1", errorPage), { requestHeaders: headers }, url);
  });

  it("decides exactly as the first check does, for every address and every state of the backend", () => {
    for (const now of [origin, oldOrigin, null]) for (const token of ["token-1", null]) for (const url of urls) {
      const answer = headersToSend(url, headers, now, token, errorPage);
      assert.equal("cancel" in answer, !allowRequest(url, now, errorPage), `${url} with ${now}`);
      if ("requestHeaders" in answer) assert.equal(TOKEN_HEADER in answer.requestHeaders, !!token && attachToken(url, now), `${url} with ${now}`);
    }
  });
});

describe("what the window shows", () => {
  const oldOrigin = backendOrigin(51200);
  const restarting = `${errorPage}#restarting`;

  it("replaces a page of a lost backend with the restarting page at once, while the next one starts", () => {
    for (const loaded of [`${origin}/#plan`, `${oldOrigin}/#settings`, "chrome-error://chromewebdata/"]) assert.equal(pageToShow(loaded, { origin: null, stopped: false, errorPage }), restarting, loaded);
    for (const loaded of ["", errorPage, restarting]) assert.equal(pageToShow(loaded, { origin: null, stopped: false, errorPage }), null, loaded);
  });

  it("shows the error page once main gives up, and the dashboard of the running backend only", () => {
    for (const loaded of [`${origin}/#plan`, restarting, ""]) assert.equal(pageToShow(loaded, { origin: null, stopped: true, errorPage }), errorPage, loaded);
    assert.equal(pageToShow(errorPage, { origin: null, stopped: true, errorPage }), null);
    assert.equal(pageToShow(`${oldOrigin}/#plan`, { origin, stopped: false, errorPage }), `${origin}/`);
    assert.equal(pageToShow(restarting, { origin, stopped: false, errorPage }), `${origin}/`);
    assert.equal(pageToShow(`${origin}/#activity`, { origin, stopped: false, errorPage }), null);
  });
});

describe("navigation guard", () => {
  it("allows the backend's pages and the local error page", () => {
    assert.ok(allowNavigation(`${origin}/plan`, origin, errorPage));
    assert.ok(allowNavigation(errorPage, origin, errorPage));
    assert.ok(allowNavigation(`${errorPage}?retry=1`, null, errorPage));
  });

  it("blocks every other place", () => {
    for (const url of ["https://example.com/", "http://127.0.0.1:9999/", "file:///etc/passwd", "file:///opt/saldo/resources/app/assets/other.html", "javascript:alert(1)", "data:text/html,hi"]) {
      assert.equal(allowNavigation(url, origin, errorPage), false, url);
    }
    assert.equal(onBackend(`${origin}/`, null), false);
  });

  it("recognises the error page's Try again submission only", () => {
    assert.ok(isRetryRequest(`${errorPage}?retry=1`, errorPage));
    assert.equal(isRetryRequest(errorPage, errorPage), false);
    assert.equal(isRetryRequest(`${origin}/?retry=1`, errorPage), false);
  });
});

describe("external URLs", () => {
  it("hands only https URLs without credentials to the browser", () => {
    assert.equal(externalUrl("https://pluggy.ai/docs"), "https://pluggy.ai/docs");
    assert.equal(externalUrl("https://auth.openai.com/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fcallback"), "https://auth.openai.com/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fcallback");
    for (const url of ["http://example.com/", "file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "ms-settings:privacy", "https://user:secret@203.0.113.7/", "mailto:", "", "https://"]) {
      assert.equal(externalUrl(url), null, url);
    }
  });

  it("hands a chat source opened in a new window to the system browser, exactly as it is, and never opens a window", () => {
    const opened: string[] = [];
    const open = (url: string) => opened.push(url);
    assert.deepEqual(openOutside("https://pets.example/canario?a=1#part", open), { action: "deny" });
    for (const url of ["http://plain.example/", "javascript:alert(1)", `https://user:pass${"@"}creds.example/`, "file:///etc/passwd", "data:text/html,hi", "", "about:blank"]) {
      assert.deepEqual(openOutside(url, open), { action: "deny" }, url);
    }
    assert.deepEqual(opened, ["https://pets.example/canario?a=1#part"]);
  });
});

describe("login item", () => {
  it("starts a packaged app hidden, and an unpackaged one with its folder first", () => {
    assert.deepEqual(loginArguments(true, "C:\\Program Files\\Saldo\\resources\\app.asar"), ["--hidden"]);
    assert.deepEqual(loginArguments(false, "/work/packages/desktop"), ["/work/packages/desktop", "--hidden"]);
  });
});
