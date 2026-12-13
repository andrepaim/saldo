import { expect, test, type APIRequestContext, type Page } from "./browser";
import { connectedAccount, type HostMock, MODELS, mockDesktopHost, signedOut, sse, streamingTurns, type Account } from "./desktop-host";
import { controlUrl } from "./control.mjs";
import { daysAgo, seeded } from "./fixture.mjs";

const acceptNotice = (page: Page) => page.addInitScript(() => localStorage.setItem("saldo-chat-notice", "11"));
const ask = async (page: Page, question: string) => {
  await page.getByLabel("Your question").fill(question);
  await page.getByLabel("Your question").press("Enter");
};

test.describe("desktop chat", () => {
  test("without a ChatGPT account it explains and links to Settings", async ({ page }) => {
    await mockDesktopHost(page, { account: signedOut() });
    await page.goto("/#chat");
    await expect(page.getByRole("heading", { name: "Connect ChatGPT to start chatting" })).toBeVisible();
    await expect(page.getByText("using your own ChatGPT Plus or Pro plan")).toBeVisible();
    await expect(page.getByLabel("Your question")).toHaveCount(0);
    await page.getByRole("button", { name: "Open Settings" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
    await expect(page.getByRole("button", { name: "Continue with ChatGPT" })).toBeVisible();
  });

  test("asks once for the privacy notice and remembers the answer", async ({ page }) => {
    await mockDesktopHost(page, { account: connectedAccount() });
    await page.goto("/#chat");
    await expect(page.getByRole("heading", { name: "Before your first question" })).toBeVisible();
    const notice = page.locator(".chat-notice");
    await expect(notice).toContainText("What you type is sent to OpenAI exactly as you type it, under your own ChatGPT account, with the recent messages of this chat. Nothing you type is masked.");
    await expect(notice).toContainText("To answer, Saldo sends the relevant transactions to ChatGPT as they are stored, including the names of people and companies, descriptions and amounts. Nothing is hidden or replaced: whatever your bank wrote in a description, such as a document number or a PIX key, is sent too.");
    await expect(notice).toContainText("The assistant chooses which of Saldo's read-only lookups to use, so it can read transactions you did not ask about, and the names of your accounts and categories.");
    await expect(notice).toContainText("Your Pluggy keys, your ChatGPT sign-in and the raw records from your bank are never given to the assistant.");
    await expect(notice).toContainText("To find out what a company is, Saldo may look up its CNPJ in a public company registry (Minha Receita, at minhareceita.org). Only the CNPJ is sent, never a person's CPF, a name or an amount.");
    await expect(notice).toContainText("To find out what a business is, Saldo may also ask ChatGPT to search the web for one name. For a credit card purchase, that is the merchant's name as your card statement writes it, without an instalment number. The card network or the merchant writes that name and Saldo does not check it, so it is sent as written, with anything they put in it, such as a number, a date or an amount. Saldo may also send the name of a person you paid by PIX or transfer, as your bank wrote it, to find out whether a business trades under that name: never their CPF, never a name with a digit in it, and never your own name, which Saldo tells by your CPF and by the names it knows as yours. Many people share a name, so that answer may be about someone else, and the assistant should ask you before categorizing on it. Money you received is never searched, and Saldo skips a payment it can tell is a transfer between your own accounts, a bill, a cash withdrawal, a fee or a refund. Apart from that one name, nothing is sent in the search: not the amount, date, account, category or description Saldo keeps for the payment, nor anything else from your ledger. Any number in the answer long enough to be a CPF is left out, and an answer or source that mentions the word CPF is not used, so no CPF comes back.");
    await expect(notice).not.toContainText("masked by an automatic filter");
    await expect(notice).not.toContainText("If you ask about a name");
    await expect(notice).not.toContainText("before anything leaves this computer");
    await expect(notice).toContainText("The assistant cannot change anything by itself. It can propose category corrections, which appear in the chat: nothing changes until you press Apply, and an applied proposal can be undone. Applying a proposal can also save a rule that categorizes matching transactions from then on, new ones included. Nothing at your bank ever changes.");
    await expect(notice).not.toContainText("can only read");
    await expect(page.getByLabel("Your question")).toHaveCount(0);
    await page.getByRole("button", { name: "I understand, start chatting" }).click();
    await expect(page.getByLabel("Your question")).toBeFocused();
    await page.reload();
    await expect(page.getByLabel("Your question")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Before your first question" })).toHaveCount(0);
  });

  test("shows the notice again to someone who accepted an earlier version of it", async ({ page }) => {
    await mockDesktopHost(page, { account: connectedAccount() });
    await page.goto("/#settings");
    // "accepted" is the first version; "2" the one that said only a name the user asked about is searched; "3" the one
    // that said the assistant can only read; "4" the one that said names were masked; "5" the one that did not mention
    // the company registry; "6" the one that did not mention the web lookup; "7" the one that did not mention rules; "8"
    // the one that said a company's name stored with its CNPJ could be searched; "9" the one that said no amount or date
    // was ever sent, though the card's own text can hold them; "10" the one that said a person was never searched.
    for (const version of ["accepted", "2", "3", "4", "5", "6", "7", "8", "9", "10"]) {
      await page.evaluate((value) => localStorage.setItem("saldo-chat-notice", value), version);
      await page.goto("/#chat"); await page.reload();
      await expect(page.getByRole("heading", { name: "Before your first question" })).toBeVisible();
    }
    await expect(page.getByRole("heading", { name: "Before your first question" })).toBeVisible();
    await expect(page.getByLabel("Your question")).toHaveCount(0);
    await page.getByRole("button", { name: "I understand, start chatting" }).click();
    await page.reload();
    await expect(page.getByLabel("Your question")).toBeVisible();
  });

  test("streams an answer with quiet tool activity, then sends it back as history", async ({ page }) => {
    await acceptNotice(page);
    await mockDesktopHost(page, { account: connectedAccount() });
    const stream = await streamingTurns(page);
    try {
      await page.goto("/#chat");
      await expect(page.getByText("Answering with Invented Model A on your ChatGPT plan.")).toBeVisible();
      await ask(page, "How much did I spend on groceries?");
      await stream.opened();
      expect(stream.state.bodies[0]).toEqual({ history: [], question: "How much did I spend on groceries?", connectionId: "invented-connection-1", turn: expect.any(Number), openProposals: [] });
      const answer = page.getByRole("article", { name: "Answer" });
      await expect(answer).toHaveAttribute("aria-busy", "true");
      await expect(page.getByRole("button", { name: "Stop the answer" })).toBeVisible();

      stream.send({ type: "tool", name: "saldo.transaction_search", status: "started" });
      await expect(answer.getByText("Looking at your transactions…")).toBeVisible();
      stream.send({ type: "tool", name: "saldo.transaction_search", status: "done" });
      stream.send({ type: "tool", name: "card_spending", status: "failed" });
      await expect(answer.getByText("Looked at your transactions")).toBeVisible();
      await expect(answer.getByText("Could not read your credit cards")).toBeVisible();
      stream.send({ type: "text", delta: "You spent " });
      await expect(answer).toContainText("You spent");
      stream.send({ type: "text", delta: "**R$ 1.234** on groceries." });
      stream.send({ type: "done" });
      stream.end();
      await expect(answer.locator("strong")).toHaveText("R$ 1.234");
      await expect(answer).toHaveAttribute("aria-busy", "false");
      await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
      await expect(page.getByText(/transaction_search|card_spending/)).toHaveCount(0);
      await expect(page.getByLabel("Your question")).toBeFocused();

      await ask(page, "And last month?");
      await stream.opened();
      expect(stream.state.bodies[1]).toEqual({ history: [
        { role: "user", text: "How much did I spend on groceries?" },
        { role: "assistant", text: "You spent **R$ 1.234** on groceries." },
      ], question: "And last month?", connectionId: "invented-connection-1", turn: expect.any(Number), openProposals: [] });
      stream.send({ type: "done" });
      stream.end();
    } finally { await stream.close(); }
  });

  test("Stop ends the request and keeps what was already written", async ({ page, allowFailure }) => {
    await acceptNotice(page);
    await mockDesktopHost(page, { account: connectedAccount() });
    const stream = await streamingTurns(page);
    allowFailure(`POST ${stream.url}`, "net::ERR_ABORTED");
    try {
      await page.goto("/#chat");
      await ask(page, "What did I spend this week?");
      await stream.opened();
      stream.send({ type: "text", delta: "So far this week you" });
      const answer = page.getByRole("article", { name: "Answer" });
      await expect(answer).toContainText("So far this week you");
      await page.getByRole("button", { name: "Stop the answer" }).click();
      await expect(answer.getByText("Stopped.")).toBeVisible();
      await expect(answer).toContainText("So far this week you");
      await expect(answer.getByRole("alert")).toHaveCount(0);
      await expect.poll(() => stream.state.closed).toBe(true);
      await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
    } finally { await stream.close(); }
  });

  test("an error without the server's words gets a plain sentence and the step that fits its kind", async ({ page, allowFailure }) => {
    await acceptNotice(page);
    let reply: unknown[] = [];
    const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse(reply) }) } });
    const cases: Array<{ code: string; text: string; action?: string }> = [
      { code: "quota", text: "Your ChatGPT plan cannot take more questions right now. Try again later, or check Usage in ChatGPT's settings." },
      { code: "not_connected", text: "Saldo is no longer signed in to ChatGPT. Sign in again in Settings.", action: "Open Settings" },
      { code: "entitlement", text: "Your ChatGPT plan does not include this. Chat needs a ChatGPT Plus or Pro plan.", action: "Open Settings" },
      { code: "unavailable", text: "ChatGPT could not answer just now. Try again.", action: "Try again" },
      { code: "rejected", text: "ChatGPT could not take this question. Rephrase it, or start a new chat and ask again.", action: "Start a new chat" },
      { code: "internal", text: "Something went wrong and the answer could not be finished. Try again.", action: "Try again" },
    ];
    await page.goto("/#chat");
    const answer = page.getByRole("article", { name: "Answer" });
    for (const item of cases) {
      reply = [{ type: "text", delta: "Partial " }, { type: "error", code: item.code, message: "" }];
      await ask(page, `Question for ${item.code}`);
      await expect(answer.getByRole("alert").locator("p")).toHaveText(item.text);
      if (item.action) await expect(answer.getByRole("alert").getByRole("button")).toHaveText([item.action]);
      else await expect(answer.getByRole("alert").getByRole("button")).toHaveCount(0);
      await page.getByRole("button", { name: "New chat", exact: true }).click();
      await expect(answer).toHaveCount(0);
    }

    // Cancelled is not an error to the user.
    reply = [{ type: "error", code: "cancelled", message: "Stopped." }];
    await ask(page, "Question that is cancelled");
    await expect(answer.getByText("Stopped.")).toBeVisible();
    await expect(answer.getByRole("alert")).toHaveCount(0);

    // Try again asks the same question once more, in place of the failed answer.
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    reply = [{ type: "error", code: "unavailable", message: "ChatGPT is not reachable right now. Try again in a few minutes." }];
    await ask(page, "Question asked twice");
    await expect(answer.getByRole("alert")).toContainText("ChatGPT is not reachable right now. Try again in a few minutes.");
    reply = [{ type: "text", delta: "Second time lucky." }, { type: "done" }];
    await answer.getByRole("button", { name: "Try again" }).click();
    await expect(answer).toHaveText("Second time lucky.");
    await expect(page.locator(".chat-message.user")).toHaveCount(1);
    const turns = mock.sent("POST", "/api/assistant/turns");
    expect(turns.at(-1)?.body).toEqual({ history: [], question: "Question asked twice", connectionId: "invented-connection-1", turn: expect.any(Number), openProposals: [] });

    // A turn the server refuses before streaming for something other than the question is a plain failure to answer.
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    allowFailure("POST /api/assistant/turns", 404);
    mock.on["POST /api/assistant/turns"] = () => ({ status: 404, json: { error: "Not found" } });
    await ask(page, "Question with no assistant");
    await expect(answer.getByRole("alert")).toContainText("ChatGPT could not answer just now. Try again.");
    await expect(page.getByLabel("Your question")).toHaveAttribute("maxlength", "4000");
  });

  test("a usage check that failed is not a plan out of questions: each says so in the server's words, and neither retries at once", async ({ page }) => {
    await acceptNotice(page);
    let reply: unknown[] = [];
    await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse(reply) }) } });
    await page.goto("/#chat");
    const alert = page.getByRole("article", { name: "Answer" }).getByRole("alert");
    const unavailable = "ChatGPT could not check your plan's usage right now. Try again in a few minutes.";
    const limit = "Your ChatGPT plan's usage limit for apps has been reached. You can check it in ChatGPT settings under Usage.";
    reply = [{ type: "error", code: "quota", message: unavailable }];
    await ask(page, "Question while usage cannot be checked");
    await expect(alert.locator("p")).toHaveText(unavailable);
    await expect(alert.getByRole("button")).toHaveCount(0);
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    reply = [{ type: "error", code: "quota", message: limit }];
    await ask(page, "Question over the limit");
    await expect(alert.locator("p")).toHaveText(limit);
    await expect(alert.getByRole("button")).toHaveCount(0);
    await expect(page.getByText("usage limit for now")).toHaveCount(0);
  });

  test("a conversation too long to continue offers a new chat, which asks again without the old messages", async ({ page, allowFailure }) => {
    await acceptNotice(page);
    let reply: unknown[] = [{ type: "text", delta: "Invented answer." }, { type: "done" }];
    const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse(reply) }) } });
    await page.goto("/#chat");
    await ask(page, "First question");
    await expect(page.getByRole("article", { name: "Answer" })).toHaveText("Invented answer.");
    const tooLong = "This conversation is too long for one answer. Start a new chat and ask again.";
    reply = [{ type: "error", code: "rejected", message: tooLong }];
    await ask(page, "Follow-up that does not fit");
    const alert = page.getByRole("article", { name: "Answer" }).nth(1).getByRole("alert");
    await expect(alert.locator("p")).toHaveText(tooLong);
    // Resending the same conversation cannot help.
    await expect(alert.getByRole("button")).toHaveText(["Start a new chat"]);
    await alert.getByRole("button", { name: "Start a new chat" }).click();
    await expect(page.locator(".chat-message")).toHaveCount(0);
    await expect(page.getByLabel("Your question")).toHaveValue("Follow-up that does not fit");
    await expect(page.getByLabel("Your question")).toBeFocused();
    reply = [{ type: "text", delta: "Invented answer." }, { type: "done" }];
    await page.getByLabel("Your question").press("Enter");
    await expect(page.getByRole("article", { name: "Answer" })).toHaveText("Invented answer.");
    expect(mock.sent("POST", "/api/assistant/turns").at(-1)?.body).toEqual({ history: [], question: "Follow-up that does not fit", connectionId: "invented-connection-1", turn: expect.any(Number), openProposals: [] });

    // The server's own refusal of an overlong conversation, before the stream opens, offers the same.
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    allowFailure("POST /api/assistant/turns", 400);
    mock.on["POST /api/assistant/turns"] = () => ({ status: 400, json: { error: "This conversation is too long to continue. Start a new one.", code: "VALIDATION_ERROR" } });
    await ask(page, "Question refused");
    await expect(page.getByRole("article", { name: "Answer" }).getByRole("alert").locator("p")).toHaveText("This conversation is too long to continue. Start a new one.");
    await expect(page.getByRole("article", { name: "Answer" }).getByRole("alert").getByRole("button")).toHaveText(["Start a new chat"]);
  });

  test("shows markup in an answer as text and formats lists and tables", async ({ page }) => {
    await acceptNotice(page);
    const text = [
      "<img src=x onerror=\"window.injected=1\"><script>window.injected=2</script> <b>not bold</b> and **bold**",
      "",
      "- First item with `code`",
      "- Second item",
      "",
      "1. One",
      "2. Two",
      "",
      "| Month | Total |",
      "| --- | ---: |",
      "| Jan | R$ 10,00 |",
      "| Feb | R$ 20,00 |",
    ].join("\n");
    await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([{ type: "text", delta: text }, { type: "done" }]) }) } });
    await page.goto("/#chat");
    await page.getByRole("button", { name: "Where did most of my money go last month?" }).click();
    const answer = page.getByRole("article", { name: "Answer" });
    await expect(answer).toContainText("<b>not bold</b>");
    await expect(answer).toContainText("<img src=x onerror=\"window.injected=1\"><script>window.injected=2</script>");
    await expect(page.locator(".chat-log img, .chat-log script, .chat-log b")).toHaveCount(0);
    expect(await page.evaluate(() => (window as { injected?: number }).injected)).toBeUndefined();
    await expect(answer.locator("strong")).toHaveText("bold");
    await expect(answer.locator("ul > li")).toHaveText(["First item with code", "Second item"]);
    await expect(answer.locator("ul code")).toHaveText("code");
    await expect(answer.locator("ol > li")).toHaveText(["One", "Two"]);
    await expect(answer.getByRole("columnheader")).toHaveText(["Month", "Total"]);
    await expect(answer.getByRole("row")).toHaveCount(3);
    await expect(answer.getByRole("cell", { name: "R$ 20,00" })).toHaveClass("amount");
    await expect(page.locator(".chat-message.user")).toHaveText("You asked: Where did most of my money go last month?");

    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(page.locator(".chat-message")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Where did most of my money go last month?" })).toBeVisible();
  });

  test("a web lookup shows its own activity line and lists its sources, which open outside the app; model-written links stay text", async ({ page }) => {
    await acceptNotice(page);
    const text = "LOJA CANARIO looks like a pet shop, a guess from a web lookup. [Open this](https://evil.example/link) ![tracker](https://evil.example/pixel.png) <a href=\"https://evil.example/a\">a</a>";
    await mockDesktopHost(page, { account: connectedAccount() });
    const opened: string[] = [];
    // The external pages never load: the test only sees that one was asked for.
    await page.context().route(/^https:\/\/(pets|two|evil)\.example\//, (route) => { opened.push(route.request().url()); return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Outside</title>" }); });
    const stream = await streamingTurns(page);
    try {
      await page.goto("/#chat");
      await ask(page, "What is the LOJA CANARIO purchase?");
      await stream.opened();
      const answer = page.getByRole("article", { name: "Answer" });
      stream.send({ type: "tool", name: "saldo.company_lookup", status: "started" });
      await expect(answer.getByText("Looking at the public company registry…")).toBeVisible();
      stream.send({ type: "tool", name: "saldo.company_lookup", status: "done" });
      stream.send({ type: "tool", name: "saldo.company_web_lookup", status: "started" });
      await expect(answer.getByText("Looking on the web for what a company is…")).toBeVisible();
      stream.send({ type: "tool", name: "saldo.company_web_lookup", status: "done" });
      stream.send({ type: "sources", sources: [{ title: "Canario pets", url: "https://pets.example/canario" }, { title: "No title", url: "http://plain.example/" }, { title: "", url: "https://two.example/page" },
        { title: "Script", url: "javascript:alert(1)" }, { title: "Again", url: "https://pets.example/canario" }, "junk", { url: 42 }] });
      stream.send({ type: "text", delta: text });
      stream.send({ type: "done" });
      stream.end();
      await expect(answer).toHaveAttribute("aria-busy", "false");
      await expect(answer.locator(".chat-activity li")).toHaveText(["Looked at the public company registry", "Looked on the web for what a company is"]);
      const sources = answer.getByRole("region", { name: "Sources" });
      await expect(sources.getByRole("listitem")).toHaveText(["Canario pets pets.example", "two.example two.example"]);
      await expect(answer.locator(".chat-text")).toContainText("[Open this](https://evil.example/link) ![tracker](https://evil.example/pixel.png) <a href=\"https://evil.example/a\">a</a>");
      await expect(answer.locator(".chat-text a, .chat-text img, .chat-log img")).toHaveCount(0);
      await expect(answer.locator("a")).toHaveCount(2);
      const link = sources.getByRole("link", { name: "Canario pets" });
      await expect(link).toHaveAttribute("target", "_blank");
      await expect(link).toHaveAttribute("rel", "noopener noreferrer");
      const before = page.url();
      // A noopener link opens a window of its own, not the page's popup.
      const opening = page.context().waitForEvent("page");
      await link.click();
      // In the desktop app a new window is what its window-open handler turns into shell.openExternal, and denies.
      const outside = await opening;
      await outside.waitForURL("https://pets.example/canario");
      expect(outside).not.toBe(page);
      expect(page.url()).toBe(before);
      await expect(page.getByLabel("Your question")).toBeVisible();
      // The one page asked for is the source the person clicked (a browser may also ask the site for its icon).
      expect(opened.filter((url) => !url.endsWith("/favicon.ico"))).toEqual(["https://pets.example/canario"]);
    } finally { await stream.close(); }
  });

  test("a web lookup that could not run says so on its own line", async ({ page }) => {
    await acceptNotice(page);
    await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([
      { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "failed" },
      { type: "text", delta: "I could not look that up." }, { type: "done" },
    ]) }) } });
    await page.goto("/#chat");
    await ask(page, "What is the LOJA CANARIO purchase?");
    const answer = page.getByRole("article", { name: "Answer" });
    await expect(answer.locator(".chat-activity li")).toHaveText(["Could not look on the web for what a company is"]);
    await expect(answer.getByRole("region", { name: "Sources" })).toHaveCount(0);
  });

  test("a web lookup Saldo declined says no search was made, apart from a search and a failure", async ({ page }) => {
    await acceptNotice(page);
    await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([
      { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "declined" },
      { type: "text", delta: "That one is a transfer, so I did not look it up." }, { type: "done" },
    ]) }) } });
    await page.goto("/#chat");
    await ask(page, "What is the PIX to Plimth?");
    const answer = page.getByRole("article", { name: "Answer" });
    await expect(answer.locator(".chat-activity li")).toHaveText(["Did not search the web: Saldo does not search this transaction"]);
    await expect(answer.locator(".chat-activity li")).toHaveClass("declined");
    await expect(answer.getByRole("region", { name: "Sources" })).toHaveCount(0);
  });

  test("each web lookup keeps its own line: a later declined one never replaces an earlier search", async ({ page }) => {
    await acceptNotice(page);
    await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([
      { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "done" },
      { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "declined" },
      { type: "text", delta: "The first is a pet shop; the second is a transfer, so I did not look it up." }, { type: "done" },
    ]) }) } });
    await page.goto("/#chat");
    await ask(page, "What are these two?");
    const answer = page.getByRole("article", { name: "Answer" });
    await expect(answer.locator(".chat-activity li")).toHaveText(["Looked on the web for what a company is", "Did not search the web: Saldo does not search this transaction"]);
  });

  test("a web lookup of a person's name says so, apart from a merchant's, and a failed one too", async ({ page }) => {
    await acceptNotice(page);
    await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([
      { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "done", about: "person" },
      { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "done" },
      { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "failed", about: "person" },
      { type: "tool", name: "saldo.company_web_lookup", status: "started" }, { type: "tool", name: "saldo.company_web_lookup", status: "declined", about: "person" },
      // Only a web lookup's result can say it searched a person.
      { type: "tool", name: "saldo.transaction_search", status: "started" }, { type: "tool", name: "saldo.transaction_search", status: "done", about: "person" },
      { type: "text", delta: "Thessaly Brumwick may repair bicycles, a guess from a web lookup. Is that who you paid?" }, { type: "done" },
    ]) }) } });
    await page.goto("/#chat");
    await ask(page, "What was the PIX to Thessaly?");
    const answer = page.getByRole("article", { name: "Answer" });
    await expect(answer.locator(".chat-activity li")).toHaveText([
      "Searched the web for the name of the person you paid", "Looked on the web for what a company is", "Could not search the web for the name of the person you paid",
      "Did not search the web: Saldo does not search this transaction", "Looked at your transactions",
    ]);
  });

  test("keeps the conversation when the user visits another page and comes back", async ({ page }) => {
    await acceptNotice(page);
    await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([{ type: "text", delta: "Invented answer." }, { type: "done" }]) }) } });
    await page.goto("/#chat");
    await ask(page, "What did I spend this week?");
    await expect(page.getByRole("article", { name: "Answer" })).toHaveText("Invented answer.");
    await page.getByLabel("Your question").fill("A half-typed follow-up");
    await page.getByRole("button", { name: "Spending", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
    await expect(page.getByLabel("Your question")).toBeHidden();
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(page.locator(".chat-message.user")).toHaveText("You asked: What did I spend this week?");
    await expect(page.getByRole("article", { name: "Answer" })).toHaveText("Invented answer.");
    await expect(page.getByLabel("Your question")).toHaveValue("A half-typed follow-up");
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(page.locator(".chat-message")).toHaveCount(0);
    await page.getByRole("button", { name: "Spending", exact: true }).click();
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(page.locator(".chat-message")).toHaveCount(0);
  });

  test("a conversation belongs to the ChatGPT account it was had with: switching accounts in Settings clears it", async ({ page }) => {
    await acceptNotice(page);
    let polls = 0, next = connectedAccount();
    const mock = await mockDesktopHost(page, { account: connectedAccount(), on: {
      // The browser sign-in finishes on the second check after it starts, as whichever account `next` is.
      "GET /api/assistant": (_, host) => {
        if (host.account.busy && ++polls >= 2) host.account = next;
        return { json: host.account };
      },
    } });
    const switchTo = async (account: ReturnType<typeof connectedAccount>) => {
      next = account; polls = 0;
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("button", { name: "Disconnect ChatGPT" }).click();
      await page.getByRole("button", { name: "Continue with ChatGPT" }).click();
      await expect(page.getByText(`Signed in as ${account.label}.`)).toBeVisible();
      await page.getByRole("button", { name: "Chat", exact: true }).click();
    };
    const answer = page.getByRole("article", { name: "Answer" });
    await page.goto("/#chat");
    await ask(page, "Question asked as the first account");
    await expect(answer).toHaveText("Invented answer.");
    await page.getByLabel("Your question").fill("Draft typed as the first account");

    // Another registration under the same e-mail, then a different e-mail.
    for (const account of [connectedAccount({ connectionId: "invented-connection-2" }), connectedAccount({ label: "user@example.com", connectionId: "invented-connection-3" })]) {
      await switchTo(account);
      await expect(page.locator(".chat-message")).toHaveCount(0);
      await expect(page.getByLabel("Your question")).toHaveValue("");
      await ask(page, `Question asked as ${account.label}`);
      await expect(answer).toHaveText("Invented answer.");
      expect(mock.sent("POST", "/api/assistant/turns").at(-1)?.body).toEqual({ history: [], question: `Question asked as ${account.label}`, connectionId: account.connectionId, turn: expect.any(Number), openProposals: [] });
      await page.getByLabel("Your question").fill(`Draft typed as ${account.label}`);
    }
  });

  test("tells accounts apart by the host's connection ID, not the label, even when the page never saw a disconnect", async ({ page }) => {
    await acceptNotice(page);
    const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([{ type: "text", delta: "Invented answer." }, { type: "done" }]) }) } });
    const away = async (account: ReturnType<typeof connectedAccount>) => {
      await page.getByRole("button", { name: "Spending", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
      mock.account = account;
      await page.getByRole("button", { name: "Chat", exact: true }).click();
    };
    await page.goto("/#chat");
    await ask(page, "Question asked as the first account");
    await expect(page.getByRole("article", { name: "Answer" })).toHaveText("Invented answer.");

    // The same connection with another label (its e-mail changed) is the same account: the conversation stays.
    await away(connectedAccount({ label: "user@example.com" }));
    await expect(page.locator(".chat-message.user")).toHaveText("You asked: Question asked as the first account");
    // A different connection under the same label is another account: the conversation ends.
    await away(connectedAccount({ label: "user@example.com", connectionId: "invented-connection-2" }));
    await expect(page.locator(".chat-message")).toHaveCount(0);
    await ask(page, "Question asked as the second account");
    await expect(page.getByRole("article", { name: "Answer" })).toHaveText("Invented answer.");
    expect(mock.sent("POST", "/api/assistant/turns").at(-1)?.body).toEqual({ history: [], question: "Question asked as the second account", connectionId: "invented-connection-2", turn: expect.any(Number), openProposals: [] });
  });

  test("an answer still arriving ends when the account is disconnected, and nothing is sent until the account is checked again", async ({ page, allowFailure }) => {
    await acceptNotice(page);
    let polls = 0;
    const mock = await mockDesktopHost(page, { account: connectedAccount(), on: {
      "GET /api/assistant": (_, host) => {
        if (host.account.busy && ++polls >= 2) host.account = connectedAccount();
        return { json: host.account };
      },
    } });
    const stream = await streamingTurns(page);
    allowFailure(`POST ${stream.url}`, "net::ERR_ABORTED");
    try {
      await page.goto("/#chat");
      await ask(page, "Question asked as the first account");
      await stream.opened();
      stream.send({ type: "text", delta: "So far " });
      await expect(page.getByRole("article", { name: "Answer" })).toContainText("So far");
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("button", { name: "Disconnect ChatGPT" }).click();
      await expect.poll(() => stream.state.closed).toBe(true);
      await page.getByRole("button", { name: "Continue with ChatGPT" }).click();
      await expect(page.getByText("Signed in as someone@example.test.")).toBeVisible();

      // Back in Chat, the account is asked again before anything can be sent.
      let release: () => void = () => undefined;
      const checked = new Promise<void>((resolve) => { release = resolve; });
      mock.on["GET /api/assistant"] = async (_, host) => { await checked; return { json: host.account }; };
      await page.getByRole("button", { name: "Chat", exact: true }).click();
      await expect(page.locator(".chat-message")).toHaveCount(0);
      await ask(page, "Question asked before the account is checked");
      await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
      expect(stream.state.bodies).toHaveLength(1);
      release();
      await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
      await page.getByLabel("Your question").press("Enter");
      await stream.opened();
      expect(stream.state.bodies[1]).toEqual({ history: [], question: "Question asked before the account is checked", connectionId: "invented-connection-1", turn: expect.any(Number), openProposals: [] });
      stream.send({ type: "done" });
      stream.end();
    } finally { await stream.close(); }
  });

  test("an answer still arriving when the user leaves keeps arriving and is there on return", async ({ page }) => {
    await acceptNotice(page);
    await mockDesktopHost(page, { account: connectedAccount() });
    const stream = await streamingTurns(page);
    try {
      await page.goto("/#chat");
      await ask(page, "What did I spend this week?");
      await stream.opened();
      stream.send({ type: "text", delta: "So far " });
      await expect(page.getByRole("article", { name: "Answer" })).toContainText("So far");
      await page.getByRole("button", { name: "Income", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Income");
      expect(stream.state.closed).toBe(false);
      stream.send({ type: "text", delta: "this week you spent **R$ 10**." });
      stream.send({ type: "done" });
      stream.end();
      await page.getByRole("button", { name: "Chat", exact: true }).click();
      const answer = page.getByRole("article", { name: "Answer" });
      await expect(answer).toContainText("So far this week you spent R$ 10.");
      await expect(answer).toHaveAttribute("aria-busy", "false");
      await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
      expect(stream.state.bodies).toHaveLength(1);
    } finally { await stream.close(); }
  });

  test("a question handed over while an answer is still arriving stops that answer and is sent once, in a new conversation", async ({ page, allowFailure }) => {
    await acceptNotice(page);
    await mockDesktopHost(page, { account: connectedAccount() });
    const stream = await streamingTurns(page);
    allowFailure(`POST ${stream.url}`, "net::ERR_ABORTED");
    try {
      await page.goto("/#chat");
      await ask(page, "What did I spend this week?");
      await stream.opened();
      stream.send({ type: "text", delta: "So far " });
      await expect(page.getByRole("article", { name: "Answer" })).toContainText("So far");
      // The person leaves Chat with the answer still arriving and asks for help from Spending.
      await page.getByRole("button", { name: "Spending", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
      expect(stream.state.closed).toBe(false);
      await page.locator(".flow-uncategorized").getByRole("button", { name: "Categorize in chat" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Chat");
      await stream.opened();
      expect(stream.state.bodies).toHaveLength(2);
      const handed = stream.state.bodies[1] as { history: unknown[]; question: string; connectionId?: string };
      expect(handed.history).toEqual([]);
      expect(handed.question).toMatch(/^Help me categorize my uncategorized spending from /);
      expect(handed.connectionId).toBe("invented-connection-1");
      stream.send({ type: "text", delta: "Let us look." });
      stream.send({ type: "done" });
      stream.end();
      const answer = page.getByRole("article", { name: "Answer" });
      await expect(answer).toHaveCount(1);
      await expect(answer).toHaveText("Let us look.");
      await expect(page.locator(".chat-message.user")).toHaveText(["You asked: " + handed.question]);
      await page.waitForTimeout(300);
      expect(stream.state.bodies).toHaveLength(2);
    } finally { await stream.close(); }
  });

  // The account check of an earlier visit may still be out when the user returns, perhaps as another account. Only
  // the latest check may enable Send; `warm` is a page that had already shown the chat before.
  for (const warm of [false, true]) {
    test.describe(`two account checks in flight (${warm ? "the chat was shown before" : "first visit"})`, () => {
      const first = connectedAccount();
      const second = connectedAccount({ connectionId: "invented-connection-2", label: "user@example.com", model: MODELS[1].id });
      const checking = (page: Page) => page.getByText("Checking your ChatGPT account…");
      const failure = (page: Page) => page.getByRole("heading", { name: "Couldn’t check the ChatGPT account" });
      const setup = async (page: Page) => {
        await acceptNotice(page);
        const mock = await mockDesktopHost(page, { account: first });
        const calls: Array<{ send: (account: Account) => void; fail: () => void }> = [];
        mock.on["GET /api/assistant"] = () => new Promise((resolve) => calls.push({ send: (account) => resolve({ json: account }), fail: () => resolve({ status: 500, json: { error: "The host did not answer" } }) }));
        const settled = (count: number) => expect.poll(() => calls.length).toBe(count);
        const back = async () => { await page.getByRole("button", { name: "Spending", exact: true }).click(); await page.getByRole("button", { name: "Chat", exact: true }).click(); };
        await page.goto("/#chat");
        await settled(1);
        if (warm) { calls[0].send(first); await expect(page.getByLabel("Your question")).toBeVisible(); await back(); await settled(2); }
        // The visit that will be superseded, then the one that supersedes it, now that another account is signed in.
        const old = calls[warm ? 1 : 0];
        mock.account = second;
        await page.getByRole("button", { name: "Spending", exact: true }).click(); await page.getByRole("button", { name: "Chat", exact: true }).click();
        await settled(warm ? 3 : 2);
        const fresh = calls[warm ? 2 : 1];
        if (warm) await page.getByLabel("Your question").fill("A question typed while the account is being checked");
        /** Send cannot be used, and the page says neither that it is ready nor that the check failed. */
        const blocked = async () => {
          await expect(failure(page)).toHaveCount(0);
          if (warm) {
            await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
            await page.getByLabel("Your question").press("Enter");
            expect(mock.sent("POST", "/api/assistant/turns")).toHaveLength(0);
          } else { await expect(checking(page)).toBeVisible(); await expect(page.getByLabel("Your question")).toHaveCount(0); }
        };
        /** The current account is the second one: its model is shown and a turn carries its connection. */
        const usable = async () => {
          await expect(page.getByText("Answering with Invented Model B on your ChatGPT plan.")).toBeVisible();
          await page.getByLabel("Your question").fill("Question for the second account");
          await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
          await page.getByLabel("Your question").press("Enter");
          await expect(page.getByRole("article", { name: "Answer" })).toHaveText("Invented answer.");
          expect(mock.sent("POST", "/api/assistant/turns").at(-1)?.body).toEqual({ history: [], question: "Question for the second account", connectionId: "invented-connection-2", turn: expect.any(Number), openProposals: [] });
          expect(mock.sent("POST", "/api/assistant/turns")).toHaveLength(1);
        };
        return { old, fresh, blocked, usable, settled, calls };
      };

      test("the old check answers first: it enables nothing", async ({ page }) => {
        const { old, fresh, blocked, usable } = await setup(page);
        old.send(first);
        await blocked();
        fresh.send(second);
        await usable();
      });

      test("the old check answers last: it changes nothing", async ({ page }) => {
        const { old, fresh, usable } = await setup(page);
        fresh.send(second);
        await expect(page.getByText("Answering with Invented Model B on your ChatGPT plan.")).toBeVisible();
        old.send(first);
        await expect(page.getByText("Answering with Invented Model A on your ChatGPT plan.")).toHaveCount(0);
        await usable();
      });

      test("the old check fails while the new one is out: no error, and Send waits for the new one", async ({ page, allowFailure }) => {
        const { old, fresh, blocked, usable } = await setup(page);
        allowFailure("GET /api/assistant", 500);
        old.fail();
        await blocked();
        fresh.send(second);
        await usable();
      });

      test("the new check fails: the error shows and Send stays unusable, whenever the old one answers", async ({ page, allowFailure }) => {
        const { old, fresh, calls, settled } = await setup(page);
        old.send(first);
        allowFailure("GET /api/assistant", 500);
        fresh.fail();
        await expect(failure(page)).toBeVisible();
        await expect(page.getByLabel("Your question")).toHaveCount(0);
        // An answer from the old check arriving after the failure does not hide it either.
        const stale = calls.length;
        await page.getByRole("button", { name: "Try again" }).click();
        await settled(stale + 1);
        old.send(first);
        if (warm) await expect(page.getByRole("button", { name: "Send" })).toBeDisabled(); else await expect(page.getByLabel("Your question")).toHaveCount(0);
        calls[stale].send(second);
        await expect(page.getByText("Answering with Invented Model B on your ChatGPT plan.")).toBeVisible();
      });

      test("the new check fails and then the old one answers: still no Send", async ({ page, allowFailure }) => {
        const { old, fresh } = await setup(page);
        allowFailure("GET /api/assistant", 500);
        fresh.fail();
        await expect(failure(page)).toBeVisible();
        old.send(first);
        await expect(failure(page)).toBeVisible();
        await expect(page.getByLabel("Your question")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0);
      });
    });
  }

  test.describe("proposals", () => {
    // The drafts are real batches in the seeded ledger, made through its API as the assistant would make them in the
    // desktop app, so Apply, Undo and Discard go through the real routes. Every test leaves the transactions as found.
    const MARKER = { "X-Saldo-Request": "1" };
    const draft = async (request: APIRequestContext, data: object) => {
      const response = await request.post("/api/change-batches", { headers: MARKER, data });
      expect(response.ok()).toBe(true);
      return (await response.json()).id as string;
    };
    const categoryOf = async (request: APIRequestContext, id: string) => (await (await request.get(`/api/transactions/${id}`)).json()).category as string;
    const statusOf = async (request: APIRequestContext, id: string) => (await (await request.get(`/api/change-batches/${id}`)).json()).status as string;
    const proposing = (batchId: string, text: string) => sse([
      { type: "tool", name: "category_list", status: "started" }, { type: "tool", name: "category_list", status: "done" },
      { type: "tool", name: "propose_corrections", status: "started" }, { type: "tool", name: "propose_corrections", status: "done" },
      { type: "proposal", batchId }, { type: "text", delta: text }, { type: "done" },
    ]);
    const title = "Invented: categorize the corner market";
    /** The history the page sent with its latest question. */
    const lastHistory = (mock: HostMock) => (mock.sent("POST", "/api/assistant/turns").at(-1)?.body as { history?: Array<{ role: string; text: string }> } | undefined)?.history ?? [];

    test("shows what the ledger holds for a proposal, applies it, undoes it, and tells the model each time", async ({ page }) => {
      await acceptNotice(page);
      const id = await draft(page.request, { title, createCategories: ["Invented Groceries"], changes: [{ transactionId: seeded.uncategorized.id, category: "Invented Groceries" }] });
      // The model's words say something else: the card shows the ledger's.
      let reply = proposing(id, "I put it under Restaurants for you.");
      const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: reply }) } });
      await page.goto("/#chat");
      await page.getByRole("button", { name: "Help me categorize my uncategorized transactions from last month." }).click();
      const answer = page.getByRole("article", { name: "Answer" });
      await expect(answer.getByText("Prepared a proposal")).toBeVisible();
      const card = answer.getByRole("region", { name: title });
      await expect(card).toBeVisible();
      await expect(card).toContainText("Proposed corrections · 1 transaction");
      await expect(card).toContainText("Waiting for your decision. Nothing has changed yet.");
      await expect(card).toContainText("New categories, created only if you apply: Invented Groceries");
      const row = card.getByRole("row").nth(1);
      await expect(row).toContainText(seeded.uncategorized.description);
      await expect(row).toContainText("R$30.00");
      await expect(row.getByRole("cell").first()).toHaveText(/^[A-Z][a-z]{2} \d{2}, \d{4}$/);
      await expect(row).toContainText(/Category: Uncategorized.*Invented Groceries/);
      await expect(card).not.toContainText("Restaurants");
      expect(await categoryOf(page.request, seeded.uncategorized.id)).toBe("Uncategorized");

      await card.getByRole("button", { name: "Apply" }).click();
      await expect(card).toContainText("Applied. You can undo it.");
      await expect(card.getByRole("status")).toHaveText("Proposal applied.");
      await expect(card.getByRole("button", { name: "Undo" })).toBeFocused();
      await expect(card.getByRole("button", { name: "Apply" })).toHaveCount(0);
      await expect(card).toContainText("Created the categories Invented Groceries");
      expect(await categoryOf(page.request, seeded.uncategorized.id)).toBe("Invented Groceries");

      // The next question tells the model what the person decided, since only text is resent.
      reply = sse([{ type: "text", delta: "Noted." }, { type: "done" }]);
      await ask(page, "Thanks. Anything else?");
      await expect(answer.nth(1)).toHaveText("Noted.");
      const history = lastHistory(mock);
      expect(history).toEqual([
        { role: "user", text: "Help me categorize my uncategorized transactions from last month." },
        { role: "assistant", text: `I put it under Restaurants for you.\n\n[Proposal "${title}": applied by the user]` },
      ]);

      await card.getByRole("button", { name: "Undo" }).click();
      await expect(card).toContainText("Undone. These transactions are back as they were.");
      await expect(card.getByRole("button")).toHaveCount(0);
      expect(await categoryOf(page.request, seeded.uncategorized.id)).toBe("Uncategorized");
      expect((await (await page.request.get("/api/categories")).json()).map((item: { name: string }) => item.name)).not.toContain("Invented Groceries");
      await ask(page, "And now?");
      await expect(answer.nth(2)).toHaveText("Noted.");
      expect(lastHistory(mock)[1].text)
        .toBe(`I put it under Restaurants for you.\n\n[Proposal "${title}": applied, then undone by the user]`);
    });

    // Another payment to the seeded payee, as a later sync would bring it.
    const laterPayment = (id: string) => ({ id, account: "bank", date: daysAgo(7), description: `PIX to ${seeded.payee}`, amount: -250, category: "Transfers", type: "DEBIT", rail: "PIX" });

    test("a proposal that remembers a payee shows the rule, Apply adds it so a later transaction takes the category, and Undo removes it", async ({ page }) => {
      await acceptNotice(page);
      const description = `PIX to ${seeded.payee}`, rulesTitle = "Invented: remember the cleaner";
      // Drafted by the chat's own drafting tool, as the model would call it.
      const drafted = await page.request.post(controlUrl("/proposals"), { data: { title: rulesTitle, createCategories: ["Invented Cleaning"],
        changes: [{ transactionId: "pix-out-1", category: "Invented Cleaning" }], rules: [{ description, category: "Invented Cleaning" }] } });
      expect(drafted.ok()).toBe(true);
      const id = (await drafted.json()).batchId as string;
      const later = laterPayment("e2e-rule-later");
      let reply = proposing(id, "Here it is. The rule will also apply to future payments.");
      const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: reply }) } });
      try {
        await page.goto("/#chat");
        await ask(page, `${seeded.payee} is my cleaner.`);
        const card = page.getByRole("region", { name: rulesTitle });
        await expect(card).toContainText("Proposed corrections · 1 transaction · 1 rule for next time");
        const remembered = card.getByRole("region", { name: "Remember for next time" });
        await expect(remembered).toContainText(new RegExp(`Always “${description}”.*Invented Cleaning`));
        await expect(remembered).toContainText("including ones that arrive later");
        await expect(remembered).toContainText("Matches 2 transactions now; 1 will change. 1 is already changed above.");
        await expect(remembered.locator("tbody tr")).toHaveCount(2);
        await expect(remembered.locator("tbody tr").nth(0).locator(".chat-proposal-outcome")).toHaveText("Uncategorized → Invented Cleaning");
        await expect(remembered.locator("tbody tr").nth(0).locator(".chat-proposal-credit")).toHaveText("Category changed above");
        await expect(remembered.locator("tbody tr").nth(1)).toContainText("Uncategorized → Invented Cleaning");
        expect(await categoryOf(page.request, "pix-out-2")).toBe("Uncategorized");

        await card.getByRole("button", { name: "Apply" }).click();
        await expect(card).toContainText("Applied. You can undo it.");
        await expect(remembered).toContainText("Added. Saldo now does this for every transaction with the same description");
        await expect(remembered.locator("tbody tr")).toHaveCount(0);
        expect(await categoryOf(page.request, "pix-out-2")).toBe("Invented Cleaning");
        // A payment that arrives after Apply takes the category too, as the next sync would bring it.
        expect((await page.request.post(controlUrl("/transactions"), { data: later })).ok()).toBe(true);
        expect(await categoryOf(page.request, later.id)).toBe("Invented Cleaning");

        reply = sse([{ type: "text", delta: "Noted." }, { type: "done" }]);
        await ask(page, "What do you remember?");
        await expect(page.getByRole("article", { name: "Answer" }).nth(1)).toHaveText("Noted.");
        expect(lastHistory(mock)[1].text).toBe(`Here it is. The rule will also apply to future payments.\n\n[Proposal "${rulesTitle}": applied by the user. `
          + `It added a rule that also applies to future transactions: “${description}” → Invented Cleaning]`);

        await card.getByRole("button", { name: "Undo" }).click();
        await expect(card).toContainText("Undone. These transactions are back as they were.");
        // The note ends at "Removed.": another rule may still do the same for new transactions.
        await expect(remembered.locator(".chat-proposal-rules-note")).toHaveText("Removed.");
        await expect(card).not.toContainText("new transactions");
        for (const transaction of ["pix-out-1", "pix-out-2", later.id]) expect(await categoryOf(page.request, transaction)).toBe("Uncategorized");
        expect((await (await page.request.get("/api/categories")).json()).map((item: { name: string }) => item.name)).not.toContain("Invented Cleaning");
        await ask(page, "And now?");
        await expect(page.getByRole("article", { name: "Answer" }).nth(2)).toHaveText("Noted.");
        expect(lastHistory(mock)[1].text).toMatch(/: applied, then undone by the user\. Undo removed its rule: “PIX to .+” → Invented Cleaning\]$/);
      } finally {
        await page.request.fetch(controlUrl("/transactions"), { method: "DELETE", data: { id: later.id } });
      }
    });

    test("a rule deleted before Undo is told to the model as already deleted, not as removed by Undo", async ({ page }) => {
      await acceptNotice(page);
      const description = `PIX to ${seeded.payee}`, rulesTitle = "Invented: the payee's transfers";
      const drafted = await page.request.post(controlUrl("/proposals"), { data: { title: rulesTitle, rules: [{ description, classification: "internal_transfer" }] } });
      expect(drafted.ok()).toBe(true);
      const id = (await drafted.json()).batchId as string;
      let reply = proposing(id, "Here it is.");
      const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: reply }) } });
      await page.goto("/#chat");
      await ask(page, `${seeded.payee} is me.`);
      const card = page.getByRole("region", { name: rulesTitle });
      await card.getByRole("button", { name: "Apply" }).click();
      await expect(card).toContainText("Applied. You can undo it.");
      // The reviewer's sequence, as from the command line: the proposal's rule is deleted, and an unrelated rule added
      // after it takes its ID, as SQLite hands a deleted highest ID out again.
      const ruleId = (await (await page.request.get(`/api/change-batches/${id}`)).json()).rules[0].ruleId as number;
      expect((await page.request.fetch(controlUrl("/rules"), { method: "DELETE", data: { id: ruleId } })).ok()).toBe(true);
      const unrelated = await (await page.request.post(controlUrl("/rules"), { data: { description: "Metro Transit", category: "Transport" } })).json() as { id: number };
      try {
        expect(unrelated.id).toBe(ruleId);
        await card.getByRole("button", { name: "Undo" }).click();
        await expect(card).toContainText("Undone.");
        await expect(card).toContainText("It had already been deleted.");
        await expect(card).not.toContainText("Left as it is.");
        // The section note says what Undo did, as the rule's own line does: it removed nothing. It makes no claim about
        // new transactions, since another rule may still do the same.
        await expect(card.locator(".chat-proposal-rules-note")).toHaveText("Nothing to remove: it had already been deleted.");
        await expect(card).not.toContainText("new transactions");
        // Undo left the unrelated rule that has the ID now.
        expect((await (await page.request.get(controlUrl("/rules"))).json() as Array<{ id: number; descriptionKey: string }>).map((rule) => [rule.id, rule.descriptionKey])).toEqual([[ruleId, "metro transit"]]);
        reply = sse([{ type: "text", delta: "Noted." }, { type: "done" }]);
        await ask(page, "And now?");
        await expect(page.getByRole("article", { name: "Answer" }).nth(1)).toHaveText("Noted.");
        expect(lastHistory(mock)[1].text).toMatch(/: applied, then undone by the user\. Its rule had already been deleted: “PIX to .+” → counted as Internal transfer\]$/);
        expect(await statusOf(page.request, id)).toBe("undone");
      } finally {
        await page.request.fetch(controlUrl("/rules"), { method: "DELETE", data: { id: unrelated.id } });
      }
    });

    test("after Undo, the rules' note counts the rules it removed, the ones left as changed and the ones already deleted", async ({ page }) => {
      await acceptNotice(page);
      const rulesTitle = "Invented: three rules";
      const drafted = await page.request.post(controlUrl("/proposals"), { data: { title: rulesTitle, rules: [
        { description: `PIX to ${seeded.payee}`, classification: "internal_transfer" }, { description: seeded.cardMerchant, category: "Food and drinks", accountType: "CREDIT" },
        { description: "Cloud Backup", classification: "other" }] } });
      expect(drafted.ok()).toBe(true);
      const id = (await drafted.json()).batchId as string;
      let reply = proposing(id, "Three rules.");
      const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: reply }) } });
      await page.goto("/#chat");
      await ask(page, "Remember these?");
      const card = page.getByRole("region", { name: rulesTitle });
      await card.getByRole("button", { name: "Apply" }).click();
      await expect(card).toContainText("Applied. You can undo it.");
      // The server's word when one rule was edited and another deleted before this Undo; Undo itself removes all three.
      await page.route(`**/api/change-batches/${id}/undo`, async (route) => {
        const response = await route.fetch(), body = await response.json();
        body.rules[1].undo = "changed";
        body.rules[2].undo = "deleted";
        await route.fulfill({ response, json: body });
      });
      await card.getByRole("button", { name: "Undo" }).click();
      await expect(card).toContainText("Undone.");
      await expect(card.locator(".chat-proposal-rules-note")).toHaveText("Removed, except one that was changed after this proposal was applied, which stays as it is, and one that had already been deleted.");
      // Only a rule this Undo removed could carry a claim about new transactions; the mixed note makes none.
      await expect(card).not.toContainText("new transactions");
      const rules = card.getByRole("region", { name: "Remember for next time" }).getByRole("listitem");
      await expect(rules.nth(0)).not.toContainText("Left as it is.");
      await expect(rules.nth(1)).toContainText("Left as it is.");
      await expect(rules.nth(2)).toContainText("It had already been deleted.");
      reply = sse([{ type: "text", delta: "Noted." }, { type: "done" }]);
      await ask(page, "And now?");
      await expect(page.getByRole("article", { name: "Answer" }).nth(1)).toHaveText("Noted.");
      expect(lastHistory(mock)[1].text).toMatch(/Undo left a rule the user had changed: “Coffee Roasters”.*; and removed: “PIX to .+”.*\. A rule had already been deleted: “Cloud Backup” → counted as Other\]$/);
      expect(await statusOf(page.request, id)).toBe("undone");
    });

    test("a draft whose rule Saldo would refuse says so before Apply, and the drafting tool refuses a description no transaction has", async ({ page }) => {
      await acceptNotice(page);
      const refused = await page.request.post(controlUrl("/proposals"), { data: { title: "Invented: planted", rules: [{ description: "Invented text never seen", category: "Transport" }] } });
      expect(refused.status()).toBe(400);
      expect((await refused.json()).output.error.message).toContain("No transaction has the description “Invented text never seen”");
      const drafted = await page.request.post(controlUrl("/proposals"), { data: { title: "Invented: two rules", rules: [
        { description: seeded.cardMerchant, category: "Food and drinks", accountType: "CREDIT" }, { description: "Cloud Backup", category: "Subscriptions" }] } });
      expect(drafted.ok()).toBe(true);
      const id = (await drafted.json()).batchId as string;
      // The server's word that Apply would be refused, as when a rule was added from the command line meanwhile.
      await page.route(`**/api/change-batches/${id}`, async (route) => {
        const response = await route.fetch(), body = await response.json();
        body.rules[1].preview.conflict = "Saldo already has this rule (rule 7: “cloud backup” → Subscriptions). Nothing was changed. Discard this proposal.";
        // And a rule that matches more than the sample holds: the server sends the latest few, and the card folds them.
        const [first] = body.rules[1].preview.sample;
        body.rules[1].preview = { ...body.rules[1].preview, count: 12, sample: [1, 2, 3, 4, 5].map((n) => ({ ...first, id: `${first.id}-${n}` })) };
        await route.fulfill({ response, json: body });
      });
      await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: proposing(id, "Two rules.") }) } });
      await page.goto("/#chat");
      await ask(page, "Remember these?");
      const card = page.getByRole("region", { name: "Invented: two rules" });
      await expect(card).toContainText("Proposed corrections · 2 rules for next time");
      await expect(card.locator(".chat-proposal-items:not(.chat-proposal-matches)")).toHaveCount(0);
      const rules = card.getByRole("region", { name: "Remember for next time" }).getByRole("listitem");
      await expect(rules.nth(0)).toContainText(/only in credit cards/);
      await expect(rules.nth(0)).toContainText("Matches 2 transactions now; none will change.");
      await expect(rules.nth(0).locator("tbody tr")).toHaveCount(2);
      await expect(rules.nth(0).locator("tbody tr").first()).toContainText("No change");
      // The card sees only the latest few, and the other rule may change the rest.
      await expect(rules.nth(1)).toContainText("Matches 12 transactions now; this rule adds no change beyond the rest of this proposal.");
      await expect(rules.nth(1)).toContainText("Apply will be refused. Saldo already has this rule");
      await expect(rules.nth(1).locator("tbody tr")).toHaveCount(3);
      await rules.nth(1).getByRole("button", { name: "Show the latest 5" }).click();
      await expect(rules.nth(1).locator("tbody tr")).toHaveCount(5);
      await expect(rules.nth(1).getByRole("button", { name: "Show fewer" })).toHaveAttribute("aria-expanded", "true");
      await card.getByRole("button", { name: "Discard" }).click();
      await expect(card).toContainText("Discarded. Nothing was changed.");
      await expect(card).toContainText("Nothing was remembered.");
    });

    test("a draft whose rules cannot be read can still be discarded from its card", async ({ page, allowFailure }) => {
      await acceptNotice(page);
      const drafted = await page.request.post(controlUrl("/proposals"), { data: { title: "Invented: unreadable", rules: [{ description: "Cloud Backup", category: "Subscriptions" }] } });
      expect(drafted.ok()).toBe(true);
      const id = (await drafted.json()).batchId as string;
      // The server's refusal when the ledger's classification view is not the one Saldo ships.
      const refusal = "This ledger's classification view is not the one this version of Saldo ships, so a proposal's rules cannot be shown or applied. Nothing was changed. Discard the proposal.";
      allowFailure(`GET /api/change-batches/${id}`, 400);
      await page.route(`**/api/change-batches/${id}`, (route) => route.fulfill({ status: 400, json: { error: refusal } }));
      await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: proposing(id, "One rule.") }) } });
      await page.goto("/#chat");
      await ask(page, "Remember this?");
      const card = page.getByRole("region", { name: "Proposed corrections" });
      await expect(card.getByRole("alert")).toContainText(`Couldn’t load this proposal: ${refusal}`);
      await expect(card.getByRole("button", { name: "Try again" })).toBeVisible();
      await card.getByRole("button", { name: "Discard" }).click();
      await expect(page.getByRole("region", { name: "Invented: unreadable" })).toContainText("Discarded. Nothing was changed.");
      expect(await statusOf(page.request, id)).toBe("discarded");
    });

    test("a rule's matches show each field Apply moves, and Apply refuses rules that would now reach more than the card showed", async ({ page, allowFailure }) => {
      await acceptNotice(page);
      const description = `PIX to ${seeded.payee}`, rulesTitle = "Invented: count the payee as my own";
      // The first payment already has the type of its own; the view still infers its category from the bank's, which the
      // rule's type moves.
      const own = await page.request.patch("/api/transactions/pix-out-1", { headers: MARKER, data: { classification: "internal_transfer" } });
      expect(own.ok()).toBe(true);
      const drafted = await page.request.post(controlUrl("/proposals"), { data: { title: rulesTitle, rules: [{ description, classification: "internal_transfer" }] } });
      expect(drafted.ok()).toBe(true);
      const id = (await drafted.json()).batchId as string, later = laterPayment("e2e-rule-synced");
      await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: proposing(id, "Here it is.") }) } });
      try {
        await page.goto("/#chat");
        await ask(page, `${seeded.payee} is me.`);
        const card = page.getByRole("region", { name: rulesTitle });
        const remembered = card.getByRole("region", { name: "Remember for next time" });
        await expect(remembered).toContainText("Matches 2 transactions now; 2 will change.");
        await expect(remembered.locator("tbody tr", { hasText: "R$250.00" }).locator(".chat-proposal-outcome")).toHaveText("Uncategorized → Transfers");
        await expect(remembered.locator("tbody tr", { hasText: "R$250.00" }).locator(".chat-proposal-credit")).toHaveText("Keeps its own type");
        await expect(remembered.locator("tbody tr", { hasText: "R$250.00" })).not.toContainText("Internal transfer");
        await expect(remembered.locator("tbody tr", { hasText: "R$150.00" })).toContainText("Uncategorized → Transfers; Expense → Internal transfer; no longer counted as spending");

        // Synced after the card was shown: the rule would reach it too, so Apply changes nothing and the card shows it.
        expect((await page.request.post(controlUrl("/transactions"), { data: later })).ok()).toBe(true);
        allowFailure(`POST /api/change-batches/${id}/apply`, 409);
        await card.getByRole("button", { name: "Apply" }).click();
        await expect(card.getByRole("alert")).toContainText("This changed since you last looked");
        await expect(card.getByRole("alert")).toContainText("Check it again, then apply.");
        await expect(card).toContainText("Waiting for your decision. Nothing has changed yet.");
        await expect(remembered).toContainText("Matches 3 transactions now; 3 will change.");
        expect(await statusOf(page.request, id)).toBe("draft");
        expect(await categoryOf(page.request, later.id)).toBe("Uncategorized");

        await card.getByRole("button", { name: "Apply" }).click();
        await expect(card).toContainText("Applied. You can undo it.");
        expect(await categoryOf(page.request, later.id)).toBe("Transfers");
        await card.getByRole("button", { name: "Undo" }).click();
        await expect(card).toContainText("Undone.");
        expect(await categoryOf(page.request, "pix-out-2")).toBe("Uncategorized");
      } finally {
        await page.request.fetch(controlUrl("/transactions"), { method: "DELETE", data: { id: later.id } });
        expect((await page.request.post(`/api/change-batches/${(await own.json()).batchId}/undo`, { headers: MARKER })).ok()).toBe(true);
      }
    });

    test("a rule's matches show every change Apply makes, also one each rule alone would make and neither is credited with", async ({ page }) => {
      await acceptNotice(page);
      // The reviewer's case: the type alone brings the bank's category back, and the other rule sets that category, so
      // neither rule is credited with the category, yet Apply changes it.
      const description = `PIX to ${seeded.payee}`, rulesTitle = "Invented: the payee is me, as transfers";
      const drafted = await page.request.post(controlUrl("/proposals"), { data: { title: rulesTitle,
        rules: [{ description, classification: "internal_transfer" }, { description, category: "Transfers" }] } });
      expect(drafted.ok()).toBe(true);
      const id = (await drafted.json()).batchId as string;
      await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: proposing(id, "Here it is.") }) } });
      await page.goto("/#chat");
      await ask(page, `${seeded.payee} is me.`);
      const card = page.getByRole("region", { name: rulesTitle });
      const rules = card.getByRole("region", { name: "Remember for next time" }).getByRole("listitem");
      const whole = "Uncategorized → Transfers; Expense → Internal transfer; no longer counted as spending";
      await expect(rules.nth(0)).toContainText("Matches 2 transactions now; 2 will change.");
      // The category rule is credited with nothing, yet its matches change: the count says so rather than "none will change".
      await expect(rules.nth(1)).toContainText("Matches 2 transactions now; this rule adds no change beyond the rest of this proposal.");
      await expect(rules.nth(1)).not.toContainText("none will change");
      for (const rule of [rules.nth(0), rules.nth(1)]) {
        await expect(rule.locator("tbody tr")).toHaveCount(2);
        for (const row of [rule.locator("tbody tr").nth(0), rule.locator("tbody tr").nth(1)]) {
          await expect(row).not.toContainText("No change");
          await expect(row).toContainText("Uncategorized → Transfers");
          await expect(row.locator(".chat-proposal-outcome")).toHaveText(whole);
        }
      }
      await expect(rules.nth(0).locator("tbody tr").first().locator(".chat-proposal-credit")).toHaveText("Its category changes without this rule too; this rule changes its type and counting as spending");
      await expect(rules.nth(1).locator("tbody tr").first().locator(".chat-proposal-credit")).toHaveText("Its category, type and counting as spending change without this rule too");
      await card.getByRole("button", { name: "Discard" }).click();
      await expect(card).toContainText("Discarded. Nothing was changed.");
    });

    test("a rule whose matches move only by another rule, one of them keeping its own category, never says none will change", async ({ page }) => {
      await acceptNotice(page);
      // The reviewer's case: a category rule matches two bookshop rows, neither of which it changes. One keeps its own
      // category, and the other rule, only for PIX, changes that one's type.
      const description = "Invented Bookshop", rulesTitle = "Invented: the bookshop";
      const rows = [{ id: "e2e-bookshop-pix", rail: "PIX", amount: -60 }, { id: "e2e-bookshop-card", rail: null, amount: -45 }]
        .map((row) => ({ ...row, account: "bank", date: daysAgo(3), description, category: "Shopping", type: "DEBIT" }));
      for (const row of rows) expect((await page.request.post(controlUrl("/transactions"), { data: row })).ok()).toBe(true);
      const own = await page.request.patch("/api/transactions/e2e-bookshop-pix", { headers: MARKER, data: { category: "Food and drinks" } });
      expect(own.ok()).toBe(true);
      try {
        const drafted = await page.request.post(controlUrl("/proposals"), { data: { title: rulesTitle,
          rules: [{ description, category: "Shopping" }, { description, classification: "other", rail: "PIX" }] } });
        expect(drafted.ok()).toBe(true);
        const id = (await drafted.json()).batchId as string;
        await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: proposing(id, "Here it is.") }) } });
        await page.goto("/#chat");
        await ask(page, "The bookshop?");
        const card = page.getByRole("region", { name: rulesTitle });
        const rules = card.getByRole("region", { name: "Remember for next time" }).getByRole("listitem");
        await expect(rules.nth(0).locator("tbody tr")).toHaveCount(2);
        // Apply moves the row that keeps its own category, as its line says, so the count cannot say "none will change".
        await expect(rules.nth(0).locator("tbody tr", { hasText: "R$60.00" }).locator(".chat-proposal-outcome")).toHaveText("Expense → Other; no longer counted as spending");
        await expect(rules.nth(0)).toContainText("Matches 2 transactions now; this rule adds no change beyond the rest of this proposal. 1 keeps the category or type set for it.");
        await expect(rules.nth(0)).not.toContainText("none will change");
        await expect(rules.nth(1)).toContainText("Matches 1 transaction now; 1 will change.");
        await card.getByRole("button", { name: "Discard" }).click();
        await expect(card).toContainText("Discarded. Nothing was changed.");
      } finally {
        expect((await page.request.post(`/api/change-batches/${(await own.json()).batchId}/undo`, { headers: MARKER })).ok()).toBe(true);
        for (const row of rows) await page.request.fetch(controlUrl("/transactions"), { method: "DELETE", data: { id: row.id } });
      }
    });

    test("names as new only the categories the server says applying would create", async ({ page }) => {
      await acceptNotice(page);
      const id = await draft(page.request, { title: "Invented: server decides what is new", createCategories: ["Invented Declared"], changes: [{ transactionId: seeded.uncategorized.id, category: "Invented Declared" }] });
      expect((await (await page.request.get(`/api/change-batches/${id}`)).json()).pendingCategories).toEqual(["Invented Declared"]);
      // The server's list, whatever the declared names look like to the page.
      await page.route(`**/api/change-batches/${id}`, async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...(await response.json()), pendingCategories: ["Invented Declared", "invented declared"] } });
      });
      await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: proposing(id, "Here it is.") }) } });
      await page.goto("/#chat");
      await ask(page, "Categorize the corner market?");
      const card = page.getByRole("region", { name: "Invented: server decides what is new" });
      await expect(card).toContainText("New categories, created only if you apply: Invented Declared, invented declared");
      await card.getByRole("button", { name: "Discard" }).click();
      await expect(card).toContainText("Discarded. Nothing was changed.");
      await expect(card.locator(".chat-proposal-new")).toHaveCount(0);
    });

    test("after Undo, says the proposal created a category it kept only when the server found it by its identity", async ({ page }) => {
      await acceptNotice(page);
      const kept = async (title: string, keptByName: boolean) => {
        const id = await draft(page.request, { title, createCategories: ["Invented Kept"], changes: [{ transactionId: seeded.uncategorized.id, category: "Invented Kept" }] });
        // As the server shows an undone batch that kept the category: by its identity, or, applied by an older version, by name.
        await page.route(`**/api/change-batches/${id}`, async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, json: { ...(await response.json()), status: "undone", keptCategories: ["Invented Kept"], keptByName } });
        });
        return id;
      };
      const ids = [await kept("Invented: kept by identity", false), await kept("Invented: kept by name", true)];
      let reply = proposing(ids[0], "Here it is.");
      await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: reply }) } });
      try {
        await page.goto("/#chat");
        await ask(page, "Categorize the corner market?");
        const modern = page.getByRole("region", { name: "Invented: kept by identity" });
        await expect(modern).toContainText("Kept the category Invented Kept, which this proposal created. It can be deleted if it is not needed.");
        reply = proposing(ids[1], "Here it is again.");
        await ask(page, "And the older one?");
        const legacy = page.getByRole("region", { name: "Invented: kept by name" });
        await expect(legacy).toContainText("Left the category named Invented Kept in place. It can be deleted if it is not needed.");
        await expect(legacy).not.toContainText("which this proposal created");
      } finally {
        for (const id of ids) await page.request.post(`/api/change-batches/${id}/discard`, { headers: MARKER });
      }
    });

    test("shows each amount in the currency the draft stored for it", async ({ page }) => {
      await acceptNotice(page);
      const id = await draft(page.request, { title: "Invented: two currencies", changes: [seeded.uncategorized.id, "bakery"].map((transactionId) => ({ transactionId, classification: "other" })) });
      const stored = (await (await page.request.get(`/api/change-batches/${id}`)).json()).items as Array<{ preview: { amount: number; currency: string } }>;
      expect(stored.map((item) => item.preview.currency)).toEqual(["BRL", "BRL"]);
      // A purchase abroad keeps its own currency: here the server says the first one was in dollars.
      await page.route(`**/api/change-batches/${id}`, async (route) => {
        const response = await route.fetch(), body = await response.json();
        body.items[0].preview.currency = "USD";
        await route.fulfill({ response, json: body });
      });
      await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: proposing(id, "Here it is.") }) } });
      await page.goto("/#chat");
      await ask(page, "Categorize these?");
      const card = page.getByRole("region", { name: "Invented: two currencies" });
      const amounts = card.locator("tbody td.amount");
      await expect(amounts.nth(0)).toHaveText(`$${stored[0].preview.amount.toFixed(2)}`);
      await expect(amounts.nth(1)).toHaveText(`R$${stored[1].preview.amount.toFixed(2)}`);
      await card.getByRole("button", { name: "Discard" }).click();
      await expect(card).toContainText("Discarded. Nothing was changed.");
    });

    test("Discard leaves the ledger as it was, and a refused decision shows the server's reason", async ({ page, allowFailure }) => {
      await acceptNotice(page);
      const first = await draft(page.request, { title: "Invented: first proposal", changes: [{ transactionId: seeded.uncategorized.id, classification: "other" }] });
      const second = await draft(page.request, { title: "Invented: second proposal", changes: [{ transactionId: seeded.uncategorized.id, excludeFromSpending: true }] });
      let reply = proposing(first, "Here is a proposal.");
      const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: reply }) } });
      await page.goto("/#chat");
      await ask(page, "Categorize the corner market?");
      const card = page.getByRole("region", { name: "Invented: first proposal" });
      await expect(card).toContainText(/Type: Expense.*Other/);
      await card.getByRole("button", { name: "Discard" }).click();
      await expect(card).toContainText("Discarded. Nothing was changed.");
      await expect(card.getByRole("status")).toHaveText("Proposal discarded.");
      expect(await statusOf(page.request, first)).toBe("discarded");
      expect(await categoryOf(page.request, seeded.uncategorized.id)).toBe("Uncategorized");

      reply = proposing(second, "Another one.");
      await ask(page, "And leave it out of spending?");
      const other = page.getByRole("region", { name: "Invented: second proposal" });
      await expect(other).toContainText(/Counts as spending: Yes.*No/);
      // Decided elsewhere (the command line, say) after the card was shown: the server refuses, and says why.
      await page.request.post(`/api/change-batches/${second}/discard`, { headers: MARKER });
      allowFailure(`POST /api/change-batches/${second}/apply`, 409);
      await other.getByRole("button", { name: "Apply" }).click();
      await expect(other.getByRole("alert")).toHaveText("Only draft batches can be applied; this batch is discarded.");
      // The card then shows what the ledger holds now.
      await expect(other).toContainText("Discarded. Nothing was changed.");
      await expect(other.getByRole("button")).toHaveCount(0);
      reply = sse([{ type: "text", delta: "Noted." }, { type: "done" }]);
      await ask(page, "What now?");
      await expect(page.getByRole("article", { name: "Answer" }).nth(2)).toHaveText("Noted.");
      expect(lastHistory(mock).map((message) => message.text)).toEqual([
        "Categorize the corner market?", "Here is a proposal.\n\n[Proposal \"Invented: first proposal\": discarded by the user]",
        "And leave it out of spending?", "Another one.\n\n[Proposal \"Invented: second proposal\": discarded by the user]",
      ]);
    });

    test("Stop discards the stopped answer's undecided proposal and keeps one already applied", async ({ page, allowFailure }) => {
      await acceptNotice(page);
      const undecided = await draft(page.request, { title: "Invented: left undecided", changes: [{ transactionId: seeded.uncategorized.id, classification: "other" }] });
      const applied = await draft(page.request, { title: "Invented: applied first", changes: [{ transactionId: "bakery", excludeFromSpending: true }] });
      const mock = await mockDesktopHost(page, { account: connectedAccount() });
      const stream = await streamingTurns(page);
      allowFailure(`POST ${stream.url}`, "net::ERR_ABORTED");
      // Closing a stopped answer attempts a best-effort discard. A decided batch refuses it.
      allowFailure(`POST /api/change-batches/${applied}/discard`, 409);
      try {
        await page.goto("/#chat");
        await ask(page, "Categorize the corner market?");
        await stream.opened();
        stream.send({ type: "proposal", batchId: undecided });
        stream.send({ type: "proposal", batchId: applied });
        const first = page.getByRole("region", { name: "Invented: left undecided" }), second = page.getByRole("region", { name: "Invented: applied first" });
        await expect(first.getByRole("button", { name: "Apply" })).toBeVisible();
        await second.getByRole("button", { name: "Apply" }).click();
        await expect(second).toContainText("Applied. You can undo it.");
        await page.getByRole("button", { name: "Stop the answer" }).click();
        await expect(page.getByText("Stopped.")).toBeVisible();
        await expect(first).toContainText("Discarded. Nothing was changed.");
        await expect(first.getByRole("button")).toHaveCount(0);
        await expect(second).toContainText("Applied. You can undo it.");
        expect([await statusOf(page.request, undecided), await statusOf(page.request, applied)]).toEqual(["discarded", "applied"]);
        // The next question tells the model what became of each.
        mock.on["POST /api/assistant/turns"] = () => ({ sse: sse([{ type: "text", delta: "Noted." }, { type: "done" }]) });
        await page.unroute("**/api/assistant/turns");
        await ask(page, "What now?");
        await expect(page.getByRole("article", { name: "Answer" }).nth(1)).toHaveText("Noted.");
        expect(lastHistory(mock)[1].text).toBe("[Proposal \"Invented: left undecided\": discarded because the answer did not finish]\n\n[Proposal \"Invented: applied first\": applied by the user]");
        await second.getByRole("button", { name: "Undo" }).click();
        await expect(second).toContainText("Undone.");
      } finally { await stream.close(); }
    });

    test("each question, Stop and New chat tell the host which undecided proposals the page still shows", async ({ page, allowFailure }) => {
      await acceptNotice(page);
      const id = await draft(page.request, { title: "Invented: still shown", changes: [{ transactionId: seeded.uncategorized.id, classification: "other" }] });
      let reply = proposing(id, "Here it is.");
      const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: reply }) } });
      const sweeps = () => mock.sent("POST", "/api/assistant/proposals/sweep").map((request) => request.body);
      await page.goto("/#chat");
      await ask(page, "Categorize the corner market?");
      await expect(page.getByRole("region", { name: "Invented: still shown" }).getByRole("button", { name: "Apply" })).toBeVisible();
      const turnBody = (index: number) => mock.sent("POST", "/api/assistant/turns")[index].body as { turn: number; openProposals: string[] };
      expect(turnBody(0).openProposals).toEqual([]);
      reply = sse([{ type: "text", delta: "Noted." }, { type: "done" }]);
      await ask(page, "Anything else?");
      await expect(page.getByRole("article", { name: "Answer" }).nth(1)).toHaveText("Noted.");
      expect(turnBody(1).openProposals).toEqual([id]);
      // Each question takes a number higher than the last.
      expect(Number.isSafeInteger(turnBody(0).turn) && turnBody(1).turn > turnBody(0).turn).toBe(true);
      // Stopping an answer has no question to send: the page sweeps, naming the card it still shows.
      const stream = await streamingTurns(page);
      allowFailure(`POST ${stream.url}`, "net::ERR_ABORTED");
      try {
        await ask(page, "And the bakery?");
        await stream.opened();
        await page.getByRole("button", { name: "Stop the answer" }).click();
        await expect(page.getByText("Stopped.")).toBeVisible();
        // Each sweep names the last question the page had asked when it made the list.
        const stopped = (stream.state.bodies[0] as { turn: number }).turn;
        expect(stopped).toBeGreaterThan(turnBody(1).turn);
        await expect.poll(sweeps).toEqual([{ openProposals: [id], through: stopped }]);
        expect(await statusOf(page.request, id)).toBe("draft");
        // A new chat shows none.
        await page.getByRole("button", { name: "New chat", exact: true }).click();
        await expect.poll(sweeps).toEqual([{ openProposals: [id], through: stopped }, { openProposals: [], through: stopped }]);
        await expect.poll(() => statusOf(page.request, id)).toBe("discarded");
      } finally { await stream.close(); }
    });

    test("a sweep that arrives late discards the stopped answer's unseen draft, never a later question's, which can still be applied", async ({ page, allowFailure }) => {
      await acceptNotice(page);
      const unseen = await draft(page.request, { title: "Invented: never reached the page", changes: [{ transactionId: seeded.uncategorized.id, classification: "other" }] });
      const later = await draft(page.request, { title: "Invented: asked after the stop", changes: [{ transactionId: seeded.uncategorized.id, classification: "other" }] });
      // The host's side as the assistant service keeps it: each draft with the number of the turn that made it, and a
      // sweep that discards only drafts of turns up to its `through` that the page does not name. This sweep is held up.
      const made: Array<[string, number]> = [];
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const mock = await mockDesktopHost(page, { account: connectedAccount(), on: {
        "POST /api/assistant/turns": (body) => { made.push([later, (body as { turn: number }).turn]); return { sse: proposing(later, "Here it is.") }; },
        "POST /api/assistant/proposals/sweep": async (body) => {
          const { openProposals, through } = body as { openProposals: string[]; through: number };
          await held;
          for (const [id, turn] of made) if (turn <= through && !openProposals.includes(id)) await page.request.post(`/api/change-batches/${id}/discard`, { headers: MARKER });
          return { json: { ok: true } };
        },
      } });
      const stream = await streamingTurns(page);
      allowFailure(`POST ${stream.url}`, "net::ERR_ABORTED");
      let stopped = 0;
      try {
        await page.goto("/#chat");
        await ask(page, "Categorize the corner market?");
        await stream.opened();
        // The answer drafted, but the page stops it before the proposal event arrives.
        stopped = (stream.state.bodies[0] as { turn: number }).turn;
        made.push([unseen, stopped]);
        await page.getByRole("button", { name: "Stop the answer" }).click();
        await expect(page.getByText("Stopped.")).toBeVisible();
        await expect.poll(() => mock.sent("POST", "/api/assistant/proposals/sweep").length).toBe(1);
      } finally { await stream.close(); }
      await page.unroute("**/api/assistant/turns");
      await ask(page, "Then the bakery?");
      const card = page.getByRole("region", { name: "Invented: asked after the stop" });
      await expect(card.getByRole("button", { name: "Apply" })).toBeVisible();
      expect((mock.sent("POST", "/api/assistant/turns").at(-1)?.body as { turn: number } | undefined)?.turn).toBeGreaterThan(stopped);
      // The held-up sweep arrives now: it discards the stopped answer's draft and leaves the later one.
      release();
      await expect.poll(() => statusOf(page.request, unseen)).toBe("discarded");
      expect(await statusOf(page.request, later)).toBe("draft");
      await card.getByRole("button", { name: "Apply" }).click();
      await expect(card).toContainText("Applied. You can undo it.");
      await card.getByRole("button", { name: "Undo" }).click();
      await expect(card).toContainText("Undone.");
      expect(await categoryOf(page.request, seeded.uncategorized.id)).toBe("Uncategorized");
    });

    test("keeps no more cards waiting for a decision than the host takes: the oldest is discarded first, and says so", async ({ page }) => {
      await acceptNotice(page);
      const ids: string[] = [];
      for (let index = 1; index <= 101; index++) ids.push(await draft(page.request, { title: `Invented: proposal ${index}`, changes: [{ transactionId: seeded.uncategorized.id, classification: "other" }] }));
      let reply = sse([...ids.slice(0, 100).map((batchId) => ({ type: "proposal", batchId })), { type: "text", delta: "A hundred." }, { type: "done" }]);
      const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: reply }) } });
      const openProposals = () => (mock.sent("POST", "/api/assistant/turns").at(-1)?.body as { openProposals: string[] } | undefined)?.openProposals;
      const card = (index: number) => page.getByRole("region", { name: `Invented: proposal ${index}`, exact: true });
      await page.goto("/#chat");
      await ask(page, "Categorize everything?");
      await expect(card(100).getByRole("button", { name: "Apply" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Apply" })).toHaveCount(100);
      reply = proposing(ids[100], "One more.");
      await ask(page, "And one more?");
      expect(openProposals()).toEqual(ids.slice(0, 100));
      await expect(card(101).getByRole("button", { name: "Apply" })).toBeVisible();
      // The 101st card waiting would be one the page could not name: the oldest is discarded first, through the
      // ordinary discard route, and its card says why.
      await expect(card(1)).toContainText("Discarded, because too many proposals were waiting for a decision. Nothing was changed.");
      await expect(card(1).getByRole("button")).toHaveCount(0);
      expect(await statusOf(page.request, ids[0])).toBe("discarded");
      await expect(page.getByRole("button", { name: "Apply" })).toHaveCount(100);
      // The next question names exactly the cards that offer Apply, and tells the model what became of the oldest.
      reply = sse([{ type: "text", delta: "Noted." }, { type: "done" }]);
      await ask(page, "What now?");
      await expect(page.getByRole("article", { name: "Answer" }).nth(2)).toHaveText("Noted.");
      expect(openProposals()).toEqual(ids.slice(1));
      expect(lastHistory(mock)[1].text).toContain("[Proposal \"Invented: proposal 1\": discarded because too many proposals were waiting for a decision]\n\n[Proposal \"Invented: proposal 2\": waiting for the user's decision]");
      await page.getByRole("button", { name: "New chat", exact: true }).click();
      await expect.poll(async () => (await Promise.all(ids.map((id) => statusOf(page.request, id)))).every((status) => status === "discarded")).toBe(true);
    });

    test("a long proposal folds its rows, and a new chat discards a proposal nobody decided on", async ({ page }) => {
      await acceptNotice(page);
      const ids = [seeded.uncategorized.id, "salary-1", "salary-2", "salary-3", "rent-1", "rent-2", "bakery", "transit"];
      const id = await draft(page.request, { title: "Invented: a long proposal", createCategories: ["Invented Long"], changes: ids.map((transactionId) => ({ transactionId, category: "Invented Long" })) });
      let reply = proposing(id, "A long one.");
      const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: reply }) } });
      await page.goto("/#chat");
      await ask(page, "Categorize everything?");
      const card = page.getByRole("region", { name: "Invented: a long proposal" });
      await expect(card).toContainText("Proposed corrections · 8 transactions");
      await expect(card.locator("tbody tr")).toHaveCount(6);
      await card.getByRole("button", { name: "Show all 8" }).click();
      await expect(card.locator("tbody tr")).toHaveCount(8);
      await expect(card.getByRole("button", { name: "Show fewer" })).toHaveAttribute("aria-expanded", "true");
      expect(await statusOf(page.request, id)).toBe("draft");
      reply = sse([{ type: "text", delta: "Noted." }, { type: "done" }]);
      await ask(page, "Should I apply it?");
      await expect(page.getByRole("article", { name: "Answer" }).nth(1)).toHaveText("Noted.");
      expect(lastHistory(mock)[1].text)
        .toBe("A long one.\n\n[Proposal \"Invented: a long proposal\": waiting for the user's decision]");
      await page.getByRole("button", { name: "New chat", exact: true }).click();
      await expect(card).toHaveCount(0);
      await expect.poll(() => statusOf(page.request, id)).toBe("discarded");
    });
  });

  test("a turn the host refuses because the account changed ends the conversation and does not offer to resend it", async ({ page }) => {
    await acceptNotice(page);
    const message = "The ChatGPT account changed. Start a new chat.";
    const mock = await mockDesktopHost(page, { account: connectedAccount() });
    await page.goto("/#chat");
    await ask(page, "Question asked as the first account");
    await expect(page.getByRole("article", { name: "Answer" })).toHaveText("Invented answer.");
    // The sign-in changes behind the page's back (another window of Settings, or the host itself).
    mock.account = connectedAccount({ connectionId: "invented-connection-2", model: MODELS[1].id });
    mock.on["POST /api/assistant/turns"] = () => ({ sse: sse([{ type: "error", code: "not_connected", message }]) });
    await page.getByLabel("Your question").fill("A follow-up");
    await page.getByLabel("Your question").press("Enter");
    await expect(page.locator(".chat-message")).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveText(message);
    await expect(page.getByRole("button", { name: /Try again|Open Settings/ })).toHaveCount(0);
    expect(mock.sent("POST", "/api/assistant/turns").at(-1)?.body).toEqual({ history: [
      { role: "user", text: "Question asked as the first account" }, { role: "assistant", text: "Invented answer." },
    ], question: "A follow-up", connectionId: "invented-connection-1", turn: expect.any(Number), openProposals: [] });
    // The next question starts a new conversation under the new account, with none of the old messages.
    mock.on["POST /api/assistant/turns"] = () => ({ sse: sse([{ type: "text", delta: "Fresh answer." }, { type: "done" }]) });
    await expect(page.getByText("Answering with Invented Model B on your ChatGPT plan.")).toBeVisible();
    await ask(page, "Question for the new account");
    await expect(page.getByRole("article", { name: "Answer" })).toHaveText("Fresh answer.");
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(mock.sent("POST", "/api/assistant/turns").at(-1)?.body).toEqual({ history: [], question: "Question for the new account", connectionId: "invented-connection-2", turn: expect.any(Number), openProposals: [] });
  });
});
