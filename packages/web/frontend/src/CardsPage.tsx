import { useEffect, useState } from "react";
import {
  Bar, BarChart, CartesianGrid, Cell, Legend, Pie, PieChart,
  ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import type { ActivityFilters } from "./ActivityPage";
import { api, query } from "./api";
import { Card, Empty, ErrorState, Loading, Metric } from "./components";
import { compact, day, inCurrency, moneyLabel, monthShort } from "./format";
import type { Period } from "./types";

type CardSummary = { id: string; name: string; brand: string | null; level: string | null; balance: number; creditLimit: number; availableLimit: number; used: number; utilization: number | null; dueDate: string | null; minimumPayment: number; currency: string };
type CurrencyTotal = { currency: string; amount: number; count: number };
type ForeignPurchases = CurrencyTotal & { firstDate: string; lastDate: string };
type CardDetail = {
  foreign: ForeignPurchases[];
  card: CardSummary;
  period: Period;
  totals: { spending: number; txnCount: number; avgTxn: number };
  categories: Array<{ category: string; amount: number; count: number }>;
  monthly: Array<{ month: string; amount: number }>;
  statements: Array<{ month: string | null; dueDate: string | null; currency: string; amount: number }>;
  merchants: Array<{ merchant: string; amount: number; count: number }>;
  installments: { foreign: CurrencyTotal[]; committedTotal: number; plans: Array<{ description: string; totalInstallments: number; paid: number; remaining: number; perInstallment: number; remainingAmount: number }> };
};
type CardSpending = {
  period: Period;
  currency: string;
  totals: { spending: number; count: number; avgPurchase: number; monthlyAverage: number; previousSpending: number; deltaPct: number | null; statements: number; fees: number; interest: number };
  cards: Array<{ id: string; name: string; spending: number; count: number }>;
  plastics: Array<{ accountId: string; accountName: string; number: string | null; additional: boolean; spending: number; count: number; lastDate: string }>;
  statements: Array<{ month: string; total: number; byCard: Record<string, number> }>;
  monthly: Array<{ month: string; total: number; byCard: Record<string, number> }>;
  categories: Array<{ category: string; amount: number; count: number }>;
  merchants: Array<{ merchant: string; amount: number; count: number }>;
  recurring: Array<{ merchant: string; months: number; count: number; amount: number; monthlyAverage: number; lastDate: string }>;
  recurringMonths: number;
  fees: Array<{ description: string; amount: number; count: number; interest: boolean }>;
  foreign: ForeignPurchases[];
  previousForeign: ForeignPurchases[];
  foreignStatements: CurrencyTotal[];
};

const COLORS = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)", "var(--c5)", "var(--c6)", "var(--c7)", "var(--c2)"];

const ALL_CARDS = "all";

