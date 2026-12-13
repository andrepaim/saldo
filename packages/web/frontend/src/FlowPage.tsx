import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api, query } from "./api";
import { Card, Empty, ErrorState, Loading, Metric } from "./components";
import { FlowTreemap } from "./FlowTreemap";
import { compact, day, inCurrency, moneyLabel, monthLong, monthShort } from "./format";
import { paidWith, TransactionDetail, type FlowTransaction } from "./TransactionDetail";
import type { Period } from "./types";

export type FlowDirection = "spending" | "income";
type Tally = { amount: number; count: number };
type Source = Tally & { key: string; label: string; kind: "card" | "method" };
type Selection = { key: string; label: string; name: string };
type Flows = {
  period: Period; direction: FlowDirection; currency: string;
  total: Tally & { previousAmount: number; deltaPct: number | null };
  monthly: Array<Tally & { month: string }>;
  sources: Source[];
  // The chosen category and merchant: the key the address and the filters carry, the label shown, and the whole name.
  selected: { category?: Selection; merchant?: Selection };
  breakdown?: { by: "category" | "merchant"; rows: Array<Tally & { key: string; label: string; share: number }> };
  uncategorized: Tally;
  otherCurrencies: Array<Tally & { currency: string }>;
  previousOtherCurrencies: Array<Tally & { currency: string }>;
};
type Listing = { total: number; rows: FlowTransaction[] };
type Sort = { col: "date" | "amount"; dir: "asc" | "desc" };

const UNCATEGORIZED = "Uncategorized";
const PAGE_SIZE = 50;
const WORDS = {
  spending: { title: "Spending", via: "Paid with", only: "paid with", nothing: "No spending in this period.", map: "Where it went" },
  income: { title: "Income", via: "Received through", only: "received through", nothing: "No income in this period.", map: "Where it came from" },
} as const;
const plural = (count: number, word: string) => `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;

// Where the visitor is in the drill-down. It lives in the URL hash after the page name (#spending?category=Groceries),
// so Back walks up a level and a reload keeps the place. The period stays with the app, like every other page's.
type Drill = { sources: string[]; category?: string; merchant?: string; list: boolean };
function readDrill(): Drill {
  const at = location.hash.indexOf("?");
  const params = new URLSearchParams(at < 0 ? "" : location.hash.slice(at + 1));
  return { sources: params.getAll("source"), category: params.get("category") || undefined, merchant: params.get("merchant") || undefined, list: params.get("view") === "transactions" };
}
function drillHash(page: FlowDirection, drill: Drill) {
  const params = new URLSearchParams();
  drill.sources.forEach((source) => params.append("source", source));
  if (drill.category) params.set("category", drill.category);
  if (drill.merchant) params.set("merchant", drill.merchant);
  if (drill.list) params.set("view", "transactions");
  const search = params.toString();
  return `#${page}${search ? `?${search}` : ""}`;
}

// The scope of the question is the page's: its period, its sources and, inside a merchant, that merchant.
function categorizeRequest(direction: FlowDirection, period: Period, sources: string[], merchant?: string) {
  const only = sources.length ? ` Only what was ${WORDS[direction].only}: ${sources.join(", ")}.` : "";
  const from = merchant ? ` Only the ones from: ${merchant}.` : "";
  return `Help me categorize my uncategorized ${direction} from ${period.from} to ${period.to}.${only}${from}`;
}

// A month label on the chart's axis, which is also the keyboard's way to narrow the period to that month.
function MonthTick({ x, y, payload, onMonth }: { x?: number; y?: number; payload?: { value: string }; onMonth: (month: string) => void }) {
  if (!payload) return null;
  const pick = () => onMonth(payload.value);
  return <g transform={`translate(${x ?? 0},${y ?? 0})`} className="flow-month" role="button" tabIndex={0} aria-label={`Show ${monthLong(payload.value)} only`}
    onClick={pick} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(); } }}>
    <text dy={14} textAnchor="middle" className="recharts-text">{monthShort(payload.value)}</text>
  </g>;
}

function SortHeader({ label, col, sort, onSort, className = "" }: { label: string; col: Sort["col"]; sort: Sort; onSort: (col: Sort["col"]) => void; className?: string }) {
  const active = sort.col === col;
  return <th className={`sortable ${className} ${active ? "active" : ""}`} aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
    <button type="button" className="flow-sort" onClick={() => onSort(col)}>{label}<i className="caret" aria-hidden="true">{active ? (sort.dir === "asc" ? "▲" : "▼") : "↕"}</i></button>
  </th>;
}

