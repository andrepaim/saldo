# Dashboard

An optional local web view of the same ledger. It calls the same services as
the CLI and the MCP server, so its figures match theirs. Everything it shows is
also available as JSON from the CLI, except the classification review queue
and the split of Spending and Income by card and payment method, which only
the dashboard has. Their totals are the CLI's `overview` figures.

## Starting it

```bash
saldo                          # the full saldo with no arguments runs serve
saldo serve --port 4310        # --host and --port; also HOST and PORT
npm run dev                    # API and dashboard with live reload (Vite on 127.0.0.1:5173)
```

It listens on `http://127.0.0.1:4310` by default. `serve` exists only in the
full `saldo` and `saldo-web`. The server opens the database for writing, which
applies pending migrations, and a sync can run while it is open.

After rebuilding the frontend, restart `saldo serve`: the static server
registers asset filenames at start-up.

## Pages

The sidebar has two pages, **Spending** (the default) and **Income**, plus Chat
and Settings inside the desktop app. Both pages share one layout and the date
range in the top bar. Presets use your computer's local calendar and update
when the day changes. Rolling ranges start on the last available day when
the earlier month is shorter. A custom range stays fixed. While a date is
incomplete or the range is reversed, the dashboard keeps the last valid
period and tells you which dates the figures cover.

- **Paid with** (Spending) or **Received through** (Income): filter buttons, one
  per credit card and one each for PIX, Boleto, Transfer (TED and DOC) and
  Other (bank movements by any other means). Several can be on at once, and
  **All** clears them. They split the period's total, so their amounts add up
  to it, and a filter stays on while you drill down.
- The total, its count and its change against the equal-length period before,
  and a bar per month. Choosing a month (a bar or its label) narrows the
  period to the part of that month it covered, as the bar showed it: with
  July 15 to August 10 chosen, July is July 15 to 31.
- While there is a breakdown to show (categories, or a category's merchants),
  **Where it went** (Income: **Where it came from**) maps it as blocks sized by
  amount, shaded deeper as they grow, next to the total; the bar per month
  moves below it. Choosing a block does what choosing its row in the list does.
  Uncategorized has a block of its own in the warning colour. Past 15 rows, the
  14 largest get a block each and the rest share one grey block ("46 smaller
  ones"), which scrolls to the list; the list below still has every row, and is
  the way in by keyboard and screen reader.
- A drill-down: categories, then a category's merchants, then a merchant's
  transactions, with a breadcrumb back up. The browser's Back button walks up
  too, and a reload keeps the place: it lives in the URL after the page name,
  as in `#spending?category=Groceries`. Above a merchant, **View all
  transactions** lists the current scope, 50 to a page; when a sync leaves
  fewer transactions than the page shown starts at, the list moves to its last
  page. Opening a transaction shows its details; nothing on these pages changes
  the ledger.
- **Uncategorized** sits apart from the ranked categories with its amount and
  count. A transaction with no category, a blank one (spaces of any kind
  only) or one named Uncategorized in any case is uncategorized, as a search for the category
  Uncategorized counts it. In the desktop app, **Categorize in chat** opens Chat
  with a request to categorize those transactions, for the period and the
  sources that are on and, inside one of Uncategorized's merchants, for that
  merchant only. Plain `saldo serve` has no Chat, so no button.

Spending is what the overview counts as spending: expenses not excluded from
spending; income is what it counts as income. Pending charges dated ahead are
never included. Only amounts in the ledger's main currency (the one most
accounts use) are added up; anything in another currency is named in a note
under the total, unconverted. A transaction that records no currency of its
own is in its account's, and in BRL when the account records none either (a
blank code counts as none), in the totals, the list and its details alike. A
merchant is the person or business a PIX or transfer names, and otherwise the
description without its installment marker (` 4/6` or `SOFA4/6`'s, and, when
the card purchase's own installment number and total are the ones it states,
one after a digit, a hyphen or a dot, as in `LOJA-4/6`, so every installment of
one purchase is one merchant here and one plan on Cards); a transaction with neither is
under **No description**. A category or merchant name longer than a
drill-down takes (80 and 200 characters) is shown cut, marked with an
ellipsis; its place in the address is the cut start and a short code made
from the whole name, so it can still be opened, and two long names that start
alike stay apart. The breadcrumb and headings show the cut name, and
**Categorize in chat** names a merchant in full.

