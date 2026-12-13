import { useEffect, useRef, useState } from "react";
import { Area, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api } from "./api";
import { brl, brlPrecise, compact, dayShortDateOnly, moneyLabel, monthLong } from "./format";

type MatchRule = { category?: string; description?: string };
type PlanTransaction = { id: string; currency: string; date: string; description: string; amount: number; category: string; classification: string; account: string; planMatch?: "manual" | "rule"; projectId?: string | null };
type PlanLine = {
  id: string; name: string; direction: "income" | "expense"; scope: "household" | "project";
  mode: "fixed" | "variable" | "reserve"; baselineAmount: number; currentAmount: number; actual: number; forecast: number;
  variance: number; dueDay: number | null; cadence: "monthly" | "quarterly" | "annual"; cadenceMonths: number[];
  matchRules: MatchRule[]; budgetCategory?: string | null; sortOrder: number; status: string; matchedTransactions: PlanTransaction[];
};
type CategoryGroup = {
  category: string; direction: "income" | "expense"; baselineAmount: number; planned: number; recurringActual: number;
  projectActual: number; totalActual: number; forecast: number; variance: number; status: string; zeroBudget: boolean;
  items: PlanLine[]; transactions: PlanTransaction[]; paymentBreakdown: Array<{ method: string; count: number; amount: number }>;
};
type FlexibleExpenseGroup = {
  name: string; section: "everyday" | "seasonal" | "review"; baselineAmount: number; planned: number;
  recurringActual: number; forecast: number; variance: number; status: string; zeroBudget: boolean;
  categories: CategoryGroup[]; transactions: PlanTransaction[]; paymentBreakdown: Array<{ method: string; count: number; amount: number }>;
};
type PlanData = {
  warnings?: string[];
  month: string; modelVersion?: 2; asOf: string; status: string;
  summary: {
    plannedIncome: number; plannedExpenses: number; plannedNet: number; actualIncome: number; actualExpenses: number;
    actualNet: number; forecastIncome: number; forecastExpenses: number; projectedNet: number; cashProjectedNet: number;
    unplannedAmount: number; projectActual: number; coverage: number; conflictCount: number; recurringActualExpenses?: number; budgetedCoverage?: number;
  };
  incomeCategories?: CategoryGroup[]; expenseCategories?: CategoryGroup[]; flexibleExpenseGroups?: FlexibleExpenseGroup[];
  zeroBudgetCategories?: CategoryGroup[]; zeroBudgetFlexibleGroups?: FlexibleExpenseGroup[];
  reconciliation?: { eligibleAmount: number; namedAmount?: number; categoryAmount: number; flexibleGroupAmount?: number; flexibleGroupDifference?: number; paymentAmount: number; recurringAmount: number; projectAmount: number; ignoredAmount: number; difference: number };
  lines: PlanLine[]; namedItems?: PlanLine[]; projects: PlanLine[]; unplanned: PlanTransaction[];
  conflicts: Array<PlanTransaction & { reason: string; candidateLineIds: string[]; assignmentScope?: "project" | "household" }>;
  ignoredTransactions: PlanTransaction[];
  chart: Array<{ day: number; planned: number; actual: number | null; projected: number }>;
  revisions: Array<{ id: number; name: string; propagation: string; createdAt: string }>;
};


function moveMonth(month: string, delta: number) {
  const [year, value] = month.split("-").map(Number);
  return new Date(Date.UTC(year, value - 1 + delta, 1)).toISOString().slice(0, 7);
}

const statusText: Record<string, string> = {
  on_track: "On track", watch: "Watch", at_risk: "At risk", under: "Below plan", missing: "Expected, not seen", unexpected: "Not planned",
};

