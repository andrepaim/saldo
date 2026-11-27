import { useEffect, useMemo, useRef, useState } from "react";
import { Area, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, Treemap, XAxis, YAxis } from "recharts";
import { api } from "./api";
import { brl, brlPrecise, compact, dayShort, monthLong } from "./format";
import { TransactionDrawer, type Transaction } from "./TransactionDrawer";

type FlexibleTransaction = {
  id: string; date: string; description: string; amount: number; category: string; classification: string;
  accountId: string; account: string; accountType: string; rail: string | null; status: string; projectId?: string | null;
};
type PaymentBreakdown = { method: string; count: number; amount: number };
type FlexibleCategory = {
  category: string; planned: number; recurringActual: number; forecast: number; variance: number; status: string;
  zeroBudget: boolean; transactions: FlexibleTransaction[]; paymentBreakdown: PaymentBreakdown[];
};
type FlexibleGroup = {
  name: string; section: "everyday" | "seasonal" | "review"; planned: number; recurringActual: number; forecast: number;
  variance: number; status: string; zeroBudget: boolean; categories: FlexibleCategory[]; transactions: FlexibleTransaction[];
  paymentBreakdown: PaymentBreakdown[];
};
type Source = { name: string; count: number; amount: number; share: number };
type AccountSource = Source & { id: string; type: string };
type FlexibleData = {
  month: string; asOf: string;
  summary: { planned: number; actual: number; forecast: number; remaining: number; projectedRemaining: number; variance: number; transactionCount: number };
  groups: FlexibleGroup[];
  merchants: Array<{ merchant: string; count: number; amount: number }>;
  sources: { paymentMethods: Source[]; accounts: AccountSource[] };
  reconciliation: { planDifference: number; categoryDifference: number; transactionDifference: number; paymentDifference: number; accountDifference: number; [key: string]: number };
};

type ActivityFilters = { accountId?: string | string[]; category?: string | string[]; search?: string; rail?: string | string[]; classification?: string | string[] };
type Selection = { group?: string; category?: string };
type Scope = {
  level: "all" | "group" | "category"; label: string; planned: number; actual: number; forecast: number; variance: number;
  status: string; transactions: FlexibleTransaction[]; payments: Array<{ name: string; count: number; amount: number }>;
};

const statusText: Record<string, string> = { on_track: "On track", watch: "Watch", at_risk: "At risk" };
// Treemap identity is the plan's own section, not the 11 groups — 3 fixed hues (app tokens) stay CVD-safe and
// never cycle. Magnitude within a section is a lightness ramp, so area and shade reinforce each other.
type Section = "everyday" | "seasonal" | "review";
const SECTION_COLOR: Record<Section, string> = { everyday: "var(--c1)", seasonal: "var(--c2)", review: "var(--c5)" };
const SECTION_LABEL: Record<Section, string> = { everyday: "Everyday", seasonal: "Occasional & seasonal", review: "Needs review" };
const SECTION_ORDER: Section[] = ["everyday", "seasonal", "review"];

function moveMonth(month: string, delta: number) {
  const [year, value] = month.split("-").map(Number);
  return new Date(Date.UTC(year, value - 1 + delta, 1)).toISOString().slice(0, 7);
}

function daysInMonth(month: string) {
  const [year, value] = month.split("-").map(Number);
  return new Date(Date.UTC(year, value, 0)).getUTCDate();
}

// Cumulative spending pace for whichever scope is selected, so the chart reacts to the drill-down. Future days
// carry a null actual (the line stops at today) and a projected line extended toward the scope forecast.
function buildTrajectory(transactions: FlexibleTransaction[], planned: number, forecast: number, month: string, asOf: string) {
  const totalDays = daysInMonth(month), currentMonth = asOf.slice(0, 7);
  const elapsed = month < currentMonth ? totalDays : month > currentMonth ? 0 : Math.min(Number(asOf.slice(8, 10)), totalDays);
  const daily = new Map<number, number>();
  for (const transaction of transactions) {
    const day = Number(transaction.date.slice(8, 10));
    daily.set(day, (daily.get(day) ?? 0) + transaction.amount);
  }
  let cumulative = 0;
  return Array.from({ length: totalDays }, (_, index) => {
    const day = index + 1;
    cumulative += daily.get(day) ?? 0;
    const target = Math.max(forecast, cumulative);
    const projected = day <= elapsed ? cumulative : cumulative + (target - cumulative) * ((day - elapsed) / Math.max(1, totalDays - elapsed));
    return { day, planned: Number((planned * day / totalDays).toFixed(2)), actual: day <= elapsed ? Number(cumulative.toFixed(2)) : null, projected: Number(projected.toFixed(2)) };
  });
}

