import { useEffect, useState } from "react";
import { api } from "./api";
import { day, moneyLabel } from "./format";
import { TransactionDialog } from "./TransactionDialog";

export type Transaction = { id: string; date: string; description: string; importedDescription?: string; amount: number; rawAmount: number; currency: string; category: string | null; classification: string; status: string | null; account: string; isForecast: number; hasOverride: number; hasEnrichment?: number; enrichmentSource?: string | null; enrichedCounterparty?: string | null; enrichedInstitution?: string | null; enrichmentConfidence?: number | null; suggestedCategory?: string | null };
export type Category = { name: string; source: "imported" | "user"; createdAt: string; transactionCount: number; spending: number };


export function TransactionDrawer({ transaction, onClose, onSaved }: { transaction: Transaction; onClose: () => void; onSaved: () => void }) {
  return <TransactionDialog label={transaction.description} onClose={onClose}>
    <Editor transaction={transaction} onSaved={onSaved} />
  </TransactionDialog>;
}

function Editor({ transaction, onSaved }: { transaction: Transaction; onSaved: () => void }) {
  const [classification, setClassification] = useState(transaction.classification);
  const [category, setCategory] = useState(transaction.category ?? "");
  const [canonical, setCanonical] = useState<Category[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { api<Category[]>("/api/categories").then(setCanonical).catch((e) => setError(e.message)); }, []);
  const knownCategory = canonical.some((item) => item.name.toLocaleLowerCase() === category.trim().toLocaleLowerCase());
  const createNewCategory = async () => {
    setSaving(true); setError("");
    try { const created = await api<Category>("/api/categories", { method: "POST", body: JSON.stringify({ name: category }) }); setCategory(created.name); setCanonical((items) => [...items, created].sort((a, b) => a.name.localeCompare(b.name))); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setSaving(false); }
  };
  // Exclusion follows the classification only when the user changes the classification; otherwise a deliberate exclusion stays as it is.
  const save = async () => {
    if (!knownCategory) { setError("Create this category before saving the correction."); return; }
    setSaving(true); setError("");
    try { await api(`/api/transactions/${transaction.id}`, { method: "PATCH", body: JSON.stringify({ classification, category, ...(classification !== transaction.classification ? { excludeFromSpending: classification !== "expense" } : {}) }) }); onSaved(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); setSaving(false); }
  };
  const reset = async () => {
    setSaving(true); setError("");
    try { await api(`/api/transactions/${transaction.id}/override`, { method: "DELETE" }); onSaved(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); setSaving(false); }
  };
  return <>
    <p className="eyebrow">TRANSACTION DETAIL</p><h2>{transaction.description}</h2><strong className="drawer-amount">{moneyLabel(transaction.amount, transaction.currency)}</strong>
    <dl><div><dt>Date</dt><dd>{day(transaction.date)}</dd></div><div><dt>Account</dt><dd>{transaction.account}</dd></div>{transaction.status && <div><dt>Status</dt><dd>{transaction.status.toLowerCase()}</dd></div>}</dl>
    <label>Classification<select value={classification} onChange={(e) => setClassification(e.target.value)}><option value="expense">Expense</option><option value="income">Income</option><option value="internal_transfer">Internal transfer</option><option value="investment">Investment</option><option value="debt_payment">Credit card payment</option><option value="other">Other</option></select></label>
    <label>Category<input list="canonical-categories" value={category} onChange={(e) => setCategory(e.target.value)} /><datalist id="canonical-categories">{canonical.map((item) => <option key={item.name} value={item.name}/>)}</datalist></label>
    {transaction.suggestedCategory && transaction.suggestedCategory !== category && <button className="secondary create-category" onClick={() => setCategory(transaction.suggestedCategory!)}>Use learned suggestion “{transaction.suggestedCategory}”</button>}
    {category.trim() && !knownCategory && <button className="secondary create-category" disabled={saving} onClick={createNewCategory}>Create “{category.trim()}”</button>}
    {transaction.enrichmentSource && <div className="enrichment-note"><b>Enriched by Magie</b><span>{transaction.enrichedCounterparty ?? transaction.description}{transaction.enrichedInstitution ? ` · ${transaction.enrichedInstitution}` : ""}</span>{transaction.importedDescription && transaction.importedDescription !== transaction.description && <small>Pluggy: {transaction.importedDescription}</small>}</div>}
    <p className="drawer-help">Corrections are stored separately. Your original Pluggy data is never changed.</p>
    {error && <p className="error-inline">{error}</p>}
    <button className="primary" disabled={saving} onClick={save}>{saving ? "Saving…" : "Save correction"}</button>
    {Boolean(transaction.hasOverride) && <button className="secondary reset-override" disabled={saving} onClick={reset}>Reset to imported values</button>}
  </>;
}
