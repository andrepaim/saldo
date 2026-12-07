import { useEffect, useId, useRef, useState } from "react";
import { api } from "./api";
import { day, moneyLabel } from "./format";
import { ledgerChanged } from "./ledger-version";

// A proposal the assistant drafted, as the ledger holds it. Everything shown comes from the change batch this window
// reads from the local API, unredacted, never from the model's text: the person approves what will actually change.

export type ProposalStatus = "draft" | "applied" | "undone" | "discarded";
// `rules`: what the proposal asks Saldo to remember, in plain words, and once undone what became of each.
export type ProposalState = { title: string; status: ProposalStatus; rules: Array<{ text: string; undo?: RuleUndo }> };

type Decision = { category?: unknown; classification?: unknown; excludeFromSpending?: unknown };
// `currency`: the amount's own, as the server stored it with the draft (the transaction's, else its account's).
type Item = { transactionId: string; preview: { date?: unknown; description?: unknown; amount?: unknown; currency?: unknown; before?: Decision; after?: Decision } };
// A rule the proposal adds when applied: every transaction with this description (within the scope, when one is
// given) takes the category or type, unless the transaction has its own. For a draft, `preview` is the server's count,
// by the ledger's own rules, of the transactions it matches now and what applying does to each (see core's
// RulePreview); once undone, `undo` says whether the rule was removed or left because it had changed meanwhile.
type RuleUndo = "removed" | "changed" | "deleted";
// `category`, `classification` and `excludedFromSpending`: what the transaction shows now; `after`: what it shows once the
// proposal is applied. `fields`: per field, whether the rule moves it, the transaction keeps its own, or the proposal's
// own change sets it (see core's RuleMatch).
type Shown = { category: string; classification: string; excludedFromSpending: boolean };
type MatchField = keyof Shown;
type RuleMatch = Shown & { id: string; date: string; description: string; amount: number; currency: string;
  after: Shown; outcome: "change" | "same" | "own" | "proposal"; fields?: Partial<Record<MatchField, "change" | "own" | "proposal">> };
type Rule = {
  description: string; category: string | null; classification: string | null; accountType: string | null; direction: string | null; rail: string | null;
  undo?: RuleUndo; preview?: { count: number; changes: number; own: number; proposal: number; sample: RuleMatch[]; conflict: string | null };
};
// `pendingCategories`: the categories applying this draft would create now, as the server finds them with the lookup
// Apply itself uses. `createdCategories`: once applied, the ones it created. `revision`: for a draft with rules, which
// preview of them this is; Apply sends it back, and the server refuses it if what the rules do changed since.
// `keptCategories`: once undone, the categories it created that undo left in place (see core's ChangeBatch);
// `keptByName`, when they were found by name alone, so the card names them without saying the proposal created them.
type Batch = { id: string; title: string; status: ProposalStatus; createdCategories: string[]; pendingCategories: string[]; keptCategories?: string[]; keptByName?: boolean; items: Item[]; rules?: Rule[]; revision?: string | null };
type Action = "apply" | "undo" | "discard";

// More rows than this fold away behind "Show all"; the list scrolls inside the card either way.
const FOLDED_ROWS = 6;
// The transactions a rule matches fold away sooner: they are an example, not what the person approves row by row.
const FOLDED_MATCHES = 3;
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
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

