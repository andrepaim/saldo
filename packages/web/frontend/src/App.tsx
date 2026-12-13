import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "./api";
import { Loading } from "./components";
import { day, localToday } from "./format";
import { FlexibleSpendingPage } from "./FlexibleSpendingPage";
import { PlanPage } from "./PlanPage";
import { ClassificationReviewPage } from "./ClassificationReviewPage";
import { ActivityPage, type ActivityFilters, type ActivityPreset } from "./ActivityPage";
import { CardsPage } from "./CardsPage";
import { ChatPage } from "./ChatPage";
import { requestChat } from "./chat-request";
import { FlowPage } from "./FlowPage";
import { loadHost, type HostInfo, type SyncStatus } from "./host";
import { SettingsPage } from "./SettingsPage";
import { SetupPage } from "./SetupPage";
import { useLedgerVersion } from "./ledger-version";
import { SyncIndicator, SyncProblem, useSync } from "./SyncIndicator";
import type { Period } from "./types";

type Page = "spending" | "income" | "activity" | "cards" | "plan" | "flexible" | "review" | "chat" | "settings";

function useToday() {
  const [today, setToday] = useState(localToday);
  useEffect(() => {
    const refresh = () => setToday(localToday());
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return today;
}

const icons: Record<Page, ReactNode> = {
  spending: <><rect x="3" y="6" width="18" height="13" rx="2.5" /><path d="M12 3v8m-3-3 3 3 3-3" /><path d="M7 15h3" /></>,
  income: <><rect x="3" y="6" width="18" height="13" rx="2.5" /><path d="M12 13V3m-3 3 3-3 3 3" /><path d="M7 15h3" /></>,
  activity: <><path d="M3 12h4l2.5-7 5 14 2.5-7h4" /></>,
  cards: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 10h18" /><path d="M7 15h4" /></>,
  plan: <><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></>,
  flexible: <><path d="M4 7h16v12H4z"/><path d="M7 4h10v3M7 11h5M16 14h2"/></>,
  review: <><rect x="4" y="3" width="16" height="18" rx="3"/><path d="m8 12 3 3 5-6"/></>,
  chat: <><path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z"/><path d="M8 10h8M8 13h5"/></>,
  settings: <><circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/></>,
};

const ALL_PAGES: Page[] = ["spending", "income", "activity", "cards", "plan", "flexible", "review", "chat", "settings"];
// Plan, Flexible spending, Cards, Activity and Review have no place in the sidebar for now; their hashes still open them.
const VISIBLE_PAGES: Page[] = ["spending", "income"];
const DATED_PAGES: Page[] = ["spending", "income", "activity", "cards"];
// Chat and Settings exist only inside the desktop app; plain `saldo serve` has no host to drive them.
const DESKTOP_PAGES: Page[] = ["chat", "settings"];
const PAGE_LABELS: Record<Page, string> = {
  spending: "Spending", income: "Income", activity: "Activity", cards: "Cards", plan: "Plan", flexible: "Flexible spending", review: "Review", chat: "Chat", settings: "Settings",
};
const PAGE_TITLES: Record<Page, string> = {
  spending: "Spending", income: "Income", activity: "Activity", cards: "Cards", plan: "Plan vs actual", flexible: "Flexible spending", review: "Transaction review", chat: "Chat", settings: "Settings",
};

// A page's hash may carry its own state after the name, as in #spending?category=Groceries.
const hashPage = () => location.hash.slice(1).split("?")[0];
function pageFromHash(): Page {
  const requested = hashPage() as Page;
  return ALL_PAGES.includes(requested) ? requested : "spending";
}

function periodForMonth(month: string): Period {
  const [year, value] = month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, value, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(lastDay).padStart(2, "0")}` };
}

// A month chosen on a chart of the current period: the part of that month the period covers, as its bar shows it.
function narrowToMonth(period: Period, month: string): Period {
  const whole = periodForMonth(month);
  const from = whole.from > period.from ? whole.from : period.from;
  const to = whole.to < period.to ? whole.to : period.to;
  return from <= to ? { from, to } : whole;
}

type LedgerMeta = { lastSyncedAt: string | null; itemCount: number };

// First-run setup is for a ledger that has never held data. Keys removed on purpose, or a ledger the command-line tool
// syncs, open the dashboard, where the top bar says it is not syncing. A successful sync by either is recorded in the
// ledger; rows that arrived any other way still carry their sync time.
async function needsSetup(sync: SyncStatus) {
  if (sync.configured || sync.lastSuccessAt) return false;
  const meta = await api<LedgerMeta>("/api/meta").catch(() => null);
  return !meta || (!meta.lastSyncedAt && !meta.itemCount);
}

function Icon({ page }: { page: Page }) { return <svg viewBox="0 0 24 24" aria-hidden="true">{icons[page]}</svg>; }

function RailToggle({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return <button className="rail-toggle" onClick={onToggle} aria-expanded={!collapsed} aria-label={label} title={label}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 7-5 5 5 5" /></svg>
    <span className="nav-label">Collapse</span>
  </button>;
}

function ThemeToggle({ isDark, onToggle }: { isDark: boolean; onToggle: () => void }) {
  return <button className="theme-toggle" onClick={onToggle} aria-label={isDark ? "Switch to light theme" : "Switch to dark theme"} title={isDark ? "Light mode" : "Dark mode"}>
    {isDark
      ? <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.2" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>
      : <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.4A8 8 0 1 1 9.6 4 6.5 6.5 0 0 0 20 14.4Z" /></svg>}
  </button>;
}

function App() {
  const [page, setPage] = useState<Page>(pageFromHash);
  // undefined while asking, null for plain `saldo serve`, the description inside the desktop app.
  const [host, setHost] = useState<HostInfo | null | undefined>(undefined);
  const [hostError, setHostError] = useState("");
  const [setupOpen, setSetupOpen] = useState(false);
  // Chat stays mounted (hidden) once opened, so its conversation, and any answer still arriving, survive a visit to another page.
  const [chatOpened, setChatOpened] = useState(false);
  useEffect(() => { if (page === "chat") setChatOpened(true); }, [page]);
  const sync = useSync(Boolean(host));
  const ledgerVersion = useLedgerVersion();
  const [focusRequest, setFocusRequest] = useState(0);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const today = useToday();
  const [choice, changePeriod] = useState<Period | Preset>("6M");
  const presets = useMemo(() => quickRanges(today), [today]);
  const period = typeof choice === "string" ? presets[choice] : choice;
  const [customMonth, setPlanMonth] = useState<string | null>(null);
  const planMonth = customMonth ?? today.slice(0, 7);
  const [reviewMonth, setReviewMonth] = useState<string | null>(null);
  const [meta, setMeta] = useState<LedgerMeta | null>(null);
  const [activityPreset, setActivityPreset] = useState<ActivityPreset | null>(null);
  const openActivity = (filters: ActivityFilters, selectedMonth?: string) => {
    if (selectedMonth) changePeriod(periodForMonth(selectedMonth));
    setActivityPreset({ ...filters, nonce: Date.now() }); setPage("activity");
  };
  const [theme, setTheme] = useState<"light" | "dark" | "system">(() => {
    const saved = typeof localStorage !== "undefined" ? localStorage.getItem("saldo-theme") : null;
    return saved === "light" || saved === "dark" ? saved : "system";
  });
  const [isDark, setIsDark] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(() => (typeof localStorage !== "undefined" ? localStorage.getItem("saldo-rail") : null) === "collapsed");

  // A snapped desktop window can temporarily fold the rail without changing the saved preference.
  const [compactRail, setCompactRail] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 761px) and (max-width: 1050px)");
    const update = () => setCompactRail(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const refreshMeta = () => api<NonNullable<typeof meta>>("/api/meta").then(setMeta).catch(() => undefined);
    void refreshMeta();
    const timer = window.setInterval(refreshMeta, 15_000);
    window.addEventListener("focus", refreshMeta);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refreshMeta); };
  }, []);
  const askHost = () => {
    setHostError("");
    loadHost().then(async (info) => {
      if (info) { sync.setStatus(info.sync); setSetupOpen(await needsSetup(info.sync)); }
      setHost(info);
    }).catch((error) => setHostError(error instanceof Error ? error.message : "unknown error"));
  };
  useEffect(askHost, []);
  const desktopPages = host ? DESKTOP_PAGES.filter((item) => item !== "chat" || host.features.assistant) : [];
  useEffect(() => { if (host !== undefined && DESKTOP_PAGES.includes(page) && !desktopPages.includes(page)) setPage("spending"); }, [host, page]);
  // A finished sync changes what every page shows: re-read the ledger's own sync time straight away.
  const lastSuccessAt = sync.status?.lastSuccessAt;
  useEffect(() => { if (lastSuccessAt) api<NonNullable<typeof meta>>("/api/meta").then(setMeta).catch(() => undefined); }, [lastSuccessAt]);
  // Arriving from a link inside a page (not the sidebar) puts focus on the new page's title.
  const goTo = (target: Page) => { setPage(target); setFocusRequest((value) => value + 1); };
  useEffect(() => { if (focusRequest) titleRef.current?.focus(); }, [focusRequest]);
  // Review opened from Plan or Flexible spending starts on their month, whether a click or the hash brought it there.
  const open = (target: Page) => {
    if (target === "review" && (page === "plan" || page === "flexible")) setReviewMonth(planMonth);
    setPage(target);
  };
  useEffect(() => {
    const follow = () => open(pageFromHash());
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, [page, planMonth]);
  // Only the page's name is the app's to write; whatever follows it belongs to the page.
  useEffect(() => { if (hashPage() !== page) location.hash = page; }, [page]);
  // A drill-down filter belongs to the visit it started. Leaving Activity by any route (rail, hash, back button) drops it,
  // so returning later shows the unfiltered page; openActivity sets a new one when it navigates there.
  const previousPage = useRef(page);
  useEffect(() => { if (previousPage.current === "activity" && page !== "activity") setActivityPreset(null); previousPage.current = page; }, [page]);
  useEffect(() => { localStorage.setItem("saldo-rail", railCollapsed ? "collapsed" : "expanded"); }, [railCollapsed]);
  // Apply the chosen theme to <html> (system = follow the OS and stay unset). Persist an explicit choice only.
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") { delete root.dataset.theme; localStorage.removeItem("saldo-theme"); }
    else { root.dataset.theme = theme; localStorage.setItem("saldo-theme", theme); }
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const compute = () => setIsDark(theme === "dark" || (theme === "system" && mq.matches));
    compute();
    mq.addEventListener("change", compute);
    return () => mq.removeEventListener("change", compute);
  }, [theme]);

  const themeToggle = <ThemeToggle isDark={isDark} onToggle={() => setTheme(isDark ? "light" : "dark")} />;
  // The desktop self-test waits for one of the three data-testid hooks (saldo-setup, saldo-dashboard, saldo-start-failed)
  // to know the dashboard rendered: keep their names.
  if (hostError) return <div className="boot"><div className="empty error" data-testid="saldo-start-failed"><h2>Saldo could not start</h2><p>{hostError}</p><button type="button" className="secondary" onClick={askHost}>Try again</button></div></div>;
  if (host === undefined) return <div className="boot"><Loading /></div>;
  if (host && setupOpen) return <SetupPage runSync={sync.runNow} themeToggle={themeToggle} onDone={(status) => { if (status) sync.setStatus(status); setSetupOpen(false); goTo("spending"); }} />;
  const title = PAGE_TITLES[page];
  // What the pages reload on: a sync, seen through the ledger and the host, and a change this window made, such as one approved in Chat.
  const dataVersion = `${meta?.lastSyncedAt ?? ""}|${host ? lastSuccessAt ?? "" : ""}|${ledgerVersion}`;
  const chatAvailable = desktopPages.includes("chat");
  const navButton = (item: Page) => {
    const label = PAGE_LABELS[item];
    return <button key={item} className={page === item ? "active" : ""} aria-current={page === item ? "page" : undefined} onClick={() => { open(item); if (item === page && location.hash !== `#${item}`) location.hash = item; }} title={label}><Icon page={item} /><span className="nav-label">{label}</span></button>;
  };
  return <div className={`shell${host ? " desktop" : ""}${railCollapsed || compactRail ? " rail-collapsed" : ""}`} data-testid="saldo-dashboard">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark">S</div><div className="nav-label"><strong>Saldo</strong><span>Personal finance</span></div></div>
      <nav>
        {VISIBLE_PAGES.map(navButton)}
        {chatAvailable && navButton("chat")}
      </nav>
      {desktopPages.includes("settings") && <div className="sidebar-end">{navButton("settings")}</div>}
      <div className="sidebar-foot">
        <div className="privacy-note"><span className="privacy-dot" />Local & private<div>Your database stays on this machine.</div></div>
        {!compactRail && <RailToggle collapsed={railCollapsed} onToggle={() => setRailCollapsed((value) => !value)} />}
      </div>
    </aside>
    <main className={page === "review" ? "review-main" : page === "chat" ? "chat-main" : undefined}>
      <header className="topbar">
        <div><p className="eyebrow">MY FINANCES</p><h1 ref={titleRef} tabIndex={-1}>{title}</h1></div>
        <div className="header-actions">
          {host && sync.status
            ? <SyncIndicator status={sync.status} busy={sync.busy} onSync={() => void sync.runNow()} />
            : <div className="sync"><span />{meta?.lastSyncedAt ? `Synced ${day(meta.lastSyncedAt)}` : "Local data"}</div>}
          {themeToggle}
          {(DATED_PAGES.includes(page) || (page === "review" && !reviewMonth)) && <DateRange period={period} presets={presets} choice={choice} onChange={changePeriod} />}
        </div>
      </header>
      {host && sync.status && <SyncProblem status={sync.status} actionError={sync.actionError} onSettings={page === "settings" ? undefined : () => goTo("settings")} />}
      <div className="content">
        {(page === "spending" || page === "income") && <FlowPage key={page} direction={page} period={period} dataVersion={dataVersion}
          onMonth={(month) => changePeriod(narrowToMonth(period, month))} onCategorize={chatAvailable ? (text) => { requestChat(text); goTo("chat"); } : undefined} />}
        {page === "activity" && <ActivityPage period={period} dataVersion={dataVersion} preset={activityPreset} />}
        {page === "cards" && <CardsPage period={period} dataVersion={dataVersion} onActivity={openActivity} />}
        {page === "plan" && <PlanPage month={planMonth} onMonthChange={setPlanMonth} dataVersion={dataVersion} onActivity={(filters) => openActivity(filters, planMonth)} />}
        {page === "flexible" && <FlexibleSpendingPage month={planMonth} onMonthChange={setPlanMonth} dataVersion={dataVersion} onActivity={(filters) => openActivity(filters, planMonth)} />}
        {page === "review" && <ClassificationReviewPage period={period} planMonth={planMonth} month={reviewMonth} onMonthChange={setReviewMonth} />}
        {chatOpened && host?.features.assistant && <div className="chat-host" hidden={page !== "chat"}><ChatPage active={page === "chat"} onSettings={() => goTo("settings")} /></div>}
        {page === "settings" && host && sync.status && <SettingsPage host={host} sync={sync.status} syncBusy={sync.busy} onSyncNow={() => void sync.runNow()}
          onSyncStatus={sync.setStatus} onStartAtLogin={(on) => setHost({ ...host, startAtLogin: on })} />}
      </div>
    </main>
  </div>;
}

