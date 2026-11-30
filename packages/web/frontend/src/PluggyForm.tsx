import { useId, useState, type FormEvent, type ReactNode } from "react";
import { api } from "./api";
import { credentialProblem, parseItemIds, sentence, type ConnectionTest, type PluggySettings, type SyncFailureKind } from "./host";

export type PluggyAccessInput = { clientId?: string; clientSecret?: string; itemIds: string[] };
/** A failure placed next to what caused it: the keys, the Item IDs, or the form as a whole. */
export type FormProblem = { where: "credentials" | "items" | "form"; message: string; next?: string };

/** Where a failure most likely sits, with the next step a person can take there. A failed sync names its cause;
 * anything else is placed by its text. */
export function locateProblem(message: string, kind?: SyncFailureKind): FormProblem {
  const cause = kind ? (kind === "credentials" ? "credentials" : kind === "item" ? "items" : null) : credentialProblem(message);
  if (cause === "credentials") return { where: "credentials", message, next: "Check that the Client ID and Client Secret match your application in the Pluggy dashboard, then try again." };
  if (cause === "items") return { where: "items", message, next: "Copy the Item IDs again from your application's demo page in the Pluggy dashboard, then try again." };
  return { where: "form", message, next: "Check your internet connection and try again. If it keeps failing, Pluggy may be having trouble; try again later." };
}

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return <a className="external-link" href={href} target="_blank" rel="noreferrer">{children}<span aria-hidden="true"> ↗</span><span className="sr-only"> (opens in your browser)</span></a>;
}

function Feedback({ problems, id }: { problems: FormProblem[]; id?: string }) {
  if (!problems.length) return null;
  return <div id={id} className="field-problem" role="alert">{problems.map((problem, index) => <p key={index}>{sentence(problem.message)}{problem.next && <span> {problem.next}</span>}</p>)}</div>;
}

/** The three things Pluggy needs, in the order a person gets them. In setup every field is required; when editing,
 * the stored Client ID and secret are never shown and an empty field keeps the stored one. */
