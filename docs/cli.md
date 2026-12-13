# CLI reference

`saldo <command> --help` is authoritative. This page describes what the help
output does not: which binary has which command, the contract an agent can
rely on, and the rules behind safe SQL, corrections, local rules and monthly
plans.

Syncing and re-attachment are in [sync.md](sync.md). The MCP server and
redaction are in [agents.md](agents.md).

## Binaries

| Binary | Built file | Commands |
| --- | --- | --- |
| `saldo` (core) | `packages/core/dist/src/cli/index.js` | Core commands only |
| `saldo-engine` | `packages/engine/dist/src/cli/index.js` | Core, plus `plan`, `classifier` and `query provenance` |
| `saldo-web` | `packages/web/dist/src/cli/index.js` | Everything, plus `serve` |
| `saldo` (root) | `dist/src/cli/index.js` | The same as `saldo-web` |

`npm link` at the repository root puts the root `saldo` on your PATH, so the
`saldo` you type normally has every command. With no arguments the root
`saldo` and `saldo-web` start the dashboard; the core and engine binaries
print their help. Inside the repository, `node_modules/.bin/saldo` (what
`npx saldo` runs) is the core binary.

## Global options and environment

| Option | Environment | Effect |
| --- | --- | --- |
| `--json` | | Machine-readable output on stdout, JSON errors on stderr |
| `--database <path>` | `FINANCE_DB_PATH` | Use another database file |
| `--redact` | `SALDO_REDACT=1` | Mask names and identifiers in all output ([rules](agents.md#redacted-output)) |
| `--read-only` | `SALDO_READ_ONLY=1` | Refuse every command that would write to the ledger ([below](#read-only-mode)) |
| `--version` | | Print the version |
| | `SALDO_HOME` | Base directory for the database, credentials and backups (default `~/.saldo`) |

Global options go right after `saldo`, before the subcommand:
`saldo --json --redact status`. `SALDO_REDACT` and `SALDO_READ_ONLY` turn
their mode on for any value except `0`, `false`, `no`, `off` or an empty
string.

### Read-only mode

With `--read-only` or `SALDO_READ_ONLY=1`, only read commands run. Every
other command is refused before it asks for confirmation, reads its input,
reaches the network or opens the ledger: it fails with `READ_ONLY`, exit code
`2`, and a message naming the mode and what turned it on (`--read-only` or
`SALDO_READ_ONLY`). The flag is named when both are set.

| Runs | Refused |
| --- | --- |
| `status`, `doctor`, `overview`, `query schema`, `query run`, `query provenance`, `transaction list`, `show`; `category list`, `summary`; `rule list`; `owner-alias list`; `merchant list`; `portfolio`; `card list`, `spending`, `show`; `pix summary`; `spending audit`; `enrichment magie preview`, `imports`, `rows`; `batch list`, `show`; `reattach list`; the `plan` views and `plan item list`, `show`; `classifier export-reviewed`; `mcp` (read tools only) | `sync` (every form, before any network call), `migrate`, `transaction edit`, `reset`; `category create`, `delete`; `rule add`, `delete`; `owner-alias add`, `delete`; `enrichment magie import`, `resolve`, `dismiss`, `remove`; `batch create`, `apply`, `undo`, `discard`; `reattach draft`, `dismiss`; `plan item add`, `edit`, `delete`; `plan set-month`, `assign`, `unassign`, `assign-project`, `unassign-project`, `ignore`, `restore`; `serve` |

The mode covers the ledger only: `classifier export-reviewed` still writes
its export to a new directory, and `doctor` without `--local` still calls
Pluggy's read-only endpoints. A command is refused unless it is registered as
a read, so a command added later is refused until it is. Read commands behave as they always do,
including `CONFLICT` on a schema that is behind; `migrate` is then refused
too, so the owner migrates without read-only mode. A plan view for a month
that has never been opened would create it, so it is refused as well; for
months that exist, the plan views work. `status` adds
`"readOnly": { "turnedOnBy": "--read-only" }` (or `"SALDO_READ_ONLY"`), and
`doctor` lists a `mode.read_only` check first. Without the mode, neither
appears. For what this does and does not guarantee, see
[privacy-and-security.md](privacy-and-security.md#read-only-mode).

## Agent contract

- **Dates** are `YYYY-MM-DD` and months `YYYY-MM`. Anything else is rejected
  with `VALIDATION_ERROR`, so an empty result means the period is empty.
- **Errors** go to stderr. With `--json` they are
  `{ "error": { "code", "message", "details"? } }`; without it, one line
  starting with `saldo:`.
- **Confirmation.** A command with a `-y, --yes` option (sync, apply, undo,
  discard, edit, reset, delete, dismiss, import, and the plan changes) asks
  before it acts. In `--json` mode or without a terminal it fails with
  `CONFIRMATION_REQUIRED` unless `--yes` is given. Creating a draft batch, a
  category, a rule, an owner alias or a plan item needs no `--yes`.
- **Read commands never migrate.** They open the database read-only. On a
  missing database they fail with `NOT_FOUND`; on a schema older than the
  build they fail with `CONFLICT` and ask you to run `saldo migrate`.
- **Read-only mode.** With `--read-only` or `SALDO_READ_ONLY=1`, a command
  that would write fails with `READ_ONLY` before doing anything
  ([above](#read-only-mode)). Report it; do not retry without the mode.
- **Exit codes:**

| Code | Error code | Meaning |
| --- | --- | --- |
| `0` | | Success. `doctor` warnings also exit `0`. |
| `1` | `UNEXPECTED_ERROR` | Anything unexpected, including a failed sync |
| `2` | `VALIDATION_ERROR`, `CONFIRMATION_REQUIRED`, `READ_ONLY` | Bad input, `--yes` missing, or a write refused in read-only mode |
| `3` | `NOT_FOUND` | No such transaction, batch, category, rule or database |
| `4` | `CONFLICT` | Stale preview, schema behind, sync already running, or a failed `doctor` check |
| `130` | `INTERRUPTED` | A sync stopped by Ctrl-C or SIGTERM before writing anything |

## Commands

| Command | What it does | Core | Engine | Full |
| --- | --- | :-: | :-: | :-: |
| `sync` | Pull from Pluggy ([sync.md](sync.md)) | yes | yes | yes |
| `reattach list`, `draft`, `dismiss` | Corrections to re-attach after a bank re-issue ([sync.md](sync.md#re-attaching-corrections)) | yes | yes | yes |
| `status` | Row counts, re-attachment candidates, latest sync | yes | yes | yes |
| `doctor` | Read-only health check ([below](#doctor)) | yes | yes | yes |
| `migrate` | Apply pending migrations; creates an empty database if none exists | yes | yes | yes |
| `overview` | Income, spending, net worth and monthly series for a period | yes | yes | yes |
| `transaction list`, `show`, `edit`, `reset` | Search, inspect and correct transactions | yes | yes | yes |
| `category list`, `create`, `delete`, `summary` | Canonical categories and per-category totals | yes | yes | yes |
| `merchant list` | Totals grouped by description | yes | yes | yes |
| `card list`, `spending`, `show` | Credit cards, spending across cards, one card's statements | yes | yes | yes |
| `pix summary` | PIX and payment-rail activity | yes | yes | yes |
| `portfolio` | Accounts, investments and loans with balances | yes | yes | yes |
| `spending audit` | Uncategorized and possibly misclassified spending | yes | yes | yes |
| `query schema`, `run` | Safe SQL on a sanitized snapshot ([below](#safe-sql)) | yes | yes | yes |
| `query provenance` | Aggregate report of where classification labels came from | no | yes | yes |
| `rule add`, `list`, `delete` | Local classification rules ([below](#local-rules-and-owner-names)) | yes | yes | yes |
| `owner-alias add`, `list`, `delete` | Extra spellings of the owner's name | yes | yes | yes |
| `enrichment magie preview`, `import`; `enrichment imports`, `rows`, `resolve`, `dismiss`, `remove` | Optional Magie workbook enrichment ([below](#magie-enrichment)) | yes | yes | yes |
| `batch create`, `list`, `show`, `apply`, `undo`, `discard` | Audited correction batches | yes | yes | yes |
| `mcp` | MCP server over stdio ([agents.md](agents.md#mcp-server)) | yes | yes | yes |
| `plan ...` | Monthly plans ([below](#monthly-plans)) | no | yes | yes |
| `classifier export-reviewed` | Export human reviews for local training | no | yes | yes |
| `serve` | The dashboard ([dashboard.md](dashboard.md)) | no | no | yes |

## Reading data

```bash
saldo --json status
saldo --json overview --from 2026-01-01 --to 2026-08-31
saldo --json transaction list --from 2026-08-01 --to 2026-08-31 --category Uncategorized --limit 100
saldo --json transaction show <transaction-id>
saldo --json category list
saldo --json category summary --from 2026-01-01 --to 2026-08-31
saldo --json merchant list --from 2026-01-01 --to 2026-08-31 --min-count 3
saldo --json card list
saldo --json card spending --from 2026-01-01 --to 2026-08-31
saldo --json card show <card-id> --from 2026-08-01 --to 2026-08-31
saldo --json pix summary --from 2026-08-01 --to 2026-08-31
saldo --json portfolio
saldo --json spending audit --from 2026-08-01 --to 2026-08-31
```

Reports use an inclusive period. If you omit `--to`, it defaults to today
on the computer's local calendar. If you omit `--from`, it defaults to the
first day of the end month. For example, `--to 2026-10-15` covers October
1–15. Empty dates and reversed periods are errors. For a future start,
supply an end date too. MCP reports use the same defaults. The posting day
is the SQLite `date()` of the imported timestamp, which normalizes offsets
to UTC. Transaction results use `date` for this day and `postedAt` for the
original timestamp.

`transaction list` takes repeatable `--account`, `--category`,
`--classification` and `--rail`, plus `--search`, `--include-forecast`,
`--sort`, `--dir`, `--limit` (default 100, at most 500) and `--offset`.
Rails are `PIX`, `TED`, `BOLETO` and `DOC`. Use `--account <card-id>` for a
card. Classifications are `expense`, `income`, `internal_transfer`,
`investment`, `debt_payment` and `other`. Both filters accept either case.
A single invalid entry rejects the whole command with exit 2. The JSON
result includes the effective `period`, normalized `filters`, sort order
and pagination. `--search` matches stored text even with redaction enabled.
The response indicates an active search with `hasSearch` and omits its text.
`--category Uncategorized`, in any case, also finds transactions with a blank
or missing category, as the dashboard's Spending and Income and `spending
audit` count them; any other category matches exactly.

Transfers, credit-card payments and investments have their own
classifications (`internal_transfer`, `debt_payment`, `investment`), so they do
not count as spending. Category and merchant rollups report the gross `amount`
next to `spendingAmount` and `excludedAmount`.

The transaction's currency takes precedence over its account's. Missing
or blank codes fall back to the account currency, then BRL. No exchange
rate is applied.

- `overview`, `portfolio` and `pix summary` use the most common account
  currency, breaking ties alphabetically. Check `currency`, `warnings` and
  `otherCurrencies`. Overview keeps comparisons and trends in the same
  currency, including currencies present only in the previous period.
- `category summary` and `merchant list` return separate rows per currency.
- `card spending` uses the most common card currency. `card show` uses the
  selected card's own currency. Both report excluded purchases under
  `foreign` with amounts, counts and first and last posting days.
- `plan show` and `plan summary` use BRL and list foreign movements under
  `foreign` and `foreignHistory`. Check `warnings` before using a forecast.

`spending audit` reports data freshness and currency-separated findings:
uncategorized expenses, excluded expenses, external PIX outside spending,
self-PIX counted as spending, and possible card payments counted as purchases.
Its samples are bounded; `uniqueTransactionsToReview` deduplicates them, and
the sample IDs work with `transaction show`.

## Safe SQL

`query run` accepts one `SELECT` or `WITH` statement from stdin or `--file`,
never as an argument. It does not run against `finance.db`. A worker opens the
database read-only, copies approved fields into a new in-memory SQLite
database, closes the source, and runs the query with `query_only` on.

The snapshot has the tables `transactions`, `accounts`, `bills`,
`investments`, `loans`, `categories` and `sync_status`. It never contains raw
Pluggy payloads, identity records, connector identifiers or file paths, and
no column holds an account or tax number (free-text descriptions are copied as
they are unless redaction is on). With `--redact` the snapshot itself is built from
redacted text. Run `saldo --json query schema` first and use only the columns
it lists.

| Limit | Default | Maximum |
| --- | --- | --- |
| Rows (`--max-rows`) | 500 | 5,000 |
| Deadline (`--timeout-ms`) | 5,000 ms | 30,000 ms |
| SQL text | | 100 KiB |

The JSON receipt reports `truncated`, the elapsed time, a hash of the query,
snapshot freshness and table counts. It does not echo the SQL. Check
`truncated` before summing rows.

Rules for spending questions:

- Use `transactions.spending_amount` for confirmed spending and drop
  `is_forecast = 1` unless forecasts were asked for.
- Group every sum by `currency`.
- Filter and group by `posting_day`. Use `transaction_date` for the original
  timestamp and `purchase_date` only for when a card purchase happened.
- Snapshot categories have one row per name and currency. Match both
  columns when joining category totals to transactions.
- Report confirmed amounts and possible matches (Uncategorized descriptions,
  PIX counterparties, look-alike card descriptions) separately, and use
  `transaction show` on returned IDs when the evidence is ambiguous.

## Doctor

`saldo doctor` opens the database read-only, checks it and the configuration,
and never syncs or repairs anything.

| Command | Checks |
| --- | --- |
| `saldo doctor --local` | Database integrity, foreign keys, schema version, file modes, sync history, overrides, categories, enrichments, archived corrections, re-attachment candidates, Pluggy configuration. No network. |
| `saldo doctor` (same as `--online`) | The local checks, plus authentication and the current state of Items, consents and accounts at Pluggy |
| `saldo doctor --deep` | The online checks, plus every transaction Pluggy currently serves, compared by ID and imported fields |

Deep mode ignores your corrections and compares only imported fields. Local
history older than the oldest transaction Pluggy returns for an account is not
reported as stale. Warnings keep exit code `0`; a failed check exits `4` after
the full report. `doctor` works on a database whose schema is behind and
reports it as a failed `database.schema` check.

`files.private_modes` fails when the database's directory or the `finance.db`,
`-wal` and `-shm` files are readable by group or others, and prints the
`chmod` commands to run. It is skipped for in-memory databases and on Windows.

## Corrections and batches

Imported Pluggy records are never changed by a correction. A correction is an
override (category, classification, spending exclusion, note) stored apart from
the imported row, and every override change is recorded in a change batch.

A single correction is applied at once and recorded as a one-item batch:

```bash
saldo --json transaction edit <transaction-id> --category Groceries --classification expense --yes
saldo --json transaction edit <transaction-id> --exclude-from-spending true --note "Refunded" --yes
saldo --json transaction reset <transaction-id> --yes    # removes the whole override
```

Several corrections go through a draft:

```bash
saldo --json batch create --file changes.json   # or pipe the JSON on stdin; a draft only
saldo --json batch show <batch-id>              # each item's before and after
saldo --json batch apply <batch-id> --yes
saldo --json batch list --status applied        # statuses: draft, applied, undone, discarded
saldo --json batch undo <batch-id> --yes
saldo --json batch discard <batch-id> --yes
```

A manifest names transactions by exact ID. Omitted fields stay unchanged, and
`null` clears a field.

```json
{
  "title": "Classify August groceries",
  "summary": "Reviewed supermarket purchases",
  "createCategories": [],
  "changes": [
    { "transactionId": "<transaction-id>", "category": "Groceries", "classification": "expense" }
  ]
}
```

A batch holds 1 to 500 changes and may declare up to 50 new categories in
`createCategories`; a title has 1 to 120 characters. Apply and undo are
atomic. Each draft item records a fingerprint of the transaction, its override
and the category list. Apply returns `CONFLICT` if any of these changed after
the preview, and undo returns `CONFLICT` if the transaction changed after the
batch was applied, or if a batch applied later that changed it is still applied
(even one that set the same value; undo that one first); re-read, draft again
and ask again. Plan changes do not
make a preview stale. A draft made before fingerprints carried
`fingerprintVersion: 2` cannot be verified; apply refuses it and asks for a
fresh draft. Apply likewise refuses, with `CONFLICT`, a draft that would give
a transaction a category that no longer exists and that the draft does not
create (a re-attachment drafted by an older version, say). A batch applied by a classification review can be undone only
through that review.

A batch the desktop chat drafts may also carry rules to add
([below](#local-rules-and-owner-names)); `batch create` and MCP's
`batch_draft` do not take them. Such a batch may hold only rules, and
`batch list` reports `ruleCount` beside `changeCount`. `batch show` lists the
`rules`: for a draft, each with a `preview` of the transactions it matches now
and how many would change; once applied, with the `ruleId` it added; once
undone, with `undo` saying whether that rule was `removed`, or left because it
was `changed` or `deleted` meanwhile. A draft with rules also has a
`revision`, a fingerprint of every rule's preview, of the categories applying
would create (`pendingCategories`) and of each rule's category as Apply would
write it (a category's stored spelling), and is applied only with it:
`batch apply <batch-id> --revision <revision> --yes`. Without one Apply
refuses with `VALIDATION_ERROR`; if the preview changed since (a sync brought
more matching transactions, or a category it uses was created or deleted, say),
with `CONFLICT`, the new `revision` and the
`rules` as they are now in its details, and nothing is applied. Apply adds the
rules in the same transaction as the changes and refuses, with `CONFLICT`, a
rule that a stored rule already decides for the same transactions; undo
removes only the rules the batch added, and only while they are as it added
them: it tells each one by the random `uid` the rule got when added, which no
other rule is ever given (a batch applied before rules had one is matched by
the rule's ID, creation time and columns). Likewise undo deletes a category
the batch created only while nothing uses it and it still has the `uid` it got
when created, so never one deleted and created again under the same name. A
batch applied before categories had one keeps every category it created, since
nothing tells them from ones created again since. The undone batch lists the
categories undo left in `keptCategories`, and `batch undo` says so; each can
be deleted with `category delete` if not needed. For a batch applied before
categories had a `uid`, `keptByName` is true: those were found by name alone,
so `batch undo` only says it left the category of that name in place. When undo gives a transaction
back a category of its own that no longer exists (another batch's undo
deleted it since), it creates that category again, as sync would.

Categories: `category create <name>` adds one; `category delete <name> --yes`
refuses imported categories and categories still in use: by a transaction's
own category, the bank's, a rule, or, in the full `saldo` with the engine, a
plan line or recurring item naming it as its budget or in a match rule,
compared as the plan matches categories (so a budget for `água` keeps
`Água`). The core-only program cannot check the plan, so on a ledger the
engine has migrated it refuses to delete any category and points to the full
`saldo`. It checks and deletes in one write transaction, and `rule add` finds its category
in the write transaction that adds the rule, so neither can slip in between the
other's check and write. Undo keeps a category the plan names in the same way;
`saldo batch undo` from the core-only program, and MCP's `batch_undo`, cannot
check the plan, so on a ledger the engine has migrated they keep every
category the batch created. To rename a category,
move its transactions with a batch, then delete the old name.

## Local rules and owner names

An outgoing PIX from a bank account that the bank labels as a transfer
(`Same person transfer`, `Transfers` or `Transfer - PIX`) counts as an internal
transfer only when its recipient is the account owner; otherwise it counts as
an Uncategorized expense. The owner's names come from the synced identity (`full_name` and
`social_name`). Add other spellings with `saldo owner-alias add <name>`
(`list`, `delete <name> --yes`). When there is no structured recipient, the
description is used after removing the bank's phrase, such as `Pix enviado`.

A local rule matches one exact description (case-insensitive, trimmed) and
sets a classification, a category, or both. Rules live in the database, not in
the code.

```bash
saldo rule add --description "PIX ENVIADO <recipient>" \
  --account-type BANK --direction debit --rail PIX --category "Home renovation"
saldo rule list
saldo rule delete <rule-id> --yes
```

Conditions left out match anything. `--account-type` is `BANK`, `CREDIT`,
`INVESTMENT` or `LOAN`; `--direction` is `debit` or `credit`. A rule's
classification applies after the credit-card-payment rule and before the PIX
and category rules; its category applies before every other inferred category.
Your corrections still win over both. The category must already exist. A rule
takes effect on every matching transaction as soon as it is added; it is not a
batch, and `rule delete` reverts it. A rule an applied chat proposal added
shows in `rule list` like any other; undoing that proposal removes it, and
`rule delete` removes it too.

## Monthly plans

Plans need the engine (`saldo-engine` or the full `saldo`). Read the whole
month or one section:

```bash
saldo --json plan show --month 2026-08        # everything the Plan page shows
saldo --json plan summary --month 2026-08     # status and headline totals
saldo --json plan income --month 2026-08
saldo --json plan expenses --month 2026-08    # named items, flexibleGroups, categoryDetails
saldo --json plan unplanned --month 2026-08   # flexible groups with no budget
saldo --json plan conflicts --month 2026-08
saldo --json plan projects --month 2026-08
saldo --json plan reserves --month 2026-08
saldo --json plan ignored --month 2026-08
saldo --json plan chart --month 2026-08
saldo --json plan revisions --month 2026-08
saldo --json plan item list --month 2026-08
saldo --json plan item show <line-id>
```

The plan views are read-only for a month that already exists. Viewing a month
for the first time creates its plan lines from the recurring series, which is
a write. The default month follows the computer's local calendar.

A recurring item also appears in eligible months you already opened.
`--one-off` limits it to the selected month. `--apply-to future` takes
effect in the edited month. Later edits and monthly exceptions are kept
per field. For instance, changing the August rent amount leaves a September
name change intact. Engine migration 6 also recovers older future
edits when a field's saved revisions form a complete chronological history.
It preserves saved months and keeps the existing template for fields with
missing or conflicting history.

Change items and attribution:

```bash
saldo --json plan item add --month 2026-08 --name "Groceries" --direction expense --amount 900 --mode variable --budget-category Groceries
saldo --json plan item add --month 2026-08 --name "Water" --direction expense --amount 120 --match-category Water
saldo --json plan item add --month 2026-08 --name "Swimming lessons" --direction expense --amount 360 --match-description "SWIM CLUB"
saldo --json plan item edit <line-id> --amount 950 --apply-to future --yes
saldo --json plan item delete <line-id> --apply-to month --yes
saldo --json plan assign <transaction-id> --line <line-id> --yes
saldo --json plan unassign <transaction-id> --yes
saldo --json plan assign-project <transaction-id> --line <project-line-id> --yes
saldo --json plan unassign-project <transaction-id> --yes
saldo --json plan ignore <transaction-id> --yes
saldo --json plan restore <transaction-id> --yes
saldo --json plan set-month <transaction-id> --month 2026-09 --note "September paid in August" --yes
saldo --json plan set-month <transaction-id> --clear --yes
```

Item edits are kept as plan revisions with their earlier values. `plan
set-month` moves a payment made in advance into another planning month without
changing its bank posting date or cash-flow history; the plan counts it on the
first day of the chosen month, in charts, matching and forecast. The change is
recorded and survives ordinary syncs. Remove any manual plan assignment or
ignore flag before changing the month, then assign it again if needed.

How matching works:

- Every month uses the hybrid model (plan model v2). Named items such as
  salary, utilities, classes, mortgage and reserves stay as named rows. The
  rest of flexible spending falls into 11 fixed budget groups (for example
  Dining & delivery, Local transportation, Shopping & household); a category
  that no group lists falls into Other services & review, so every eligible
  amount is represented. Exact categories remain as drill-downs and editable
  items. Card, PIX, boleto and debit purchases share the same budget.
- Named items match before flexible buckets. A named item matches on
  `--match-category`, `--match-description`, or both, or on an array of rules
  from `--rules-file` (`--clear-rules` removes them). A transaction belongs to
  at most one named item; when two match equally it is listed under
  `plan conflicts`.
- A rule stored by an older plan may also require an account type (`BANK` or
  `CREDIT`) and a payment rail such as `PIX`; such conditions narrow the match
  and raise its score. New rules from the CLI and the dashboard accept only a
  category and a description, plan output lists only those two fields, and
  replacing an item's rules removes the older conditions. Flexible buckets and
  projects never match on account type or rail.
- Manual assignments require eligible BRL income or expenses in the same
  direction as the line. Projects accept expenses only. A flexible bucket
  must match the effective category. If a correction makes a saved link
  incompatible, the plan skips the link and flags it in `plan conflicts`.
  The transaction still follows the regular matching rules.
- Projects are a separate ledger, one project per transaction. Project
  transactions appear only under the project and are left out of monthly
  actuals, forecast, trajectory, reconciliation and final balance; report
  `summary.projectActual` separately.

Plan model v1 and the `plan migration` command were removed. Engine migration
5 refuses to run while a v1 month exists and changes no engine table.

## Magie enrichment

Magie `.xlsx` statement exports can add descriptions and counterparties to
matching transactions. Pluggy stays the source of record.

```bash
saldo --json enrichment magie preview /path/to/statement.xlsx     # read-only
saldo --json enrichment magie import /path/to/statement.xlsx --yes
saldo --json enrichment imports
saldo --json enrichment rows --status review                      # matched, review, unmatched, dismissed
saldo --json enrichment resolve <row-id> --transaction <transaction-id> --yes
saldo --json enrichment dismiss <row-id> --yes
saldo --json enrichment remove <import-id> --yes
```

A category suggested by an enrichment is only a suggestion; apply it through a
batch.

## Classifier export

`saldo classifier export-reviewed --out <new-directory>` writes reviewed
classification decisions from the database, opened read-only, for local model
training. The directory must be new and outside the repository. See
[the classification design](../packages/engine/docs/ai-classification.md#training-data).
