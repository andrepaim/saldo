---
name: saldo-cli
description: Inspect, analyze and safely correct a user's local Saldo personal-finance data through the `saldo` CLI or its MCP server. Use for transaction searches, spending or income analysis, monthly plan-versus-actual questions, category and merchant summaries, cards, PIX and portfolio questions, optional Magie workbook enrichment, transaction corrections, previewed batch categorization with audited apply or undo, and re-attachment of corrections after a bank re-issues a transaction. Syncing with Pluggy is the owner's action.
---

# Saldo CLI

`saldo` is the only data interface. Never open or edit `finance.db`, and never
print its path.

## Rules

1. Run `saldo --version` first. If it is missing, stop and report that the CLI must be built and linked.
2. Put `--json` (and `--redact`) right after `saldo`, before the subcommand: `saldo --json --redact status`. Parse only JSON.
3. Scope reads with dates and filters. Dates are `YYYY-MM-DD`, months `YYYY-MM`; anything else is rejected, so an empty result really is empty.
4. Reuse exact IDs that Saldo returned. Never infer, shorten or invent one.
5. Prefer canonical categories from `category list`. Create one only when the user asks.
6. Every write other than a draft needs the user's explicit approval of that exact change, then `--yes`. Show the preview first.
7. Exit codes: `0` ok, `1` unexpected, `2` validation, confirmation required or read-only mode (`READ_ONLY`), `3` not found, `4` conflict or stale state, `130` interrupted (code `INTERRUPTED`: a sync stopped by Ctrl-C or SIGTERM before writing anything; nothing changed). JSON errors go to stderr as `{ "error": { "code", "message", "details"? } }`.

## Never

- Run `sync` (any form), `sync --full` or `doctor` without `--local` unless the owner asked you to in this conversation. Syncs reach the network and write; the owner runs them.
- Start `saldo mcp --unredacted` or turn redaction off. That choice belongs to the owner.
- Read or print `~/.saldo/pluggy_config`, API keys, raw Pluggy payloads, identity documents, account or tax numbers.
- Pass `--yes` before approval, force a stale preview, or work around a `CONFLICT`.
- Change file modes or delete anything under `~/.saldo`.
- Put names, tax IDs, account numbers or credentials into a category, note, title or summary.

## Read-only mode

When the owner turned read-only mode on (`--read-only` or `SALDO_READ_ONLY`; `status` then shows `readOnly`), reads work as usual, every command that would write (drafts included) fails with `READ_ONLY`, and the MCP server lists no write tools. Tell the user and stop there: never unset the variable, drop the flag, use another binary or open the database to get around it.

## Redaction

`--redact` (or `SALDO_REDACT=1`) masks the owner's names, other parties' names and identifiers (CPF/CNPJ, phones, e-mails, links, long numbers) in all output and in the `query run` snapshot. Amounts, dates, categories and opaque IDs stay, so you can still follow up. Use it whenever the output goes to a hosted model. `transaction list --search` still matches the real text. It reduces exposure; it does not guarantee it.

## MCP server

`saldo mcp` serves the same ledger to an MCP client over stdio. Redaction is on by default; only the owner's start-up choice `saldo mcp --unredacted` turns it off. Client configuration:

```json
{ "mcpServers": { "saldo": { "command": "saldo", "args": ["mcp"] } } }
```

(or `claude mcp add saldo -- saldo mcp`; put `--database <path>` before `mcp` for another ledger). Read tools: `status`, `overview`, `transaction_search`, `transaction_show`, `category_list`, `category_summary`, `merchant_list`, `card_list`, `card_spending`, `card_show`, `pix_summary`, `spending_audit`, `portfolio`, `query_schema`, `query_run`, `batch_list`, `batch_show`, plus `plan_summary` and `plan_show` from `saldo-engine mcp` and the full `saldo mcp`. Write tools: `batch_draft`, `batch_apply`, `batch_undo`, `batch_discard`. There is no sync, enrichment, plan-edit or `transaction edit` tool; correct through a draft batch, show its preview and apply only after approval.

## Old database

