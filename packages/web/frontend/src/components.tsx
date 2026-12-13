import type { ReactNode } from "react";

// Small presentational pieces shared by more than one page.
export function Metric({ label, value, note, tone, delta, lowerIsBetter }: { label: string; value: string; note: string; tone?: string; delta?: number | null; lowerIsBetter?: boolean }) {
  return <div className={`metric ${tone ?? ""}`}><span>{label}</span><strong>{value}</strong>
    <small>{note}{delta != null && <Delta pct={delta} lowerIsBetter={lowerIsBetter} />}</small>
  </div>;
}

// A compact "vs. previous period" change badge. Green = favourable, given the metric's direction.
function Delta({ pct, lowerIsBetter }: { pct: number; lowerIsBetter?: boolean }) {
  if (pct === 0) return <span className="delta flat">±0%</span>;
  const up = pct > 0;
  const good = lowerIsBetter ? !up : up;
  return <span className={`delta ${good ? "good" : "bad"}`}>{up ? "▲" : "▼"} {Math.abs(pct)}% <i>vs prev</i></span>;
}

export function Card({ title, subtitle, children, className = "" }: { title: string; subtitle?: string; children: ReactNode; className?: string }) {
  return <section className={`card ${className}`}><div className="card-heading"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div></div>{children}</section>;
}

export function Empty({ small, message }: { small?: boolean; message?: string }) {
  return <div className={`empty ${small ? "empty-sm" : ""}`}>{message ?? "No data for this period."}</div>;
}

export function Loading() { return <div className="loading"><span/><p>Reading your financial data…</p></div>; }
export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return <div className="empty error" role="alert">
    <h2>Couldn’t load this view</h2><p>{message}</p>
    {onRetry && <button type="button" className="secondary" onClick={onRetry}>Try again</button>}
  </div>;
}
