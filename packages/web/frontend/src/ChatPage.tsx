import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { REQUEST_MARKER } from "./api";
import { loadAccount, useAccountEpoch } from "./assistant-account";
import { FormattedText } from "./FormattedText";
import type { AssistantAccount, ChatMessage, TurnErrorCode, TurnEvent } from "./host";

const NOTICE_KEY = "saldo-chat-notice";
// The version of the notice that was accepted. A change to what the notice means gets a new one, so it is shown again.
const NOTICE_VERSION = "3";
// The server resends history to the model on every turn, so only the most recent exchanges travel with a question.
const HISTORY_MESSAGES = 12;
const HISTORY_CHARS = 24_000;
// The longest question the server takes.
const MAX_QUESTION = 4_000;
const SUGGESTIONS = [
  "Where did most of my money go last month?",
  "How does this month's spending compare with last month?",
  "Which subscriptions and recurring payments do I have?",
  "How much do I owe on my credit cards right now?",
];

type Activity = { subject: string; status: "started" | "done" | "failed" };
type Entry =
  | { id: number; role: "user"; text: string }
  | { id: number; role: "assistant"; text: string; question: string; activity: Activity[]; state: "streaming" | "done" | "stopped" | "error"; error?: TurnErrorCode; message?: string };

// What a read tool looks at, said from the user's side. The tool's own name and arguments are never shown.
const TOOL_SUBJECTS: Array<[RegExp, string]> = [
  [/transaction/, "your transactions"], [/categor/, "your spending by category"], [/merchant/, "the places you spend"],
  [/card/, "your credit cards"], [/pix/, "your PIX transfers"], [/audit|spending/, "your spending"],
  [/portfolio|invest/, "your investments"], [/plan/, "your monthly plan"], [/query|sql|schema/, "the numbers in your ledger"],
  [/batch/, "your past corrections"], [/overview/, "an overview of your money"], [/status/, "how current your data is"],
];
const toolSubject = (name: string) => TOOL_SUBJECTS.find(([pattern]) => pattern.test(name.toLowerCase()))?.[1] ?? "your data";
const activityText = (item: Activity) => item.status === "started" ? `Looking at ${item.subject}…` : item.status === "done" ? `Looked at ${item.subject}` : `Could not read ${item.subject}`;

// What to say when the server sent no words of its own, and the step that fits each kind. Its words, when it sends them,
// are written for the user and tell apart cases one kind covers, such as a usage check that failed and a plan out of
// questions. Neither of those is retried at once, and a refused request is never resent as it was: it may be the
// conversation itself that is too long, which only a new chat fixes.
const ERRORS: Record<Exclude<TurnErrorCode, "cancelled">, { text: string; action?: "settings" | "retry" | "restart" }> = {
  quota: { text: "Your ChatGPT plan cannot take more questions right now. Try again later, or check Usage in ChatGPT's settings." },
  not_connected: { text: "Saldo is no longer signed in to ChatGPT. Sign in again in Settings.", action: "settings" },
  entitlement: { text: "Your ChatGPT plan does not include this. Chat needs a ChatGPT Plus or Pro plan.", action: "settings" },
  unavailable: { text: "ChatGPT could not answer just now. Try again.", action: "retry" },
  rejected: { text: "ChatGPT could not take this question. Rephrase it, or start a new chat and ask again.", action: "restart" },
  internal: { text: "Something went wrong and the answer could not be finished. Try again.", action: "retry" },
};
const ACCOUNT_CHANGED = "The ChatGPT account changed. Start a new chat.";
const CODES = new Set<string>(["not_connected", "quota", "entitlement", "unavailable", "cancelled", "rejected", "internal"]);

/** Reads a `text/event-stream` body: one `data: <json>` per event, events split by a blank line, comments ignored. */
async function* turnEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<TurnEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  const parse = (): TurnEvent | null => {
    const raw = data.join("\n"); data = [];
    try { const event = JSON.parse(raw); return event && typeof event.type === "string" ? event as TurnEvent : null; } catch { return null; }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line === "") { if (data.length) { const event = parse(); if (event) yield event; } }
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (done) break;
    }
    if (buffer.startsWith("data:")) data.push(buffer.slice(5).replace(/^ /, ""));
    if (data.length) { const event = parse(); if (event) yield event; }
  } finally { reader.releaseLock(); }
}