// Do arithmetic on date-only values, clamping to the last day of short months.
function quickRanges(to: string) {
  const [year, month, date] = to.split("-").map(Number);
  const iso = (m: number, d: number) => new Date(Date.UTC(year, m - 1, d)).toISOString().slice(0, 10);
  const rolling = (months: number) => {
    const target = month - months;
    const last = new Date(Date.UTC(year, target, 0)).getUTCDate();
    return { from: iso(target, Math.min(date, last)), to };
  };
  return {
    "This month": { from: iso(month, 1), to },
    "Last month": { from: iso(month - 1, 1), to: iso(month, 0) },
    "3M": rolling(3),
    "6M": rolling(6),
    YTD: { from: iso(1, 1), to },
  };
}
type Preset = keyof ReturnType<typeof quickRanges>;

function DateRange({ period, presets, choice, onChange }: {
  period: Period; presets: ReturnType<typeof quickRanges>; choice: Period | Preset; onChange: (value: Period | Preset) => void;
}) {
  const [draft, setDraft] = useState<Period | null>(null);
  const shown = draft ?? period;
  const change = (next: Period) => {
    if (!next.from || !next.to || next.from > next.to || next.from < "0100-01-01" || next.to.length !== 10 || next.from.length !== 10) {
      setDraft(next);
      return;
    }
    setDraft(null);
    onChange(next);
  };
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return <div className="daterange-wrap" title={`Presets use local time (${zone})`}>
    <div className="range-presets">
      {(Object.keys(presets) as Preset[]).map((preset) => <button key={preset} className={!draft && choice === preset ? "active" : ""}
        onClick={() => { setDraft(null); onChange(preset); }}>{preset}</button>)}
    </div>
    <div className="date-range">
      <input aria-label="From date" type="date" value={shown.from} aria-invalid={Boolean(draft)} onChange={(e) => change({ ...shown, from: e.target.value })} />
      <span>to</span>
      <input aria-label="To date" type="date" value={shown.to} aria-invalid={Boolean(draft)} onChange={(e) => change({ ...shown, to: e.target.value })} />
    </div>
    {draft && <small role="alert" className="range-warning">Enter a valid range. Showing {period.from} to {period.to}.</small>}
  </div>;
}

export default App;
