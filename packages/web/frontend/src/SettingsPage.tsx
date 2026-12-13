import { useEffect, useId, useRef, useState } from "react";
import { api } from "./api";
import { loadAccount, postAccount } from "./assistant-account";
import { Card } from "./components";
import { exactTime, friendlyTime, getSyncStatus, sentence, type AssistantAccount, type HostInfo, type PluggySettings, type SyncSchedule, type SyncStatus } from "./host";
import { locateProblem, PluggyForm, type FormProblem, type PluggyAccessInput } from "./PluggyForm";

const message = (error: unknown) => error instanceof Error ? error.message : "unknown error";

const SCHEDULES: Array<{ key: string; label: string; schedule: SyncSchedule }> = [
  { key: "off", label: "Off", schedule: { kind: "off" } },
  { key: "6", label: "Every 6 hours", schedule: { kind: "interval", hours: 6 } },
  { key: "12", label: "Every 12 hours", schedule: { kind: "interval", hours: 12 } },
  { key: "24", label: "Once a day", schedule: { kind: "interval", hours: 24 } },
];
const scheduleKey = (schedule: SyncSchedule) => schedule.kind === "off" ? "off" : String(schedule.hours);

export function SettingsPage({ host, sync, syncBusy, onSyncNow, onSyncStatus, onStartAtLogin }: {
  host: HostInfo; sync: SyncStatus; syncBusy: boolean; onSyncNow: () => void;
  onSyncStatus: (status: SyncStatus) => void; onStartAtLogin: (on: boolean) => void;
}) {
  return <div className="page-stack settings-page">
    <PluggySection sync={sync} syncBusy={syncBusy} onSyncNow={onSyncNow} onSyncStatus={onSyncStatus} />
    <ScheduleSection sync={sync} onSyncStatus={onSyncStatus} />
    {host.startAtLogin !== null && <StartAtLoginSection on={host.startAtLogin} onChange={onStartAtLogin} />}
    {host.features.assistant && <AssistantSection />}
    <Card title="About Saldo"><p className="settings-text">Version {host.version}. Your data is kept in a database on this computer.</p></Card>
  </div>;
}