// A rule in plain words: which transactions, and what they get.
const ACCOUNTS: Record<string, string> = { BANK: "bank accounts", CREDIT: "credit cards", INVESTMENT: "investment accounts", LOAN: "loans" };
const scopeOf = (rule: Rule) => {
  const parts = [rule.direction === "DEBIT" ? "money going out" : rule.direction === "CREDIT" ? "money coming in" : null,
    rule.rail ? `by ${rule.rail}` : null, rule.accountType ? `in ${ACCOUNTS[rule.accountType] ?? rule.accountType}` : null].filter(Boolean);
  return parts.length ? `only ${parts.join(", ")}` : "";
};
const targetOf = (rule: Rule) => {
  const type = rule.classification ? CLASSIFICATIONS[rule.classification] ?? rule.classification : null;
  return rule.category ? `${rule.category}${type ? `, as ${type}` : ""}` : `counted as ${type}`;
};
/** The rule as the model is told of it later: description, scope and what it sets. */
const ruleText = (rule: Rule) => `“${rule.description}”${scopeOf(rule) ? ` (${scopeOf(rule)})` : ""} → ${targetOf(rule)}`;
// `changes` counts only what this rule itself changes; the rest of the proposal can change a match it leaves. "None will
// change" only when nothing else can (`alone`: the proposal is this rule and nothing more), or when the sample holds
// every match and none of them moves, whatever its outcome (one that keeps its own category can still take another
// rule's type).
const matchCount = ({ count, changes, own, proposal, sample }: NonNullable<Rule["preview"]>, alone: boolean) => [
  count ? `Matches ${plural(count, "transaction")} now${changes ? `; ${changes} will change` : count === own + proposal ? ""
    : !alone && (sample.length < count || sample.some((match) => movedOf(match).length > 0)) ? "; this rule adds no change beyond the rest of this proposal"
    : "; none will change"}.` : "Matches no transaction now.",
  own ? `${own === 1 ? "1 keeps the category or type set for it" : `${own} keep the category or type set for them`}.` : "",
  proposal ? `${proposal === 1 ? "1 is" : `${proposal} are`} already changed above.` : "",
].filter(Boolean).join(" ");
// What applying the whole proposal does to a matched transaction, field by field, as the server worked it out with the
// ledger's own rules: a rule's type can move the category and whether it counts as spending too. "No change" only when
// Apply changes none of them.
const typeOf = (value: string) => CLASSIFICATIONS[value] ?? value;
const MATCH_FIELDS = ["category", "classification", "excludedFromSpending"] as const;
const FIELD_NAMES: Record<MatchField, string> = { category: "category", classification: "type", excludedFromSpending: "counting as spending" };
const MOVES: Record<MatchField, (match: RuleMatch) => string> = {
  category: (match) => `${match.category} → ${match.after.category}`,
  classification: (match) => `${typeOf(match.classification)} → ${typeOf(match.after.classification)}`,
  excludedFromSpending: (match) => match.after.excludedFromSpending ? "no longer counted as spending" : "counted as spending",
};
const capital = (text: string) => text && text[0].toUpperCase() + text.slice(1);
const fieldList = (fields: MatchField[]) => {
  const names = fields.map((field) => FIELD_NAMES[field]);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
};
const movedOf = (match: RuleMatch) => MATCH_FIELDS.filter((field) => match[field] !== match.after[field]);
const outcomeOf = (match: RuleMatch) => capital(movedOf(match).map((field) => MOVES[field](match)).join("; ")) || "No change";
// This rule's part in it, said apart from the outcome, and only where the outcome alone does not tell it: a field the
// proposal's other rules move anyway (so this one is not credited with it), what the transaction keeps of its own, and
// what the proposal's own change (in the table above) sets.
const creditOf = (match: RuleMatch) => {
  const moved = movedOf(match);
  const others = moved.filter((field) => !match.fields?.[field]), mine = moved.filter((field) => match.fields?.[field] === "change");
  return capital([
    others.length ? `its ${fieldList(others)} change${others.length === 1 ? "s" : ""} without this rule too` : "",
    others.length && mine.length ? `this rule changes its ${fieldList(mine)}` : "",
    ...MATCH_FIELDS.map((field) => match.fields?.[field] === "own" ? `keeps its own ${FIELD_NAMES[field]}` : match.fields?.[field] === "proposal" ? `${FIELD_NAMES[field]} changed above` : ""),
  ].filter(Boolean).join("; "));
};
// What undo did to a rule it did not remove.
const LEFT: Record<Exclude<RuleUndo, "removed">, string> = { changed: "Left as it is.", deleted: "It had already been deleted." };
// What undo did to the rules: of `total`, `left` changed meanwhile and so not removed, and `deleted` already deleted.
// Only rules this Undo removed are said to stop applying to new transactions: one deleted before it may have been
// replaced by another rule that still does the same.
const undoneNote = (left: number, deleted: number, total: number) => {
  if (!left && !deleted) return "Removed. Saldo no longer does this for new transactions.";
  if (left === total) return `Not removed: ${total === 1 ? "it was" : "they were"} changed after this proposal was applied, so ${total === 1 ? "it stays as it is" : "they stay as they are"}.`;
  if (deleted === total) return `Nothing to remove: ${total === 1 ? "it" : "they"} had already been deleted.`;
  const kept = left ? `${left === 1 ? "one that was" : `${left} that were`} changed after this proposal was applied, which ${left === 1 ? "stays as it is" : "stay as they are"}` : "";
  const gone = deleted ? `${deleted === 1 ? "one that" : `${deleted} that`} had already been deleted` : "";
  return `${left + deleted < total ? "Removed, except" : "Not removed:"} ${[kept, gone].filter(Boolean).join(", and ")}.`;
};

