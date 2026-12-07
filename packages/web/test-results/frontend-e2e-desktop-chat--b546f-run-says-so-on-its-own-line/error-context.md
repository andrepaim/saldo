# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: frontend/e2e/desktop-chat.spec.ts >> desktop chat >> a web lookup that could not run says so on its own line
- Location: frontend/e2e/desktop-chat.spec.ts:318:3

# Error details

```
Error: page.goto: Protocol error (Page.navigate): Cannot navigate to invalid URL
Call log:
  - navigating to "/#chat", waiting until "load"

```

# Test source

```ts
  224 |     await page.getByRole("button", { name: "New chat", exact: true }).click();
  225 |     mock.on["POST /api/assistant/turns"] = () => ({ status: 400, json: { error: "This conversation is too long to continue. Start a new one.", code: "VALIDATION_ERROR" } });
  226 |     await ask(page, "Question refused");
  227 |     await expect(page.getByRole("article", { name: "Answer" }).getByRole("alert").locator("p")).toHaveText("This conversation is too long to continue. Start a new one.");
  228 |     await expect(page.getByRole("article", { name: "Answer" }).getByRole("alert").getByRole("button")).toHaveText(["Start a new chat"]);
  229 |   });
  230 | 
  231 |   test("shows markup in an answer as text and formats lists and tables", async ({ page }) => {
  232 |     await acceptNotice(page);
  233 |     const text = [
  234 |       "<img src=x onerror=\"window.injected=1\"><script>window.injected=2</script> <b>not bold</b> and **bold**",
  235 |       "",
  236 |       "- First item with `code`",
  237 |       "- Second item",
  238 |       "",
  239 |       "1. One",
  240 |       "2. Two",
  241 |       "",
  242 |       "| Month | Total |",
  243 |       "| --- | ---: |",
  244 |       "| Jan | R$ 10,00 |",
  245 |       "| Feb | R$ 20,00 |",
  246 |     ].join("\n");
  247 |     await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([{ type: "text", delta: text }, { type: "done" }]) }) } });
  248 |     await page.goto("/#chat");
  249 |     await page.getByRole("button", { name: "Where did most of my money go last month?" }).click();
  250 |     const answer = page.getByRole("article", { name: "Answer" });
  251 |     await expect(answer).toContainText("<b>not bold</b>");
  252 |     await expect(answer).toContainText("<img src=x onerror=\"window.injected=1\"><script>window.injected=2</script>");
  253 |     await expect(page.locator(".chat-log img, .chat-log script, .chat-log b")).toHaveCount(0);
  254 |     expect(await page.evaluate(() => (window as { injected?: number }).injected)).toBeUndefined();
  255 |     await expect(answer.locator("strong")).toHaveText("bold");
  256 |     await expect(answer.locator("ul > li")).toHaveText(["First item with code", "Second item"]);
  257 |     await expect(answer.locator("ul code")).toHaveText("code");
  258 |     await expect(answer.locator("ol > li")).toHaveText(["One", "Two"]);
  259 |     await expect(answer.getByRole("columnheader")).toHaveText(["Month", "Total"]);
  260 |     await expect(answer.getByRole("row")).toHaveCount(3);
  261 |     await expect(answer.getByRole("cell", { name: "R$ 20,00" })).toHaveClass("amount");
  262 |     await expect(page.locator(".chat-message.user")).toHaveText("You asked: Where did most of my money go last month?");
  263 | 
  264 |     await page.getByRole("button", { name: "New chat", exact: true }).click();
  265 |     await expect(page.locator(".chat-message")).toHaveCount(0);
  266 |     await expect(page.getByRole("button", { name: "Where did most of my money go last month?" })).toBeVisible();
  267 |   });
  268 | 
  269 |   test("a web lookup shows its own activity line and lists its sources, which open outside the app; model-written links stay text", async ({ page }) => {
  270 |     await acceptNotice(page);
  271 |     const text = "LOJA CANARIO looks like a pet shop, a guess from a web lookup. [Open this](https://evil.example/link) ![tracker](https://evil.example/pixel.png) <a href=\"https://evil.example/a\">a</a>";
  272 |     await mockDesktopHost(page, { account: connectedAccount() });
  273 |     const opened: string[] = [];
  274 |     // The external pages never load: the test only sees that one was asked for.
  275 |     await page.context().route(/^https:\/\/(pets|two|evil)\.example\//, (route) => { opened.push(route.request().url()); return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Outside</title>" }); });
  276 |     const stream = await streamingTurns(page);
  277 |     try {
  278 |       await page.goto("/#chat");
  279 |       await ask(page, "What is the LOJA CANARIO purchase?");
  280 |       await stream.opened();
  281 |       const answer = page.getByRole("article", { name: "Answer" });
  282 |       stream.send({ type: "tool", name: "saldo.company_lookup", status: "started" });
  283 |       await expect(answer.getByText("Looking at the public company registry…")).toBeVisible();
  284 |       stream.send({ type: "tool", name: "saldo.company_lookup", status: "done" });
  285 |       stream.send({ type: "tool", name: "saldo.company_web_lookup", status: "started" });
  286 |       await expect(answer.getByText("Looking on the web for what a company is…")).toBeVisible();
  287 |       stream.send({ type: "tool", name: "saldo.company_web_lookup", status: "done" });
  288 |       stream.send({ type: "sources", sources: [{ title: "Canario pets", url: "https://pets.example/canario" }, { title: "No title", url: "http://plain.example/" }, { title: "", url: "https://two.example/page" },
  289 |         { title: "Script", url: "javascript:alert(1)" }, { title: "Again", url: "https://pets.example/canario" }, "junk", { url: 42 }] });
  290 |       stream.send({ type: "text", delta: text });
  291 |       stream.send({ type: "done" });
  292 |       stream.end();
  293 |       await expect(answer).toHaveAttribute("aria-busy", "false");
  294 |       await expect(answer.locator(".chat-activity li")).toHaveText(["Looked at the public company registry", "Looked on the web for what a company is"]);
  295 |       const sources = answer.getByRole("region", { name: "Sources" });
  296 |       await expect(sources.getByRole("listitem")).toHaveText(["Canario pets pets.example", "two.example two.example"]);
  297 |       await expect(answer.locator(".chat-text")).toContainText("[Open this](https://evil.example/link) ![tracker](https://evil.example/pixel.png) <a href=\"https://evil.example/a\">a</a>");
  298 |       await expect(answer.locator(".chat-text a, .chat-text img, .chat-log img")).toHaveCount(0);
  299 |       await expect(answer.locator("a")).toHaveCount(2);
  300 |       const link = sources.getByRole("link", { name: "Canario pets" });
  301 |       await expect(link).toHaveAttribute("target", "_blank");
  302 |       await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  303 |       const before = page.url();
  304 |       // A noopener link opens a window of its own, not the page's popup.
  305 |       const opening = page.context().waitForEvent("page");
  306 |       await link.click();
  307 |       // In the desktop app a new window is what its window-open handler turns into shell.openExternal, and denies.
  308 |       const outside = await opening;
  309 |       await outside.waitForURL("https://pets.example/canario");
  310 |       expect(outside).not.toBe(page);
  311 |       expect(page.url()).toBe(before);
  312 |       await expect(page.getByLabel("Your question")).toBeVisible();
  313 |       // The one page asked for is the source the person clicked (a browser may also ask the site for its icon).
  314 |       expect(opened.filter((url) => !url.endsWith("/favicon.ico"))).toEqual(["https://pets.example/canario"]);
  315 |     } finally { await stream.close(); }
  316 |   });
  317 | 
  318 |   test("a web lookup that could not run says so on its own line", async ({ page }) => {
  319 |     await acceptNotice(page);
  320 |     await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([
  321 |       { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "failed" },
  322 |       { type: "text", delta: "I could not look that up." }, { type: "done" },
  323 |     ]) }) } });
> 324 |     await page.goto("/#chat");
      |                ^ Error: page.goto: Protocol error (Page.navigate): Cannot navigate to invalid URL
  325 |     await ask(page, "What is the LOJA CANARIO purchase?");
  326 |     const answer = page.getByRole("article", { name: "Answer" });
  327 |     await expect(answer.locator(".chat-activity li")).toHaveText(["Could not look on the web for what a company is"]);
  328 |     await expect(answer.getByRole("region", { name: "Sources" })).toHaveCount(0);
  329 |   });
  330 | 
  331 |   test("a web lookup Saldo declined says no search was made, apart from a search and a failure", async ({ page }) => {
  332 |     await acceptNotice(page);
  333 |     await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([
  334 |       { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "declined" },
  335 |       { type: "text", delta: "That one is a transfer, so I did not look it up." }, { type: "done" },
  336 |     ]) }) } });
  337 |     await page.goto("/#chat");
  338 |     await ask(page, "What is the PIX to Plimth?");
  339 |     const answer = page.getByRole("article", { name: "Answer" });
  340 |     await expect(answer.locator(".chat-activity li")).toHaveText(["Did not search the web: Saldo only searches a card purchase's merchant"]);
  341 |     await expect(answer.locator(".chat-activity li")).toHaveClass("declined");
  342 |     await expect(answer.getByRole("region", { name: "Sources" })).toHaveCount(0);
  343 |   });
  344 | 
  345 |   test("each web lookup keeps its own line: a later declined one never replaces an earlier search", async ({ page }) => {
  346 |     await acceptNotice(page);
  347 |     await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([
  348 |       { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "done" },
  349 |       { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "declined" },
  350 |       { type: "text", delta: "The first is a pet shop; the second is a transfer, so I did not look it up." }, { type: "done" },
  351 |     ]) }) } });
  352 |     await page.goto("/#chat");
  353 |     await ask(page, "What are these two?");
  354 |     const answer = page.getByRole("article", { name: "Answer" });
  355 |     await expect(answer.locator(".chat-activity li")).toHaveText(["Looked on the web for what a company is", "Did not search the web: Saldo only searches a card purchase's merchant"]);
  356 |   });
  357 | 
  358 |   test("keeps the conversation when the user visits another page and comes back", async ({ page }) => {
  359 |     await acceptNotice(page);
  360 |     await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([{ type: "text", delta: "Invented answer." }, { type: "done" }]) }) } });
  361 |     await page.goto("/#chat");
  362 |     await ask(page, "What did I spend this week?");
  363 |     await expect(page.getByRole("article", { name: "Answer" })).toHaveText("Invented answer.");
  364 |     await page.getByLabel("Your question").fill("A half-typed follow-up");
  365 |     await page.getByRole("button", { name: "Spending", exact: true }).click();
  366 |     await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
  367 |     await expect(page.getByLabel("Your question")).toBeHidden();
  368 |     await page.getByRole("button", { name: "Chat", exact: true }).click();
  369 |     await expect(page.locator(".chat-message.user")).toHaveText("You asked: What did I spend this week?");
  370 |     await expect(page.getByRole("article", { name: "Answer" })).toHaveText("Invented answer.");
  371 |     await expect(page.getByLabel("Your question")).toHaveValue("A half-typed follow-up");
  372 |     await page.getByRole("button", { name: "New chat", exact: true }).click();
  373 |     await expect(page.locator(".chat-message")).toHaveCount(0);
  374 |     await page.getByRole("button", { name: "Spending", exact: true }).click();
  375 |     await page.getByRole("button", { name: "Chat", exact: true }).click();
  376 |     await expect(page.locator(".chat-message")).toHaveCount(0);
  377 |   });
  378 | 
  379 |   test("a conversation belongs to the ChatGPT account it was had with: switching accounts in Settings clears it", async ({ page }) => {
  380 |     await acceptNotice(page);
  381 |     let polls = 0, next = connectedAccount();
  382 |     const mock = await mockDesktopHost(page, { account: connectedAccount(), on: {
  383 |       // The browser sign-in finishes on the second check after it starts, as whichever account `next` is.
  384 |       "GET /api/assistant": (_, host) => {
  385 |         if (host.account.busy && ++polls >= 2) host.account = next;
  386 |         return { json: host.account };
  387 |       },
  388 |     } });
  389 |     const switchTo = async (account: ReturnType<typeof connectedAccount>) => {
  390 |       next = account; polls = 0;
  391 |       await page.getByRole("button", { name: "Settings", exact: true }).click();
  392 |       await page.getByRole("button", { name: "Disconnect ChatGPT" }).click();
  393 |       await page.getByRole("button", { name: "Continue with ChatGPT" }).click();
  394 |       await expect(page.getByText(`Signed in as ${account.label}.`)).toBeVisible();
  395 |       await page.getByRole("button", { name: "Chat", exact: true }).click();
  396 |     };
  397 |     const answer = page.getByRole("article", { name: "Answer" });
  398 |     await page.goto("/#chat");
  399 |     await ask(page, "Question asked as the first account");
  400 |     await expect(answer).toHaveText("Invented answer.");
  401 |     await page.getByLabel("Your question").fill("Draft typed as the first account");
  402 | 
  403 |     // Another registration under the same e-mail, then a different e-mail.
  404 |     for (const account of [connectedAccount({ connectionId: "invented-connection-2" }), connectedAccount({ label: "user@example.com", connectionId: "invented-connection-3" })]) {
  405 |       await switchTo(account);
  406 |       await expect(page.locator(".chat-message")).toHaveCount(0);
  407 |       await expect(page.getByLabel("Your question")).toHaveValue("");
  408 |       await ask(page, `Question asked as ${account.label}`);
  409 |       await expect(answer).toHaveText("Invented answer.");
  410 |       expect(mock.sent("POST", "/api/assistant/turns").at(-1)?.body).toEqual({ history: [], question: `Question asked as ${account.label}`, connectionId: account.connectionId, turn: expect.any(Number), openProposals: [] });
  411 |       await page.getByLabel("Your question").fill(`Draft typed as ${account.label}`);
  412 |     }
  413 |   });
  414 | 
  415 |   test("tells accounts apart by the host's connection ID, not the label, even when the page never saw a disconnect", async ({ page }) => {
  416 |     await acceptNotice(page);
  417 |     const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([{ type: "text", delta: "Invented answer." }, { type: "done" }]) }) } });
  418 |     const away = async (account: ReturnType<typeof connectedAccount>) => {
  419 |       await page.getByRole("button", { name: "Spending", exact: true }).click();
  420 |       await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
  421 |       mock.account = account;
  422 |       await page.getByRole("button", { name: "Chat", exact: true }).click();
  423 |     };
  424 |     await page.goto("/#chat");
```