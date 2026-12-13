import { useEffect, useRef, useState } from "react";
import { api, query } from "./api";
import { Card } from "./components";
import { day, moneyLabel } from "./format";
import { TransactionDrawer, type Transaction } from "./TransactionDrawer";
import type { Period } from "./types";

type Activity = { total: number; rows: Transaction[]; categories: Array<{ category: string }>; accounts: Array<{ id: string; name: string }> };
export type ActivityFilters = { accountId?: string | string[]; category?: string | string[]; search?: string; rail?: string | string[]; classification?: string | string[] };
export type ActivityPreset = ActivityFilters & { nonce: number };

type Sort = { col: string; dir: "asc" | "desc" };
function SortTh({ label, col, sort, onSort, className }: { label: string; col: string; sort: Sort; onSort: (col: string) => void; className?: string }) {
  const active = sort.col === col;
  return <th className={`sortable ${className ?? ""} ${active ? "active" : ""}`} onClick={() => onSort(col)} aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
    <span>{label}<i className="caret">{active ? (sort.dir === "asc" ? "▲" : "▼") : "↕"}</i></span>
  </th>;
}

const CLASSIFICATION_OPTIONS = [
  { value: "expense", label: "Expenses" }, { value: "income", label: "Income" },
  { value: "internal_transfer", label: "Transfers" }, { value: "investment", label: "Investments" },
  { value: "debt_payment", label: "Card payments" },
];
const RAIL_OPTIONS = [{ value: "PIX", label: "PIX" }, { value: "TED", label: "TED" }, { value: "BOLETO", label: "Boleto" }];

// Checkbox dropdown: empty selection means "all". Closes on outside click or Escape.
function MultiSelect({ label, options, selected, onChange }: { label: string; options: Array<{ value: string; label: string }>; selected: string[]; onChange: (next: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);
  const toggle = (value: string) => onChange(selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]);
  const summary = selected.length === 0 ? `All ${label.toLowerCase()}`
    : selected.length === 1 ? (options.find((o) => o.value === selected[0])?.label ?? selected[0])
    : `${selected.length} ${label.toLowerCase()}`;
  return <div className={`multiselect ${open ? "open" : ""}`} ref={ref}>
    <button type="button" className="ms-trigger" onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open}>
      <span>{summary}</span><i className="ms-caret" aria-hidden="true">▾</i>
    </button>
    {open && <div className="ms-panel" role="listbox" aria-label={label}>
      {selected.length > 0 && <button type="button" className="ms-clear" onClick={() => onChange([])}>Clear selection</button>}
      {options.length === 0 && <p className="ms-empty">Nothing to filter yet.</p>}
      {options.map((o) => <label key={o.value} className="ms-option"><input type="checkbox" checked={selected.includes(o.value)} onChange={() => toggle(o.value)} /><span>{o.label}</span></label>)}
    </div>}
  </div>;
}

