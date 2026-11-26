type TemporalObservation = {
  source: "purchase" | "posting"; sourceLabel: string; date: string | null; displayDate: string | null;
  weekday: string | null; time: string | null; timeZone: "America/Sao_Paulo" | null;
  precision: "timestamp" | "date_only" | "timezone_missing" | "invalid" | "missing";
  availabilityLabel: string;
};
type ReferenceHoliday = {
  name: string; kind: "public_holiday" | "optional_observance" | "calendar_observance";
  jurisdiction: string; scope?: string;
  source: { title: string; url: string; publisher: string; document?: string; verifiedAt: string };
};
export type TransactionTemporal = {
  timeZone: "America/Sao_Paulo"; primarySource: "purchase" | "posting" | null; primaryDate: string | null;
  purchase: TemporalObservation; posting: TemporalObservation; notes: string[];
  holiday: {
    date: string | null;
    reference: { country: "BR"; state: string | null; municipality: string | null; label: string; locationAssumption: "home_reference" };
    status: "public_holiday" | "optional_observance" | "calendar_observance" | "none" | "unknown";
    coverage: "partial" | "complete" | "unavailable"; holidays: ReferenceHoliday[]; notes: string[];
  };
};

const kindLabels: Record<ReferenceHoliday["kind"], string> = {
  public_holiday: "Public holiday", optional_observance: "Optional observance (ponto facultativo)",
  calendar_observance: "Calendar observance (limited scope)",
};
const publicSourceUrl = (value: string) => {
  try { const parsed = new URL(value); return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : null; }
  catch { return null; }
};

/** The server resolves source quality and historical IANA timezone rules. The UI
 * does not reinterpret a date-only or timezone-unknown value as an instant. */
export function TransactionTemporalContext({ temporal, fallbackPostingDate }: { temporal?: TransactionTemporal; fallbackPostingDate: string }) {
  if (!temporal) {
    const reportedDate = /^\d{4}-\d{2}-\d{2}(?:$|T)/.test(fallbackPostingDate) ? fallbackPostingDate.slice(0, 10) : null;
    return <section className="transaction-temporal" aria-label="Transaction timing"><h3>Transaction timing</h3>
      <p className="transaction-temporal-fallback">Bank posting date: {reportedDate ?? "Unavailable"}</p>
      <p className="transaction-temporal-help">Detailed source timing is unavailable. Time and timezone have not been inferred.</p>
    </section>;
  }
  const { holiday } = temporal;
  const noListedHoliday = holiday.date != null && holiday.coverage !== "unavailable" && !holiday.holidays.length;
  const status = noListedHoliday ? "No listed holiday" : holiday.status === "public_holiday" ? "Public holiday" : holiday.status === "optional_observance" ? "Optional observance (ponto facultativo)" : holiday.status === "calendar_observance" ? "Calendar observance (limited scope)" : "Holiday status unavailable";
  const notes = [...new Set([...temporal.notes, ...holiday.notes])];
  return <section className="transaction-temporal" aria-label="Transaction timing">
    <div className="transaction-temporal-heading"><h3>Transaction timing</h3><span>{"S\u00e3o Paulo reference time"}</span></div>
    <div className="transaction-time-sources">{[temporal.purchase, temporal.posting].map((observation) => {
      const reliableTime = observation.precision === "timestamp" && observation.timeZone === "America/Sao_Paulo" && observation.time != null;
      return <div key={observation.source} role="group" aria-label={observation.sourceLabel} className="transaction-time-observation">
        <div className="transaction-time-source-label"><span>{observation.sourceLabel}</span>{temporal.primarySource === observation.source && <small>Primary reference</small>}</div>
        <div className="transaction-time-value"><strong>{observation.date ? `${observation.weekday ? `${observation.weekday}, ` : ""}${observation.displayDate ?? observation.date}` : "Date unavailable"}</strong>
          {reliableTime && <span className="transaction-time-hour"><b>{observation.time}</b><small>{"S\u00e3o Paulo · 24-hour"}</small></span>}
        </div>
        <p>{observation.availabilityLabel}</p>
      </div>;
    })}</div>
    <section className="transaction-home-calendar" aria-label="Home-reference calendar">
      <div className="transaction-calendar-heading"><h4>Home-reference calendar</h4><span>{holiday.reference.label}</span></div>
      <div className="transaction-holiday-status"><strong>{status}</strong>{holiday.date && <small>Reference date: {holiday.date}</small>}</div>
      {!!holiday.holidays.length && <ul className="transaction-holiday-list">{holiday.holidays.map((item, index) => <li key={`${item.name}:${index}`}>
        <span>{item.name}</span><small>{kindLabels[item.kind]} · {item.jurisdiction}</small>{item.scope && <p>{item.scope}</p>}
      </li>)}</ul>}
      <p className="transaction-temporal-help">This home calendar does not establish where the transaction occurred.</p>
      <p className="transaction-calendar-coverage">{holiday.coverage === "partial" ? "Partial calendar coverage: an unlisted day is not confirmed as an ordinary working day." : holiday.coverage === "unavailable" ? "Calendar coverage is unavailable for this date." : "Calendar coverage is complete for this reference date."}</p>
    </section>
    <details className="transaction-temporal-details"><summary>Timing notes and calendar sources</summary>
      {!!notes.length && <ul>{notes.map((note, index) => <li key={index}>{note}</li>)}</ul>}
      {!!holiday.holidays.length && <div className="transaction-calendar-sources">{holiday.holidays.map((item, index) => {
        const url = publicSourceUrl(item.source.url);
        return <div key={`${item.name}:${index}`}><strong>{item.name}</strong>
          {url ? <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{item.source.title}</a> : <span>{item.source.title}</span>}
          <small>{item.source.publisher}{item.source.document ? ` · ${item.source.document}` : ""}</small><small>Source verified: {item.source.verifiedAt}</small>
        </div>;
      })}</div>}
    </details>
  </section>;
}
