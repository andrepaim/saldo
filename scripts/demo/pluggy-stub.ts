// A fetch that answers the Pluggy client from the demo ledger instead of the
// network, the way the sync tests inject recorded responses. It serves only
// the GET endpoints sync reads and refuses anything else, so a request the
// importer starts making later fails loudly rather than reaching a server.
import type { DemoLedger } from "./ledger.js";

const PLUGGY_ORIGIN = "https://api.pluggy.ai";
/** Transactions per /v2/transactions page; the rest follows the cursor. */
const TRANSACTION_PAGE = 200;

type Body = unknown;

function page(results: unknown[]) {
  return { total: results.length, totalPages: 1, page: 1, results };
}

export function demoFetch(ledger: DemoLedger): typeof fetch {
  const items = new Map(ledger.items.map((entry) => [String(entry.item.id), entry]));
  const accounts = new Map(ledger.items.flatMap((entry) => entry.accounts.map((account) => [String(account.account.id), account] as const)));
  const bills = new Map([...accounts.values()].flatMap((account) => (account.bills ?? []).map((bill) => [String(bill.id), bill] as const)));
  const investments = new Map(ledger.items.flatMap((entry) => entry.investments.map((investment) => [String(investment.investment.id), investment] as const)));

  function answer(url: URL): Body | undefined {
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const param = (name: string) => url.searchParams.get(name) ?? "";
    const [resource, id, child] = parts;
    if (parts.length === 2 && resource === "items") return items.get(id)?.item;
    if (parts.length === 1 && resource === "consents") return items.has(param("itemId")) ? page(items.get(param("itemId"))!.consents) : undefined;
    if (parts.length === 1 && resource === "identity") return items.get(param("itemId"))?.identity;
    if (parts.length === 1 && resource === "accounts") return items.has(param("itemId")) ? page(items.get(param("itemId"))!.accounts.map((account) => account.account)) : undefined;
    if (parts.length === 2 && resource === "accounts") return accounts.get(id)?.account;
    if (parts.length === 2 && resource === "v2" && id === "transactions") {
      const account = accounts.get(param("accountId"));
      if (!account) return undefined;
      const dateFrom = param("dateFrom");
      const rows = account.transactions.filter((row) => !dateFrom || String(row.date).slice(0, 10) >= dateFrom);
      const start = url.searchParams.has("after") ? Number(param("after").replace(/^page-/, "")) * TRANSACTION_PAGE : 0;
      const end = start + TRANSACTION_PAGE;
      return { results: rows.slice(start, end), next: end < rows.length ? `page-${end / TRANSACTION_PAGE}` : null };
    }
    if (parts.length === 1 && resource === "bills") return accounts.has(param("accountId")) ? page(accounts.get(param("accountId"))!.bills ?? []) : undefined;
    if (parts.length === 2 && resource === "bills") return bills.get(id);
    if (parts.length === 1 && resource === "investments") return items.has(param("itemId")) ? page(items.get(param("itemId"))!.investments.map((entry) => entry.investment)) : undefined;
    if (parts.length === 2 && resource === "investments") return investments.get(id)?.investment;
    if (parts.length === 3 && resource === "investments" && child === "transactions") return investments.has(id) ? page(investments.get(id)!.transactions) : undefined;
    if (parts.length === 1 && resource === "loans") return items.has(param("itemId")) ? page([]) : undefined;
    return undefined;
  }

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (url.origin !== PLUGGY_ORIGIN || method !== "GET") throw new Error(`demo Pluggy stub: refusing ${method} ${url.origin}${url.pathname}`);
    const body = answer(url);
    if (body === undefined) throw new Error(`demo Pluggy stub: no demo response for ${url.pathname}`);
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}