export function ActivityPage({ period, dataVersion, preset }: { period: Period; dataVersion?: string; preset?: ActivityPreset | null }) {
  const [data, setData] = useState<Activity | null>(null);
  const [search, setSearch] = useState("");
  const values = (value?: string | string[]) => value == null ? [] : Array.isArray(value) ? value : [value];
  const [classifications, setClassifications] = useState<string[]>(values(preset?.classification));
  const [categories, setCategories] = useState<string[]>(values(preset?.category));
  const [accountIds, setAccountIds] = useState<string[]>(values(preset?.accountId));
  const [rails, setRails] = useState<string[]>(values(preset?.rail));
  const [selected, setSelected] = useState<Transaction | null>(null);
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<{ col: string; dir: "asc" | "desc" }>({ col: "date", dir: "desc" });
  // Clicking a column toggles direction; switching column picks a sensible default (newest/largest first for date & amount).
  const toggleSort = (col: string) => setSort((s) => s.col === col ? { col, dir: s.dir === "asc" ? "desc" : "asc" } : { col, dir: col === "date" || col === "amount" ? "desc" : "asc" });
  // Adopt a filter chosen from another page. Reset the other filters so the drill-down is exactly what was clicked
  // (nonce lets the same selection re-trigger navigation).
  useEffect(() => { if (!preset) return; setCategories(values(preset.category)); setAccountIds(values(preset.accountId)); setSearch(preset.search ?? ""); setRails(values(preset.rail)); setClassifications(values(preset.classification)); }, [preset?.nonce]);
  const pageSize = 50;
  const [error, setError] = useState("");
  const sequence = useRef(0);
  // Only the latest request may write state, so a slow response for earlier filters cannot replace the current rows.
  const load = () => {
    const current = ++sequence.current;
    setError("");
    return api<Activity>(`/api/activity?${query({ ...period, search, classification: classifications, category: categories, accountId: accountIds, rail: rails, sort: sort.col, dir: sort.dir, limit: pageSize, offset: page * pageSize })}`)
      .then((next) => { if (current === sequence.current) setData(next); })
      .catch((reason) => { if (current === sequence.current) setError(reason instanceof Error ? reason.message : String(reason)); });
  };
  useEffect(() => { setPage(0); }, [period.from, period.to, search, classifications, categories, accountIds, rails, sort.col, sort.dir]);
  useEffect(() => { const timer = setTimeout(load, 180); return () => { clearTimeout(timer); sequence.current += 1; }; }, [period.from, period.to, search, classifications, categories, accountIds, rails, sort.col, sort.dir, page, dataVersion]);
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / pageSize));
  const rowFrom = data?.total ? page * pageSize + 1 : 0;
  const rowTo = data ? Math.min((page + 1) * pageSize, data.total) : 0;
  return <div className="page-stack">
    <div className="filterbar">
      <label className="searchbox"><span>⌕</span><input placeholder="Search merchant, description, or category" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
      <MultiSelect label="accounts" selected={accountIds} onChange={setAccountIds} options={(data?.accounts ?? []).map((item) => ({ value: item.id, label: item.name.trim() }))} />
      <MultiSelect label="movements" selected={classifications} onChange={setClassifications} options={CLASSIFICATION_OPTIONS} />
      <MultiSelect label="categories" selected={categories} onChange={setCategories} options={(data?.categories ?? []).map((item) => ({ value: item.category, label: item.category }))} />
      <MultiSelect label="rails" selected={rails} onChange={setRails} options={RAIL_OPTIONS} />
    </div>
    {error && <div className="empty error" role="alert"><h2>Couldn’t load transactions</h2><p>{error}</p><button className="secondary" onClick={load}>Try again</button></div>}
    <Card title="Transactions" subtitle={data ? `${data.total.toLocaleString()} movements found` : "Loading movements…"}>
      {data && data.total > 0 && <div className="pagination pagination-top"><span>Showing {rowFrom}–{rowTo} of {data.total.toLocaleString()}</span><div><button disabled={page === 0} onClick={() => setPage((value) => Math.max(0, value - 1))}>← Previous</button><b>Page {page + 1} of {totalPages}</b><button disabled={page + 1 >= totalPages} onClick={() => setPage((value) => value + 1)}>Next →</button></div></div>}
      <div className="table-wrap"><table><thead><tr>
        <SortTh label="Date" col="date" sort={sort} onSort={toggleSort} />
        <SortTh label="Description" col="description" sort={sort} onSort={toggleSort} />
        <SortTh label="Category" col="category" sort={sort} onSort={toggleSort} />
        <SortTh label="Account" col="account" sort={sort} onSort={toggleSort} />
        <SortTh label="Type" col="classification" sort={sort} onSort={toggleSort} />
        <SortTh label="Amount" col="amount" sort={sort} onSort={toggleSort} className="amount" />
      </tr></thead><tbody>
        {data?.rows.map((row) => <tr key={row.id} tabIndex={0} onClick={(event) => { event.currentTarget.focus(); setSelected(row); }} onKeyDown={(event) => { if (event.key === "Enter") setSelected(row); }}><td>{day(row.date)}</td><td><strong>{row.description}</strong>{row.status === "PENDING" && <em>Pending</em>}{Boolean(row.hasEnrichment) && <em className="enriched-badge">Magie</em>}</td><td><span className="tag">{row.category}</span></td><td>{row.account}</td><td><span className={`kind ${row.classification}`}>{row.classification.replaceAll("_", " ")}</span></td><td className={`amount ${row.classification === "income" ? "money-in" : row.classification === "expense" ? "money-out" : ""}`}>{row.classification === "income" ? "+" : row.classification === "expense" ? "−" : ""}{moneyLabel(row.amount, row.currency)}</td></tr>)}
      </tbody></table>{data?.rows.length === 0 && <div className="empty">No transactions match these filters.</div>}
      {data && data.total > 0 && <div className="pagination"><span>Showing {rowFrom}–{rowTo} of {data.total.toLocaleString()}</span><div><button disabled={page === 0} onClick={() => setPage((value) => Math.max(0, value - 1))}>← Previous</button><b>Page {page + 1} of {totalPages}</b><button disabled={page + 1 >= totalPages} onClick={() => setPage((value) => value + 1)}>Next →</button></div></div>}
      </div>
    </Card>
    {selected && <TransactionDrawer transaction={selected} onClose={() => setSelected(null)} onSaved={() => { setSelected(null); load(); }} />}
  </div>;
}