// Spending or income in three levels: categories, then a category's merchants, then a merchant's transactions, with
// the money's sources as filters that hold at every level. Nothing here changes the ledger: uncategorized rows are
// handed to Chat, when the app offers it, through onCategorize.
export function FlowPage({ direction, period, dataVersion, onMonth, onCategorize }: {
  direction: FlowDirection; period: Period; dataVersion?: string; onMonth: (month: string) => void; onCategorize?: (text: string) => void;
}) {
  const words = WORDS[direction];
  const [drill, setDrill] = useState(readDrill);
  useEffect(() => {
    const follow = () => setDrill(readDrill());
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  // A step down or up is a history entry of its own, so Back walks the levels; a change of filter replaces the entry it is on.
  const go = (next: Drill) => { location.hash = drillHash(direction, next); };
  const filter = (sources: string[]) => {
    const next = { ...drill, sources };
    history.replaceState(history.state, "", drillHash(direction, next));
    setDrill(next);
  };

  const scope = query({ direction, from: period.from, to: period.to, source: drill.sources, category: drill.category, merchant: drill.merchant });
  const [flows, setFlows] = useState<{ scope: string; body: Flows } | null>(null);
  const [error, setError] = useState("");
  const [summaryRetry, retrySummary] = useState(0);
  // Each response is tagged with the scope it answers and dropped once that scope is no longer current.
  useEffect(() => {
    let current = true;
    setError("");
    api<Flows>(`/api/flows?${scope}`).then((body) => { if (current) setFlows({ scope, body }); })
      .catch((reason) => { if (current) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { current = false; };
  }, [scope, dataVersion, summaryRetry]);

  const listing = Boolean(drill.merchant) || drill.list;
  const [sort, setSort] = useState<Sort>({ col: "date", dir: "desc" });
  const toggleSort = (col: Sort["col"]) => setSort((value) => value.col === col ? { col, dir: value.dir === "asc" ? "desc" : "asc" } : { col, dir: "desc" });
  const listScope = `${scope}&${query({ sort: sort.col, dir: sort.dir })}`;
  // The page number belongs to one scope and order; any other starts again at the first page.
  const [paging, setPaging] = useState({ listScope, page: 0 });
  const page = paging.listScope === listScope ? paging.page : 0;
  const pageQuery = `${listScope}&${query({ limit: PAGE_SIZE, offset: page * PAGE_SIZE })}`;
  const [list, setList] = useState<{ pageQuery: string; body: Listing } | null>(null);
  const [listError, setListError] = useState("");
  const [listRetry, retryList] = useState(0);
  useEffect(() => {
    setListError("");
    if (!listing) { setList(null); return; }
    let current = true;
    // A refresh can leave fewer rows than the page starts at (a sync removed or recategorized some): go to the last
    // page that still has rows instead of showing an empty one with no way back.
    api<Listing>(`/api/flows/transactions?${pageQuery}`).then((body) => {
      if (!current) return;
      const last = Math.max(0, Math.ceil(body.total / PAGE_SIZE) - 1);
      if (page > last) setPaging({ listScope, page: last });
      else setList({ pageQuery, body });
    })
      .catch((reason) => { if (current) setListError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { current = false; };
  }, [listing, pageQuery, dataVersion, listRetry]);
  const [selected, setSelected] = useState<FlowTransaction | null>(null);

  // The chips keep the last answer while the next one loads, so a click on them never makes them vanish.
  const sources = flows?.body.sources ?? [];
  const data = flows?.scope === scope ? flows.body : null;
  const rows = list?.pageQuery === pageQuery ? list.body : null;
  const labelOf = (key: string) => sources.find((source) => source.key === key)?.label ?? key;
  // A long name's key ends in a short code; what the page shows is the label, and what Chat is asked about the whole
  // name. Until the answer for this scope arrives, the key stands in for both.
  const categoryLabel = data?.selected.category?.label ?? drill.category;
  const merchantLabel = data?.selected.merchant?.label ?? drill.merchant;
  const merchantName = data?.selected.merchant?.name ?? drill.merchant;
  const categorize = onCategorize && (() => onCategorize(categorizeRequest(direction, period, drill.sources.map(labelOf), merchantName)));

  const crumbs: Array<{ label: string; to?: Drill }> = [{ label: words.title, to: { sources: drill.sources, list: false } }];
  if (drill.category && categoryLabel) crumbs.push({ label: categoryLabel, to: { sources: drill.sources, category: drill.category, list: false } });
  if (drill.merchant && merchantLabel) crumbs.push({ label: merchantLabel, to: { ...drill, list: false } });
  if (drill.list && !drill.merchant) crumbs.push({ label: "All transactions" });

  const money = (value: number) => inCurrency(data?.currency ?? "BRL", value);
  const by = listing ? undefined : data?.breakdown?.by;
  const ranked = by ? data?.breakdown?.rows ?? [] : [];
  const showUncategorized = by === "category" && Boolean(data?.uncategorized.count);
  const widest = Math.max(1, ...ranked.map((row) => row.amount), showUncategorized ? data?.uncategorized.amount ?? 0 : 0);
  const filtered = drill.sources.length > 0 || Boolean(drill.category) || Boolean(drill.merchant);
  const empty = data && data.total.count === 0;
  const bar = (amount: number) => <span className="bar-track"><span style={{ width: `${(amount / widest) * 100}%` }} /></span>;
  // A block of the map and a row of the list lead to the same place; Uncategorized is a category like any other here.
  const open = (key: string) => go(by === "merchant" ? { sources: drill.sources, category: drill.category, merchant: key, list: false } : { sources: drill.sources, category: key, list: false });
  const emptyMessage = filtered ? "Nothing matches these filters in this period." : words.nothing;
  const toList = () => document.querySelector(".flow-ranked")?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  const byMonth = <Card title="By month" subtitle="Choose a month to see only that month" className="flow-chart">
    {empty ? <Empty small message={emptyMessage} />
      : <div className="chart-sm"><ResponsiveContainer width="100%" height="100%"><BarChart data={data?.monthly}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" />
        <XAxis dataKey="month" interval={0} axisLine={false} tickLine={false} tick={<MonthTick onMonth={onMonth} />} />
        <YAxis tickFormatter={(value) => compact.format(value)} axisLine={false} tickLine={false} width={44} />
        <Tooltip formatter={(value) => money(Number(value))} labelFormatter={(value) => monthLong(String(value))} cursor={{ fill: "var(--inset)" }} />
        <Bar isAnimationActive={false} dataKey="amount" name={words.title} radius={[5, 5, 0, 0]} fill="var(--accent)" cursor="pointer"
          onClick={(entry: { payload?: { month?: string } }) => { if (entry.payload?.month) onMonth(entry.payload.month); }} />
      </BarChart></ResponsiveContainer></div>}
  </Card>;

  return <div className="page-stack flow-page">
    <div className="flow-sources" role="group" aria-label={words.via}>
      <span>{words.via}</span>
      <button type="button" className="flow-chip" aria-pressed={drill.sources.length === 0} onClick={() => filter([])}>All</button>
      {sources.map((source) => {
        const on = drill.sources.includes(source.key);
        return <button key={source.key} type="button" className={`flow-chip ${source.kind}`} aria-pressed={on}
          onClick={() => filter(on ? drill.sources.filter((key) => key !== source.key) : [...drill.sources, source.key])}>{source.label}</button>;
      })}
    </div>
    <nav className="flow-crumbs" aria-label="Breadcrumb"><ol>
      {crumbs.map((crumb, index) => <li key={`${index}-${crumb.label}`}>{index === crumbs.length - 1 || !crumb.to
        ? <span aria-current="page">{crumb.label}</span>
        : <button type="button" onClick={() => go(crumb.to!)}>{crumb.label}</button>}</li>)}
    </ol></nav>
    {error ? <ErrorState message={error} onRetry={() => retrySummary((n) => n + 1)} /> : !data ? <Loading /> : <>
      {drill.category === UNCATEGORIZED && categorize && data.total.count > 0 && <div className="flow-callout">
        <p>{plural(data.total.count, "transaction")} without a category. Chat can suggest one for each and change them once you approve.</p>
        <button type="button" className="secondary flow-categorize" onClick={categorize}>Categorize in chat</button>
      </div>}
      <div className="flow-head">
        <Metric label={merchantLabel ?? categoryLabel ?? words.title} value={money(data.total.amount)} note={plural(data.total.count, "transaction")}
          tone={direction === "spending" ? "orange" : "green"} delta={data.total.deltaPct} lowerIsBetter={direction === "spending"} />
        {by ? <Card title={words.map} subtitle={`Bigger blocks are bigger amounts. ${by === "category" ? "Choose a category to look inside." : "Choose a merchant to see its transactions."}`} className="flow-map">
          {empty ? <Empty small message={emptyMessage} />
            : <FlowTreemap rows={ranked} uncategorized={showUncategorized ? data.uncategorized.amount : 0} total={data.total.amount} money={money}
              label={`${categoryLabel ?? words.title} by ${by}`} onOpen={open} onPooled={toList} />}
        </Card> : byMonth}
      </div>
      {by && !empty && byMonth}
      {data.otherCurrencies.length > 0 && <p className="flow-note">
        Left out of these totals, because amounts in another currency are not converted: {data.otherCurrencies.map((item) => `${moneyLabel(item.amount, item.currency)} in ${plural(item.count, "transaction")}`).join(", ")}.
      </p>}
      {data.previousOtherCurrencies?.length > 0 && <p className="flow-note">
        Previous period amounts excluded from the comparison: {data.previousOtherCurrencies.map((item) => `${moneyLabel(item.amount, item.currency)} in ${plural(item.count, "transaction")}`).join(", ")}.
      </p>}
      {by && !empty && <Card title={by === "category" ? "By category" : "By merchant"} subtitle={by === "category" ? "Choose a category to see where the money went" : "Choose a merchant to see its transactions"} className="flow-ranked">
        <ul className="flow-list">
          {ranked.map((row) => <li key={row.key}>
            <button type="button" className="flow-row" onClick={() => open(row.key)}>
              <span className="flow-row-label">{row.label}</span>{bar(row.amount)}<b>{money(row.amount)}</b><small>{row.share}%</small><i aria-hidden="true">›</i>
            </button>
          </li>)}
          {showUncategorized && <li className="flow-uncategorized">
            <button type="button" className="flow-row" onClick={() => open(UNCATEGORIZED)}>
              <span className="flow-row-label">{UNCATEGORIZED}</span>{bar(data.uncategorized.amount)}<b>{money(data.uncategorized.amount)}</b><small>{plural(data.uncategorized.count, "transaction")}</small><i aria-hidden="true">›</i>
            </button>
            {categorize && <button type="button" className="secondary flow-categorize" onClick={categorize}>Categorize in chat</button>}
          </li>}
        </ul>
        <button type="button" className="flow-view-all" onClick={() => go({ ...drill, list: true })}>View all {plural(data.total.count, "transaction")}</button>
      </Card>}
      {listing && !empty && listError && <ErrorState message={listError} onRetry={() => retryList((n) => n + 1)} />}
      {listing && !empty && !listError && <Card title={merchantLabel ?? "Transactions"} subtitle={rows ? plural(rows.total, "transaction") : "Loading transactions…"}>
        {rows && <div className="table-wrap"><table className="flow-table"><thead><tr>
          <SortHeader label="Date" col="date" sort={sort} onSort={toggleSort} /><th>Description</th><th>Category</th><th>{words.via}</th>
          <SortHeader label="Amount" col="amount" sort={sort} onSort={toggleSort} className="amount" />
        </tr></thead><tbody>
          {rows.rows.map((row) => <tr key={row.id} onClick={(event) => { event.currentTarget.querySelector("button")?.focus(); setSelected(row); }}>
            <td>{day(row.date)}</td>
            <td><button type="button" className="flow-open" onClick={(event) => { event.stopPropagation(); setSelected(row); }}>{row.description}</button>{row.status === "PENDING" && <em>Pending</em>}</td>
            <td><span className="tag">{row.category?.trim() || UNCATEGORIZED}</span></td>
            <td>{paidWith(row)}</td>
            <td className={`amount ${direction === "income" ? "money-in" : "money-out"}`}>{moneyLabel(row.amount, row.currency)}</td>
          </tr>)}
        </tbody></table>
          {rows.total > PAGE_SIZE && <div className="pagination"><span>Showing {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, rows.total)} of {rows.total.toLocaleString("en-US")}</span><div>
            <button type="button" disabled={page === 0} onClick={() => setPaging({ listScope, page: page - 1 })}>← Previous</button>
            <b>Page {page + 1} of {Math.ceil(rows.total / PAGE_SIZE)}</b>
            <button type="button" disabled={(page + 1) * PAGE_SIZE >= rows.total} onClick={() => setPaging({ listScope, page: page + 1 })}>Next →</button>
          </div></div>}
        </div>}
      </Card>}
    </>}
    {selected && <TransactionDetail transaction={selected} via={words.via} onClose={() => setSelected(null)} />}
  </div>;
}