function paymentFilters(name: string, accounts: AccountSource[]): ActivityFilters | null {
  if (name === "PIX") return { rail: "PIX", classification: "expense" };
  if (name === "Boleto") return { rail: "BOLETO", classification: "expense" };
  if (name === "Credit card") return { accountId: accounts.filter((account) => account.type === "CREDIT").map((account) => account.id), classification: "expense" };
  return null;
}

function topMerchants(transactions: FlexibleTransaction[], limit = 10) {
  const rows = new Map<string, { merchant: string; count: number; amount: number }>();
  for (const transaction of transactions) {
    const merchant = transaction.description.trim().replace(/\s+/g, " "), key = merchant.toLocaleLowerCase();
    const value = rows.get(key) ?? { merchant, count: 0, amount: 0 };
    value.count += 1; value.amount += transaction.amount; rows.set(key, value);
  }
  return [...rows.values()].sort((left, right) => right.amount - left.amount || left.merchant.localeCompare(right.merchant)).slice(0, limit);
}

function fitText(value: string, width: number) {
  const max = Math.max(3, Math.floor((width - 14) / 6.1));
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

// Group rectangles are transparent containers; only the category leaves are painted. Fill = the section hue mixed
// toward the surface by the tile's magnitude (bigger = deeper), so the shade reinforces the area.
function TreemapCell(props: any) {
  const { x, y, width, height, name, section, pct, size, depth } = props;
  if (depth !== 2 || !(width > 0) || !(height > 0)) return null;
  const base = SECTION_COLOR[section as Section] ?? "var(--c1)";
  const fill = `color-mix(in oklab, ${base} ${pct ?? 100}%, var(--surface))`;
  const textFill = (pct ?? 100) < 66 ? "var(--ink)" : "#fff";
  return <g style={{ cursor: "pointer" }}>
    <rect x={x} y={y} width={width} height={height} fill={fill} stroke="var(--surface)" strokeWidth={2} rx={4} />
    {width > 66 && height > 34 && <>
      <text x={x + 8} y={y + 18} fontSize={10.5} fontWeight={650} fill={textFill}>{fitText(String(name), width)}</text>
      <text x={x + 8} y={y + 32} fontSize={9.5} fontWeight={550} fill={textFill} opacity={0.82}>{brl.format(size)}</text>
    </>}
    {width > 60 && height <= 34 && height > 17 && <text x={x + 7} y={y + height / 2 + 3.5} fontSize={9.5} fontWeight={600} fill={textFill}>{fitText(String(name), width)}</text>}
  </g>;
}

function TreemapTip({ active, payload }: any) {
  if (!active || !payload?.length) return null;
  const node = payload[0].payload;
  return <div className="chart-tip"><strong>{node.name}</strong><span>{node.group}</span><b>{brlPrecise.format(node.size)}</b></div>;
}

function AdherenceBar({ planned, actual, forecast, status, max }: { planned: number; actual: number; forecast: number; status: string; max: number }) {
  return <i className={`adh ${status}`}><em className="adh-forecast" style={{ width: `${Math.min(100, forecast / max * 100)}%` }} /><em className="adh-actual" style={{ width: `${Math.min(100, actual / max * 100)}%` }} /><b className="adh-plan" style={{ left: `${Math.min(100, planned / max * 100)}%` }} /></i>;
}

export function FlexibleSpendingPage({ month, onMonthChange, dataVersion, onActivity }: {
  month: string; onMonthChange: (month: string) => void; dataVersion?: string; onActivity: (filters: ActivityFilters) => void;
}) {
  const [data, setData] = useState<FlexibleData | null>(null);
  const [selection, setSelection] = useState<Selection>({});
  const [selected, setSelected] = useState<Transaction | null>(null);
  const [sort, setSort] = useState<{ col: "date" | "amount" | "description" | "category"; dir: "asc" | "desc" }>({ col: "amount", dir: "desc" });
  const [page, setPage] = useState(0);
  const [error, setError] = useState("");
  const pageSize = 12;

  const [openError, setOpenError] = useState("");
  const sequence = useRef(0);
  // Only the latest request may write state, so a slow response for an earlier month cannot replace the current one.
  const load = () => {
    const current = ++sequence.current;
    setError("");
    api<FlexibleData>(`/api/flexible-spending?month=${month}`)
      .then((next) => { if (current === sequence.current) setData(next); })
      .catch((reason) => { if (current === sequence.current) setError(reason instanceof Error ? reason.message : String(reason)); });
  };
  useEffect(() => { setData(null); setSelection({}); setPage(0); load(); return () => { sequence.current += 1; }; }, [month, dataVersion]);
  // The table rows carry only a few columns; the drawer needs the full record (override state, enrichment, note).
  const openTransaction = (id: string) => {
    setOpenError("");
    api<Transaction>(`/api/transactions/${encodeURIComponent(id)}`).then(setSelected).catch((reason) => setOpenError(reason instanceof Error ? reason.message : String(reason)));
  };

  const group = useMemo(() => data?.groups.find((item) => item.name === selection.group), [data, selection.group]);
  const category = useMemo(() => group?.categories.find((item) => item.category === selection.category), [group, selection.category]);
  const scope: Scope | null = useMemo(() => {
    if (!data) return null;
    const normalize = (rows: Array<{ method?: string; name?: string; count: number; amount: number }>) => rows.map((row) => ({ name: row.name ?? row.method ?? "Other", count: row.count, amount: row.amount }));
    if (category && group) return { level: "category", label: category.category, planned: category.planned, actual: category.recurringActual, forecast: category.forecast, variance: category.variance, status: category.status, transactions: category.transactions, payments: normalize(category.paymentBreakdown) };
    if (group) return { level: "group", label: group.name, planned: group.planned, actual: group.recurringActual, forecast: group.forecast, variance: group.variance, status: group.status, transactions: group.transactions, payments: normalize(group.paymentBreakdown) };
    return { level: "all", label: "All flexible spending", planned: data.summary.planned, actual: data.summary.actual, forecast: data.summary.forecast, variance: data.summary.variance, status: data.summary.forecast <= data.summary.planned ? "on_track" : "at_risk", transactions: data.groups.flatMap((item) => item.transactions), payments: normalize(data.sources.paymentMethods) };
  }, [data, group, category]);

  const trajectory = useMemo(() => scope && data ? buildTrajectory(scope.transactions, scope.planned, scope.forecast, data.month, data.asOf) : [], [scope, data]);
  const merchants = useMemo(() => topMerchants(scope?.transactions ?? []), [scope]);
  const sortedTransactions = useMemo(() => {
    const rows = [...(scope?.transactions ?? [])];
    const factor = sort.dir === "asc" ? 1 : -1;
    rows.sort((left, right) => {
      if (sort.col === "amount") return (left.amount - right.amount) * factor;
      if (sort.col === "date") return left.date.localeCompare(right.date) * factor || (left.amount - right.amount);
      return String(left[sort.col]).localeCompare(String(right[sort.col])) * factor;
    });
    return rows;
  }, [scope, sort]);
  const { treemapData, sectionsPresent } = useMemo(() => {
    const groups = group ? [group] : (data?.groups ?? []);
    const maxBySection = new Map<Section, number>();
    for (const item of groups) for (const entry of item.categories) if (entry.recurringActual > 0) maxBySection.set(item.section, Math.max(maxBySection.get(item.section) ?? 0, entry.recurringActual));
    const treemapData = groups.map((item) => ({
      name: item.name,
      children: item.categories.filter((entry) => entry.recurringActual > 0).map((entry) => ({
        name: entry.category, group: item.name, section: item.section, size: entry.recurringActual,
        pct: Math.round(60 + 40 * (entry.recurringActual / (maxBySection.get(item.section) || 1))),
      })),
    })).filter((item) => item.children.length);
    const present = SECTION_ORDER.filter((section) => groups.some((item) => item.section === section && item.categories.some((entry) => entry.recurringActual > 0)));
    return { treemapData, sectionsPresent: present };
  }, [data, group]);

  useEffect(() => { setPage(0); }, [selection.group, selection.category, sort.col, sort.dir]);

  const openInActivity = () => {
    if (scope?.level === "category" && category) onActivity({ category: category.category, classification: "expense" });
    else if (scope?.level === "group" && group) onActivity({ category: group.categories.map((entry) => entry.category), classification: "expense" });
    else onActivity({ classification: "expense" });
  };

  if (error) return <div className="empty error"><h2>Flexible spending could not be loaded</h2><p>{error}</p><button className="secondary" onClick={load}>Try again</button></div>;
  if (!data || !scope) return <div className="loading"><span />Loading flexible spending…</div>;

  const maxGroup = Math.max(...data.groups.flatMap((item) => [item.planned, item.recurringActual, item.forecast]), 1);
  const maxMerchant = merchants[0]?.amount || 1;
  const currentMonth = data.asOf.slice(0, 7);
  const elapsedDay = month < currentMonth ? daysInMonth(month) : month > currentMonth ? 0 : Number(data.asOf.slice(8, 10));
  const spentShare = scope.planned > 0 ? Math.min(100, scope.actual / scope.planned * 100) : scope.actual > 0 ? 100 : 0;
  const differences = [data.reconciliation.planDifference, data.reconciliation.categoryDifference, data.reconciliation.transactionDifference, data.reconciliation.paymentDifference, data.reconciliation.accountDifference];
  const reconciled = differences.every((value) => value === 0);
  const totalPages = Math.max(1, Math.ceil(sortedTransactions.length / pageSize));
  const pageRows = sortedTransactions.slice(page * pageSize, (page + 1) * pageSize);

  return <div className="page-stack flexible-page">
    <div className="plan-toolbar">
      <div className="month-switcher"><button aria-label="Previous month" onClick={() => onMonthChange(moveMonth(month, -1))}>←</button><strong>{monthLong(month)}</strong><button aria-label="Next month" onClick={() => onMonthChange(moveMonth(month, 1))}>→</button></div>
      <nav className="flex-breadcrumb" aria-label="Selection">
        <button className={scope.level === "all" ? "active" : ""} onClick={() => setSelection({})}>All flexible</button>
        {group && <><span>▸</span><button className={scope.level === "group" ? "active" : ""} onClick={() => setSelection({ group: group.name })}>{group.name}</button></>}
        {category && <><span>▸</span><button className="active" onClick={() => undefined}>{category.category}</button></>}
      </nav>
      <button className="secondary" onClick={openInActivity}>Open in Activity ↗</button>
    </div>

    <div className="metric-grid flexible-metrics">
      <div className="metric"><span>{scope.level === "all" ? "Flexible plan" : "Plan"}</span><strong>{brl.format(scope.planned)}</strong><small>{scope.label}</small></div>
      <div className={`metric ${scope.actual <= scope.planned ? "green" : "orange"}`}><span>Actual</span><strong>{brl.format(scope.actual)}</strong><div className={`metric-bar ${scope.actual <= scope.planned ? "good" : "over"}`}><span style={{ width: `${spentShare}%` }} /></div><small>{scope.planned > 0 ? `${Math.round(spentShare)}% of plan · ` : ""}{scope.transactions.length} purchase{scope.transactions.length === 1 ? "" : "s"}</small></div>
      <div className={`metric ${scope.forecast <= scope.planned ? "green" : "orange"}`}><span>Forecast</span><strong>{brl.format(scope.forecast)}</strong><small>{scope.variance > 0 ? "+" : ""}{brlPrecise.format(scope.variance)} vs plan</small></div>
      <div className={`metric ${scope.planned - scope.actual >= 0 ? "green" : "orange"}`}><span>Remaining now</span><strong>{brl.format(scope.planned - scope.actual)}</strong><small>Projected {brlPrecise.format(scope.planned - scope.forecast)}</small></div>
    </div>

    <section className="card flexible-trajectory"><div className="card-heading"><div><h2>Spending pace · {scope.label}</h2><p>Cumulative spending against a level plan line, all payment sources combined</p></div><i className={`row-status ${scope.status}`}>{statusText[scope.status] ?? scope.status}</i></div>
      <div className="chart-md"><ResponsiveContainer width="100%" height="100%"><ComposedChart data={trajectory} margin={{ top: 5, right: 12, left: 0, bottom: 0 }}><CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" /><XAxis dataKey="day" axisLine={false} tickLine={false} /><YAxis tickFormatter={(value) => `R$${compact.format(value)}`} axisLine={false} tickLine={false} /><Tooltip formatter={(value, name) => [brlPrecise.format(Number(value)), name === "planned" ? "Plan" : name === "actual" ? "Actual" : "Projection"]} labelFormatter={(day) => `Day ${day}`} /><Area isAnimationActive={false} type="monotone" dataKey="planned" stroke="var(--c2)" fill="var(--accent-wash)" strokeWidth={2} /><Line isAnimationActive={false} connectNulls={false} type="monotone" dataKey="actual" stroke="var(--accent)" strokeWidth={3} dot={false} /><Line isAnimationActive={false} type="monotone" dataKey="projected" stroke="var(--warn)" strokeWidth={2} strokeDasharray="6 5" dot={false} />{elapsedDay > 0 && elapsedDay < trajectory.length && <ReferenceLine x={elapsedDay} stroke="var(--muted)" strokeDasharray="2 4" label={{ value: "today", position: "insideTopRight", fill: "var(--muted)", fontSize: 9 }} />}</ComposedChart></ResponsiveContainer></div>
    </section>

    <div className="explorer-grid">
      <section className="card"><div className="card-heading"><div><h2>Budget groups</h2><p>Select a group, then a category, to drill in place</p></div></div>
        <div className="explorer-nav">{data.groups.map((item) => <div key={item.name} className={item.name === selection.group ? "nav-open" : ""}>
          <button className={`explorer-nav-group${item.name === selection.group && !category ? " active" : ""}`} onClick={() => setSelection((current) => current.group === item.name ? {} : { group: item.name })}>
            <span><strong>{item.name}</strong><small>{item.categories.length} categor{item.categories.length === 1 ? "y" : "ies"}{item.zeroBudget ? " · no budget" : ""}</small></span>
            <span className="explorer-nav-values"><b>{brlPrecise.format(item.recurringActual)}</b><small>{item.planned > 0 ? `${Math.round(item.recurringActual / item.planned * 100)}% of ${brl.format(item.planned)}` : "no budget"}</small></span>
            <AdherenceBar planned={item.planned} actual={item.recurringActual} forecast={item.forecast} status={item.status} max={maxGroup} />
          </button>
          {item.name === selection.group && <div className="explorer-subnav">{item.categories.map((entry) => <button key={entry.category} className={entry.category === selection.category ? "active" : ""} onClick={() => setSelection({ group: item.name, category: entry.category })}><span>{entry.category}</span><b>{brlPrecise.format(entry.recurringActual)}</b></button>)}</div>}
        </div>)}</div>
      </section>

      <section className="card"><div className="card-heading"><div><h2>{scope.level === "category" ? "Largest purchases" : "Where it goes"}</h2><p>{scope.level === "category" ? `Biggest merchants inside ${scope.label}` : "Area and shade both track actual spending; click a tile to drill in"}</p></div></div>
        {scope.level === "category"
          ? <div className="bar-list">{merchants.length ? merchants.map((merchant) => <div className="bar-list-row" key={merchant.merchant}><div className="bar-list-label">{merchant.merchant}<b>{brlPrecise.format(merchant.amount)}</b></div><div className="bar-track"><span style={{ width: `${merchant.amount / maxMerchant * 100}%`, background: SECTION_COLOR[group?.section ?? "everyday"] }} /></div></div>) : <div className="empty-sm">No observed merchants yet.</div>}</div>
          : <><div className="chart-md flexible-treemap"><ResponsiveContainer width="100%" height="100%"><Treemap data={treemapData} dataKey="size" isAnimationActive={false} stroke="var(--surface)" content={<TreemapCell />} onClick={(node: any) => { const groupName = node?.group ?? node?.payload?.group, categoryName = node?.name ?? node?.payload?.name; if (groupName) setSelection({ group: groupName, category: categoryName }); else if (categoryName && data.groups.some((entry) => entry.name === categoryName)) setSelection({ group: categoryName }); }}><Tooltip content={<TreemapTip />} /></Treemap></ResponsiveContainer></div>
            <div className="treemap-legend">{sectionsPresent.map((section) => <span key={section}><i style={{ background: SECTION_COLOR[section] }} />{SECTION_LABEL[section]}</span>)}</div></>}
      </section>
    </div>

    <section className="card">
      <div className="card-heading"><div><h2>Transactions · {scope.label}</h2><p>{sortedTransactions.length} purchase{sortedTransactions.length === 1 ? "" : "s"} — click a row to inspect or recategorize</p></div></div>
      {sortedTransactions.length ? <>
        <div className="table-wrap"><table className="explorer-table"><thead><tr>
          {(["date", "description", "category", "amount"] as const).map((col) => <th key={col} className={`sortable${col === "amount" ? " amount" : ""}${sort.col === col ? " active" : ""}`} onClick={() => setSort((current) => current.col === col ? { col, dir: current.dir === "asc" ? "desc" : "asc" } : { col, dir: col === "date" || col === "amount" ? "desc" : "asc" })}>{col[0].toUpperCase() + col.slice(1)}{sort.col === col ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}</th>)}
          <th>Account</th>
        </tr></thead><tbody>
          {pageRows.map((row) => <tr key={row.id} onClick={() => openTransaction(row.id)}>
            <td>{dayShort(row.date)}</td>
            <td><strong>{row.description}</strong>{row.projectId && <em className="project-badge">Project</em>}</td>
            <td><span className="tag">{row.category}</span></td>
            <td className="amount money-out">−{brlPrecise.format(row.amount)}</td>
            <td>{row.account}</td>
          </tr>)}
        </tbody></table></div>
        {totalPages > 1 && <div className="pagination"><span>Showing {page * pageSize + 1}–{Math.min((page + 1) * pageSize, sortedTransactions.length)} of {sortedTransactions.length}</span><div><button disabled={page === 0} onClick={() => setPage((value) => Math.max(0, value - 1))}>← Previous</button><b>Page {page + 1} of {totalPages}</b><button disabled={page + 1 >= totalPages} onClick={() => setPage((value) => value + 1)}>Next →</button></div></div>}
      </> : <div className="empty-sm">No transactions in this selection.</div>}
    </section>

    <div className={scope.level === "category" ? "flexible-detail-solo" : "dashboard-grid flexible-detail-grid"}>
      {scope.level !== "category" && <section className="card"><div className="card-heading"><div><h2>Top merchants</h2><p>Largest merchants inside {scope.label}</p></div></div>
        {merchants.length ? <div className="bar-list">{merchants.map((merchant) => <button className="bar-list-row bar-list-btn" key={merchant.merchant} onClick={() => onActivity({ search: merchant.merchant, classification: "expense" })}><div className="bar-list-label">{merchant.merchant}<b>{brlPrecise.format(merchant.amount)}</b><small>{merchant.count} transaction{merchant.count === 1 ? "" : "s"}</small></div><div className="bar-track"><span style={{ width: `${merchant.amount / maxMerchant * 100}%`, background: "var(--accent)" }} /></div></button>)}</div> : <div className="empty-sm">No observed merchants yet.</div>}
      </section>}
      <section className="card flexible-sources"><div className="card-heading"><div><h2>How it was paid</h2><p>Payment method is a drill-down only; it never determines the budget</p></div></div>
        <div className="source-breakdown-grid"><div><h3>Payment methods</h3>{scope.payments.map((source) => { const filters = paymentFilters(source.name, data.sources.accounts); return <button key={source.name} disabled={!filters} onClick={() => filters && onActivity(filters)}><span><strong>{source.name}</strong><small>{source.count} transactions</small></span><b>{brlPrecise.format(source.amount)}</b></button>; })}</div>
          <div><h3>Accounts and cards</h3>{data.sources.accounts.map((source) => <button key={source.id} onClick={() => onActivity({ accountId: source.id, classification: "expense" })}><span><strong>{source.name.trim()}</strong><small>{source.count} transactions · {source.share}%</small></span><b>{brlPrecise.format(source.amount)}</b></button>)}</div>
        </div>
        <div className={`flexible-reconciliation ${reconciled ? "good-money" : "bad-money"}`}><span>{reconciled ? "Reconciled to Plan" : "Reconciliation needs attention"}</span><b>{brlPrecise.format(Math.max(...differences.map(Math.abs)))}</b></div>
      </section>
    </div>

    {openError && <p className="error-inline" role="alert">Could not open the transaction: {openError}</p>}
    {selected && <TransactionDrawer transaction={selected} onClose={() => setSelected(null)} onSaved={() => { setSelected(null); load(); }} />}
  </div>;
}
