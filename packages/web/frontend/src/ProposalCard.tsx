import { useEffect, useId, useRef, useState } from "react";
import { api } from "./api";
import { day, moneyLabel } from "./format";
import { ledgerChanged } from "./ledger-version";

// A proposal the assistant drafted, as the ledger holds it. Everything shown comes from the change batch this window
// reads from the local API, unredacted, never from the model's text: the person approves what will actually change.

export type ProposalStatus = "draft" | "applied" | "undone" | "discarded";
export type ProposalState = { title: string; status: ProposalStatus };

type Decision = { category?: unknown; classification?: unknown; excludeFromSpending?: unknown };
// `currency`: the amount's own, as the server stored it with the draft (the transaction's, else its account's).
type Item = { transactionId: string; preview: { date?: unknown; description?: unknown; amount?: unknown; currency?: unknown; before?: Decision; after?: Decision } };
// `pendingCategories`: the categories applying this draft would create now, as the server finds them with the lookup
// Apply itself uses. `createdCategories`: once applied, the ones it created.
type Batch = { id: string; title: string; status: ProposalStatus; createdCategories: string[]; pendingCategories: string[]; items: Item[] };
type Action = "apply" | "undo" | "discard";

// More rows than this fold away behind "Show all"; the list scrolls inside the card either way.
const FOLDED_ROWS = 6;
const CLASSIFICATIONS: Record<string, string> = {
  expense: "Expense", income: "Income", internal_transfer: "Internal transfer", investment: "Investment", debt_payment: "Credit card payment", other: "Other",
};
const FIELDS: Array<{ key: keyof Decision; label: string; show: (value: unknown) => string }> = [
  { key: "category", label: "Category", show: (value) => typeof value === "string" && value ? value : "Uncategorized" },
  { key: "classification", label: "Type", show: (value) => CLASSIFICATIONS[String(value)] ?? String(value ?? "") },
  { key: "excludeFromSpending", label: "Counts as spending", show: (value) => value ? "No" : "Yes" },
];
const STATUS: Record<ProposalStatus, string> = {
  draft: "Waiting for your decision. Nothing has changed yet.",
  applied: "Applied. You can undo it.",
  undone: "Undone. These transactions are back as they were.",
  discarded: "Discarded. Nothing was changed.",
};
// Why a card the page closed is discarded: its answer stopped or failed, or too many proposals were waiting at once.
type Closed = "stopped" | "crowded";
const CLOSING: Record<Closed, string> = {
  stopped: "The answer stopped, so this proposal is being discarded. Nothing has changed.",
  crowded: "Too many proposals are waiting for a decision, so this older one is being discarded. Nothing has changed.",
};
const CROWDED = "Discarded, because too many proposals were waiting for a decision. Nothing was changed.";
const DONE: Record<Action, string> = { apply: "Proposal applied.", undo: "Proposal undone.", discard: "Proposal discarded." };

const text = (value: unknown) => typeof value === "string" ? value : value == null ? "" : String(value);
// An amount in its own currency; a preview that names none gets no symbol rather than a guessed one.
const amountOf = ({ preview }: Item) => typeof preview.amount !== "number" ? ""
  : typeof preview.currency === "string" && preview.currency ? moneyLabel(preview.amount, preview.currency) : preview.amount.toFixed(2);
const changesOf = (item: Item) => FIELDS.filter(({ key }) => item.preview.before?.[key] !== item.preview.after?.[key]);

/** `closed`: the page no longer offers a decision on this proposal, because the answer it came with was stopped or
 * failed ("stopped"; the server discards such an answer's drafts itself), or to keep the cards waiting for a decision
 * within the number the server takes ("crowded"). The card discards it, best effort, so it never offers Apply on a batch
 * the server has let go or the page no longer names. */
