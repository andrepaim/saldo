import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { query } from "./api";
import { dayLoose, localToday, moneyLabel } from "./format";
import { reviewRequest as api } from "./review-request";
import { TransactionTemporalContext, type TransactionTemporal } from "./TransactionTemporalContext";
import { CategoryPicker } from "./CategoryPicker";

type Period = { from: string; to: string };
type ConfirmedField = "classification" | "category";
type EconomicKind = "expense" | "income" | "internal_transfer" | "investment" | "debt_payment" | "other";
type Decision = { classification: EconomicKind; category: string; excludeFromSpending: boolean; projectId: string | null; note?: string };
type FieldModelScore = {
  label: string | null; rawScore: number | null; calibratedLowerBound: number | null;
  threshold: number | null; state: "uncalibrated" | "calibrated";
};
type ModelDiagnostics = {
  modelVersion: string; algorithm: string; dataKind: "synthetic" | "reviewed";
  classification: FieldModelScore; category: FieldModelScore;
};
type RoutingDiagnostics = {
  stage: "validated_knowledge" | "local_model" | "enriched_model" | "review";
  passes: number; contextCalls: number; externalCalls: number; elapsedMs: number; budgetExhausted: boolean; reason: string;
  evidence: Array<{ id: string; source: "validated_local" | "public_merchant"; providerVersion: string; retrievedAt: string; summary: string; terms: string[]; url?: string }>;
};
type ProviderInfo = {
  id: string; version: string;
  readiness?: { mode: "local_evidence" | "learned_local" | "jev_review"; modelVersion?: string; calibrationState: "uncalibrated" | "calibrated"; dataKind?: "synthetic" | "reviewed"; externalEnrichment: boolean };
};
type Proposal = {
  id: string; transactionId: string; version: number; inputFingerprint: string; providerVersion: string;
  status: string; createdAt: string; stale: boolean; projects: Array<{ id: string; name: string }>;
  temporal?: TransactionTemporal;
  planning?: { unplanned: boolean; conflict: boolean };
  features: {
    description: string; amount: number; currency: string; date: string; accountId: string; account?: string;
    accountType: string; transactionType: string; rail: string | null; classification: EconomicKind;
    category: string; excludeFromSpending: boolean; planningMonth: string; projectId: string | null; hasOverride: boolean;
  };
  decision: {
    classification: EconomicKind | null; category: string | null; excludeFromSpending: boolean | null;
    projectId: string | null; reason: string; evidence: string[]; warnings: string[];
    confidence: { kind: string; score: number | null }; knowledgeIds: string[]; requiresCorrection: boolean;
    model?: ModelDiagnostics; routing?: RoutingDiagnostics;
    jev?: { model: string; status: "suggested" | "unavailable"; alternatives: Array<{ category: string; probability: number }>;
      needsReview: boolean; nativeConfidence: number | null; economicTypeDisagrees: boolean; examplesUsed: number };
  };
};
type Review = {
  id: string; proposalId: string; action: "approve" | "correct" | "skip"; status: "applied" | "undone";
  createdAt: string; decision: Decision | null; description: string;
  confirmedFields?: ConfirmedField[];
};
type PendingAction = { kind: "approve" | "correct" | "skip" | "undo" | "preparation" | "refresh"; id?: string };
type ReviewData = {
  proposals: Proposal[]; categories: Array<{ name: string }>; history: Review[];
  categoryChoices?: { recent: string[]; frequent: string[] };
  jobs: Array<{ id: string; status: string; error?: string | null }>;
  provider?: ProviderInfo;
  pagination?: { page: number; pageSize: number; total: number; totalPages: number };
  scope?: {
    dateBasis: "posting_date" | "planning_month"; from: string; to: string; month: string | null;
    totalTransactions: number; eligibleTransactions: number; excludedForecast: number; excludedProtectedOverrides: number;
    needsPreparation: number; unplannedCount: number; conflictCount: number; unplannedEligible: number; conflictEligible: number;
    pending: number; reviewed: number; queued: number; running: number; failed: number; planExists?: boolean;
  };
};

const kindNames: Record<EconomicKind, string> = {
  expense: "Expense", income: "Income", internal_transfer: "Internal transfer",
  investment: "Investment", debt_payment: "Card / debt payment", other: "Other",
};

