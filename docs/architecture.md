# Architecture

How the code is split, which binary carries which commands, and how the
database is owned and migrated.

## Packages

The repository is five npm workspaces. Dependencies run one way only:

```text
@saldo/core  <-  @saldo/engine  <-  @saldo/assistant  <-  @saldo/web  <-  @saldo/desktop
```

| Package | Owns | Binary |
| --- | --- | --- |
| `packages/core` | Pluggy sync, core migrations and views, the database and its private-file modes, categories, audited corrections and batches, re-attachment, read models, safe SQL, Magie enrichment, doctor, local rules and owner aliases, output redaction, the MCP server and its capability registry, the agent skill (`skills/saldo-cli`) | `saldo`: core commands only |
| `packages/engine` | Monthly plans, flexible spending, classification and review, engine migrations, the engine's doctor check and MCP tools, research scripts in `research/` with their [docs](../packages/engine/docs/ai-classification.md) | `saldo-engine`: core commands plus `plan`, `classifier` and `query provenance` |
| `packages/assistant` | The chat engine: the ChatGPT session, the bridge from read capabilities to model tools, the turn loop; no HTTP server and no Electron | none |
| `packages/web` | The HTTP API (`src/app.ts`) and the routes a host adds through `HostServices` (`src/host.ts`), the React dashboard (`frontend/`), the Playwright suite (`frontend/e2e/`) | `saldo-web`: every command plus `serve`, the default with no arguments |
| `packages/desktop` | The Electron shell: main, preload and backend processes, the secret vault, tray and sync triggers; imported by nothing. See [desktop.md](desktop.md) | none |

The root package's `saldo` bin (`dist/src/cli/index.js`, what `npm link`
installs) imports `@saldo/web/cli/index` and so runs the full command set. The
layered binaries differ only in which commands they register: each layer adds
its commands, read-only command paths, migrations, doctor checks and MCP
capabilities to the core program. A core-only install cannot plan or classify.

Repository-wide tests (boundaries, migrations, read-only opening, the
personal-data scan, golden digests) are in `test/`; development scripts are in
`scripts/dev/`.

## The desktop app's processes

`@saldo/desktop` runs three kinds of process, described in
[desktop.md](desktop.md#how-it-is-put-together):

| Process | Runs | Does |
| --- | --- | --- |
| Main (Electron) | `src/main.ts` | The window, tray, notifications, start at login, the secret vault and `preferences.json`; never opens the ledger |
| Backend (`utilityProcess`) | `src/backend.ts` | Opens the ledger, builds `createApp` with `HostServices`, listens on `127.0.0.1` on the port of the last launch when it is free (any free port otherwise), runs the sync service and the chat engine |
| Window (renderer) | the dashboard | Loads the backend's origin; sandboxed; every request to it carries the running backend's token, which main adds, and requests anywhere else are cancelled |

The two Node processes talk over a message channel. `HostServices` is how
`packages/web` gets a secret store, a sync service and an assistant without
importing Electron: with no host, `createApp` serves exactly what `saldo serve`
does today.

## Module resolution

Each package exports its modules as subpaths, for example
`@saldo/core/database` or `@saldo/engine/plan`. Under `tsx` the
`@saldo/source` condition resolves them to the TypeScript sources; plain Node
uses the built `dist/`. `npm run build` compiles the five packages in order
with `tsc -b` and then builds the frontend with Vite.

## Import boundaries

`npm run check:boundaries` (`scripts/dev/check-boundaries.mjs`) fails when:

- a package imports one above it in the chain (core anything, engine
  assistant, web or desktop, assistant web or desktop, web desktop);
- a package imports a `@saldo` package it does not declare in its
  `package.json`;
- any file reaches into another package through a relative path;
- a file under core's `src`, `scripts` or `migrations` names a table that the
  engine's migrations create.

The last rule treats the SQLite file as a contract in which each table has one
owning package.

## Data model

The imported tables hold what Pluggy last returned; corrections and derived
data live in separate tables, so a correction never changes an imported row.

| Owner | Tables |
| --- | --- |
| core: imported data | `items`, `consents`, `identities`, `accounts`, `transactions`, `bills`, `investments`, `investment_transactions`, `loans`, `sync_runs` |
| core: corrections and history | `transaction_overrides`, `categories`, `change_batches`, `change_batch_items`, `change_batch_guards`, `detached_overlays`, `removed_transactions`, `reattachment_candidates` |
| core: local knowledge and enrichment | `local_rules`, `owner_aliases`, `enrichment_imports`, `enrichment_rows`, `transaction_enrichments` |
| core: outside reference data | `company_registry` (what the public company registry said about a CNPJ, cached for the Chat's company lookup; no view reads it) |
| core: snapshots | `account_balance_snapshots`, `investment_balance_snapshots` (balances as of each sync, kept for net-worth history; no command reads them yet) |
| engine: plans | `plan_series`, `plan_series_changes`, `plan_months`, `plan_month_lines`, `plan_revisions`, `plan_transaction_assignments`, `plan_project_assignments`, `plan_project_exclusions`, `plan_transaction_months`, `plan_transaction_month_revisions`, `plan_ignored_transactions` |
| engine: classification | `classification_jobs`, `classification_proposals`, `classification_reviews`, `classification_knowledge` |
| core: bookkeeping | `schema_migrations` (one row per applied migration of any owner), `schema_metadata` |

Two views, in `packages/core/migrations/views.sql`, sit on top:

- `classified_transactions`: an account-aware view that normalises bank and
  credit-card directions and computes each transaction's classification and
  category from the imported data, local rules and overrides;
- `owner_names`: every spelling of the owner's name (identity plus aliases),
  normalised the same way as a PIX recipient.

`change_batch_guards` lets another owner block a plain undo: a batch the engine
applied as part of a classification review can be undone only through that
review. Batches from the removed review promotion and materialization keep
their guards, so a plain undo still refuses them.

Some tables are kept only as history for stored data: `chat_sessions` and
`chat_messages` (core), `insight_runs`, `plan_migrations` and the
`manual_review_*` journal (engine). The advisor, the plan v1 migration and the
review workspace that wrote them were removed, but older batches still
reference them, so the tables and the `advisor` change source remain.

## Migrations

Each package ships numbered SQL migrations: `packages/core/migrations/` and
`packages/engine/migrations/`. Applied ones are recorded in
`schema_migrations(owner, version)`. The views file is re-applied only when
its SHA-256, recorded in `schema_metadata` under `core_views_sha256`, changes.
The order is core migrations, then the views, then the engine's.

How each kind of command opens the database:

| Opened by | Mode | Migrations |
| --- | --- | --- |
| Commands that write (sync, corrections, batches, rules, plan edits), MCP write tools, the dashboard | read-write | Applies pending ones first: core's from the core `saldo`; core's and the engine's from `saldo-engine`, `saldo-web` and the full `saldo` |
| Read commands (`status`, `overview`, `transaction list`, `query run`, `plan show` for an existing month, and the like), MCP read tools | read-only | Never; a schema that is behind is refused with `CONFLICT` and a pointer to `saldo migrate` |
| `saldo migrate` | read-write | Applies pending ones explicitly and prints what it applied as JSON; a second run is a no-op; creates an empty database when none exists |
| `saldo doctor`, `query provenance` | read-only | Never; they work on any schema and `doctor` reports one that is behind |

The skill's `scripts/sync.sh` runs the core binary, so it applies only core's
migrations. Engine migration 5 refuses to run while a plan month on model v1
exists.