export function CardsPage({ period, dataVersion, onActivity }: { period: Period; dataVersion?: string; onActivity: (filters: ActivityFilters) => void }) {
  const [cards, setCards] = useState<CardSummary[] | null>(null);
  const [selectedId, setSelectedId] = useState(ALL_CARDS);
  const [detail, setDetail] = useState<CardDetail | null>(null);
  const [spending, setSpending] = useState<CardSpending | null>(null);
  const [error, setError] = useState("");
  // Each effect ignores a response once it has been superseded or the page has gone, and a fresh request clears an old error.
  useEffect(() => {
    let current = true;
    setError("");
    api<{ cards: CardSummary[] }>("/api/cards").then((r) => { if (current) setCards(r.cards); }).catch((e) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [dataVersion]);
  useEffect(() => {
    let current = true;
    setError("");
    if (selectedId === ALL_CARDS) {
      setSpending(null);
      api<CardSpending>(`/api/cards/spending?${query(period)}`).then((r) => { if (current) setSpending(r); }).catch((e) => { if (current) setError(e.message); });
    } else {
      setDetail(null);
      api<CardDetail>(`/api/cards/${selectedId}?${query(period)}`).then((r) => { if (current) setDetail(r); }).catch((e) => { if (current) setError(e.message); });
    }
    return () => { current = false; };
  }, [selectedId, period.from, period.to, dataVersion]);
  if (error) return <ErrorState message={error} />;
  if (!cards) return <Loading />;
  if (cards.length === 0) return <div className="empty"><h2 style={{ fontFamily: "Georgia", fontWeight: 400 }}>No active credit cards</h2><p>Connect a card in Pluggy to see this view.</p></div>;
  return <div className="page-stack">
    <div className="card-tiles">
      <button className={`card-tile all-cards ${selectedId === ALL_CARDS ? "active" : ""}`} onClick={() => setSelectedId(ALL_CARDS)}>
        <div className="card-tile-top"><strong>All cards</strong><span className="brand-badge">Spending analysis</span></div>
        <div className="card-tile-foot"><small>{cards.length} {cards.length === 1 ? "card" : "cards"} together</small></div>
      </button>
      {cards.map((c) => {
        const util = c.utilization ?? 0;
        const tone = util >= 80 ? "high" : util >= 50 ? "mid" : "low";
        return <button key={c.id} className={`card-tile ${c.id === selectedId ? "active" : ""}`} onClick={() => setSelectedId(c.id)}>
          <div className="card-tile-top"><strong>{c.name.trim()}</strong>{c.brand && <span className="brand-badge">{[c.brand, c.level].filter(Boolean).join(" · ")}</span>}</div>
          <div className={`card-util ${tone}`}><span style={{ width: `${Math.min(100, util)}%` }} /></div>
          <div className="card-tile-foot"><b>{inCurrency(c.currency, c.used)}</b><small>of {inCurrency(c.currency, c.creditLimit)} · {util}%</small></div>
        </button>;
      })}
    </div>
    {selectedId === ALL_CARDS
      ? (!spending ? <Loading /> : <CardSpendingView data={spending} onCategoryClick={(category) => onActivity({ accountId: spending.cards.map((c) => c.id), category })} />)
      : (!detail ? <Loading /> : <CardDetailView detail={detail} onCategoryClick={(category) => onActivity({ accountId: detail.card.id, category })} />)}
  </div>;
}

function Exclusions({ rows, label }: { rows: (CurrencyTotal & Partial<ForeignPurchases>)[]; label: string }) {
  if (!rows?.length) return null;
  return <div className="flow-note">
    {label}
    {rows.map((row) => <div key={row.currency}>
      {row.currency} · {moneyLabel(row.amount, row.currency)} · {row.count} {row.count === 1 ? "item" : "items"}
      {row.firstDate && row.lastDate && ` · ${day(row.firstDate)} – ${day(row.lastDate)}`}
    </div>)}
  </div>;
}

function CardSpendingView({ data, onCategoryClick }: { data: CardSpending; onCategoryClick: (category: string) => void }) {
  const money = (value: number) => inCurrency(data.currency, value);
  const monthly = data.monthly.map((m) => ({ month: m.month, ...m.byCard }));
  const maxMerchant = data.merchants[0]?.amount || 1;
  const maxStatement = Math.max(...data.statements.map((s) => s.total), 1);
  const cardColor = new Map(data.cards.map((c, i) => [c.id, COLORS[i % COLORS.length]]));
  const interestTone = data.totals.interest > 0 ? "red" : "green";
  return <>
    <div className="metric-grid">
      <Metric label="Card spending (period)" value={money(data.totals.spending)} note={`${data.totals.count} purchases`} tone="orange" delta={data.totals.deltaPct} lowerIsBetter />
      <Metric label="Statements due (period)" value={money(data.totals.statements)} note={`${data.statements.length} ${data.statements.length === 1 ? "month" : "months"} billed · ${money(data.totals.monthlyAverage)} spent a month`} />
      <Metric label="Revolving & late charges" value={money(data.totals.interest)} note={data.totals.interest > 0 ? "Paid for not settling a statement in full" : "None in this period"} tone={interestTone} />
      <Metric label="Purchases abroad" value={String(data.foreign.reduce((sum, f) => sum + f.count, 0))} note={data.foreign.length ? data.foreign.map((f) => f.currency).join(" · ") : `All in ${data.currency}`} />
    </div>
    <Exclusions rows={data.foreign} label={`Purchases excluded from ${data.currency} spending`} />
    <Exclusions rows={data.previousForeign} label="Purchases excluded from the previous period" />
    <Exclusions rows={data.foreignStatements} label="Bills excluded from the statement total" />
    <div className="dashboard-grid">
      <Card title="Monthly spend by card" subtitle={`Purchases in ${data.currency} posted per month, stacked by card`} className="span-2">
        {data.totals.count ? <div className="chart-sm"><ResponsiveContainer width="100%" height="100%"><BarChart data={monthly}><CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)"/><XAxis dataKey="month" tickFormatter={monthShort} axisLine={false} tickLine={false}/><YAxis tickFormatter={(v) => compact.format(v)} axisLine={false} tickLine={false}/><Tooltip formatter={(v) => money(Number(v))} labelFormatter={(v) => monthShort(String(v))}/><Legend/>{data.cards.map((c, i) => <Bar key={c.id} isAnimationActive={false} dataKey={c.id} name={c.name} stackId="cards" fill={COLORS[i % COLORS.length]} radius={i === data.cards.length - 1 ? [5, 5, 0, 0] : 0}/>)}</BarChart></ResponsiveContainer></div> : <Empty small />}
      </Card>
      <Card title="Spending by category" subtitle="Click a category to see its card transactions" className="span-2">
        {data.categories.length ? <CategoryDonut currency={data.currency} categories={data.categories} onSelect={onCategoryClick} /> : <Empty small />}
      </Card>
      <Card title="Top merchants" subtitle="Where the cards are used most, fees left out">
        {data.merchants.length ? <div className="bar-list">{data.merchants.map((m, i) => <div className="bar-list-row" key={m.merchant}><div className="bar-list-label"><span className="swatch" style={{ background: COLORS[i % COLORS.length] }} />{m.merchant}<b>{money(m.amount)}</b></div><div className="bar-track"><span style={{ width: `${(m.amount / maxMerchant) * 100}%`, background: COLORS[i % COLORS.length] }} /></div></div>)}</div> : <Empty small />}
      </Card>
      <Card title="Fees & interest" subtitle={data.totals.fees > 0 ? `${money(data.totals.fees)} in issuer charges and IOF` : "No issuer charges in this period"}>
        {data.fees.length ? <div className="gauge-facts">{data.fees.map((f) => <div key={f.description}><span>{f.description}{f.interest && <em className="fee-flag"> interest</em>}</span><b>{money(f.amount)}</b></div>)}</div> : <Empty small message="No fees or interest. Nice." />}
      </Card>
      <Card title="Statements" subtitle="What the cards billed, by due month: the amount you pay">
        {data.statements.length ? <div className="bar-list">{data.statements.map((st) => <div className="bar-list-row" key={st.month}><div className="bar-list-label">{monthShort(st.month)}<b>{money(st.total)}</b></div><div className="bar-track stacked">{data.cards.filter((c) => st.byCard[c.id]).map((c) => <span key={c.id} title={`${c.name} ${money(st.byCard[c.id])}`} style={{ width: `${Math.max(0, st.byCard[c.id] / maxStatement) * 100}%`, background: cardColor.get(c.id) }} />)}</div></div>)}</div> : <Empty small message="No statements fall due in this period." />}
      </Card>
      <Card title="By card" subtitle="Share of the period's card spending">
        {data.cards.length ? <div className="bar-list">{data.cards.map((c, i) => <div className="bar-list-row" key={c.id}><div className="bar-list-label"><span className="swatch" style={{ background: COLORS[i % COLORS.length] }} />{c.name}<b>{money(c.spending)}</b></div><div className="bar-track"><span style={{ width: `${data.totals.spending ? (c.spending / data.totals.spending) * 100 : 0}%`, background: COLORS[i % COLORS.length] }} /></div></div>)}</div> : <Empty small />}
      </Card>
      <Card title="By physical card" subtitle="Each plastic on the accounts, by its final digits">
        {data.plastics.length ? <div className="gauge-facts">{data.plastics.map((pl) => <div key={`${pl.accountId}|${pl.number ?? ""}`}><span>{pl.number ? `•••• ${pl.number}` : "Number not reported"} · {pl.accountName}{pl.additional && <em className="plastic-flag"> additional</em>} · {pl.count} purchases</span><b>{money(pl.spending)}</b></div>)}</div> : <Empty small />}
      </Card>
      <Card title="Recurring charges" subtitle={`Merchants charged in at least ${data.recurringMonths} of the period's months`} className="span-2">
        {data.recurring.length ? <div className="table-wrap"><table className="card-spending-table"><thead><tr><th>Merchant</th><th>Months</th><th>Per month</th><th>Total</th><th>Last</th></tr></thead><tbody>{data.recurring.map((r) => <tr key={r.merchant}><td>{r.merchant}</td><td>{r.months}</td><td>{money(r.monthlyAverage)}</td><td>{money(r.amount)}</td><td>{day(r.lastDate)}</td></tr>)}</tbody></table></div> : <Empty small message="No merchant repeats across enough months." />}
      </Card>
    </div>
  </>;
}

function CardDetailView({ detail, onCategoryClick }: { detail: CardDetail; onCategoryClick: (category: string) => void }) {
  const c = detail.card;
  const maxMerchant = detail.merchants[0]?.amount || 1;
  const maxStatement = Math.max(...detail.statements.filter((s) => s.currency === c.currency).map((s) => s.amount), 1);
  return <>
    <div className="metric-grid">
      <Metric label="Spending (period)" value={inCurrency(c.currency, detail.totals.spending)} note={`${detail.totals.txnCount} purchases`} tone="orange" />
      <Metric label="Avg purchase" value={inCurrency(c.currency, detail.totals.avgTxn)} note="Per transaction" />
      <Metric label="Current balance" value={inCurrency(c.currency, c.used)} note={c.dueDate ? `Due ${day(c.dueDate)}` : "Open balance"} />
      <Metric label="Available limit" value={inCurrency(c.currency, c.availableLimit)} note={`Limit ${inCurrency(c.currency, c.creditLimit)}`} tone="green" />
    </div>
    <Exclusions rows={detail.foreign} label={`Purchases excluded from ${c.currency} spending`} />
    <Exclusions rows={detail.installments.foreign} label="Installments excluded from commitments" />
    <div className="dashboard-grid">
      <Card title="Spending by category" subtitle="Click a category to see its transactions on this card" className="span-2">
        {detail.categories.length ? <CategoryDonut currency={c.currency} categories={detail.categories} onSelect={onCategoryClick} /> : <Empty small />}
      </Card>
      <Card title="Utilization" subtitle="Balance against credit limit">
        <UtilizationGauge card={c} />
      </Card>
      <Card title="Monthly spend" subtitle="Purchases posted per month on this card">
        {detail.monthly.length ? <div className="chart-sm"><ResponsiveContainer width="100%" height="100%"><BarChart data={detail.monthly}><CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)"/><XAxis dataKey="month" tickFormatter={monthShort} axisLine={false} tickLine={false}/><YAxis tickFormatter={(v) => compact.format(v)} axisLine={false} tickLine={false}/><Tooltip formatter={(v) => moneyLabel(Number(v), c.currency)} labelFormatter={(v) => monthShort(String(v))}/><Bar isAnimationActive={false} dataKey="amount" radius={[5,5,0,0]} fill="var(--accent)"/></BarChart></ResponsiveContainer></div> : <Empty small />}
      </Card>
      <Card title="Installment commitments" subtitle={detail.installments.committedTotal > 0 ? `${inCurrency(c.currency, detail.installments.committedTotal)} still scheduled ahead` : "Nothing scheduled ahead"}>
        <InstallmentPanel currency={c.currency} installments={detail.installments} />
      </Card>
      <Card title="Statement history" subtitle="Total billed per statement">
        {detail.statements.length ? <div className="bar-list">{detail.statements.map((s, i) => <div className="bar-list-row" key={`${s.dueDate}-${s.currency}-${i}`}><div className="bar-list-label">{monthShort(s.month)}<b>{moneyLabel(s.amount, s.currency)}</b></div>{s.currency === c.currency && <div className="bar-track"><span style={{ width: `${(s.amount / maxStatement) * 100}%`, background: "var(--accent)" }} /></div>}</div>)}</div> : <Empty small message="No statements for this card." />}
      </Card>
      <Card title="Top merchants" subtitle="Where this card is used most, in the period">
        {detail.merchants.length ? <div className="bar-list">{detail.merchants.map((m, i) => <div className="bar-list-row" key={m.merchant}><div className="bar-list-label"><span className="swatch" style={{ background: COLORS[i % COLORS.length] }} />{m.merchant}<b>{inCurrency(c.currency, m.amount)}</b></div><div className="bar-track"><span style={{ width: `${(m.amount / maxMerchant) * 100}%`, background: COLORS[i % COLORS.length] }} /></div></div>)}</div> : <Empty small />}
      </Card>
    </div>
  </>;
}

function CategoryDonut({ currency, categories, onSelect }: { currency: string; categories: Array<{ category: string; amount: number }>; onSelect?: (category: string) => void }) {
  const total = categories.reduce((sum, item) => sum + item.amount, 0);
  return <div className="allocation">
    <div className="donut"><ResponsiveContainer width="100%" height="100%"><PieChart><Pie isAnimationActive={false} data={categories} dataKey="amount" nameKey="category" innerRadius="58%" outerRadius="82%" paddingAngle={2}>{categories.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]}/>)}</Pie><Tooltip formatter={(v) => moneyLabel(Number(v), currency)}/></PieChart></ResponsiveContainer><div><strong>{inCurrency(currency, total)}</strong><span>Total</span></div></div>
    <div className={`legend-list ${onSelect ? "clickable" : ""}`}>{categories.slice(0, 7).map((item, i) => {
      const inner = <><span style={{ background: COLORS[i % COLORS.length] }}/>{item.category}<b>{inCurrency(currency, item.amount)}</b><small>{total > 0 ? ((item.amount / total) * 100).toFixed(1) : "0"}%</small></>;
      return onSelect
        ? <button key={item.category} onClick={() => onSelect(item.category)} title={`View ${item.category} transactions`}>{inner}</button>
        : <div key={item.category}>{inner}</div>;
    })}</div>
  </div>;
}