export function ClassificationReviewPage({ period, planMonth, month = null, onMonthChange }: {
  period: Period; planMonth?: string; month?: string | null; onMonthChange?: (month: string | null) => void;
}) {
  const [data, setData] = useState<ReviewData | null>(null);
  const [active, setActive] = useState<Proposal | null>(null);
  const [loading, setLoading] = useState(true);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const pendingActionRef = useRef<PendingAction | null>(null);
  const busy = pendingAction !== null;
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const scopeKey = period.from + "|" + period.to + "|" + (month ?? "");
  const [pageState, setPageState] = useState({ scopeKey, page: 1 });
  const page = pageState.scopeKey === scopeKey ? pageState.page : 1;
  const sequence = useRef(0);
  const dataRef = useRef(data);
  dataRef.current = data;
  const pendingRequest = useRef<{ signature: string; key: string } | null>(null);
  const refresh = useCallback(async (resetSelection = false) => {
    const current = ++sequence.current;
    let next: ReviewData;
    try {
      next = await api<ReviewData>("/api/classification/review?" + query({ ...period, month: month ?? undefined, page, pageSize: 200 }));
    } catch (e) {
      if (current !== sequence.current) return;
      throw e;
    }
    if (current !== sequence.current) return;
    setData(next); setLoading(false);
    const pendingItems = next.proposals.filter((item) => item.status === "pending");
    const incoming = pendingItems.filter((item) => !item.stale);
    setActive((selected) => {
      if (resetSelection || !selected) return incoming[0] ?? null;
      // The server excludes stale proposals from normal responses. Keep this
      // defensive check for an in-flight response prepared before invalidation.
      if (pendingItems.some((item) => item.id === selected.id && item.stale)) return incoming[0] ?? null;
      const updated = incoming.find((item) => item.id === selected.id);
      // A timed-out POST may have saved. Refresh reconciles that outcome without
      // submitting again or retaining an already-reviewed card.
      if (!updated && next.history.some((item) => item.proposalId === selected.id && item.status === "applied")) return incoming[0] ?? null;
      // Keep the selected card and its edits stable as new proposals reorder the
      // paginated queue. Changed evidence blocks submission without discarding edits.
      return updated && (updated.stale || updated.inputFingerprint !== selected.inputFingerprint) ? { ...selected, stale: true } : selected;
    });
  }, [period.from, period.to, month, page]);
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  const beginAction = (action: PendingAction) => {
    if (pendingActionRef.current) return false;
    pendingActionRef.current = action;
    sequence.current += 1;
    setPendingAction(action); setLoading(false);
    if (action.kind !== "refresh") setError("");
    setNotice("");
    return true;
  };
  const finishAction = () => { pendingActionRef.current = null; setPendingAction(null); };
  const messageOf = (e: unknown) => e instanceof Error ? e.message : String(e);
  const refreshAfterSaved = async (label: string, resetSelection = false) => {
    try { await latestRefresh.current(resetSelection); }
    catch (e) { setError(label + "; refresh failed. Use Refresh to update the queue. " + messageOf(e)); }
  };

  useEffect(() => {
    setLoading(true); setError(""); setNotice(""); setActive(null); setData(null);
    void refresh(true).catch((e: Error) => { setError(e.message); setLoading(false); });
    return () => { sequence.current += 1; };
  }, [refresh]);
  const working = data?.scope ? data.scope.queued + data.scope.running > 0 : data?.jobs.some((job) => job.status === "queued" || job.status === "running") ?? false;
  useEffect(() => {
    if (!working || busy) return;
    const timer = window.setInterval(() => { if (!pendingActionRef.current) void refresh().catch((e: Error) => setError(e.message)); }, 1_000);
    return () => window.clearInterval(timer);
  }, [working, busy, refresh]);

  const proposals = data?.proposals.filter((item) => item.status === "pending" && !item.stale) ?? [];
  const pending = data?.scope?.pending ?? data?.pagination?.total ?? proposals.length;
  const generate = async () => {
    if (!beginAction({ kind: "preparation" })) return;
    try {
      const result = await api<{ queued: number }>("/api/classification/jobs", { method: "POST", body: JSON.stringify({ ...period, ...(month ? { month } : {}), limit: 100 }) });
      setNotice(result.queued ? result.queued + " transaction" + (result.queued === 1 ? "" : "s") + " queued for suggestions." : "No additional jobs were queued. Scope counts below show what remains.");
      await refreshAfterSaved("Preparation queued");
    } catch (e) { setError(messageOf(e)); }
    finally { finishAction(); }
  };
  const review = async (proposal: Proposal, action: Review["action"], futurePattern: boolean, decision?: Decision) => {
    if (!beginAction({ kind: action, id: proposal.id })) return;
    try {
      const payload = { action, futurePattern, ...(decision ? { decision } : {}) };
      const signature = JSON.stringify({ proposalId: proposal.id, ...payload });
      if (pendingRequest.current?.signature !== signature) pendingRequest.current = { signature, key: crypto.randomUUID() };
      const saved = await api<Review>("/api/classification/proposals/" + encodeURIComponent(proposal.id) + "/review", {
        method: "POST", body: JSON.stringify({ ...payload, requestKey: pendingRequest.current.key }),
      });
      pendingRequest.current = null;
      const remaining = dataRef.current?.proposals.filter((item) => item.id !== proposal.id && item.status === "pending") ?? [];
      setData((current) => current ? { ...current, proposals: current.proposals.filter((item) => item.id !== proposal.id), history: [saved, ...current.history.filter((item) => item.id !== saved.id)] } : current);
      setActive((selected) => selected?.id === proposal.id ? remaining[0] ?? null : selected);
      setNotice(action === "skip" ? "Skipped. Your transaction is unchanged." : "Saved. You can undo this review below.");
      await refreshAfterSaved(action === "skip" ? "Skip saved" : "Saved", true);
    } catch (e) { setError(messageOf(e)); }
    finally { finishAction(); }
  };
  const undo = async (item: Review) => {
    if (!beginAction({ kind: "undo", id: item.id })) return;
    try {
      const saved = await api<Review>("/api/classification/reviews/" + encodeURIComponent(item.id) + "/undo", { method: "POST", body: "{}" });
      setData((current) => current ? { ...current, history: current.history.map((review) => review.id === item.id ? saved : review) } : current);
      setNotice("Review undone, including any future pattern it created.");
      await refreshAfterSaved("Undo saved");
    } catch (e) { setError(messageOf(e)); }
    finally { finishAction(); }
  };
  const refreshManually = async () => {
    if (!beginAction({ kind: "refresh" })) return;
    try { await latestRefresh.current(); setError(""); }
    catch (e) { setError(messageOf(e)); }
    finally { finishAction(); }
  };
  const failed = data?.scope?.failed ?? data?.jobs.filter((job) => job.status === "failed").length ?? 0;
  const currentPage = data?.pagination?.page ?? page;
  const totalPages = Math.max(1, data?.pagination?.totalPages ?? 1);
  const first = proposals.length ? (currentPage - 1) * (data?.pagination?.pageSize ?? 200) + 1 : 0;
  const last = proposals.length ? first + proposals.length - 1 : 0;
  const choosePage = (value: number) => setPageState({ scopeKey, page: value });
  const planningMonth = planMonth ?? localToday().slice(0, 7);

  return <section className="classification-review" aria-label="Transaction review">
    <div className="review-toolbar card">
      <div><p className="eyebrow">A LITTLE CONTEXT GOES A LONG WAY</p><h2>Give your transactions a clear home.</h2><p>Review suggestions one at a time. Your approval saves the correction.</p></div>
      <button className="primary" disabled={busy || working || loading} aria-busy={pendingAction?.kind === "preparation"} onClick={() => void generate()}>{pendingAction?.kind === "preparation" ? "Queuing suggestions..." : working ? "Finding suggestions." : "Find transactions"}</button>
    </div>
    <section className="review-scope card" aria-label="Review scope">
      <div className="review-scope-heading"><div><h2>{month ? "Planning month: " + month : "Posting-date range"}</h2><p>{month ? "Includes transactions assigned to this Plan month, even when their bank posting date is outside it." : "Includes transactions by bank posting date from " + period.from + " to " + period.to + "."}</p></div>
        {onMonthChange && <div className="review-basis-controls" role="group" aria-label="Review date basis">
          <button type="button" className="secondary" aria-pressed={!month} disabled={busy} onClick={() => onMonthChange(null)}>Posting dates</button>
          <button type="button" className="secondary" aria-pressed={!!month} disabled={busy} onClick={() => onMonthChange(planningMonth)}>Use plan month</button>
        </div>}
      </div>
      {month && onMonthChange && <label className="review-month-picker">Review planning month<input type="month" value={month} disabled={busy} onChange={(event) => { if (/^\d{4}-(0[1-9]|1[0-2])$/.test(event.target.value)) onMonthChange(event.target.value); }}/></label>}
      {data?.scope ? <ReviewScopeCounts scope={data.scope}/> : <p className="review-scope-help">Scope and eligibility counts are unavailable from this server. Pending counts refer to prepared suggestions only.</p>}
    </section>
    <div className="review-statusline" aria-live="polite"><span>{pending} waiting for review across all pages</span><span>{working ? "Preparing suggestions" : "Every suggestion needs your approval"}</span></div>
    {data?.provider && <ProviderReadiness provider={data.provider}/>}
    {notice && <p className="review-notice" role="status">{notice}</p>}
    {error && <div className="review-error" role="alert"><span>{error}</span><button className="secondary" disabled={busy} aria-busy={pendingAction?.kind === "refresh"} onClick={() => void refreshManually()}>{pendingAction?.kind === "refresh" ? "Refreshing..." : "Refresh"}</button></div>}
    {failed > 0 && <p className="review-warning" role="status">{failed} suggestion job{failed === 1 ? " needs" : "s need"} attention. Existing transactions are unchanged.</p>}
    {data?.pagination && pending > 0 && <nav className="review-pagination" aria-label="Review queue pages"><span>Showing {first}-{last} of {data.pagination.total} pending reviews</span><div>
      <button className="secondary" disabled={busy || loading || currentPage <= 1} onClick={() => choosePage(currentPage - 1)}>Previous reviews</button><b>Page {currentPage} of {totalPages}</b><button className="secondary" disabled={busy || loading || currentPage >= totalPages} onClick={() => choosePage(currentPage + 1)}>Next reviews</button>
    </div></nav>}
    {loading ? <div className="loading"><span/><p>Loading your review queue.</p></div> : active ? <div className="review-layout">
      <aside className="review-queue card" aria-label="Waiting transactions"><h3>Up next</h3><div>{proposals.map((proposal) => <button key={proposal.id} aria-pressed={active.id === proposal.id} className={active.id === proposal.id ? "selected" : ""} onClick={() => setActive(proposal)} disabled={busy}>
        <span><strong>{proposal.features.description}</strong><small>{dayLoose(proposal.features.date)}{proposal.stale ? " - Needs refresh" : ""}</small></span><b>{moneyLabel(proposal.features.amount, proposal.features.currency)}</b>
      </button>)}</div></aside>
      <div className="review-selected-card">{!proposals.some((proposal) => proposal.id === active.id) && <p className="review-selection-note">Your selected transaction stays open while the queue updates.</p>}<ReviewCard key={active.id} proposal={active} categories={data?.categories ?? []} categoryChoices={data?.categoryChoices} busy={busy} pendingAction={pendingAction} onReview={review}/></div>
    </div> : <div className="review-empty card"><div className="review-empty-icon" aria-hidden="true">V</div>
      <h2>{working ? "Preparing suggestions." : (data?.scope?.needsPreparation ?? 0) > 0 ? "More transactions need preparation." : pending > 0 ? "Reviews are available on another page." : "No prepared reviews in this scope."}</h2>
      <p>{working ? "Suggestions will appear here as they are ready." : (data?.scope?.needsPreparation ?? 0) > 0 ? data!.scope!.needsPreparation + " eligible transactions still need a prepared or refreshed suggestion. Use Find transactions to prepare the next batch." : "Find transactions to prepare suggestions, or change the review scope to inspect another period."}</p>
    </div>}
    {!!data?.history.length && <section className="review-history card" aria-labelledby="review-history-title"><div className="review-section-heading"><h2 id="review-history-title">Recent reviews</h2><span>Corrections, approvals and skips</span></div><div>{data.history.map((item) => <div className="review-history-row" key={item.id}>
      <div><strong>{item.description}</strong><span>{item.status === "undone" ? "Undone" : item.action === "skip" ? "Skipped" : item.action === "correct" ? "Corrected" : item.confirmedFields?.length ? "Confirmed: " + item.confirmedFields.map((field) => field === "classification" ? "Economic type" : "Category").join(", ") : "Approved"}{item.decision ? " - " + item.decision.category + " - " + (kindNames[item.decision.classification] ?? item.decision.classification) : ""}</span><small>{dayLoose(item.createdAt)}{item.decision?.projectId ? " - Project attribution saved" : ""}</small></div>
      {item.status === "applied" ? <button className="secondary" disabled={busy} aria-busy={pendingAction?.kind === "undo" && pendingAction.id === item.id} onClick={() => void undo(item)}>{pendingAction?.kind === "undo" && pendingAction.id === item.id ? "Undoing..." : "Undo"}</button> : <span className="review-undone">Restored</span>}
    </div>)}</div></section>}
  </section>;
}

