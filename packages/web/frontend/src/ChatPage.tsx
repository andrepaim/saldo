import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { api, REQUEST_MARKER } from "./api";
import { loadAccount, useAccountEpoch } from "./assistant-account";
import { takeChatRequest, useChatRequest } from "./chat-request";
import { FormattedText } from "./FormattedText";
import type { AssistantAccount, ChatMessage, TurnErrorCode, TurnEvent } from "./host";
import { ProposalCard, type ProposalState, type ProposalStatus } from "./ProposalCard";

const NOTICE_KEY = "saldo-chat-notice";
// The version of the notice that was accepted. A change to what the notice means gets a new one, so it is shown again.
const NOTICE_VERSION = "11";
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
  "Help me categorize my uncategorized transactions from last month.",
];

/** `person`: a web lookup that searched the name of a person the user paid, not a card purchase's merchant. */
type Activity = { subject: string; status: "started" | "done" | "failed" | "declined"; person?: boolean };
type Source = { title: string; url: string };
// `proposals`: the change batches the assistant drafted in this answer, by ID, in the order it drafted them. `sources`:
// the pages its web lookups cited, as the host sent them and this page checked them.
type Entry =
  | { id: number; role: "user"; text: string }
  | { id: number; role: "assistant"; text: string; question: string; activity: Activity[]; proposals: string[]; sources: Source[]; state: "streaming" | "done" | "stopped" | "error"; error?: TurnErrorCode; message?: string };
type Assistant = Extract<Entry, { role: "assistant" }>;
type Decisions = Map<string, ProposalState>;

// What a read tool looks at, said from the user's side. The tool's own name and arguments are never shown.
const TOOL_SUBJECTS: Array<[RegExp, string]> = [
  [/transaction/, "your transactions"], [/categor/, "your spending by category"], [/merchant/, "the places you spend"],
  [/card/, "your credit cards"], [/pix/, "your PIX transfers"], [/audit|spending/, "your spending"],
  [/portfolio|invest/, "your investments"], [/plan/, "your monthly plan"], [/query|sql|schema/, "the numbers in your ledger"],
  [/batch/, "your past corrections"], [/rule/, "what Saldo remembers"], [/overview/, "an overview of your money"], [/status/, "how current your data is"],
  [/company/, "the public company registry"],
];
// Drafting a proposal is the one call that is not a lookup, and the web lookup the one that is not about the ledger
// (checked before the registry's /company/, which its name also matches).
const PROPOSING = "a proposal", WEB = "the web";
const toolSubject = (name: string) => /propos/i.test(name) ? PROPOSING : /web/i.test(name) ? WEB : TOOL_SUBJECTS.find(([pattern]) => pattern.test(name.toLowerCase()))?.[1] ?? "your data";
const activityText = (item: Activity) => item.subject === PROPOSING
  ? item.status === "started" ? "Preparing a proposal…" : item.status === "done" ? "Prepared a proposal" : "Could not prepare a proposal"
  : item.subject === WEB
    ? item.status === "started" ? "Looking on the web for what a company is…"
      : item.status === "declined" ? "Did not search the web: Saldo does not search this transaction"
      : item.person ? item.status === "done" ? "Searched the web for the name of the person you paid" : "Could not search the web for the name of the person you paid"
      : item.status === "done" ? "Looked on the web for what a company is" : "Could not look on the web for what a company is"
    : item.status === "started" ? `Looking at ${item.subject}…` : item.status === "done" || item.status === "declined" ? `Looked at ${item.subject}` : `Could not read ${item.subject}`;

// The most sources one answer lists: five lookups of five sources each.
const MAX_SOURCES = 25;
/** A source the page may list and open: an https address with no credentials, of bounded length, and a short title
 * (the host when there is none). Anything else in the event is ignored. */
function checkedSource(value: unknown): Source | null {
  const item = value && typeof value === "object" ? value as { title?: unknown; url?: unknown } : {};
  if (typeof item.url !== "string" || item.url.length > 500) return null;
  try {
    const url = new URL(item.url);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    const title = typeof item.title === "string" ? item.title.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 120) : "";
    return { title: title || url.hostname, url: url.href };
  } catch { return null; }
}
const host = (url: string) => { try { return new URL(url).hostname; } catch { return ""; } };