function UtilizationGauge({ card }: { card: CardSummary }) {
  const util = card.utilization ?? 0;
  const color = util >= 80 ? "var(--crit)" : util >= 50 ? "var(--warn)" : "var(--good)";
  const data = [{ name: "Used", value: card.used }, { name: "Available", value: Math.max(0, card.creditLimit - card.used) }];
  return <div className="allocation">
    <div className="donut"><ResponsiveContainer width="100%" height="100%"><PieChart><Pie isAnimationActive={false} data={data} dataKey="value" innerRadius="58%" outerRadius="82%" startAngle={90} endAngle={-270} paddingAngle={1}><Cell fill={color}/><Cell fill="var(--inset)"/></Pie><Tooltip formatter={(v) => moneyLabel(Number(v), card.currency)}/></PieChart></ResponsiveContainer><div><strong style={{ color }}>{util}%</strong><span>used</span></div></div>
    <div className="gauge-facts">
      <div><span>Balance</span><b>{inCurrency(card.currency, card.used)}</b></div>
      <div><span>Available</span><b>{inCurrency(card.currency, card.availableLimit)}</b></div>
      <div><span>Limit</span><b>{inCurrency(card.currency, card.creditLimit)}</b></div>
      {card.minimumPayment > 0 && <div><span>Min. payment</span><b>{inCurrency(card.currency, card.minimumPayment)}</b></div>}
    </div>
  </div>;
}

function InstallmentPanel({ installments, currency }: { currency: string; installments: CardDetail["installments"] }) {
  if (!installments.plans.length) return <Empty small message="No open installment plans on this card." />;
  return <div className="plan-list">{installments.plans.map((p, i) => {
    const pct = p.totalInstallments ? (p.paid / p.totalInstallments) * 100 : 0;
    return <div className="plan-row" key={i}>
      <div className="plan-head"><strong>{p.description}</strong><b>{inCurrency(currency, p.remainingAmount)}</b></div>
      <div className="plan-progress"><span style={{ width: `${pct}%` }}/></div>
      <small>{p.paid} of {p.totalInstallments} paid · {p.remaining} × {moneyLabel(p.perInstallment, currency)} left</small>
    </div>;
  })}</div>;
}
