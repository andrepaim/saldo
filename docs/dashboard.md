# Dashboard

An optional local web view of the same ledger. It calls the same services as
the CLI and the MCP server, so its figures match theirs. Everything it shows is
also available as JSON from the CLI, except the classification review queue,
which only the dashboard has.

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

- **Plan** (the default page): editable monthly income, commitments,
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