// What the model is told, in a later turn, became of each proposal: later turns resend text only.
const OUTCOMES: Record<ProposalStatus, string> = { draft: "waiting for the user's decision", applied: "applied by the user", undone: "applied, then undone by the user", discarded: "discarded by the user" };
const DECIDED = new Set<ProposalStatus>(["applied", "undone", "discarded"]);
const UNFINISHED = "discarded because the answer did not finish";
const CROWDED = "discarded because too many proposals were waiting for a decision";
/** What became of a proposal's rules, for its line: what the model taught the ledger, and what undo took back. */
function rulesText({ rules }: ProposalState, outcome: string) {
  if (!rules.length) return "";
  const one = rules.length === 1, listed = rules.map((rule) => rule.text).join("; ");
  if (outcome === OUTCOMES.applied) return `. It added ${one ? "a rule that also applies" : `${rules.length} rules that also apply`} to future transactions: ${listed}`;
  if (outcome === OUTCOMES.undone) {
    // A rule deleted before Undo is not one Undo removed: it is told apart, as the card does.
    const texts = (kept: (rule: ProposalState["rules"][number]) => boolean) => rules.filter(kept).map((rule) => rule.text);
    const left = texts((rule) => rule.undo === "changed"), deleted = texts((rule) => rule.undo === "deleted");
    const removed = texts((rule) => rule.undo !== "changed" && rule.undo !== "deleted");
    const undo = left.length ? `Undo left ${left.length === 1 ? "a rule" : `${left.length} rules`} the user had changed: ${left.join("; ")}${removed.length ? `; and removed: ${removed.join("; ")}` : ""}`
      : !removed.length ? "" : removed.length === rules.length ? `Undo removed ${one ? "its rule" : `its ${rules.length} rules`}: ${listed}`
      : `Undo removed ${removed.length === 1 ? "a rule" : `${removed.length} rules`}: ${removed.join("; ")}`;
    const gone = !deleted.length ? "" : `${one ? "Its rule" : deleted.length === 1 ? "A rule" : `${deleted.length} rules`} had already been deleted: ${deleted.join("; ")}`;
    return `. ${[undo, gone].filter(Boolean).join(". ")}`;
  }
  if (outcome === OUTCOMES.draft) return `. Applying it would add ${one ? "a rule" : `${rules.length} rules`} for future transactions: ${listed}`;
  return `. ${one ? "Its rule was" : `Its ${rules.length} rules were`} not added`;
}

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

/** An answer's text as it is resent: what it said, then a line for each of its proposals saying what became of it. An
 * answer that was stopped or failed discards its undecided proposals, which the person did not choose. */
function answerText(entry: Assistant, decisions: Decisions, crowded: ReadonlySet<string>) {
  const lines = entry.proposals.map((id) => {
    const known = decisions.get(id);
    const outcome = crowded.has(id) && known?.status !== "applied" && known?.status !== "undone" ? CROWDED
      : entry.state === "done" ? OUTCOMES[known?.status ?? "draft"] : known?.status === "applied" || known?.status === "undone" ? OUTCOMES[known.status] : UNFINISHED;
    return `[Proposal${known ? ` "${known.title}"` : ""}: ${outcome}${known ? rulesText(known, outcome) : ""}]`;
  });
  return [entry.text.trim(), ...lines].filter(Boolean).join("\n\n");
}

/** The completed exchanges before this question, newest kept, within a message and size budget. An answer that
 * drafted a proposal counts even if it did not finish, so the model hears what became of the proposal. */