function RuleRow({ rule, open, alone }: { rule: Rule; open: boolean; alone: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const preview = open ? rule.preview : undefined;
  const sample = preview?.sample ?? [];
  const rows = expanded ? sample : sample.slice(0, FOLDED_MATCHES);
  return <li className="chat-proposal-rule">
    <p className="chat-proposal-rule-text"><strong>Always</strong> “{rule.description}”{scopeOf(rule) && <span className="chat-proposal-field"> ({scopeOf(rule)})</span>}
      {" "}<span aria-hidden="true">→</span><span className="sr-only"> goes to </span> <strong>{targetOf(rule)}</strong></p>
    {rule.undo && rule.undo !== "removed" && <p className="chat-proposal-rule-count">{LEFT[rule.undo]}</p>}
    {preview && <p className="chat-proposal-rule-count">{matchCount(preview, alone)}</p>}
    {preview?.conflict && <p className="chat-proposal-rule-conflict">Apply will be refused. {preview.conflict}</p>}
    {rows.length > 0 && <div className="chat-proposal-items chat-proposal-matches">
      <table>
        <thead><tr><th scope="col">Date</th><th scope="col">Transaction</th><th scope="col" className="amount">Amount</th><th scope="col">If you apply</th></tr></thead>
        <tbody>{rows.map((match) => <tr key={match.id}>
          <td className="chat-proposal-date">{match.date ? day(match.date) : ""}</td>
          <td>{match.description || "Transaction"}</td>
          <td className="amount">{match.currency ? moneyLabel(match.amount, match.currency) : match.amount.toFixed(2)}</td>
          <td><span className="chat-proposal-outcome">{outcomeOf(match)}</span>{creditOf(match) && <span className="chat-proposal-credit">{creditOf(match)}</span>}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {sample.length > FOLDED_MATCHES && <button type="button" className="chat-proposal-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "Show fewer" : `Show ${sample.length === preview?.count ? "all" : "the latest"} ${sample.length}`}
    </button>}
  </li>;
}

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
  useEffect(() => { if (batch) onState(id, { title: batch.title, status: batch.status, rules: (batch.rules ?? []).map((rule) => ({ text: ruleText(rule), ...(rule.undo ? { undo: rule.undo } : {}) })) }); }, [batch]);
  // After a decision its button is gone: keep the keyboard where the next step is.
  useEffect(() => {
    if (!moveFocus.current || busy) return;
    (moveFocus.current === "apply" ? undoButton.current : title.current)?.focus();
    moveFocus.current = null;
  }, [batch, busy]);

  const act = async (action: Action) => {
    setBusy(action); setError(""); setAnnounced("");
    try {
      // Apply names the rules' preview this card shows: if they would now do otherwise, the server changes nothing and
      // says so, and the card shows them as they are now, to check and apply again.
      await latest(api<Batch>(`${url}/${action}`, { method: "POST", ...(action === "apply" && batch?.revision ? { body: JSON.stringify({ revision: batch.revision }) } : {}) }));
      setAnnounced(DONE[action]); moveFocus.current = action;
      if (action !== "discard") ledgerChanged();
    } catch (failure) {
      // The server's own words: it says why, such as a transaction that changed after the proposal was made. The
      // proposal may have been decided elsewhere meanwhile, so the card shows what the ledger holds now.
      setError(failure instanceof Error ? failure.message : "The request failed.");
      latest(api<Batch>(url)).catch(() => undefined);
    } finally { setBusy(null); }
  };

  // A proposal that cannot be read (its rules cannot be previewed on this ledger, say) can still be discarded by its ID,
  // as the server's message may ask.
  if (!batch) return <section className="chat-proposal" aria-label="Proposed corrections" aria-busy={!loadError}>
    {loadError
      ? <div className="chat-error" role="alert"><p>Couldn’t load this proposal: {loadError}</p>{error && <p>{error}</p>}
        <button type="button" className="secondary" onClick={load} disabled={busy !== null}>Try again</button>
        {!closed && <button type="button" className="secondary" onClick={() => act("discard")} disabled={busy !== null}>{busy === "discard" ? "Discarding…" : "Discard"}</button>}</div>
      : <p className="chat-thinking">Loading the proposal…</p>}
  </section>;

  // A draft is decided here only while its answer is still going or has finished.
  const open = batch.status === "draft" && !closed;
  // Which categories are new is the server's to say, never this page's: a draft, the ones applying would create; an
  // applied batch, the ones it created.
  const created = open ? batch.pendingCategories : batch.status === "applied" ? batch.createdCategories : [];
  const kept = batch.status === "undone" ? batch.keptCategories ?? [] : [];
  const rows = expanded ? batch.items : batch.items.slice(0, FOLDED_ROWS);
  const count = batch.items.length, rules = batch.rules ?? [];
  const left = rules.filter((rule) => rule.undo === "changed").length, deleted = rules.filter((rule) => rule.undo === "deleted").length;
  const status = batch.status === "undone" && !count ? "Undone." : STATUS[batch.status];
  return <section className={`chat-proposal ${batch.status}`} aria-labelledby={heading}>
    <header className="chat-proposal-head">
      <p className="chat-proposal-kicker">Proposed corrections{count > 0 && ` · ${plural(count, "transaction")}`}{rules.length > 0 && ` · ${plural(rules.length, "rule")} for next time`}</p>
      <h3 id={heading} ref={title} tabIndex={-1}>{batch.title}</h3>
      <p className="chat-proposal-status">{closed && batch.status === "draft" ? CLOSING[closed] : closed === "crowded" && batch.status === "discarded" ? CROWDED : status}</p>
    </header>
    {created.length > 0 && <p className="chat-proposal-new">
      {batch.status === "draft" ? "New categories, created only if you apply: " : "Created the categories "}
      {created.map((name, index) => <span key={name}>{index > 0 && ", "}<strong>{name}</strong></span>)}
    </p>}
    {kept.length > 0 && (batch.keptByName ? <p className="chat-proposal-new">
      {kept.length === 1 ? "Left the category named " : "Left the categories named "}
      {kept.map((name, index) => <span key={name}>{index > 0 && ", "}<strong>{name}</strong></span>)}
      {kept.length === 1 ? " in place. It can be deleted if it is not needed." : " in place. They can be deleted if they are not needed."}
    </p> : <p className="chat-proposal-new">
      {kept.length === 1 ? "Kept the category " : "Kept the categories "}
      {kept.map((name, index) => <span key={name}>{index > 0 && ", "}<strong>{name}</strong></span>)}
      {kept.length === 1 ? ", which this proposal created. It can be deleted if it is not needed." : ", which this proposal created. They can be deleted if they are not needed."}
    </p>)}
    {count > 0 && <div className="chat-proposal-items">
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
    </div>}
    {count > FOLDED_ROWS && <button type="button" className="chat-proposal-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "Show fewer" : `Show all ${count}`}
    </button>}
    {rules.length > 0 && <section className="chat-proposal-rules" aria-labelledby={`${heading}-rules`}>
      <h4 id={`${heading}-rules`}>Remember for next time</h4>
      <p className="chat-proposal-rules-note">{batch.status === "draft" ? (open ? "If you apply, Saldo also does this for every transaction with the same description, including ones that arrive later. A transaction you set yourself keeps its own category." : "Nothing was remembered.")
        : batch.status === "applied" ? `Added. Saldo now does ${rules.length === 1 ? "this" : "these"} for every transaction with the same description, including ones that arrive later.`
        : batch.status === "undone" ? undoneNote(left, deleted, rules.length)
        : "Nothing was remembered."}</p>
      <ul>{rules.map((rule, index) => <RuleRow key={index} rule={rule} open={open} alone={rules.length === 1 && !batch.items.length} />)}</ul>
    </section>}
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