function ReviewScopeCounts({ scope }: { scope: NonNullable<ReviewData["scope"]> }) {
  const planMissing = scope.dateBasis === "planning_month" && scope.planExists === false;
  return <div className="review-scope-counts">
    <dl><div><dt>Transactions in scope</dt><dd>{scope.totalTransactions}</dd></div><div><dt>Eligible for review</dt><dd>{scope.eligibleTransactions}</dd></div><div><dt>Prepared and awaiting review</dt><dd>{scope.pending}</dd></div><div><dt>Need preparation or refresh</dt><dd>{scope.needsPreparation}</dd></div><div><dt>Reviewed</dt><dd>{scope.reviewed}</dd></div></dl>
    <p>{scope.excludedForecast} forecast transactions and {scope.excludedProtectedOverrides} protected corrections excluded. {scope.queued} queued; {scope.running} running.</p>
    {scope.dateBasis !== "planning_month" ? <p>Use plan month to compare unplanned items and matching conflicts.</p> : planMissing ? <p>No saved Plan exists for this month; unplanned and matching-conflict counts are unavailable.</p> : <p>Unplanned in Plan: <b>{scope.unplannedCount}</b> ({scope.unplannedEligible} eligible for review). Plan matching conflicts: <b>{scope.conflictCount}</b> ({scope.conflictEligible} eligible for review).</p>}
    <p>Unplanned means a transaction has no matching budget allocation. It does not mean its category is wrong.</p>
  </div>;
}