The other pages have no sidebar button for now. They still open from their
address: `#plan`, `#flexible`, `#cards`, `#activity` and `#review`.

- **Plan**: editable monthly income, commitments,
  reserves, flexible budgets, projects, matching and month-end forecast. The
  rules are in [cli.md](cli.md#monthly-plans).
- **Flexible spending**: the residual transactions from Plan, analysed by
  budget group, then category, then merchant, with payment methods and
  accounts as the last drill-down. Its totals reconcile to Plan.
- **Cards**: all cards together by default: monthly spending stacked by card,
  each physical card, categories, top merchants, recurring charges, the card
  statements billed in the period, and the issuer's fees and revolving
  interest. Only purchases in the cards' own currency are added up; purchases
  billed in another currency are listed apart, in that currency, unconverted.
  Pick a card for its limit, statements and installment plans.
- **Activity**: search and filters over every transaction, with sortable
  columns and pagination. Opening a transaction lets you correct its category,
  classification, spending exclusion and note, or reset it to the imported
  values. Each change is recorded as a one-item batch.
- **Review**: request classification suggestions for a period, then approve,
  correct, skip or undo them. Economic type, category and project are separate
  choices. Remembering a narrowly scoped future pattern is optional, and new
  suggestions still need approval. Suggestions never change the ledger by
  themselves. The page can show national holidays and, from an optional
  `~/.saldo/holiday_calendar.json`, regional ones. The workflow, the
  providers (local evidence, a learned local model, and the optional hosted
  Jev provider) and the holiday file are described in
  [the classification design](../packages/engine/docs/ai-classification.md).

The net-worth overview, PIX and portfolio summaries, the spending audit, safe
SQL, local rules, owner aliases, Magie enrichment and `plan set-month` have no
page; use the CLI.

## Local HTTP API

The dashboard is a client of a Fastify API on the same port. Prefer the CLI for
scripting: it is the interface with a stability contract. The API's access
rules (loopback `Host` only, no foreign `Origin`, `X-Saldo-Request: 1` on every
state-changing request) are described in
[privacy-and-security.md](privacy-and-security.md#local-http-api). That API is
unauthenticated under `saldo serve`; the desktop app additionally requires a
token, new each time its server starts, on every request
([the token](privacy-and-security.md#the-api-token)).

| Method and path | Purpose |
| --- | --- |
| `GET /api/health`, `GET /api/meta` | Liveness and last-sync metadata |
| `GET /api/activity` | Transaction search |
| `GET /api/flows`, `GET /api/flows/transactions` | Spending or income for a period by source, category and merchant, and the transactions behind it |
| `GET /api/transactions/:id` | One transaction |
| `PATCH /api/transactions/:id`, `DELETE /api/transactions/:id/override` | Correct or reset one transaction |
| `GET /api/categories`, `POST /api/categories` | List or create categories |
| `GET /api/change-batches`, `GET /api/change-batches/:id`, `POST /api/change-batches` | List, show or draft batches |
| `POST /api/change-batches/:id/apply`, `/undo`, `/discard` | Apply, undo or discard a batch |
| `GET /api/plan`, `GET /api/flexible-spending` | Plan and flexible-spending data for a month |
| `POST /api/plan/lines`, `PATCH /api/plan/lines/:id`, `DELETE /api/plan/lines/:id` | Plan items |
| `POST /api/plan/assignments`, `DELETE /api/plan/assignments/:transactionId` | Manual plan assignment |
| `POST /api/plan/project-assignments`, `DELETE /api/plan/project-assignments/:transactionId` | Project tags |
| `POST /api/plan/ignored`, `DELETE /api/plan/ignored/:transactionId` | Ignore or restore a transaction |
| `GET /api/cards`, `GET /api/cards/spending`, `GET /api/cards/:id` | Cards |
| `GET /api/classification/review` | The review queue |
| `POST /api/classification/jobs` | Request suggestions (up to 500 per request) |
| `POST /api/classification/proposals/:id/review` | Approve, correct or skip a suggestion |
| `POST /api/classification/reviews/:id/undo` | Undo a review |

The batch routes have no page in the dashboard.