export function PlanPage({ month, onMonthChange, dataVersion, onActivity }: {
  month: string; onMonthChange: (month: string) => void; dataVersion?: string;
  onActivity: (filters: { search?: string; classification?: string }) => void;
}) {
  const [data, setData] = useState<PlanData | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<PlanLine | "new" | null>(null);
  const [prefill, setPrefill] = useState<Partial<EditorValue> | undefined>();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const sequence = useRef(0);
  // Only the latest request may write state, so a slow response for an earlier month cannot replace the current one.
  const load = () => {
    const current = ++sequence.current;
    setError("");
    api<PlanData>(`/api/plan?month=${month}`)
      .then((next) => { if (current === sequence.current) setData(next); })
      .catch((reason) => { if (current === sequence.current) setError(reason instanceof Error ? reason.message : String(reason)); });
  };
  useEffect(() => { setData(null); load(); return () => { sequence.current += 1; }; }, [month, dataVersion]);
  // Run a plan action, reload on success and say so on screen when it fails.
  const perform = async (label: string, action: () => Promise<unknown>) => {
    setActionError("");
    try { await action(); load(); }
    catch (reason) { setActionError(`${label} failed: ${reason instanceof Error ? reason.message : String(reason)}`); }
  };

  const assign = async (transactionId: string, lineId: string) => {
    if (!lineId) return;
    const target = data?.lines.find((line) => line.id === lineId);
    await perform("Assigning the transaction", () => api(target?.scope === "project" ? "/api/plan/project-assignments" : "/api/plan/assignments", { method: "POST", body: JSON.stringify({ month, transactionId, lineId }) }));
  };
  const ignore = (transactionId: string) => perform("Excluding the transaction", () => api("/api/plan/ignored", { method: "POST", body: JSON.stringify({ month, transactionId }) }));
  const unassign = (transactionId: string, scope: "household" | "project" = "household") => perform("Unassigning the transaction", () => api(`/api/plan/${scope === "project" ? "project-assignments" : "assignments"}/${transactionId}`, { method: "DELETE" }));
  const restore = (transactionId: string) => perform("Restoring the transaction", () => api(`/api/plan/ignored/${transactionId}`, { method: "DELETE" }));

  if (error) return <div className="empty error"><h2>Plan could not be loaded</h2><p>{error}</p><button className="secondary" onClick={load}>Try again</button></div>;
  if (!data) return <div className="loading"><span />Loading plan…</div>;
  const summary = data.summary;
  const isClosed = month < data.asOf.slice(0, 7);
  const forecastLabel = isClosed ? "Final" : "Forecast";
  const displayedNet = isClosed ? summary.actualNet : summary.projectedNet;
  return <div className="page-stack plan-page">
    {actionError && <p className="error-inline" role="alert">{actionError}</p>}
    {data.warnings?.map((warning) => <p className="error-inline" role="alert" key={warning}>{warning}</p>)}
    <div className="plan-toolbar">
      <div className="month-switcher"><button aria-label="Previous month" onClick={() => onMonthChange(moveMonth(month, -1))}>←</button><strong>{monthLong(month)}</strong><button aria-label="Next month" onClick={() => onMonthChange(moveMonth(month, 1))}>→</button></div>
      <button className="primary" onClick={() => { setPrefill(undefined); setEditing("new"); }}>+ Add plan item</button>
    </div>

    <section className={`plan-hero ${data.status}`}>
      <div><span className={`plan-status ${data.status}`}>{statusText[data.status]}</span><p>{isClosed ? "Final month balance" : "Projected month-end balance"}</p><strong className={displayedNet >= 0 ? "positive" : "negative"}>{brl.format(displayedNet)}</strong><small>Original plan {brl.format(summary.plannedNet)} · projects are tracked separately</small></div>
      <div className="reliability-grid">
        <div><span>Budgeted coverage</span><b>{summary.budgetedCoverage ?? summary.coverage}%</b><small>of eligible value in budgeted categories</small></div>
        <div><span>Zero-budget</span><b>{brl.format(summary.unplannedAmount)}</b><small>{data.zeroBudgetFlexibleGroups?.length ?? data.zeroBudgetCategories?.length ?? data.unplanned.length} budget group{(data.zeroBudgetFlexibleGroups?.length ?? data.zeroBudgetCategories?.length ?? data.unplanned.length) === 1 ? "" : "s"}</small></div>
        <div><span>Conflicts</span><b>{summary.conflictCount}</b><small>need classification or assignment</small></div>
      </div>
    </section>

    <div className="metric-grid plan-metrics">
      <PlanMetric label="Income" planned={summary.plannedIncome} actual={summary.actualIncome} forecast={summary.forecastIncome} isClosed={isClosed} good={(isClosed ? summary.actualIncome : summary.forecastIncome) >= summary.plannedIncome} />
      <PlanMetric label="Recurring expenses" planned={summary.plannedExpenses} actual={summary.recurringActualExpenses ?? summary.actualExpenses} forecast={summary.forecastExpenses} isClosed={isClosed} good={(isClosed ? summary.actualExpenses : summary.forecastExpenses) <= summary.plannedExpenses} />
      <PlanMetric label="Projects paid" planned={0} actual={summary.projectActual} forecast={summary.projectActual} isClosed={isClosed} neutral />
      <div className="metric"><span>Plan revisions</span><strong>{data.revisions.length}</strong><small>Baseline remains visible</small></div>
    </div>

    <section className="card plan-chart-card">
      <div className="card-heading"><div><h2>Spending trajectory</h2><p>{isClosed ? "Household plan and final observed actuals" : "Household plan, observed actuals, and behavior-aware projection"}</p></div></div>
      <div className="chart-md"><ResponsiveContainer width="100%" height="100%"><ComposedChart data={data.chart} margin={{ top: 5, right: 12, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)"/><XAxis dataKey="day" axisLine={false} tickLine={false}/><YAxis tickFormatter={(value) => `R$${compact.format(value)}`} axisLine={false} tickLine={false}/>
        <Tooltip formatter={(value, name) => [brlPrecise.format(Number(value)), name === "planned" ? "Plan" : name === "actual" ? "Actual" : "Projection"]} labelFormatter={(day) => `Day ${day}`}/>
        <Area isAnimationActive={false} type="monotone" dataKey="planned" stroke="var(--c2)" fill="var(--accent-wash)" strokeWidth={2}/>
        <Line isAnimationActive={false} connectNulls={false} type="monotone" dataKey="actual" stroke="var(--accent)" strokeWidth={3} dot={false}/>
        {!isClosed && <Line isAnimationActive={false} type="monotone" dataKey="projected" stroke="var(--warn)" strokeWidth={2} strokeDasharray="6 5" dot={false}/>}
      </ComposedChart></ResponsiveContainer></div>
    </section>

    <>
      <PlanSection title="Income" subtitle="Named income commitments and deposits received" actionLabel="+ Income item" forecastLabel={forecastLabel} onAdd={() => { setPrefill({ scope: "household", direction: "income", mode: "fixed" }); setEditing("new"); }} lines={(data.namedItems ?? []).filter((line) => line.direction === "income")} expanded={expanded} setExpanded={setExpanded} onEdit={setEditing} onUnassign={unassign} onIgnore={ignore} />
      <PlanSection title="Household commitments" subtitle="Named expenses stay visible and match before flexible categories" actionLabel="+ Expense item" forecastLabel={forecastLabel} onAdd={() => { setPrefill({ scope: "household", direction: "expense", mode: "fixed" }); setEditing("new"); }} lines={(data.namedItems ?? []).filter((line) => line.direction === "expense" && line.mode !== "reserve")} expanded={expanded} setExpanded={setExpanded} onEdit={setEditing} onUnassign={unassign} onIgnore={ignore} />
      <PlanSection title="Reserves" subtitle="Named provisions for irregular expenses" actionLabel="+ Reserve item" forecastLabel={forecastLabel} onAdd={() => { setPrefill({ scope: "household", direction: "expense", mode: "reserve" }); setEditing("new"); }} lines={(data.namedItems ?? []).filter((line) => line.mode === "reserve")} expanded={expanded} setExpanded={setExpanded} onEdit={setEditing} onUnassign={unassign} onIgnore={ignore} />
      {(data.incomeCategories?.length ?? 0) > 0 && <CategorySection title="Other income by category" subtitle="Income not captured by a named item" forecastLabel={forecastLabel} groups={data.incomeCategories ?? []} projects={data.projects} onAssignProject={assign} onRemoveProject={(transactionId) => unassign(transactionId, "project")} onEdit={setEditing} onSetBudget={(category, direction) => { setPrefill({ name: category, budgetCategory: category, direction, scope: "household", mode: "variable" }); setEditing("new"); }} />}
      <FlexibleExpenseSection groups={data.flexibleExpenseGroups ?? []} projects={data.projects} forecastLabel={forecastLabel} onAssignProject={assign} onEdit={setEditing} onSetBudget={(category) => { setPrefill({ name: category, budgetCategory: category, direction: "expense", scope: "household", mode: "variable" }); setEditing("new"); }} />
      {data.reconciliation && <section className="card"><div className="card-heading"><div><h2>Spending reconciliation</h2><p>Compare named items and flexible groups against eligible spending.</p></div><b className={data.reconciliation.difference === 0 && (data.reconciliation.flexibleGroupDifference ?? 0) === 0 ? "good-money" : "bad-money"}>{brlPrecise.format(data.reconciliation.difference)}</b></div><div className="reliability-grid"><div><span>Eligible</span><b>{brlPrecise.format(data.reconciliation.eligibleAmount)}</b></div><div><span>Named items</span><b>{brlPrecise.format(data.reconciliation.namedAmount ?? 0)}</b></div><div><span>Flexible groups</span><b>{brlPrecise.format(data.reconciliation.flexibleGroupAmount ?? data.reconciliation.categoryAmount)}</b><small>category difference {brlPrecise.format(data.reconciliation.flexibleGroupDifference ?? 0)}</small></div></div></section>}
    </>

    <section className="card">
      <div className="card-heading"><div><h2>Projects</h2><p>Tracked separately and excluded from the monthly balance</p></div><button className="secondary" onClick={() => { setPrefill({ scope: "project", direction: "expense" }); setEditing("new"); }}>+ Project item</button></div>
      {data.projects.length ? <PlanTable lines={data.projects} forecastLabel={forecastLabel} expanded={expanded} setExpanded={setExpanded} onEdit={setEditing} onUnassign={unassign} onIgnore={ignore} /> : <div className="empty-sm">No project plan yet.</div>}
    </section>

    {data.conflicts.length > 0 && <section className="card attention-card">
      <div className="card-heading"><div><h2>Matching conflicts</h2><p>Resolve these to improve plan coverage and forecast quality</p></div></div>
      <div className="attention-list">
        {data.conflicts.map((row) => <div className="attention-row conflict" key={`${row.id}-${row.assignmentScope}-${row.reason}`}><div><span className="attention-kind">Conflict</span><strong>{row.description}</strong><small>{row.reason} · {row.category} · {dayShortDateOnly(row.date)}</small></div><b>{moneyLabel(row.amount, row.currency)}</b>{row.assignmentScope
          ? <button className="secondary" onClick={() => unassign(row.id, row.assignmentScope)}>Unassign</button>
          : <button className="secondary" onClick={() => onActivity({ search: row.description })}>Review</button>}</div>)}
      </div>
      <ListTotal label="Total needing attention" rows={data.conflicts} />
    </section>}

    {data.ignoredTransactions.length > 0 && <details className="card ignored-card"><summary>{data.ignoredTransactions.length} ignored movement{data.ignoredTransactions.length === 1 ? "" : "s"}</summary><div className="attention-list">{data.ignoredTransactions.map((row) => <div className="attention-row" key={row.id}><div><strong>{row.description}</strong><small>{row.category} · {dayShortDateOnly(row.date)}</small></div><b>{moneyLabel(row.amount, row.currency)}</b><button className="secondary" onClick={() => restore(row.id)}>Restore</button></div>)}</div><ListTotal label="Total ignored" rows={data.ignoredTransactions} /></details>}

    {editing && <PlanEditor month={month} line={editing === "new" ? undefined : editing} prefill={prefill} onClose={() => { setEditing(null); setPrefill(undefined); }} onSaved={() => { setEditing(null); setPrefill(undefined); load(); }} />}
  </div>;
}

function PlanMetric({ label, planned, actual, forecast, isClosed, good, neutral }: { label: string; planned: number; actual: number; forecast: number; isClosed: boolean; good?: boolean; neutral?: boolean }) {
  return <div className={`metric ${neutral ? "" : good ? "green" : "orange"}`}><span>{label}</span><strong>{brl.format(isClosed ? actual : forecast)}</strong><small>Plan {brl.format(planned)} · {isClosed ? "final" : "actual"} {brl.format(actual)}</small></div>;
}

const flexibleSectionLabels: Record<FlexibleExpenseGroup["section"], { title: string; subtitle: string }> = {
  everyday: { title: "Everyday", subtitle: "Frequent spending that benefits from a stable monthly envelope" },
  seasonal: { title: "Occasional & seasonal", subtitle: "Less frequent spending reviewed across the month" },
  review: { title: "Needs review", subtitle: "Mixed or unknown categories kept visible for cleanup" },
};

function FlexibleExpenseSection({ groups, projects, forecastLabel, onAssignProject, onSetBudget, onEdit }: { groups: FlexibleExpenseGroup[]; projects: PlanLine[]; forecastLabel: string; onAssignProject: (transactionId: string, lineId: string) => Promise<void>; onSetBudget: (category: string) => void; onEdit: (line: PlanLine) => void }) {
  const totals = groups.reduce((sum, group) => ({ planned: sum.planned + group.planned, actual: sum.actual + group.recurringActual, forecast: sum.forecast + group.forecast, variance: sum.variance + group.variance }), { planned: 0, actual: 0, forecast: 0, variance: 0 });
  const sections = (["everyday", "seasonal", "review"] as const).map((section) => ({ section, groups: groups.filter((group) => group.section === section) })).filter((entry) => entry.groups.length);
  return <section className="card"><div className="card-heading"><div><h2>Flexible spending</h2><p>Economic budget groups first; exact categories and payment methods remain available below</p></div></div>
    <div className="plan-table flexible-plan-table"><div className="plan-table-head"><span>Budget group</span><span>Plan</span><span>Actual</span><span>{forecastLabel}</span><span>Variance</span><span>Payments</span><span>Status</span><span /></div>
      {sections.map(({ section, groups: sectionGroups }) => <div className="flexible-section" key={section}><div className={`flexible-section-label ${section}`}><strong>{flexibleSectionLabels[section].title}</strong><small>{flexibleSectionLabels[section].subtitle}</small></div>
        {sectionGroups.map((group) => <details className="plan-line flexible-group" key={group.name}><summary className="plan-line-main"><span className="plan-name"><strong>{group.name}</strong><small>{group.categories.length} categor{group.categories.length === 1 ? "y" : "ies"}{group.zeroBudget ? " · no group budget yet" : ""}</small></span><span>{brlPrecise.format(group.planned)}</span><span>{brlPrecise.format(group.recurringActual)}</span><span>{brlPrecise.format(group.forecast)}</span><span className={group.variance > 0 ? "bad-money" : "good-money"}>{group.variance > 0 ? "+" : ""}{brlPrecise.format(group.variance)}</span><span>{group.paymentBreakdown.reduce((total, method) => total + method.count, 0)} txns</span><span><i className={`row-status ${group.status}`}>{statusText[group.status] ?? group.status}</i></span><span className="chevron">⌄</span></summary>
          <div className="plan-line-detail flexible-group-detail"><div className="rule-summary"><b>Payment methods</b>{group.paymentBreakdown.length ? group.paymentBreakdown.map((method) => <span key={method.method}>{method.method} · {method.count} · {brlPrecise.format(method.amount)}</span>) : <span>No observed transactions</span>}<span>Payment method never changes the budget group.</span></div>
            <div className="category-breakdown"><b>Category breakdown</b>{group.categories.map((category) => <CategoryDrilldown key={category.category} category={category} projects={projects} forecastLabel={forecastLabel} onAssignProject={onAssignProject} onSetBudget={onSetBudget} onEdit={onEdit} />)}</div>
          </div>
        </details>)}
      </div>)}
      <div className="plan-table-total" aria-label="Flexible spending total"><span className="plan-total-name"><strong>Total</strong><small>{groups.length} budget group{groups.length === 1 ? "" : "s"}</small></span><span>{brlPrecise.format(totals.planned)}</span><span>{brlPrecise.format(totals.actual)}</span><span>{brlPrecise.format(totals.forecast)}</span><span className={totals.variance > 0 ? "bad-money" : "good-money"}>{totals.variance > 0 ? "+" : ""}{brlPrecise.format(totals.variance)}</span><span /><span /><span /></div>
    </div>
  </section>;
}

function CategoryDrilldown({ category, projects, forecastLabel, onAssignProject, onSetBudget, onEdit }: { category: CategoryGroup; projects: PlanLine[]; forecastLabel: string; onAssignProject: (transactionId: string, lineId: string) => Promise<void>; onSetBudget: (category: string) => void; onEdit: (line: PlanLine) => void }) {
  return <details className="category-drilldown"><summary><strong>{category.category}</strong><span>Plan {brlPrecise.format(category.planned)}</span><span>Actual {brlPrecise.format(category.recurringActual)}</span><span>{forecastLabel} {brlPrecise.format(category.forecast)}</span><i className="chevron">⌄</i></summary><div className="category-drilldown-detail">
    <div className="rule-summary"><b>Category budget</b>{category.items.length ? category.items.map((item) => <span key={item.id}>{item.name} · {brlPrecise.format(item.currentAmount)} <button className="text-button" onClick={() => onEdit(item)}>Edit</button></span>) : <><span>No category-specific planned item.</span><button className="secondary" onClick={() => onSetBudget(category.category)}>Set category budget</button></>}</div>
    <div className="category-transactions"><div className="matched-list">{category.transactions.length ? category.transactions.map((transaction) => <div key={transaction.id}><span>{dayShortDateOnly(transaction.date)}</span><strong>{transaction.description}</strong><small>{transaction.account}</small><b>{brlPrecise.format(transaction.amount)}</b>{projects.length > 0 && <details className="project-picker"><summary>Project</summary><div>{projects.map((project) => <button className="text-button" key={project.id} aria-label={`Assign ${transaction.description} to ${project.name}`} onClick={() => onAssignProject(transaction.id, project.id)}>{project.name}</button>)}</div></details>}</div>) : <p>No observed transaction in this category.</p>}</div><div className="category-subtotal" aria-label={`${category.category} subtotal`}><span><strong>{category.category} subtotal</strong><small>{category.transactions.length} transaction{category.transactions.length === 1 ? "" : "s"}</small></span><b>{brlPrecise.format(category.recurringActual)}</b></div></div>
  </div></details>;
}

function CategorySection({ title, subtitle, groups, projects, forecastLabel, onAssignProject, onRemoveProject, onSetBudget, onEdit }: { title: string; subtitle: string; groups: CategoryGroup[]; projects: PlanLine[]; forecastLabel: string; onAssignProject: (transactionId: string, lineId: string) => Promise<void>; onRemoveProject: (transactionId: string) => Promise<void>; onSetBudget: (category: string, direction: "income" | "expense") => void; onEdit: (line: PlanLine) => void }) {
  const totals = groups.reduce((sum, group) => ({ planned: sum.planned + group.planned, actual: sum.actual + group.recurringActual, forecast: sum.forecast + group.forecast, variance: sum.variance + group.variance }), { planned: 0, actual: 0, forecast: 0, variance: 0 });
  return <section className="card"><div className="card-heading"><div><h2>{title}</h2><p>{subtitle}</p></div></div>
    <div className="plan-table"><div className="plan-table-head"><span>Category</span><span>Plan</span><span>Actual</span><span>{forecastLabel}</span><span>Variance</span><span>Payments</span><span>Status</span><span /></div>
      {groups.map((group) => <details className="plan-line" key={`${group.direction}-${group.category}`}><summary className="plan-line-main"><span className="plan-name"><strong>{group.category}</strong><small>{group.zeroBudget ? "No budget yet" : `${group.items.length} planned item${group.items.length === 1 ? "" : "s"}`}</small></span><span>{brlPrecise.format(group.planned)}</span><span>{brlPrecise.format(group.recurringActual)}</span><span>{brlPrecise.format(group.forecast)}</span><span className={group.variance > 0 && group.direction === "expense" ? "bad-money" : "good-money"}>{group.variance > 0 ? "+" : ""}{brlPrecise.format(group.variance)}</span><span>{group.paymentBreakdown.reduce((total, method) => total + method.count, 0)} txns</span><span><i className={`row-status ${group.status}`}>{statusText[group.status] ?? group.status}</i></span><span className="chevron">⌄</span></summary>
        <div className="plan-line-detail"><div className="rule-summary"><b>Payment methods</b>{group.paymentBreakdown.length ? group.paymentBreakdown.map((method) => <span key={method.method}>{method.method} · {method.count} · {brlPrecise.format(method.amount)}</span>) : <span>No observed transactions</span>}{group.zeroBudget && <button className="secondary" onClick={() => onSetBudget(group.category, group.direction)}>Set budget</button>}</div>
          {group.items.length > 0 && <div className="rule-summary"><b>Planned items</b>{group.items.map((item) => <span key={item.id}>{item.name} · {brlPrecise.format(item.currentAmount)} <button className="text-button" onClick={() => onEdit(item)}>Edit</button></span>)}</div>}
          <div className="matched-list">{group.transactions.map((transaction) => <div key={transaction.id}><span>{dayShortDateOnly(transaction.date)}</span><strong>{transaction.description}</strong><small>{transaction.account}</small><b>{brlPrecise.format(transaction.amount)}</b>{group.direction === "expense" && <select aria-label={`Project for ${transaction.description}`} value={transaction.projectId ?? ""} onChange={(event) => event.target.value ? onAssignProject(transaction.id, event.target.value) : onRemoveProject(transaction.id)}><option value="">No project</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select>}</div>)}</div>
        </div>
      </details>)}
      <div className="plan-table-total" aria-label={`${title} total`}><span className="plan-total-name"><strong>Total</strong><small>{groups.length} categor{groups.length === 1 ? "y" : "ies"}</small></span><span>{brlPrecise.format(totals.planned)}</span><span>{brlPrecise.format(totals.actual)}</span><span>{brlPrecise.format(totals.forecast)}</span><span className={totals.variance > 0 ? "bad-money" : "good-money"}>{totals.variance > 0 ? "+" : ""}{brlPrecise.format(totals.variance)}</span><span /><span /><span /></div>
    </div>
  </section>;
}

function PlanSection({ title, subtitle, actionLabel, forecastLabel, onAdd, lines, expanded, setExpanded, onEdit, onUnassign, onIgnore }: { title: string; subtitle: string; actionLabel: string; forecastLabel: string; onAdd: () => void; lines: PlanLine[]; expanded: string | null; setExpanded: (id: string | null) => void; onEdit: (line: PlanLine) => void; onUnassign: (id: string, scope?: "household" | "project") => void; onIgnore: (id: string) => void }) {
  return <section className="card"><div className="card-heading"><div><h2>{title}</h2><p>{subtitle}</p></div><button className="secondary" onClick={onAdd}>{actionLabel}</button></div>{lines.length ? <PlanTable lines={lines} forecastLabel={forecastLabel} expanded={expanded} setExpanded={setExpanded} onEdit={onEdit} onUnassign={onUnassign} onIgnore={onIgnore} /> : <div className="empty-sm">No items in this group.</div>}</section>;
}

function PlanTable({ lines, forecastLabel, expanded, setExpanded, onEdit, onUnassign, onIgnore }: { lines: PlanLine[]; forecastLabel: string; expanded: string | null; setExpanded: (id: string | null) => void; onEdit: (line: PlanLine) => void; onUnassign: (id: string, scope?: "household" | "project") => void; onIgnore: (id: string) => void }) {
  const totals = lines.reduce((result, line) => ({
    baseline: result.baseline + line.baselineAmount,
    current: result.current + line.currentAmount,
    actual: result.actual + line.actual,
    forecast: result.forecast + line.forecast,
    variance: result.variance + line.variance,
  }), { baseline: 0, current: 0, actual: 0, forecast: 0, variance: 0 });
  return <div className="plan-table"><div className="plan-table-head"><span>Item</span><span>Baseline</span><span>Current plan</span><span>Actual</span><span>{forecastLabel}</span><span>Variance</span><span>Status</span><span /></div>{lines.map((line) => {
    const denominator = Math.max(line.currentAmount, line.forecast, 1), actualWidth = Math.min(100, line.actual / denominator * 100), planWidth = Math.min(100, line.currentAmount / denominator * 100);
    return <div className={`plan-line ${expanded === line.id ? "expanded" : ""}`} key={line.id}>
      <button className="plan-line-main" onClick={() => setExpanded(expanded === line.id ? null : line.id)} aria-expanded={expanded === line.id}>
        <span className="plan-name"><strong>{line.name}</strong><small>{line.mode}{line.dueDay ? ` · due day ${line.dueDay}` : ""}</small><i className="mini-track"><em style={{ width: `${planWidth}%` }}/><b style={{ width: `${actualWidth}%` }}/></i></span>
        <span>{brlPrecise.format(line.baselineAmount)}</span><span className={line.baselineAmount !== line.currentAmount ? "revised" : ""}>{brlPrecise.format(line.currentAmount)}</span><span>{brlPrecise.format(line.actual)}</span><span>{brlPrecise.format(line.forecast)}</span><span className={line.variance > 0 && line.direction === "expense" ? "bad-money" : "good-money"}>{line.variance > 0 ? "+" : ""}{brlPrecise.format(line.variance)}</span><span><i className={`row-status ${line.status}`}>{statusText[line.status] ?? line.status}</i></span><span className="chevron">⌄</span>
      </button>
      {expanded === line.id && <div className="plan-line-detail"><div className="rule-summary"><b>Matching</b>{line.budgetCategory && <span>Category · {line.budgetCategory}</span>}{line.matchRules.length ? line.matchRules.map((rule, index) => <span key={index}>{[rule.category, rule.description].filter(Boolean).join(" · ")}</span>) : <span>{line.scope === "household" ? "Category remainder" : "Manual assignment only"}</span>}<button className="secondary" onClick={() => onEdit(line)}>Edit item</button></div><div className="matched-list">{line.matchedTransactions.length ? line.matchedTransactions.map((transaction) => <div key={transaction.id}><span>{dayShortDateOnly(transaction.date)}</span><strong>{transaction.description}</strong><small>{transaction.category}</small><b>{brlPrecise.format(transaction.amount)}</b><button className="text-button" onClick={() => transaction.planMatch === "manual" ? onUnassign(transaction.id, line.scope) : onIgnore(transaction.id)}>{transaction.planMatch === "manual" ? "Unassign" : "Exclude"}</button></div>) : <p>No matching observed transaction yet.</p>}</div></div>}
    </div>;
  })}<div className="plan-table-total" aria-label="Total"><span className="plan-total-name"><strong>Total</strong><small>{lines.length} item{lines.length === 1 ? "" : "s"}</small></span><span>{brlPrecise.format(totals.baseline)}</span><span>{brlPrecise.format(totals.current)}</span><span>{brlPrecise.format(totals.actual)}</span><span>{brlPrecise.format(totals.forecast)}</span><span className={totals.variance > 0 ? "bad-money" : "good-money"}>{totals.variance > 0 ? "+" : ""}{brlPrecise.format(totals.variance)}</span><span /><span /></div></div>;
}

function ListTotal({ label, rows }: { label: string; rows: PlanTransaction[] }) {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(row.currency, (totals.get(row.currency) ?? 0) + row.amount);
  return <div className="list-total" aria-label={label}><span><strong>{label}</strong><small>{rows.length} movement{rows.length === 1 ? "" : "s"}</small></span><b>{Array.from(totals, ([currency, amount]) => moneyLabel(amount, currency)).join(" · ")}</b></div>;
}

type EditorValue = {
  name: string; amount: number; direction: "income" | "expense"; scope: "household" | "project"; mode: "fixed" | "variable" | "reserve";
  dueDay: number | null; budgetCategory: string; matchCategory: string; rules: MatchRule[];
  recurring: boolean; propagation: "month" | "future"; transactionId?: string;
};

function PlanEditor({ month, line, prefill, onClose, onSaved }: { month: string; line?: PlanLine; prefill?: Partial<EditorValue>; onClose: () => void; onSaved: () => void }) {
  const [value, setValue] = useState<EditorValue>({
    name: line?.name ?? prefill?.name ?? "", amount: line?.currentAmount ?? prefill?.amount ?? 0,
    direction: line?.direction ?? prefill?.direction ?? "expense", scope: line?.scope ?? prefill?.scope ?? "household",
    mode: line?.mode ?? prefill?.mode ?? "fixed", dueDay: line?.dueDay ?? null,
    budgetCategory: line?.budgetCategory ?? prefill?.budgetCategory ?? "", matchCategory: prefill?.matchCategory ?? "",
    // The whole rule list is edited, so rules beyond the first survive a save. An empty editor starts with one blank row.
    rules: line ? line.matchRules.map((rule) => ({ ...rule })) : prefill?.matchCategory ? [{ category: prefill.matchCategory }] : [],
    recurring: true, propagation: "month", transactionId: prefill?.transactionId,
  });
  const [saving, setSaving] = useState(false), [error, setError] = useState("");
  const set = <K extends keyof EditorValue>(key: K, next: EditorValue[K]) => setValue((current) => ({ ...current, [key]: next }));
  const setRule = (index: number, patch: MatchRule) => setValue((current) => {
    const rules = current.rules.length ? [...current.rules] : [{}];
    rules[index] = { ...rules[index], ...patch };
    return { ...current, rules };
  });
  const save = async () => {
    setSaving(true); setError("");
    const matchRules = value.rules.map((rule) => ({ category: rule.category?.trim() || undefined, description: rule.description?.trim() || undefined })).filter((rule) => rule.category || rule.description);
    // Cadence is not editable here, so it is not sent: a new item defaults to monthly and an edited item keeps its own.
    const body = { name: value.name, amount: Number(value.amount), direction: value.direction, scope: value.scope, mode: value.mode, dueDay: value.dueDay, budgetCategory: value.scope === "household" ? value.budgetCategory || null : null, matchRules, recurring: value.recurring };
    try {
      let lineId = line?.id;
      if (line) {
        // Send only edited fields. A full form would promote this month's exceptions to future defaults.
        const original = { ...line, amount: line.currentAmount };
        const patch = Object.fromEntries(Object.entries(body).filter(([key, field]) =>
          key !== "recurring" && JSON.stringify(field) !== JSON.stringify(original[key as keyof typeof original])));
        await api(`/api/plan/lines/${line.id}`, { method: "PATCH", body: JSON.stringify({ ...patch, propagation: value.propagation }) });
      } else { const created = await api<{ id: string }>("/api/plan/lines", { method: "POST", body: JSON.stringify({ month, ...body }) }); lineId = created.id; }
      if (value.transactionId && lineId) await api(value.scope === "project" ? "/api/plan/project-assignments" : "/api/plan/assignments", { method: "POST", body: JSON.stringify({ month, transactionId: value.transactionId, lineId }) });
      onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); setSaving(false); }
  };
  const remove = async () => {
    if (!line || !window.confirm(`Remove ${line.name} from the plan?`)) return;
    setSaving(true);
    try { await api(`/api/plan/lines/${line.id}?propagation=${value.propagation}`, { method: "DELETE" }); onSaved(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); setSaving(false); }
  };
  return <div className="drawer-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}><aside className="drawer plan-editor"><button className="drawer-close" onClick={onClose}>×</button><p className="eyebrow">{line ? "EDIT PLAN ITEM" : "NEW PLAN ITEM"}</p><h2>{line ? line.name : "Add to monthly plan"}</h2>
    <div className="editor-two"><label>Name<input value={value.name} onChange={(event) => set("name", event.target.value)} /></label><label>Amount<input type="number" min="0" step="0.01" value={value.amount} onChange={(event) => set("amount", Number(event.target.value))} /></label></div>
    <div className="editor-two"><label>Direction<select value={value.direction} onChange={(event) => set("direction", event.target.value as EditorValue["direction"])}><option value="expense">Expense</option><option value="income">Income</option></select></label><label>Section<select value={value.scope} onChange={(event) => set("scope", event.target.value as EditorValue["scope"])}><option value="household">Household</option><option value="project">Project</option></select></label></div>
    <div className="editor-two"><label>Behavior<select value={value.mode} onChange={(event) => set("mode", event.target.value as EditorValue["mode"])}><option value="fixed">Fixed</option><option value="variable">Variable</option><option value="reserve">Reserve</option></select></label><label>Due day<input type="number" min="1" max="31" value={value.dueDay ?? ""} onChange={(event) => set("dueDay", event.target.value ? Number(event.target.value) : null)} /></label></div>
    <h3>{value.scope === "project" ? "Project matching" : "Matching"}</h3>{value.scope === "household" && <label>Flexible budget category<input placeholder="Optional; use for a residual category bucket" value={value.budgetCategory} onChange={(event) => set("budgetCategory", event.target.value)} /></label>}{(value.rules.length ? value.rules : [{}]).map((rule, index) => <div className="editor-two" key={index}>
      <label>{index === 0 ? "Match category" : `Match category ${index + 1}`}<input placeholder="Optional exact category for a named item" value={rule.category ?? ""} onChange={(event) => setRule(index, { category: event.target.value })} /></label>
      <label>{index === 0 ? "Description contains" : `Description contains ${index + 1}`}<input placeholder="Optional merchant or description text for named items" value={rule.description ?? ""} onChange={(event) => setRule(index, { description: event.target.value })} /></label>
      {(value.rules.length > 1 || rule.category || rule.description) && <button type="button" className="text-button" aria-label={`Remove rule ${index + 1}`} onClick={() => set("rules", value.rules.filter((_, position) => position !== index))}>Remove rule</button>}
    </div>)}<button type="button" className="secondary" onClick={() => set("rules", [...(value.rules.length ? value.rules : [{}]), {}])}>Add rule</button>
    {line ? <label>Apply change<select value={value.propagation} onChange={(event) => set("propagation", event.target.value as EditorValue["propagation"])}><option value="month">This month only</option><option value="future">This and future months</option></select></label> : <label className="check-label"><input type="checkbox" checked={value.recurring} onChange={(event) => set("recurring", event.target.checked)} />Repeat in future months</label>}
    {error && <p className="error-inline">{error}</p>}<button className="primary" disabled={saving || !value.name.trim()} onClick={save}>{saving ? "Saving…" : "Save plan item"}</button>{line && <button className="secondary destructive" disabled={saving} onClick={remove}>Remove item</button>}
  </aside></div>;
}
