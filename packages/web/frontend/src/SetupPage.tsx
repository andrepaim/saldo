import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./api";
import type { SyncFailureKind, SyncStatus } from "./host";
import { locateProblem, PluggyForm, type FormProblem, type PluggyAccessInput } from "./PluggyForm";

/** The first screen of the desktop app while no Pluggy access is stored and the ledger has never held data: what Saldo
 * is, then the keys, then the first sync. It hands over to the dashboard once that sync has finished, or at once for
 * someone who goes on without keys. */
export function SetupPage({ runSync, onDone, themeToggle }: {
  runSync: () => Promise<{ status: SyncStatus | null; error: string; kind?: SyncFailureKind }>; onDone: (status: SyncStatus | null) => void; themeToggle: ReactNode;
}) {
  const [phase, setPhase] = useState<"form" | "saving" | "syncing" | "failed">("form");
  const [problem, setProblem] = useState<FormProblem | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const progress = useRef<HTMLDivElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => { if (phase === "syncing") progress.current?.focus(); }, [phase]);

  const save = async (access: PluggyAccessInput) => {
    setProblem(null); setPhase("saving");
    try { await api("/api/settings/pluggy", { method: "PUT", body: JSON.stringify(access) }); }
    catch (error) {
      setProblem({ where: "form", message: `Saldo could not save the keys: ${error instanceof Error ? error.message : "unknown error"}.`, next: "Nothing was changed. Try again." });
      setPhase("form");
      return;
    }
    setPhase("syncing");
    const { status, error, kind } = await runSync();
    if (!error) { onDone(status); return; }
    const located = locateProblem(error, kind);
    setProblem({ ...located, message: `The keys are saved, but the first sync did not finish: ${error}` });
    setPhase("failed");
  };

  return <div className="setup-screen" data-testid="saldo-setup">
    <header className="setup-header">
      <div className="brand"><div className="brand-mark">S</div><div><strong>Saldo</strong><span>Personal finance</span></div></div>
      {themeToggle}
    </header>
    <main className="setup-main">
      <section className="setup-intro">
        <p className="eyebrow">FIRST-TIME SETUP</p>
        <h1 ref={heading} tabIndex={-1}>Welcome to Saldo</h1>
        <p>Saldo shows where your money goes: your bank accounts, credit cards and investments, together on this computer.</p>
        <p className="setup-readonly"><span aria-hidden="true" className="readonly-dot" />Saldo only reads. It cannot move money, make payments or change anything at your bank.</p>
      </section>
      <section className="card setup-card" aria-labelledby="setup-connect">
        <h2 id="setup-connect">Connect your banks through Pluggy</h2>
        <p className="setup-lead">Saldo reads your banks through Pluggy, a Brazilian service that connects to banks over Open Finance. You need three things from Pluggy. The first time takes about ten minutes.</p>
        <PluggyForm mode="setup" submitLabel={phase === "failed" ? "Save and sync again" : "Save and sync"} busy={phase === "saving" || phase === "syncing"} problem={problem} onSubmit={save} />
        {phase === "syncing" && <div ref={progress} tabIndex={-1} className="setup-progress" role="status">
          <span className="spinner" aria-hidden="true" />
          <div><strong>Reading your banks…</strong><p>Saldo is copying your accounts, cards and transactions through Pluggy. The first time can take a few minutes. Keep this window open.</p></div>
        </div>}
        {phase === "saving" && <p className="setup-progress" role="status"><span className="spinner" aria-hidden="true" />Saving your keys…</p>}
        {phase === "failed" && <div className="setup-skip">
          <p>Your keys are stored. You can fix the problem above and try again, or open Saldo now and choose <b>Sync now</b> later.</p>
          <button type="button" className="secondary" onClick={() => onDone(null)}>Open Saldo now</button>
        </div>}
        {phase === "form" && <div className="setup-skip">
          <p>Only looking around, or syncing with the <code>saldo</code> command-line tool? Open Saldo without keys and add them later in Settings.</p>
          <button type="button" className="secondary" onClick={() => onDone(null)}>Open Saldo without keys</button>
        </div>}
      </section>
    </main>
  </div>;
}