export function ProposalCard({ id, onState, closed }: { id: string; onState: (id: string, state: ProposalState) => void; closed?: Closed }) {
  const [batch, setBatch] = useState<Batch | null>(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<Action | null>(null);
  const [announced, setAnnounced] = useState("");
  const [expanded, setExpanded] = useState(false);
  const heading = useId();
  const undoButton = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const moveFocus = useRef<Action | null>(null);
  // Each request that reads the batch takes a number, and only the latest one's answer is shown: an earlier read
  // must not put back a draft's buttons after a later one found it decided.
  const reads = useRef(0);
  const latest = (request: Promise<Batch>) => {
    const mine = ++reads.current;
    return request.then((next) => { if (mine === reads.current) setBatch(next); return next; });
  };
  const url = `/api/change-batches/${encodeURIComponent(id)}`;

  const load = () => {
    setLoadError("");
    latest(api<Batch>(url)).catch((failure: Error) => setLoadError(failure.message));
  };
  useEffect(load, [id]);
  // A discard the server refuses (it discarded the draft first, or the person applied it) still ends with the card
  // showing what the ledger holds.
  useEffect(() => {
    if (closed) latest(api<Batch>(`${url}/discard`, { method: "POST" })).catch(() => latest(api<Batch>(url))).catch(() => undefined);
  }, [closed]);
  useEffect(() => { if (batch) onState(id, { title: batch.title, status: batch.status }); }, [batch]);
  // After a decision its button is gone: keep the keyboard where the next step is.
  useEffect(() => {
    if (!moveFocus.current || busy) return;
    (moveFocus.current === "apply" ? undoButton.current : title.current)?.focus();
    moveFocus.current = null;
  }, [batch, busy]);

  const act = async (action: Action) => {
    setBusy(action); setError(""); setAnnounced("");
    try {
      await latest(api<Batch>(`${url}/${action}`, { method: "POST" }));
      setAnnounced(DONE[action]); moveFocus.current = action;
      if (action !== "discard") ledgerChanged();
    } catch (failure) {
      // The server's own words: it says why, such as a transaction that changed after the proposal was made. The
      // proposal may have been decided elsewhere meanwhile, so the card shows what the ledger holds now.
      setError(failure instanceof Error ? failure.message : "The request failed.");
      latest(api<Batch>(url)).catch(() => undefined);
    } finally { setBusy(null); }
  };

  if (!batch) return <section className="chat-proposal" aria-label="Proposed corrections" aria-busy={!loadError}>
    {loadError
      ? <div className="chat-error" role="alert"><p>Couldn’t load this proposal: {loadError}</p><button type="button" className="secondary" onClick={load}>Try again</button></div>
      : <p className="chat-thinking">Loading the proposal…</p>}
  </section>;

  // A draft is decided here only while its answer is still going or has finished.
  const open = batch.status === "draft" && !closed;
  // Which categories are new is the server's to say, never this page's: a draft, the ones applying would create; an
  // applied batch, the ones it created.
  const created = open ? batch.pendingCategories : batch.status === "applied" ? batch.createdCategories : [];
  const rows = expanded ? batch.items : batch.items.slice(0, FOLDED_ROWS);
  const count = batch.items.length;
  return <section className={`chat-proposal ${batch.status}`} aria-labelledby={heading}>
    <header className="chat-proposal-head">
      <p className="chat-proposal-kicker">Proposed corrections · {count} transaction{count === 1 ? "" : "s"}</p>
      <h3 id={heading} ref={title} tabIndex={-1}>{batch.title}</h3>
      <p className="chat-proposal-status">{closed && batch.status === "draft" ? CLOSING[closed] : closed === "crowded" && batch.status === "discarded" ? CROWDED : STATUS[batch.status]}</p>
    </header>
    {created.length > 0 && <p className="chat-proposal-new">
      {batch.status === "draft" ? "New categories, created only if you apply: " : "Created the categories "}
      {created.map((name, index) => <span key={name}>{index > 0 && ", "}<strong>{name}</strong></span>)}
    </p>}
    <div className="chat-proposal-items">
      <table>
        <thead><tr><th scope="col">Date</th><th scope="col">Transaction</th><th scope="col" className="amount">Amount</th><th scope="col">Change</th></tr></thead>
        <tbody>{rows.map((item) => <tr key={item.transactionId}>
          <td className="chat-proposal-date">{text(item.preview.date) ? day(text(item.preview.date)) : ""}</td>
          <td>{text(item.preview.description) || "Transaction"}</td>
          <td className="amount">{amountOf(item)}</td>
          <td><ul className="chat-proposal-changes">{changesOf(item).map(({ key, label, show }) => <li key={key}>
            <span className="chat-proposal-field">{label}:</span> {show(item.preview.before?.[key])} <span aria-hidden="true">→</span><span className="sr-only"> becomes </span> <strong>{show(item.preview.after?.[key])}</strong>
          </li>)}</ul></td>
        </tr>)}</tbody>
      </table>
    </div>
    {count > FOLDED_ROWS && <button type="button" className="chat-proposal-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "Show fewer" : `Show all ${count}`}
    </button>}
    {error && <div className="chat-error" role="alert"><p>{error}</p></div>}
    <div className="chat-proposal-actions">
      {open && <>
        <button type="button" className="primary" onClick={() => act("apply")} disabled={busy !== null}>{busy === "apply" ? "Applying…" : "Apply"}</button>
        <button type="button" className="secondary" onClick={() => act("discard")} disabled={busy !== null}>{busy === "discard" ? "Discarding…" : "Discard"}</button>
      </>}
      {batch.status === "applied" && <button ref={undoButton} type="button" className="secondary" onClick={() => act("undo")} disabled={busy !== null}>{busy === "undo" ? "Undoing…" : "Undo"}</button>}
    </div>
    <p className="sr-only" role="status">{announced}</p>
  </section>;
}