/** The completed exchanges before this question, newest kept, within a message and size budget. */
function historyFor(entries: Entry[]): ChatMessage[] {
  const pairs: ChatMessage[][] = [];
  entries.forEach((entry) => {
    if (entry.role === "assistant" && entry.text.trim() && (entry.state === "done" || entry.state === "stopped")) pairs.push([{ role: "user", text: entry.question }, { role: "assistant", text: entry.text }]);
  });
  const kept: ChatMessage[] = [];
  let size = 0;
  for (const pair of pairs.reverse()) {
    const length = pair[0].text.length + pair[1].text.length;
    if (kept.length + 2 > HISTORY_MESSAGES || size + length > HISTORY_CHARS) break;
    kept.unshift(...pair); size += length;
  }
  return kept;
}

const readNotice = () => { try { return localStorage.getItem(NOTICE_KEY) === NOTICE_VERSION; } catch { return false; } };

export function ChatPage({ active, onSettings }: { active: boolean; onSettings: () => void }) {
  const [account, setAccount] = useState<AssistantAccount | null>(null);
  const [accountError, setAccountError] = useState("");
  // Nothing is sent until the account has been asked since the page was last shown: it may have changed in Settings.
  const [confirmed, setConfirmed] = useState(false);
  const [accepted, setAccepted] = useState(readNotice);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [draft, setDraft] = useState("");
  const [streaming, setStreaming] = useState(false);
  const controller = useRef<AbortController | null>(null);
  // The account this conversation began under, as the host names it. Each turn says so, and the host refuses it under another.
  const bound = useRef<string | null>(null);
  const [changed, setChanged] = useState("");
  const nextId = useRef(1);
  const composer = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const visible = useRef(active);
  visible.current = active;
  // Each check of the account takes a number, and only the latest may change anything: an answer from an earlier visit,
  // which may describe another account, must not enable Send, and neither may its failure show as this visit's.
  const checks = useRef(0);
  const checkAccount = () => {
    const mine = ++checks.current;
    const latest = () => mine === checks.current;
    setAccountError(""); setConfirmed(false);
    loadAccount(latest).then((next) => { if (latest()) { setAccount(next); setConfirmed(true); } })
      .catch((error) => { if (latest()) setAccountError(error instanceof Error ? error.message : "unknown error"); });
  };
  // The page stays mounted while hidden, so the account is asked again on each return. Leaving ends any check still out.
  useEffect(() => { if (active) checkAccount(); else { checks.current++; setConfirmed(false); } }, [active]);
  useEffect(() => () => controller.current?.abort(), []);
  // A different account, or none, ends the conversation: its messages, the draft and any answer still arriving.
  const epoch = useAccountEpoch();
  const conversationEpoch = useRef(epoch);
  useEffect(() => {
    if (conversationEpoch.current === epoch) return;
    conversationEpoch.current = epoch;
    controller.current?.abort(); setEntries([]); setDraft(""); bound.current = null;
  }, [epoch]);
  // Follow the answer as it grows, unless the reader has scrolled up to read something earlier.
  useLayoutEffect(() => { if (active && pinned.current && log.current) log.current.scrollTop = log.current.scrollHeight; }, [entries, active]);
  const ready = Boolean(account?.connected && accepted && confirmed);
  useEffect(() => { if (ready && active) composer.current?.focus(); }, [ready, active]);

  // Whether the host now names another account, or none, than the conversation began under. If so the page learns it too.
  const accountMoved = async (connectionId: string) => {
    const next = await loadAccount().catch(() => null);
    if (!next || (next.connected && next.connectionId === connectionId)) return false;
    checkAccount();
    return true;
  };
  const update = (id: number, change: (entry: Extract<Entry, { role: "assistant" }>) => Extract<Entry, { role: "assistant" }>) =>
    setEntries((list) => list.map((entry) => entry.id === id && entry.role === "assistant" ? change(entry) : entry));
  const ask = async (text: string, base: Entry[] = entries) => {
    const question = text.trim();
    if (!question || controller.current || !ready) return;
    const history = historyFor(base);
    if (!base.length || !bound.current) bound.current = account?.connectionId ?? null;
    const connectionId = bound.current;
    setChanged("");
    const askedId = nextId.current++;
    const id = nextId.current++;
    setEntries([...base, { id: askedId, role: "user", text: question }, { id, role: "assistant", text: "", question, activity: [], state: "streaming" }]);
    setDraft(""); setStreaming(true); pinned.current = true;
    const abort = new AbortController();
    controller.current = abort;
    const fail = (code: TurnErrorCode, message?: unknown) => update(id, (entry) => code === "cancelled" ? { ...entry, state: "stopped" }
      : { ...entry, state: "error", error: code, ...(typeof message === "string" && message.trim() ? { message: message.trim() } : {}) });
    try {
      const response = await fetch("/api/assistant/turns", {
        method: "POST", cache: "no-store", signal: abort.signal,
        headers: { ...REQUEST_MARKER, "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ history, question, ...(connectionId ? { connectionId } : {}) }),
      });
      if (!response.ok || !response.body) {
        // Before the stream opens the server answers only with a request error; one about the question is its own text.
        const body = await response.json().catch(() => ({}));
        if (response.status === 400 && body?.code === "VALIDATION_ERROR" && typeof body.error === "string") fail("rejected", body.error);
        else fail("unavailable");
        return;
      }
      let ended = false;
      for await (const event of turnEvents(response.body)) {
        if (event.type === "text") update(id, (entry) => ({ ...entry, text: entry.text + event.delta }));
        else if (event.type === "tool") {
          const subject = toolSubject(event.name);
          update(id, (entry) => {
            const activity = [...entry.activity];
            let open = activity.length - 1;
            while (open >= 0 && !(activity[open].subject === subject && activity[open].status === "started")) open--;
            if (event.status !== "started" && open >= 0) activity[open] = { subject, status: event.status };
            else if (event.status === "started" && activity.at(-1)?.subject === subject && activity.at(-1)?.status !== "started") activity[activity.length - 1] = { subject, status: "started" };
            else activity.push({ subject, status: event.status });
            return { ...entry, activity };
          });
        } else if (event.type === "done") { ended = true; update(id, (entry) => ({ ...entry, state: "done" })); }
        else if (event.type === "error") {
          ended = true;
          // Refused because the account is not the one the conversation began under: the conversation cannot go on.
          if (event.code === "not_connected" && connectionId && await accountMoved(connectionId)) { setEntries([]); setDraft(""); bound.current = null; setChanged(event.message || ACCOUNT_CHANGED); }
          else fail(CODES.has(event.code) ? event.code : "internal", CODES.has(event.code) ? event.message : undefined);
        }
        if (ended) break;
      }
      // A stream that closes without its last event was cut off, so the answer may be incomplete.
      if (!ended) fail(abort.signal.aborted ? "cancelled" : "unavailable");
    } catch {
      fail(abort.signal.aborted ? "cancelled" : "unavailable");
    } finally {
      controller.current = null; setStreaming(false);
      if (visible.current) composer.current?.focus();
    }
  };
  const stop = () => controller.current?.abort();
  const newChat = (question = "") => { controller.current?.abort(); setEntries([]); bound.current = null; setChanged(""); setDraft(question); composer.current?.focus(); };
  const retry = (entry: Extract<Entry, { role: "assistant" }>) => {
    const index = entries.findIndex((item) => item.id === entry.id);
    void ask(entry.question, entries.slice(0, Math.max(0, index - 1)));
  };
  const accept = () => { try { localStorage.setItem(NOTICE_KEY, NOTICE_VERSION); } catch { /* the notice shows again next time */ } setAccepted(true); };
  const submit = (event: FormEvent) => { event.preventDefault(); void ask(draft); };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void ask(draft); }
  };

  if (!account || accountError) return accountError
    ? <div className="empty error"><h2>Couldn’t check the ChatGPT account</h2><p>{accountError}</p><button type="button" className="secondary" onClick={checkAccount}>Try again</button></div>
    : <div className="loading" role="status"><span /><p>Checking your ChatGPT account…</p></div>;
  if (!account.connected) return <section className="card chat-gate" aria-labelledby="chat-gate-title">
    <h2 id="chat-gate-title">Connect ChatGPT to start chatting</h2>
    <p>Chat answers questions about your money using your own ChatGPT Plus or Pro plan. {account.busy ? "A sign-in is still open in your browser: finish it there, or check Settings." : "Connect your ChatGPT account in Settings first."}</p>
    {account.message && <p className="settings-note">{account.message}</p>}
    <div className="form-actions"><button type="button" className="primary" onClick={onSettings}>Open Settings</button></div>
  </section>;
  if (!accepted) return <section className="card chat-gate chat-notice" aria-labelledby="chat-notice-title">
    <h2 id="chat-notice-title">Before your first question</h2>
    <ul>
      <li>What you type is sent to OpenAI exactly as you type it, under your own ChatGPT account, with the recent messages of this chat. Nothing you type is masked.</li>
      <li>The assistant chooses which of Saldo's read-only lookups to use. The figures and transaction details they find are sent to OpenAI with names and identifiers, such as people, account numbers and document numbers, masked by an automatic filter. The filter can miss some.</li>
      <li>The assistant can search your transactions for a name you never typed. OpenAI can learn whether any of your transactions match that name, even though the name is masked in what Saldo sends back. Even a search that finds nothing returns the names of your accounts and categories.</li>
      <li>The assistant can only read. It cannot change anything in Saldo or at your bank.</li>
      <li>Chats are not saved. Quitting Saldo or starting a new chat clears them.</li>
      <li>Answers can be wrong. Check important figures in the other pages.</li>
    </ul>
    <div className="form-actions"><button type="button" className="primary" onClick={accept}>I understand, start chatting</button></div>
  </section>;

  const model = account.models.find((item) => item.id === account.model)?.label;
  return <div className="chat-page">
    <div className="chat-toolbar">
      <p>{model ? `Answering with ${model} on your ChatGPT plan.` : "Answering with your ChatGPT plan."} The assistant can only read your data.</p>
      <button type="button" className="secondary" onClick={() => newChat()} disabled={!entries.length && !streaming}>New chat</button>
    </div>
    <div ref={log} className="chat-log" role="log" aria-label="Conversation" onScroll={(e) => { const el = e.currentTarget; pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
      {!entries.length && changed && <p className="chat-error" role="alert">{changed}</p>}
      {!entries.length && <div className="chat-empty">
        <h2>Ask about your money</h2>
        <p>For example:</p>
        <div className="chat-suggestions">{SUGGESTIONS.map((text) => <button key={text} type="button" className="secondary" onClick={() => ask(text)} disabled={!ready}>{text}</button>)}</div>
      </div>}
      {entries.map((entry) => entry.role === "user"
        ? <div key={entry.id} className="chat-message user"><span className="sr-only">You asked: </span>{entry.text}</div>
        : <article key={entry.id} className="chat-message assistant" aria-busy={entry.state === "streaming"} aria-label="Answer">
          {entry.activity.length > 0 && <ul className="chat-activity" aria-label="What the assistant looked at">
            {entry.activity.map((item, index) => <li key={index} className={item.status}>{activityText(item)}</li>)}
          </ul>}
          {entry.text ? <div className="chat-text"><FormattedText text={entry.text} /></div>
            : entry.state === "streaming" && !entry.activity.some((item) => item.status === "started") && <p className="chat-thinking">Thinking…</p>}
          {entry.state === "stopped" && <p className="chat-stopped">Stopped.</p>}
          {entry.state === "error" && entry.error && entry.error !== "cancelled" && <div className="chat-error" role="alert">
            <p>{entry.message ?? ERRORS[entry.error].text}</p>
            {ERRORS[entry.error].action === "settings" && <button type="button" className="secondary" onClick={onSettings}>Open Settings</button>}
            {ERRORS[entry.error].action === "retry" && <button type="button" className="secondary" onClick={() => retry(entry)} disabled={streaming || !ready}>Try again</button>}
            {ERRORS[entry.error].action === "restart" && <button type="button" className="secondary" onClick={() => newChat(entry.question)} disabled={streaming}>Start a new chat</button>}
          </div>}
        </article>)}
    </div>
    <p className="sr-only" role="status">{streaming ? "Writing the answer…" : ""}</p>
    <form className="chat-composer" onSubmit={submit}>
      <label htmlFor="chat-question" className="sr-only">Your question</label>
      <textarea id="chat-question" ref={composer} rows={2} maxLength={MAX_QUESTION} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey}
        placeholder="Ask about your spending, cards or plan. Enter sends, Shift+Enter starts a new line." />
      {streaming
        ? <button type="button" className="secondary" onClick={stop} aria-label="Stop the answer">Stop</button>
        : <button type="submit" className="primary" disabled={!draft.trim() || !ready}>Send</button>}
    </form>
  </div>;
}