function historyFor(entries: Entry[], decisions: Decisions, crowded: ReadonlySet<string>): ChatMessage[] {
  const pairs: ChatMessage[][] = [];
  entries.forEach((entry) => {
    if (entry.role !== "assistant" || entry.state === "streaming" || !(entry.state === "done" || entry.state === "stopped" || entry.proposals.length)) return;
    const text = answerText(entry, decisions, crowded);
    if (text) pairs.push([{ role: "user", text: entry.question }, { role: "assistant", text }]);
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

/** The undecided proposals the page shows, oldest first: those of finished answers that the person has not decided on
 * and the page has not discarded to make room (`crowded`). A turn and a sweep send them so the server keeps their
 * drafts and discards any other this run made, such as one whose event never reached the page. The list is never
 * longer than the server takes, MAX_OPEN_PROPOSALS in packages/web/src/host-turns.ts (this page is built on its own
 * and cannot import it: change both together): before a new proposal would make more cards than that wait for a
 * decision, the page discards the oldest, so every card that offers Apply is on the list. */
const MAX_SHOWN_PROPOSALS = 100;
const undecided = (id: string, decisions: Decisions, crowded: ReadonlySet<string>) => {
  const status = decisions.get(id)?.status;
  return !crowded.has(id) && (!status || status === "draft");
};
function shownProposals(entries: Entry[], decisions: Decisions, crowded: ReadonlySet<string>): string[] {
  return entries.flatMap((entry) => entry.role === "assistant" && entry.state === "done" ? entry.proposals.filter((id) => undecided(id, decisions, crowded)) : []);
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
  // What each proposal of this conversation has become, as its card last read it from the ledger.
  const decisions = useRef<Decisions>(new Map());
  // The undecided proposals the page discarded to stay within MAX_SHOWN_PROPOSALS. The ref is read when a list is
  // made, the state when the cards are drawn: each such card discards its draft and says why.
  const crowdedIds = useRef(new Set<string>());
  const [crowded, setCrowded] = useState<ReadonlySet<string>>(crowdedIds.current);
  const crowd = (ids: string[]) => { for (const id of ids) crowdedIds.current.add(id); setCrowded(new Set(crowdedIds.current)); };
  // Each turn request takes a number, higher than any this page sent before; a sweep names the last one, so the server
  // discards only drafts of turns the page knew of when it made the list. Counting from the time the page loaded keeps
  // the numbers of a page reloaded later above every number the page before it used.
  const turns = useRef(0);
  if (!turns.current) turns.current = Date.now();
  const current = useRef(entries);
  current.current = entries;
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
  // Messages leaving the page take their undecided proposals with them: each is discarded, best effort, so drafts
  // nobody can see any more do not pile up in the ledger. One already decided is left as it is (the server refuses).
  const discard = (id: string) => { void api(`/api/change-batches/${encodeURIComponent(id)}/discard`, { method: "POST" }).catch(() => undefined); };
  const forget = (gone: Entry[]) => {
    for (const entry of gone) if (entry.role === "assistant") for (const id of entry.proposals) {
      const status = decisions.current.get(id)?.status;
      decisions.current.delete(id); crowdedIds.current.delete(id);
      if (!status || !DECIDED.has(status)) discard(id);
    }
  };
  // Each conversation has a number. A proposal that arrives for one already cleared (an event read just before its
  // answer was stopped) has no card to be decided on, so it is discarded too.
  const conversation = useRef(0);
  // With no question to send (Stop, New chat, another account), the server is still told which proposals the page
  // shows, so a draft whose event never reached it is discarded now. Best effort.
  const sweep = (shown: string[]) => {
    void api("/api/assistant/proposals/sweep", { method: "POST", body: JSON.stringify({ openProposals: shown, through: turns.current }) }).catch(() => undefined);
  };
  // `swept`: false when a question follows at once, whose turn names the proposals shown itself.
  const clear = (swept = true) => {
    controller.current?.abort(); forget(current.current); conversation.current++; setEntries([]); bound.current = null;
    if (swept) sweep([]);
  };
  // A different account, or none, ends the conversation: its messages, the draft and any answer still arriving.
  const epoch = useAccountEpoch();
  const conversationEpoch = useRef(epoch);
  useEffect(() => {
    if (conversationEpoch.current === epoch) return;
    conversationEpoch.current = epoch;
    clear(); setDraft("");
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
  const update = (id: number, change: (entry: Assistant) => Assistant) =>
    setEntries((list) => list.map((entry) => entry.id === id && entry.role === "assistant" ? change(entry) : entry));
  const ask = async (text: string, base: Entry[] = entries) => {
    const question = text.trim();
    if (!question || controller.current || !ready) return;
    const history = historyFor(base, decisions.current, crowdedIds.current);
    if (!base.length || !bound.current) bound.current = account?.connectionId ?? null;
    const connectionId = bound.current;
    setChanged("");
    const mine = conversation.current;
    const askedId = nextId.current++;
    const id = nextId.current++;
    setEntries([...base, { id: askedId, role: "user", text: question }, { id, role: "assistant", text: "", question, activity: [], proposals: [], sources: [], state: "streaming" }]);
    setDraft(""); setStreaming(true); pinned.current = true;
    const abort = new AbortController();
    controller.current = abort;
    // The proposals this answer drafted, as their events arrive.
    const drafted: string[] = [];
    const fail = (code: TurnErrorCode, message?: unknown) => update(id, (entry) => code === "cancelled" ? { ...entry, state: "stopped" }
      : { ...entry, state: "error", error: code, ...(typeof message === "string" && message.trim() ? { message: message.trim() } : {}) });
    try {
      const response = await fetch("/api/assistant/turns", {
        method: "POST", cache: "no-store", signal: abort.signal,
        headers: { ...REQUEST_MARKER, "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ history, question, ...(connectionId ? { connectionId } : {}), turn: ++turns.current, openProposals: shownProposals(base, decisions.current, crowdedIds.current) }),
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
            // A result closes the latest call of its kind still open. The host runs calls one after another, so a web
            // lookup's start always opens a line of its own: a later lookup never takes over an earlier one's result.
            // Other repeated lookups share one line.
            // Only a web lookup's result may say it searched a person's name; anything else in the event is ignored.
            const person = subject === WEB && event.status !== "started" && event.about === "person";
            if (event.status !== "started" && open >= 0) activity[open] = { subject, status: event.status, ...(person ? { person } : {}) };
            else if (event.status === "started" && subject !== WEB && activity.at(-1)?.subject === subject && activity.at(-1)?.status !== "started") activity[activity.length - 1] = { subject, status: "started" };
            else activity.push({ subject, status: event.status, ...(person ? { person } : {}) });
            return { ...entry, activity };
          });
        } else if (event.type === "proposal") {
          // Only an ID: the card reads the proposal from the ledger. Anything else in the event is ignored.
          const batchId = typeof event.batchId === "string" ? event.batchId.trim() : "";
          if (batchId && mine !== conversation.current) discard(batchId);
          else if (batchId && !drafted.includes(batchId)) {
            // Room for its card first: the oldest cards still waiting go, so no more than the server takes wait at once.
            const waiting = [...shownProposals(base, decisions.current, crowdedIds.current), ...drafted.filter((other) => undecided(other, decisions.current, crowdedIds.current))];
            if (waiting.length >= MAX_SHOWN_PROPOSALS) crowd(waiting.slice(0, waiting.length - MAX_SHOWN_PROPOSALS + 1));
            drafted.push(batchId);
            update(id, (entry) => ({ ...entry, proposals: [...entry.proposals, batchId] }));
          }
        } else if (event.type === "sources") {
          const sources = Array.isArray(event.sources) ? event.sources.map(checkedSource).filter((source): source is Source => source !== null) : [];
          if (sources.length) update(id, (entry) => {
            const listed = [...entry.sources];
            for (const source of sources) if (listed.length < MAX_SOURCES && !listed.some((other) => other.url === source.url)) listed.push(source);
            return { ...entry, sources: listed };
          });
        } else if (event.type === "done") { ended = true; update(id, (entry) => ({ ...entry, state: "done" })); }
        else if (event.type === "error") {
          ended = true;
          // Refused because the account is not the one the conversation began under: the conversation cannot go on.
          if (event.code === "not_connected" && connectionId && await accountMoved(connectionId)) { clear(); setDraft(""); setChanged(event.message || ACCOUNT_CHANGED); }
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
  // Stopping an answer also discards its undecided proposals: the server does, and so does each card (ProposalCard).
  const stop = () => { controller.current?.abort(); sweep(shownProposals(current.current, decisions.current, crowdedIds.current)); };
  const newChat = (question = "") => { clear(); setChanged(""); setDraft(question); composer.current?.focus(); };
  const retry = (entry: Assistant) => {
    const index = entries.findIndex((item) => item.id === entry.id), kept = Math.max(0, index - 1);
    if (controller.current || !ready) return;
    forget(entries.slice(kept));
    void ask(entry.question, entries.slice(0, kept));
  };
  const onProposal = (id: string, state: ProposalState) => { decisions.current.set(id, state); };

  // A question another page handed over starts a new conversation once Chat can send: shown, signed in, past the
  // notice, the account checked. An answer still arriving is stopped first, and the request is sent when it has ended.
  // Leaving the page before then drops the request; it was asked for in the context of the page left behind.
  const request = useChatRequest();
  useEffect(() => {
    if (!request || !active || !ready) return;
    if (controller.current) { controller.current.abort(); return; }
    takeChatRequest(request.nonce);
    clear(false); setChanged("");
    void ask(request.text, []);
  }, [request, active, ready, streaming]);
  const shown = useRef(active);
  useEffect(() => {
    if (shown.current && !active && request) takeChatRequest(request.nonce);
    shown.current = active;
  }, [active]);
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
      <li>To answer, Saldo sends the relevant transactions to ChatGPT as they are stored, including the names of people and companies, descriptions and amounts. Nothing is hidden or replaced: whatever your bank wrote in a description, such as a document number or a PIX key, is sent too.</li>
      <li>The assistant chooses which of Saldo's read-only lookups to use, so it can read transactions you did not ask about, and the names of your accounts and categories.</li>
      <li>To find out what a company is, Saldo may look up its CNPJ in a public company registry (Minha Receita, at minhareceita.org). Only the CNPJ is sent, never a person's CPF, a name or an amount.</li>
      <li>To find out what a business is, Saldo may also ask ChatGPT to search the web for one name. For a credit card purchase, that is the merchant's name as your card statement writes it, without an instalment number. The card network or the merchant writes that name and Saldo does not check it, so it is sent as written, with anything they put in it, such as a number, a date or an amount. Saldo may also send the name of a person you paid by PIX or transfer, as your bank wrote it, to find out whether a business trades under that name: never their CPF, never a name with a digit in it, and never your own name, which Saldo tells by your CPF and by the names it knows as yours. Many people share a name, so that answer may be about someone else, and the assistant should ask you before categorizing on it. Money you received is never searched, and Saldo skips a payment it can tell is a transfer between your own accounts, a bill, a cash withdrawal, a fee or a refund. Apart from that one name, nothing is sent in the search: not the amount, date, account, category or description Saldo keeps for the payment, nor anything else from your ledger. Any number in the answer long enough to be a CPF is left out, and an answer or source that mentions the word CPF is not used, so no CPF comes back.</li>
      <li>Your Pluggy keys, your ChatGPT sign-in and the raw records from your bank are never given to the assistant.</li>
      <li>The assistant cannot change anything by itself. It can propose category corrections, which appear in the chat: nothing changes until you press Apply, and an applied proposal can be undone. Applying a proposal can also save a rule that categorizes matching transactions from then on, new ones included. Nothing at your bank ever changes.</li>
      <li>Chats are not saved. Quitting Saldo or starting a new chat clears them.</li>
      <li>Answers can be wrong. Check important figures in the other pages.</li>
    </ul>
    <div className="form-actions"><button type="button" className="primary" onClick={accept}>I understand, start chatting</button></div>
  </section>;

  const model = account.models.find((item) => item.id === account.model)?.label;
  return <div className="chat-page">
    <div className="chat-toolbar">
      <p>{model ? `Answering with ${model} on your ChatGPT plan.` : "Answering with your ChatGPT plan."} The assistant cannot change anything by itself: it can propose category corrections, which change nothing until you apply them.</p>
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
          {entry.sources.length > 0 && <section className="chat-sources" aria-label="Sources">
            <h3>Sources</h3>
            {/* Opened by the desktop app in the system browser (https only); the app window itself never navigates. */}
            <ul>{entry.sources.map((source) => <li key={source.url}>
              <a href={source.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{source.title}</a> <span className="chat-source-host">{host(source.url)}</span>
            </li>)}</ul>
            <p>From a web lookup: web pages can be wrong.</p>
          </section>}
          {entry.proposals.map((id) => <ProposalCard key={id} id={id} onState={onProposal}
            closed={crowded.has(id) ? "crowded" : entry.state === "stopped" || entry.state === "error" ? "stopped" : undefined} />)}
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
        placeholder="Ask about your spending, income or cards. Enter sends, Shift+Enter starts a new line." />
      {streaming
        ? <button type="button" className="secondary" onClick={stop} aria-label="Stop the answer">Stop</button>
        : <button type="submit" className="primary" disabled={!draft.trim() || !ready}>Send</button>}
    </form>
  </div>;
}