function PluggySection({ sync, syncBusy, onSyncNow, onSyncStatus }: { sync: SyncStatus; syncBusy: boolean; onSyncNow: () => void; onSyncStatus: (status: SyncStatus) => void }) {
  const [stored, setStored] = useState<PluggySettings | null>(null);
  const [loadError, setLoadError] = useState("");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<FormProblem | null>(null);
  const [notice, setNotice] = useState("");
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  // A slow response from a previous save must not re-enable sync after removal.
  const refreshId = useRef(0);
  const refresh = async () => {
    const id = ++refreshId.current;
    setRefreshError("");
    try {
      const status = await getSyncStatus();
      if (id === refreshId.current) onSyncStatus(status);
    } catch (error) {
      if (id === refreshId.current) setRefreshError(`Saldo could not refresh the sync status. ${message(error)}`);
    }
  };
  const load = () => {
    setLoadError("");
    return api<PluggySettings>("/api/settings/pluggy").then(setStored).catch((error) => setLoadError(message(error)));
  };
  useEffect(() => { void load(); return () => { refreshId.current++; }; }, []);
  const save = async (access: PluggyAccessInput) => {
    setSaving(true); setProblem(null); setNotice("");
    try {
      const next = await api<PluggySettings>("/api/settings/pluggy", { method: "PUT", body: JSON.stringify(access) });
      setStored(next);
      setEditing(false);
      setNotice("Saved. The next sync uses these keys and Item IDs.");
      // Saving keys into an unconfigured Saldo turns sync back on; the top bar learns it now, not at the next poll.
      onSyncStatus({ ...sync, configured: next.configured });
      void refresh();
    } catch (error) {
      setProblem({ ...locateProblem(message(error)), message: `Saldo could not save the changes: ${message(error)}.` });
    } finally { setSaving(false); }
  };
  // An empty body asks the server to test exactly what it has stored.
  const testStored = async () => {
    setTesting(true); setTest(null);
    try {
      const result = await api<{ ok: true; items: number } | { ok: false; error: string }>("/api/settings/pluggy/test", { method: "POST", body: "{}" });
      setTest(result.ok ? { ok: true, text: `It works. Pluggy accepted the stored keys and can reach ${result.items} ${result.items === 1 ? "bank connection" : "bank connections"}.` }
        : { ok: false, text: `${sentence(result.error)} ${locateProblem(result.error).next}` });
    } catch (error) { setTest({ ok: false, text: `The test could not run: ${message(error)}. Try again in a moment.` }); }
    finally { setTesting(false); }
  };
  // Removal keeps the user on this page: someone replacing the keys is already in front of the form, and someone who only
  // wants to stop syncing can keep reading their data. The first-run screen would hide the dashboard behind a form.
  const remove = async () => {
    setRemoving(true); setRemoveError("");
    try {
      const next = await api<PluggySettings>("/api/settings/pluggy", { method: "DELETE" });
      setStored(next);
      setConfirmRemove(false); setTest(null);
      setNotice("The keys were removed. Saldo has stopped syncing; what it already downloaded is still here.");
      onSyncStatus({ ...sync, configured: false, nextRunAt: null });
      void refresh();
    } catch (error) { setRemoveError(`The keys could not be removed: ${message(error)}. Try again.`); }
    finally { setRemoving(false); }
  };
  return <Card title="Pluggy connection" subtitle="The keys Saldo uses to read your banks.">
    {loadError ? <div className="review-error" role="alert"><span>Saldo could not read the stored settings: {loadError}</span><button type="button" className="secondary" onClick={load}>Try again</button></div>
      : !stored ? <p className="settings-text" role="status">Reading the stored settings…</p>
      : editing ? <PluggyForm mode={stored.configured ? "edit" : "setup"} stored={stored} submitLabel={stored.configured ? "Save changes" : "Save keys"} busy={saving} problem={problem} onSubmit={save} onCancel={() => { setEditing(false); setProblem(null); }} />
      : <>
        <dl className="settings-facts">
          <div><dt>Application</dt><dd>{stored.configured ? <>Client ID {stored.clientIdHint ? <>ending in <code>{stored.clientIdHint}</code></> : "stored"}</> : "No keys stored yet"}</dd></div>
          <div><dt>Bank connections</dt><dd>{stored.itemIds.length ? <ul className="item-list">{stored.itemIds.map((item) => <li key={item}><code>{item}</code></li>)}</ul> : "None yet"}</dd></div>
          <div><dt>Last update</dt><dd>{sync.lastSuccessAt ? <span title={exactTime(sync.lastSuccessAt)}>{friendlyTime(sync.lastSuccessAt)}</span> : "Not updated yet"}</dd></div>
        </dl>
        {notice && <p className="field-ok" role="status">{notice}</p>}
        {refreshError && <div className="review-error" role="alert"><span>{refreshError}</span>
          <button type="button" className="secondary" onClick={refresh}>Refresh status</button>
        </div>}
        {test && <p className={test.ok ? "field-ok" : "field-problem"} role={test.ok ? "status" : "alert"}>{test.text}</p>}
        <div className="form-actions">
          <button type="button" className="secondary" onClick={() => { setEditing(true); setNotice(""); setTest(null); setConfirmRemove(false); }}>{stored.configured ? "Change keys or Item IDs" : "Add keys"}</button>
          <button type="button" className="secondary" onClick={testStored} disabled={testing || !stored.configured} aria-busy={testing}>{testing ? "Testing…" : "Test connection"}</button>
          <button type="button" className="secondary" onClick={onSyncNow} disabled={syncBusy || sync.running || !stored.configured}>{syncBusy || sync.running ? "Syncing…" : "Sync now"}</button>
          {stored.configured && <button type="button" className="secondary" onClick={() => { setConfirmRemove(true); setRemoveError(""); setNotice(""); }} disabled={confirmRemove || removing}>Remove these keys</button>}
        </div>
        {confirmRemove && <div className="field-problem" role="alertdialog" aria-labelledby="remove-keys-title">
          <p id="remove-keys-title"><strong>Remove the stored keys?</strong></p>
          <p>Saldo will stop syncing, including the automatic sync, until you add keys again. What it has already downloaded stays on this computer.</p>
          <div className="form-actions">
            <button type="button" className="primary" onClick={remove} disabled={removing} aria-busy={removing}>{removing ? "Removing…" : "Remove keys"}</button>
            <button type="button" className="secondary" onClick={() => setConfirmRemove(false)} disabled={removing}>Keep the keys</button>
          </div>
        </div>}
        {removeError && <p className="field-problem" role="alert">{removeError}</p>}
      </>}
  </Card>;
}

function ScheduleSection({ sync, onSyncStatus }: { sync: SyncStatus; onSyncStatus: (status: SyncStatus) => void }) {
  const name = useId();
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState("");
  const current = scheduleKey(sync.schedule);
  const choose = async (key: string) => {
    const option = SCHEDULES.find((item) => item.key === key)!;
    setSaving(key); setError("");
    try { onSyncStatus(await api<SyncStatus>("/api/sync/schedule", { method: "PUT", body: JSON.stringify(option.schedule) })); }
    catch (cause) { setError(`The schedule could not be changed: ${message(cause)}. Try again.`); }
    finally { setSaving(null); }
  };
  return <Card title="Automatic sync" subtitle="How often Saldo reads your banks while it is running.">
    <fieldset className="choice-group" disabled={saving !== null}>
      <legend className="sr-only">Sync schedule</legend>
      {SCHEDULES.map((item) => <label key={item.key} className={`choice${(saving ?? current) === item.key ? " selected" : ""}`}>
        <input type="radio" name={name} value={item.key} checked={(saving ?? current) === item.key} onChange={() => choose(item.key)} />{item.label}
      </label>)}
    </fieldset>
    {error ? <p className="field-problem" role="alert">{error}</p>
      : <p className="settings-text" role="status">{saving ? "Saving…" : !sync.configured ? "Nothing is synced until you add your keys under Pluggy connection." : sync.schedule.kind === "off" ? "Automatic sync is off. Choose Sync now at the top of the screen whenever you want fresh data."
        : sync.nextRunAt ? `Next sync ${friendlyTime(sync.nextRunAt)}.` : "No automatic sync is scheduled right now."}</p>}
  </Card>;
}