Read commands never migrate. If one fails with exit `4` and "schema is behind", tell the user, then run `saldo migrate` (schema only, no network; it prints what it applied) and retry. `saldo --json doctor --local` reports the same.

## Read

```bash
saldo --json status
saldo --json doctor --local                  # offline; also checks file modes and open re-attachment candidates
saldo --json overview --from 2026-01-01 --to 2026-08-15
saldo --json transaction list --from 2026-08-01 --to 2026-08-31 --category Uncategorized --limit 100
saldo --json transaction show <transaction-id>
saldo --json category list
saldo --json category summary --from 2026-01-01 --to 2026-08-15
saldo --json merchant list --from 2026-01-01 --to 2026-08-15 --min-count 3
saldo --json portfolio
saldo --json card list
saldo --json card spending --from 2026-01-01 --to 2026-08-31
saldo --json card show <card-id> --from 2026-08-01 --to 2026-08-31
saldo --json pix summary --from 2026-08-01 --to 2026-08-31
saldo --json spending audit --from 2026-08-01 --to 2026-08-31
saldo --json rule list
saldo --json owner-alias list
```

`transaction list` filters: repeatable `--account`, `--category`, `--classification`, `--rail`; `--search`, `--include-forecast`, `--limit` (default 100), `--offset`, `--sort`, `--dir`. Page when you need more than 500 rows.

Plain `doctor` and `doctor --deep` also call Pluggy (read-only); run them only when the owner asked. A failed check exits `4`. A doctor report never authorizes a sync or repair.

### Free-form analysis

Run `query schema` first and use only what it returns. Send exactly one `SELECT` or `WITH` through stdin or `--file`, never as an argument: `saldo --json query run --file /tmp/q.sql` (`--max-rows` up to 5000, `--timeout-ms` up to 30000). It runs on a fresh sanitized in-memory snapshot, never on the ledger file. Check `truncated` in the receipt and aggregate instead of summing a truncated set.

For spending totals use `transactions.spending_amount`, drop `is_forecast=1` unless forecasts were asked for, and group every sum by `currency`. Use `posting_day` to group or filter postings, `transaction_date` for their original timestamp and `purchase_date` only for when a card purchase happened. Report confirmed and possible matches separately, and keep zero-`spending_amount` candidates out of the confirmed total.

Before calling an answer precise, run `spending audit` over the same period and inspect the non-zero findings (Uncategorized expenses, external PIX outside spending, self-PIX counted as spending, card payments counted as purchases). `uniqueTransactionsToReview` deduplicates; use the sample IDs with `transaction show`.

## Monthly plans

Use the plan service, not plan tables (full and engine CLIs only).

```bash
saldo --json plan show --month 2026-08      # also: summary income expenses unplanned conflicts projects reserves ignored chart revisions
saldo --json plan item list --month 2026-08
saldo --json plan item show <line-id>
```

Named items (salary, utilities, rent, reserves) match by `--match-category` and/or `--match-description` and take precedence; flexible buckets (`--budget-category`) get only the residual. A transaction belongs to at most one named item and one project; project transactions are excluded from monthly actuals, so report `summary.projectActual` separately. Plan edits are real writes; read the month and the affected row first, then, with approval:

```bash
saldo --json plan item add --month 2026-08 --name "Water" --direction expense --amount 400 --match-category Water
saldo --json plan item edit <line-id> --amount 950 --apply-to future --yes
saldo --json plan item delete <line-id> --apply-to month --yes
saldo --json plan assign <transaction-id> --line <line-id> --yes     # unassign, assign-project, unassign-project
saldo --json plan ignore <transaction-id> --yes                      # restore
saldo --json plan set-month <transaction-id> --month 2026-09 --yes   # or --clear; the bank posting date is unchanged
```

Every month uses the hybrid model; the v1 model and `plan migration` no longer exist, and the engine migration refuses to run on a ledger that still has a v1 month. Report that rather than working around it.

## Correct transactions

Inspect the transaction and `category list` first.

One transaction, immediate and undoable, only when the user's request names that exact change:

```bash
saldo --json transaction edit <id> --category Groceries --classification expense --exclude-from-spending false --note "Weekly shop" --yes
saldo --json transaction reset <id> --yes        # removes the whole override
```