export function PluggyForm({ mode, stored, submitLabel, busy = false, problem, onSubmit, onCancel }: {
  mode: "setup" | "edit"; stored?: PluggySettings | null; submitLabel: string; busy?: boolean; problem?: FormProblem | null;
  onSubmit: (access: PluggyAccessInput) => Promise<void> | void; onCancel?: () => void;
}) {
  const id = useId();
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [itemsText, setItemsText] = useState(() => (stored?.itemIds ?? []).join("\n"));
  const [errors, setErrors] = useState<{ clientId?: string; secret?: string; items?: string }>({});
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: true; message: string } | { ok: false; problem: FormProblem } | null>(null);
  const editing = mode === "edit";
  const itemIds = parseItemIds(itemsText);

  const validate = () => {
    const next: typeof errors = {};
    if (!clientId.trim() && !editing) next.clientId = "Enter the Client ID from your Pluggy application.";
    if (!secret.trim() && !editing) next.secret = "Enter the Client Secret from your Pluggy application.";
    if (!itemIds.length) next.items = "Add at least one Item ID.";
    setErrors(next);
    return Object.keys(next).length === 0;
  };
  // Only what was typed is sent: an empty field asks the server to use what it has stored.
  const access = (): PluggyAccessInput => ({ ...(clientId.trim() ? { clientId: clientId.trim() } : {}), ...(secret.trim() ? { clientSecret: secret.trim() } : {}), itemIds });

  const runTest = async () => {
    setTest(null);
    if (!validate()) return;
    setTesting(true);
    try {
      const result = await api<ConnectionTest>("/api/settings/pluggy/test", { method: "POST", body: JSON.stringify(access()) });
      if (result.ok) setTest({ ok: true, message: `It works. Pluggy accepted the keys and can reach ${result.items} ${result.items === 1 ? "bank connection" : "bank connections"}.` });
      else setTest({ ok: false, problem: locateProblem(result.error) });
    } catch (error) {
      setTest({ ok: false, problem: { where: "form", message: `The test could not run: ${error instanceof Error ? error.message : "unknown error"}.`, next: "Try again in a moment." } });
    } finally { setTesting(false); }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTest(null);
    if (!validate()) return;
    await onSubmit(access());
  };

  const problems = [test && !test.ok ? test.problem : null, problem ?? null].filter((item): item is FormProblem => item !== null);
  const at = (where: FormProblem["where"]) => problems.filter((item) => item.where === where);
  const locked = busy || testing;
  const describe = (...ids: Array<string | false | undefined>) => ids.filter(Boolean).join(" ") || undefined;
  return <form className="pluggy-form" onSubmit={submit} noValidate aria-busy={locked}>
    <fieldset disabled={locked}>
      <ol className="setup-steps">
        <li>
          <h3>Create a Pluggy application</h3>
          <p>Sign up at the Pluggy dashboard, open <b>Applications</b> and create one. Its page shows a <b>Client ID</b> and a <b>Client Secret</b>. <ExternalLink href="https://dashboard.pluggy.ai">Open the Pluggy dashboard</ExternalLink></p>
          <div className="field">
            <label htmlFor={`${id}-client`}>Client ID</label>
            <input id={`${id}-client`} value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" spellCheck={false}
              placeholder={editing ? "Stored Client ID kept" : undefined}
              aria-invalid={Boolean(errors.clientId)} aria-describedby={describe(`${id}-client-help`, errors.clientId && `${id}-client-error`)} />
            <small id={`${id}-client-help`}>{editing ? `${stored?.clientIdHint ? `The stored Client ID ends in ${stored.clientIdHint}. ` : ""}Leave this empty to keep it.` : "A long code of letters and numbers on your application's page."}</small>
            {errors.clientId && <p id={`${id}-client-error`} className="field-error">{errors.clientId}</p>}
          </div>
          <div className="field">
            <label htmlFor={`${id}-secret`}>Client Secret</label>
            <div className="secret-input">
              <input id={`${id}-secret`} type={showSecret ? "text" : "password"} value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" spellCheck={false}
                placeholder={editing ? "Stored secret kept" : undefined}
                aria-invalid={Boolean(errors.secret)} aria-describedby={describe(`${id}-secret-help`, errors.secret && `${id}-secret-error`)} />
              <button type="button" className="secondary" onClick={() => setShowSecret((value) => !value)} aria-pressed={showSecret} aria-label={showSecret ? "Hide Client Secret" : "Show Client Secret"}>{showSecret ? "Hide" : "Show"}</button>
            </div>
            <small id={`${id}-secret-help`}>{editing ? "Saldo never shows the stored secret. Leave this empty to keep it." : "Treat it like a password. Saldo keeps it encrypted on this computer."}</small>
            {errors.secret && <p id={`${id}-secret-error`} className="field-error">{errors.secret}</p>}
          </div>
          <Feedback problems={at("credentials")} />
        </li>
        <li>
          <h3>Connect your banks</h3>
          <p>At meu.pluggy.ai, log in and connect each bank: you enter your CPF, then approve the connection on the bank's own page. <ExternalLink href="https://meu.pluggy.ai">Open meu.pluggy.ai</ExternalLink></p>
        </li>
        <li>
          <h3>Copy each Item ID</h3>
          <p>Pluggy calls each connected bank an <b>Item</b>, and its <b>Item ID</b> is how Saldo finds it. In the Pluggy dashboard, open your application and click <b>Ir para Demo</b>. In the three-dot menu at the top right, choose <b>Copiar Item ID</b>. Copy one for each bank.</p>
          <div className="field">
            <label htmlFor={`${id}-items`}>Item IDs</label>
            <textarea id={`${id}-items`} rows={3} value={itemsText} onChange={(e) => setItemsText(e.target.value)} spellCheck={false}
              aria-invalid={Boolean(errors.items)} aria-describedby={describe(`${id}-items-help`, errors.items && `${id}-items-error`)} />
            <small id={`${id}-items-help`}>One per line, or separated by commas.{itemIds.length > 0 && ` ${itemIds.length} ${itemIds.length === 1 ? "Item ID" : "Item IDs"} entered.`}</small>
            {errors.items && <p id={`${id}-items-error`} className="field-error">{errors.items}</p>}
          </div>
          <Feedback problems={at("items")} />
        </li>
      </ol>
      <Feedback problems={at("form")} />
      {test?.ok && <p className="field-ok" role="status">{test.message}</p>}
      <div className="form-actions">
        <button type="button" className="secondary" onClick={runTest} aria-busy={testing}>{testing ? "Testing…" : "Test connection"}</button>
        <button type="submit" className="primary">{submitLabel}</button>
        {onCancel && <button type="button" className="text-button" onClick={onCancel}>Cancel</button>}
      </div>
    </fieldset>
  </form>;
}