function ReviewCard({ proposal, categories, categoryChoices, busy, pendingAction, onReview }: {
  proposal: Proposal; categories: Array<{ name: string }>; busy: boolean; pendingAction: PendingAction | null;
  categoryChoices?: { recent: string[]; frequent: string[] };
  onReview: (proposal: Proposal, action: Review["action"], futurePattern: boolean, decision?: Decision) => Promise<void>;
}) {
  const { features, decision } = proposal;
  const hosted = decision.jev;
  const [editing, setEditing] = useState(false);
  const [classification, setClassification] = useState<EconomicKind>(decision.classification ?? features.classification);
  const [category, setCategory] = useState(decision.category ?? features.category);
  const [excludeFromSpending, setExcluded] = useState(decision.excludeFromSpending ?? features.excludeFromSpending);
  const [projectId, setProjectId] = useState((decision.projectId ?? features.projectId) ?? "");
  const [note, setNote] = useState("");
  const [futurePattern, setFuturePattern] = useState(false);
  const knownCategory = categories.some((item) => item.name.toLocaleLowerCase() === category.trim().toLocaleLowerCase());
  const suggestedCategory = decision.category ? categories.find((item) => item.name.toLocaleLowerCase() === decision.category!.toLocaleLowerCase())?.name : undefined;
  const savingApprove = pendingAction?.kind === "approve" && pendingAction.id === proposal.id;
  const savingCorrection = pendingAction?.kind === "correct" && pendingAction.id === proposal.id;
  const skipping = pendingAction?.kind === "skip" && pendingAction.id === proposal.id;
  const actionHelp = busy ? "An action is in progress. Please wait for its result." : proposal.stale ? "Refresh this suggestion before saving; its transaction or context changed. Use Find transactions to prepare fresh evidence." : editing && !knownCategory ? "Choose an existing category from the list before saving." : !editing && hosted ? "Check the economic type, category and project, then save your correction." : !editing && decision.requiresCorrection ? "Choose Correct to review and save a classification." : "";
  const actionDescription = actionHelp ? "review-action-help" : undefined;
  const project = proposal.projects.find((item) => item.id === (decision.projectId ?? features.projectId));
  const kind = decision.classification ?? features.classification;
  const scope = `${features.description} · ${moneyLabel(features.amount, features.currency)} · ${features.accountType === "CREDIT" ? "this card" : "this account"} · ${features.transactionType.toLowerCase()}${features.rail ? ` · ${features.rail}` : ""}`;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!knownCategory || proposal.stale || busy) return;
    const canonical = categories.find((item) => item.name.toLocaleLowerCase() === category.trim().toLocaleLowerCase())!.name;
    void onReview(proposal, "correct", futurePattern, { classification, category: canonical, excludeFromSpending, projectId: projectId || null, ...(note.trim() ? { note: note.trim() } : {}) });
  };
  return <article className="review-card card" aria-labelledby="review-transaction-title" data-transaction-id={proposal.transactionId}>
    <div className="review-card-top"><span className={`review-badge${decision.requiresCorrection || proposal.stale ? " attention" : ""}`}>{proposal.stale ? "Needs refresh" : decision.requiresCorrection ? "Needs your input" : decision.confidence.kind === "validated_pattern" ? "Your approved pattern" : decision.confidence.kind === "model_uncalibrated" ? "Model suggestion - uncalibrated" : decision.confidence.kind === "model_calibrated" ? "Model suggestion" : "Suggested"}</span></div>
    <h2 id="review-transaction-title">{features.description}</h2><p className="review-amount">{moneyLabel(features.amount, features.currency)}</p>
    <p className="review-transaction-meta">{features.account ?? (features.accountType === "CREDIT" ? "Credit card" : "Bank account")}{features.rail ? ` · ${features.rail}` : ""} · {features.transactionType === "CREDIT" ? "Received" : "Paid"}</p>
    <TransactionTemporalContext temporal={proposal.temporal} fallbackPostingDate={features.date}/>
    {proposal.planning && (proposal.planning.unplanned || proposal.planning.conflict) && <p className="review-plan-flags">{proposal.planning.unplanned && <span>Unplanned in Plan</span>}{proposal.planning.conflict && <span>Plan matching conflict</span>}</p>}
    {proposal.stale && <p className="review-warning">This transaction or its context changed. Find transactions again to get a fresh suggestion.</p>}
    <div className="review-suggestion"><span>{hosted?.status === "suggested" ? "Jev category suggestion" : decision.model && decision.category ? "Model suggestion" : decision.requiresCorrection ? "Current classification" : "Suggested classification"}</span><strong>{decision.category ?? features.category}</strong><div>{kindNames[kind]}<span> · {project ? project.name : "No explicit project"}</span></div><p>{decision.reason}</p></div>
    {hosted && <section className="review-jev" aria-label="Jev category choices">
      {hosted.status === "suggested" ? <><p>{hosted.needsReview ? "Jev flags ambiguous evidence. Please check these choices." : "Suggested categories, in ranked order. Your review is required."}</p>
        {!editing && <div className="category-picker-chips">{hosted.alternatives.filter((item) => categories.some((known) => known.name === item.category)).map((item) => <button key={item.category} type="button" disabled={busy || proposal.stale} aria-pressed={category === item.category} onClick={() => { setCategory(item.category); setEditing(true); }}>{item.category}</button>)}</div>}</>
        : <p>Jev could not prepare a category suggestion. You can still review the local evidence.</p>}
    </section>}
    <p className="review-effect">{kind === "expense" ? project ? "Project spending, separate from the household plan." : (decision.excludeFromSpending ?? features.excludeFromSpending) ? "Excluded from spending totals." : "Included in household spending after approval." : "Outside expense spending totals."}</p>
    {!!decision.warnings.length && <ul className="review-warnings">{decision.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
    {!!decision.evidence.length && <details className="review-evidence"><summary>Why this suggestion?</summary><ul>{decision.evidence.map((evidence, index) => <li key={index}>{evidence}</li>)}</ul></details>}
    <form onSubmit={submit}>
      {editing && <div className="review-editor">
        <div className="review-field"><label htmlFor="review-classification">Classification</label><select id="review-classification" value={classification} onChange={(event) => { const next = event.target.value as EconomicKind; setClassification(next); setExcluded(next !== "expense"); if (next !== "expense") setProjectId(""); }} disabled={busy}>{Object.entries(kindNames).map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select></div>
        <CategoryPicker id="review-category" value={category} categories={categories} suggestions={hosted?.alternatives.map((item) => item.category) ?? (suggestedCategory ? [suggestedCategory] : [])} currentCategory={features.category} recentCategories={categoryChoices?.recent ?? []} frequentCategories={categoryChoices?.frequent ?? []} disabled={busy || proposal.stale} onChange={setCategory}/>
        {!knownCategory && <p className="review-field-help">Choose an existing category from the list.</p>}
        <div className="review-field"><label htmlFor="review-project">Project</label><select id="review-project" value={projectId} onChange={(event) => { setProjectId(event.target.value); if (event.target.value) setExcluded(false); }} disabled={busy || classification !== "expense"}><option value="">Household - no project</option>{proposal.projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
        <label className="review-check"><input type="checkbox" checked={excludeFromSpending} onChange={(event) => { setExcluded(event.target.checked); if (event.target.checked) setProjectId(""); }} disabled={busy}/><span>Exclude from spending totals</span></label>
        <label>Note <span className="review-optional">(optional)</span><textarea aria-label="Note (optional)" value={note} onChange={(event) => setNote(event.target.value)} maxLength={500} rows={2} disabled={busy} placeholder="What helps explain this transaction?"/></label>
      </div>}
      <label className="review-check review-future"><input type="checkbox" aria-label="Remember this pattern for future suggestions" checked={futurePattern} onChange={(event) => setFuturePattern(event.target.checked)} disabled={busy || proposal.stale}/><span><strong>Remember this pattern for future suggestions</strong><small>Only matching description, account, amount, currency, direction and payment method. Each new suggestion still needs approval.</small>{futurePattern && <small className="review-pattern-scope">{scope}</small>}</span></label>
      {actionHelp && <p className="review-action-help" id="review-action-help">{actionHelp}</p>}
      {/* Keep the clicked Review button distinct from Save during the same browser activation. */}
      <div className="review-actions">{editing ? <><button key="save" type="submit" className="primary" disabled={busy || proposal.stale || !knownCategory} aria-busy={savingCorrection} aria-describedby={actionDescription} title={actionHelp || undefined}>{savingCorrection ? "Saving correction..." : "Save correction"}</button><button type="button" className="secondary" disabled={busy} onClick={() => setEditing(false)}>Cancel</button></> : <>{hosted ? <button type="button" className="primary" disabled={busy || proposal.stale} onClick={() => setEditing(true)}>{hosted.status === "suggested" ? "Review suggestion" : "Review local evidence"}</button> : <button type="button" className="primary" disabled={busy || proposal.stale || decision.requiresCorrection} aria-busy={savingApprove} aria-describedby={actionDescription} title={actionHelp || undefined} onClick={() => void onReview(proposal, "approve", futurePattern)}>{savingApprove ? "Approving..." : "Approve"}</button>}{!hosted && <button type="button" className="secondary" disabled={busy || proposal.stale} onClick={() => setEditing(true)}>Correct</button>}</>}<button type="button" className="text-button" disabled={busy || proposal.stale} aria-busy={skipping} onClick={() => void onReview(proposal, "skip", false)}>{skipping ? "Skipping..." : "Skip"}</button></div>
    </form>
    <details className="review-provenance"><summary>Suggestion details</summary><dl><div><dt>Source</dt><dd>{proposal.providerVersion}</dd></div><div><dt>Proposal version</dt><dd>{proposal.version}</dd></div><div><dt>Prepared</dt><dd>{dayLoose(proposal.createdAt)}</dd></div><div><dt>Approved examples used</dt><dd>{decision.knowledgeIds.length + (hosted?.examplesUsed ?? 0)}</dd></div></dl>
      {hosted && <section aria-label="Jev suggestion details"><p>{hosted.model} · {hosted.examplesUsed} reviewed examples · Human confirmation required</p><p>Native ranking score: {scoreLabel(hosted.nativeConfidence)}. Uncalibrated; not a probability of correctness.</p>{decision.model && <p>Local model scores below are separate from Jev's category ranking.</p>}</section>}
      {decision.model && <ModelDetails model={decision.model} calibrationApplicable={decision.routing?.stage !== "enriched_model"}/>}
      {decision.routing && <RoutingDetails routing={decision.routing}/>}
      <p>Suggestions leave your transaction unchanged until you approve or correct them.</p>
    </details>
  </article>;
}

function ProviderReadiness({ provider }: { provider: ProviderInfo }) {
  const readiness = provider.readiness;
  if (readiness?.mode === "jev_review") return <div className="review-provider" aria-label="Classification provider"><span className="review-provider-mark" aria-hidden="true"/><div>
    <strong>Jev category suggestions</strong><span>Reviewed examples guide category choices. Local checks preserve economic type and project treatment.</span>
    <small>Redacted transaction context is sent to Jev when you prepare suggestions. Every change requires your review.</small>
  </div></div>;
  const learned = readiness?.mode === "learned_local";
  return <div className="review-provider" aria-label="Classification provider">
    <span className="review-provider-mark" aria-hidden="true"/>
    <div><strong>{learned ? "Locally learned model" : readiness?.mode === "local_evidence" ? "Local evidence" : "Classification provider"}</strong>
      <span>{readiness?.dataKind === "synthetic" ? "Development-only model trained on synthetic examples." : learned ? "Learned from reviewed examples; each suggestion still needs approval." : readiness?.mode === "local_evidence" ? "Suggestions use approved patterns and local evidence." : "Provider details are attached to each suggestion."}</span>
      {learned && <small>{readiness?.dataKind !== "synthetic" && readiness?.calibrationState === "calibrated" ? "Held-out calibration available; field results are shown in suggestion details." : "Uncalibrated: model scores are not probabilities of correctness."}</small>}
      {readiness && <small>{readiness.externalEnrichment ? "External enrichment adapter enabled. Actual calls are shown per suggestion." : "External enrichment disabled."}</small>}
    </div>
  </div>;
}

const scoreLabel = (score: number | null) => score == null || !Number.isFinite(score) ? "Not available" : score.toFixed(3);
const boundLabel = (bound: number | null) => bound == null || !Number.isFinite(bound) ? "Not available" : new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 }).format(bound);

function ModelDetails({ model, calibrationApplicable }: { model: ModelDiagnostics; calibrationApplicable: boolean }) {
  return <section className="review-model-details" aria-label="Model diagnostics"><h3>Model scores</h3>
    <p>{model.modelVersion} · {model.algorithm}</p>
    {model.dataKind === "synthetic" && <p className="review-diagnostic-caution">Development-only: synthetic training examples do not establish accuracy on your transactions.</p>}
    <p>Raw class scores rank model choices. They are not probabilities that a transaction is classified correctly.</p>
    <div className="review-model-fields">{([['Economic type', model.classification], ['Category', model.category]] as const).map(([name, field]) => {
      const calibrated = model.dataKind === "reviewed" && calibrationApplicable && field.state === "calibrated";
      return <div key={name} className="review-model-field">
      <h4>{name}</h4><dl>
        <div><dt>Model choice</dt><dd>{field.label == null ? "Abstained" : name === "Economic type" ? kindNames[field.label as EconomicKind] ?? field.label : field.label}</dd></div>
        <div><dt>Raw score (not probability of correctness)</dt><dd>{scoreLabel(field.rawScore)}</dd></div>
        <div><dt>Calibration</dt><dd>{calibrated ? "Held-out group calibrated" : "Uncalibrated"}</dd></div>
        <div><dt>Held-out group accuracy lower bound</dt><dd>{calibrated ? boundLabel(field.calibratedLowerBound) : "Not available"}</dd></div>
        <div><dt>Raw-score routing cutoff</dt><dd>{calibrated ? scoreLabel(field.threshold) : "Not available"}</dd></div>
      </dl>
    </div>;
    })}</div>
    <p>A held-out group bound describes performance on comparable evaluation groups, not certainty about this transaction.</p>
  </section>;
}

function RoutingDetails({ routing }: { routing: RoutingDiagnostics }) {
  const stages: Record<RoutingDiagnostics["stage"], string> = { validated_knowledge: "Validated knowledge", local_model: "Local model", enriched_model: "Model with context", review: "Needs review" };
  const safeUrl = (value?: string) => { try { const parsed = new URL(value ?? ""); return ["http:", "https:"].includes(parsed.protocol) ? parsed.href : null; } catch { return null; } };
  return <section className="review-routing-details" aria-label="Routing diagnostics"><h3>Context and routing</h3>
    <dl><div><dt>Outcome</dt><dd>{stages[routing.stage]}</dd></div><div><dt>Model passes</dt><dd>{routing.passes}</dd></div><div><dt>Context calls</dt><dd>{routing.contextCalls}</dd></div><div><dt>External calls</dt><dd>{routing.externalCalls}</dd></div><div><dt>Elapsed</dt><dd>{routing.elapsedMs} ms</dd></div></dl>
    <p>{routing.reason}</p>
    {routing.stage === "enriched_model" && <p className="review-diagnostic-caution">This context-enriched pass needs your review. Earlier calibration does not establish accuracy for the enriched input.</p>}
    {routing.budgetExhausted && <p className="review-diagnostic-caution">Context budget reached. No additional context was requested.</p>}
    {!!routing.evidence.length && <div className="review-context-evidence">{routing.evidence.map((item) => {
      const url = safeUrl(item.url);
      return <div key={item.id}><strong>{item.source === "validated_local" ? "Validated local context" : "Public merchant source"}</strong><p>{item.summary}</p>
        <small>{item.providerVersion} · Retrieved {dayLoose(item.retrievedAt)}</small>
        {!!item.terms.length && <small>Matched terms: {item.terms.join(", ")}</small>}
        {url && <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">View public source</a>}
      </div>;
    })}</div>}
  </section>;
}