function StartAtLoginSection({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  const [saving, setSaving] = useState(false);
  const [shown, setShown] = useState(on);
  const [error, setError] = useState("");
  // The box follows the click at once and settles on what the system reports, or back on a failure.
  const toggle = async (next: boolean) => {
    setSaving(true); setError(""); setShown(next);
    try {
      // The answer is what the system now does, which can differ from what was asked.
      const result = await api<{ startAtLogin: boolean }>("/api/settings/start-at-login", { method: "PUT", body: JSON.stringify({ on: next }) });
      const applied = typeof result.startAtLogin === "boolean" ? result.startAtLogin : next;
      setShown(applied); onChange(applied);
    } catch (cause) { setShown(on); setError(`The setting could not be changed: ${message(cause)}. Try again.`); }
    finally { setSaving(false); }
  };
  return <Card title="Start with Windows">
    <label className="review-check">
      <input type="checkbox" checked={shown} disabled={saving} onChange={(e) => toggle(e.target.checked)} />
      <span><strong>Start Saldo when I sign in to Windows</strong><small>Saldo then waits in the system tray and keeps your data up to date.</small></span>
    </label>
    {error && <p className="field-problem" role="alert">{error}</p>}
  </Card>;
}

const BUSY_POLL_MS = 1500;

function AssistantSection() {
  const modelId = useId();
  const [account, setAccount] = useState<AssistantAccount | null>(null);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const load = () => loadAccount().then((next) => { setAccount(next); setError(""); }).catch((cause) => setError(`Saldo could not check the ChatGPT account: ${message(cause)}.`));
  useEffect(() => { void load(); }, []);
  // While a sign-in is open in the browser, follow it until it ends.
  useEffect(() => {
    if (!account?.busy) return;
    const timer = window.setInterval(load, BUSY_POLL_MS);
    return () => window.clearInterval(timer);
  }, [account?.busy]);
  const act = async (path: string, body?: unknown) => {
    setWorking(true); setError("");
    try { setAccount(await postAccount(path, body)); }
    catch (cause) { setError(`That did not work: ${message(cause)}. Try again.`); }
    finally { setWorking(false); }
  };
  return <Card title="ChatGPT account" subtitle="Used by Chat to answer questions about your money.">
    {!account ? (error ? <div className="review-error" role="alert"><span>{error}</span><button type="button" className="secondary" onClick={load}>Try again</button></div> : <p className="settings-text" role="status">Checking the ChatGPT account…</p>)
      : account.busy ? <div className="assistant-state">
        <p className="settings-text" role="status"><span className="spinner" aria-hidden="true" />Finish signing in in your browser. This page updates when you are done.</p>
        <div className="form-actions"><button type="button" className="secondary" onClick={() => act("/api/assistant/cancel-connect")} disabled={working}>Cancel sign-in</button></div>
      </div>
      // A sign-in without plan use, or one that has ended, keeps its registration, and a sign-in with another account is
      // refused while it does: Disconnect is on offer whenever the host says it holds one.
      : !account.connected ? <div className="assistant-state">
        <p className="settings-text">Chat uses your own ChatGPT Plus or Pro plan. Continuing opens your browser so you can sign in to ChatGPT.</p>
        <div className="form-actions"><button type="button" className="primary" onClick={() => act("/api/assistant/connect")} disabled={working}>Continue with ChatGPT</button></div>
        {account.canDisconnect && <>
          <p className="settings-text">Saldo still holds a ChatGPT sign-in on this computer. To use another ChatGPT account, disconnect it first.</p>
          <div className="form-actions"><button type="button" className="secondary" onClick={() => act("/api/assistant/disconnect")} disabled={working}>Disconnect ChatGPT</button></div>
        </>}
      </div>
      : <div className="assistant-state">
        <p className="settings-text">Signed in{account.label ? <> as <strong>{account.label}</strong></> : " to ChatGPT"}.</p>
        {account.models.length > 0 && <div className="field">
          <label htmlFor={modelId}>Model</label>
          <select id={modelId} value={account.model ?? ""} disabled={working} onChange={(e) => act("/api/assistant/model", { id: e.target.value })} aria-describedby={`${modelId}-help`}>
            {account.model === null && <option value="" disabled>Choose a model</option>}
            {account.models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
          </select>
          <small id={`${modelId}-help`}>The models your ChatGPT plan offers. Answers count toward its usage limits.</small>
        </div>}
        <div className="form-actions"><button type="button" className="secondary" onClick={() => act("/api/assistant/disconnect")} disabled={working}>Disconnect ChatGPT</button></div>
      </div>}
    {account?.message && !account.busy && <p className="settings-note" role="status">{account.message}</p>}
    {account && error && <p className="field-problem" role="alert">{error}</p>}
  </Card>;
}