Several transactions: draft, preview, apply, undo.

```bash
saldo --json batch create --file manifest.json   # or pipe the JSON on stdin; creates a DRAFT only
saldo --json batch show <batch-id>               # the resolved before/after preview
saldo --json batch apply <batch-id> --yes        # only after the user approves that preview
saldo --json batch undo <batch-id> --yes         # after showing the applied batch
saldo --json batch discard <draft-id> --yes
saldo --json batch list --status applied
```

```json
{ "title": "Classify August groceries", "summary": "Reviewed supermarket purchases",
  "createCategories": [],
  "changes": [{ "transactionId": "<exact-id>", "category": "Groceries", "classification": "expense", "excludeFromSpending": false, "note": "Weekly shop" }] }
```

Omitted fields stay unchanged; declare every new category in `createCategories`. Report the batch ID, affected count, new categories and each meaningful before/after difference. On `CONFLICT` (a stale preview, or a later edit that blocks undo) re-read, draft again and ask again. To rename a category, move every transaction in a batch, then `category delete "Old" --yes` (refused while in use or imported).

When the user explains a payee, search that counterparty over a bounded range, check direction, amount, cadence and account before calling transactions the same pattern (a person's name alone is not enough), add a short factual note, and list the historical matches in the preview. Treat `Pix enviado <owner name>` style descriptions as internal transfers unless a same-value counterpart, a recurring amount or the user says otherwise.

## Re-attach corrections after a bank re-issue

When a bank re-issues a transaction under a new ID (typically pending to posted), sync records a candidate for the corrections archived from the old one. Nothing moves automatically.

```bash
saldo --json reattach list              # open candidates; --all adds dismissed and applied
saldo --json reattach draft <id>...     # or --ready for every unambiguous one; makes a draft batch
saldo --json batch show <batch-id>      # then batch apply after approval
saldo --json reattach dismiss <id> --yes
```

Never draft an ambiguous candidate (several compete for one transaction) without asking which is right.

## Magie enrichment (optional)

Magie `.xlsx` exports only add descriptions; Pluggy stays authoritative. A bank row that funds a Magie payment (`Pix enviado <owner name>`) is a funding leg, not an own-account transfer, but only when the Magie record matches on exact amount and compatible time and shows the deposit then the outgoing Pix or boleto. Otherwise keep it an internal transfer.

```bash
saldo --json enrichment magie preview /path/to/extrato.xlsx    # read-only; report matched, review, unmatched counts
saldo --json enrichment magie import /path/to/extrato.xlsx --yes   # after approval
saldo --json enrichment rows --status review
saldo --json enrichment resolve <row-id> --transaction <transaction-id> --yes
saldo --json enrichment dismiss <row-id> --yes
saldo --json enrichment remove <import-id> --yes
```

Never resolve a row from the amount alone. Magie-derived categories are suggestions: apply them only through a normal batch preview.

## Sync (owner only)

Incremental sync fetches first, then writes in one short transaction; the dashboard can stay open. Credentials come from `PLUGGY_API_KEY`, `PLUGGY_CLIENT_ID`/`PLUGGY_CLIENT_SECRET`, then the credential file (`--config` or `PLUGGY_CONFIG_FILE`), then a private prompt; never ask for them in chat. Run only when the owner asks:

```bash
saldo --json status
saldo sync --yes                      # reconciles from 7 days before the last successful sync
saldo sync --since 2026-07-01         # or --lookback-days 14 (minimum 4)
saldo sync --check-config             # validates the credential file offline
```

`saldo sync --full` backs up the database, refetches everything Pluggy serves and reconciles by ID. An incremental sync reconciles only about the last seven days, so the ledger drifts over months; the owner runs a full sync now and then as upkeep, and when `doctor --deep` reports missing, stale or changed transactions. Run it only when the owner asks. A stored transaction is removed only if Pluggy did not return it and it is not older than the earliest one Pluggy returned for that account. Afterwards report completion time and counts from `status`, and any re-attachment candidates. Another running sync of the same database makes it exit `4`. `scripts/sync.sh` in this skill just runs the built core `saldo sync` with the same arguments.
