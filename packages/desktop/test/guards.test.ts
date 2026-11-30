import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { allowNavigation, attachToken, backendOrigin, externalUrl, isRetryRequest, onBackend } from "../src/guards.js";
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
});

describe("login item", () => {
  it("starts a packaged app hidden, and an unpackaged one with its folder first", () => {
    assert.deepEqual(loginArguments(true, "C:\\Program Files\\Saldo\\resources\\app.asar"), ["--hidden"]);
    assert.deepEqual(loginArguments(false, "/work/packages/desktop"), ["/work/packages/desktop", "--hidden"]);
  });
});
