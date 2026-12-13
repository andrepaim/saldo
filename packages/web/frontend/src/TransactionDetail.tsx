import { TransactionDialog } from "./TransactionDialog";
import { day, moneyLabel } from "./format";

export type FlowTransaction = {
  id: string; date: string; description: string; importedDescription: string; amount: number; currency: string;
  category: string | null; classification: string; status: string | null; account: string; accountType: string | null; rail: string | null;
  counterparty: string | null; purchaseDate: string | null; note: string | null; hasOverride: number;
};

// How the money moved: the card itself, or the rail of a bank movement. Matches the sources of /api/flows.
export function paidWith(row: Pick<FlowTransaction, "account" | "accountType" | "rail">) {
  if (row.accountType === "CREDIT") return row.account.trim();
  const rail = (row.rail ?? "").toUpperCase();
  const method = rail === "PIX" ? "PIX" : rail === "BOLETO" ? "Boleto" : rail === "TED" || rail === "DOC" ? "Transfer" : null;
  return method ? `${method} · ${row.account.trim()}` : row.account.trim();
}

// A transaction's details, read-only: corrections are made in Chat or on the Activity page, not here.
export function TransactionDetail({ transaction, via, onClose }: { transaction: FlowTransaction; via: string; onClose: () => void }) {
  return <TransactionDialog label={transaction.description} className="flow-detail" onClose={onClose}>
    <Detail transaction={transaction} via={via} />
  </TransactionDialog>;
}

function Detail({ transaction, via }: { transaction: FlowTransaction; via: string }) {
  const facts: Array<[string, string | null]> = [
    ["Date", day(transaction.date)],
    ["Purchased", transaction.purchaseDate ? day(transaction.purchaseDate) : null],
    ["Category", transaction.category?.trim() || "Uncategorized"],
    [via, paidWith(transaction)],
    ["Counterparty", transaction.counterparty],
    // A bank may send no status; then there is nothing to show.
    ["Status", transaction.status ? transaction.status.charAt(0) + transaction.status.slice(1).toLowerCase() : null],
    ["Bank description", transaction.importedDescription !== transaction.description ? transaction.importedDescription : null],
    ["Note", transaction.note],
  ];
  return <>
    <p className="eyebrow">TRANSACTION</p>
    <h2>{transaction.description}</h2>
    <strong className="drawer-amount">{moneyLabel(transaction.amount, transaction.currency)}</strong>
    <dl>{facts.filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {Boolean(transaction.hasOverride) && <p className="drawer-help">This transaction carries a correction of yours.</p>}
  </>;
}
