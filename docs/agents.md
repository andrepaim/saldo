# Agents: skill, MCP server and redaction

An agent can reach Saldo in two ways: by running the `saldo` CLI, guided by the
bundled skill, or through the MCP server. Both call the same services as the
dashboard, so a figure in JSON and a figure on a chart come from the same SQL.
The agent explains those results; it does not compute balances or totals
itself.

The [desktop app's chat](desktop.md#chat) is a third way in: it offers the
model the read tools of this MCP server, never redacted (the chat sends names
and descriptions as the ledger stores them, see
[privacy-and-security.md](privacy-and-security.md#what-the-chat-sends)), none
of its write tools, and one tool of its own, `propose_corrections`, that only
drafts a batch of category corrections, and of rules for transactions that
recur. The person applies or discards the
draft in the app; the model cannot
([desktop.md](desktop.md#what-the-assistant-can-do)). `saldo mcp` does not
serve that tool.

## What an agent works with

An agent sees only what a command or tool returns. No command returns raw
Pluggy payloads or credentials, and `query run` reads a sanitized in-memory
copy, never the database file ([cli.md](cli.md#safe-sql)). Without redaction,
descriptions and counterparty names are returned as stored; with it, they are
masked ([below](#redacted-output)).

An agent that runs the CLI can run any command, including writes. The skill
tells it to show a preview and wait for your explicit approval before passing
`--yes`, and every transaction correction lands as an audited, reversible
batch. Through MCP, the four write tools are annotated destructive, so the
client asks you before each call.

In read-only mode (`--read-only` or `SALDO_READ_ONLY=1`, see
[cli.md](cli.md#read-only-mode)) an agent can still read, analyse and run
safe SQL, but every command that would write to the ledger fails with
`READ_ONLY`: no sync, migration, correction, draft batch, category, rule,
owner alias, plan change, enrichment import or re-attachment draft. What that
guarantees depends on how the agent reaches Saldo:

- **An agent with a shell** runs `saldo` as your user. It can unset the
  variable, drop the flag, or open the SQLite file directly, so for it the
  mode is a guard against unintended writes, not a security boundary.
- **An MCP client without a shell**, talking to a server you started in
  read-only mode, has no write tool to call and no argument that turns the
  mode off. For it the mode is a real boundary.

## The skill

`packages/core/skills/saldo-cli/` is a skill for Claude Code and Codex. It
teaches an agent to read and analyse the ledger, prepare exact-ID batch
previews, ask for approval, apply and undo batches, re-attach corrections,
work with monthly plans and Magie enrichment, and use redacted output and the
MCP server. Among its rules:

- put `--json` (and `--redact`) right after `saldo`, and parse only JSON;
- reuse exact IDs that Saldo returned, never invented or shortened ones;
- never pass `--yes` before the user approved that exact change;
- never run `sync`, `sync --full` or `doctor` without `--local` unless the
  owner asked in that conversation;
- never start `saldo mcp --unredacted`, read the credential file, or change
  file modes.

Install or remove it as symlinks in `~/.claude/skills` and
`${CODEX_HOME:-~/.codex}/skills`:

```bash
npm run skill:install
npm run skill:uninstall
```

The installer replaces or removes only a live symlink to the skill directory
of this checkout or of another checkout of Saldo. Anything else at the
destination (a directory, another link, a broken link) is left alone with a
warning; for a broken link the warning prints the `rm` command to run. The
skill's `scripts/sync.sh` runs the built core `saldo sync` with the arguments
it receives; it exits with an error if the core package has not been built.
`agents/openai.yaml` holds Codex display metadata.

## MCP server

`saldo mcp` serves the ledger to an MCP client over stdio. Register it in the
client's configuration:

```json
{ "mcpServers": { "saldo": { "command": "saldo", "args": ["mcp"] } } }
```

or, in Claude Code, `claude mcp add saldo -- saldo mcp`. Put
`--database <path>` before `mcp` to serve another ledger.

The core `saldo mcp` serves 22 tools. `saldo-engine mcp` and the full
`saldo mcp` add two plan tools, for 24: 20 read-only and 4 that write.

| Tool | Access | CLI equivalent |
| --- | --- | --- |
| `status` | read | `status` |
| `overview` | read | `overview` |
| `transaction_search` | read | `transaction list` |
| `transaction_show` | read | `transaction show` |
| `category_list` | read | `category list` |
| `category_summary` | read | `category summary` |
| `merchant_list` | read | `merchant list` |
| `card_list` | read | `card list` |
| `card_spending` | read | `card spending` |
| `card_show` | read | `card show` |
| `pix_summary` | read | `pix summary` |
| `spending_audit` | read | `spending audit` |
| `portfolio` | read | `portfolio` |
| `query_schema` | read | `query schema` |
| `query_run` | read | `query run` |
| `rule_list` | read | `rule list` |
| `batch_list` | read | `batch list` |
| `batch_show` | read | `batch show` |
| `plan_summary` (engine) | read | `plan summary` |
| `plan_show` (engine) | read | `plan show` |
| `batch_draft` | write, draft only | `batch create` |
| `batch_apply` | write | `batch apply` |
| `batch_undo` | write | `batch undo` |
| `batch_discard` | write | `batch discard` |

Read tools are annotated `readOnlyHint: true`; write tools
`destructiveHint: true`, so the client asks before running them. No tool
reaches the network.

What the MCP server does not expose: sync, doctor, transaction edit and reset,
categories, adding or deleting rules (`rule_list` only reads them, with how
many transactions each matches now), owner aliases, enrichment, plan editing
and the classification review queue. Corrections go through `batch_draft`, a preview,
and `batch_apply`. A draft that adds rules (only the desktop chat drafts one)
is applied only with the `revision` that `batch_show` gave with its rules'
preview, and only while that preview is unchanged. The plan tools read only a month that already exists; for a
month never opened, they return `NOT_FOUND` and ask you to run
`saldo plan show --month <month>` once.

Read tools open the ledger read-only and, like the CLI's read commands, ask for
`saldo migrate` when the schema is behind. Write tools open it for writing,
which applies pending migrations first.

Every result has raw provider payload fields removed and file-system paths
replaced by `[PATH]`. Errors carry the CLI's error codes and messages, never a
stack trace.

Output is redacted by default. Only the owner can turn that off, by starting
the server as `saldo mcp --unredacted` in the client configuration; no tool
argument can. `--unredacted` together with `--redact` or `SALDO_REDACT` is
rejected.

### Read-only server

Start the server in read-only mode to give a client read access only:

```json
{ "mcpServers": { "saldo": { "command": "saldo", "args": ["--read-only", "mcp"] } } }
```

or set `"env": { "SALDO_READ_ONLY": "1" }` in the same entry, or, in Claude
Code, `claude mcp add saldo -- saldo --read-only mcp`. The server then does
not register `batch_draft`, `batch_apply`, `batch_undo` or `batch_discard`,
so `tools/list` shows only the read tools (18 from the core `saldo mcp`, 20
from `saldo-engine mcp` and the full `saldo mcp`), and a call to a write tool
fails as an unknown tool. The server's instructions tell the client it is
read-only, and the `status` tool reports
`"readOnly": { "turnedOnBy": "--read-only" }` (or `"SALDO_READ_ONLY"`). Like
redaction, the mode is fixed by the server's start-up configuration; no tool
argument can turn it off. It is a boundary only while the client has no other
way to run commands as your user (see
[privacy-and-security.md](privacy-and-security.md#read-only-mode)).

## Redacted output

`saldo --redact <command>` (or `SALDO_REDACT=1`) masks personal data in every
command's output, in its error messages, and in the snapshot `query run` reads.
It is off by default in the CLI and on by default in the MCP server.

| Masked | Placeholder |
| --- | --- |
| The owner's names (synced identity plus `owner-alias` entries) | `[ACCOUNT_OWNER]` |
| Every other party's name the ledger knows (PIX and TED payers and receivers, enrichment counterparties), wherever it appears; counterparty fields are masked whole | `[COUNTERPARTY]` |
| Name-like runs in free text | `[PERSON]` |
| CPF and CNPJ | `[TAX_ID]` |
| Phone numbers | `[PHONE]` |
| E-mail addresses | `[EMAIL]` |
| Links | `[LINK]` |
| UUIDs, long hex strings (every PIX key form) and digit runs of five or more | `[IDENTIFIER]` |
| Card numbers, account numbers, card endings | `[CARD_NUMBER]`, `[ACCOUNT_NUMBER]`, `[CARD_ENDING]` |
| Credential-like strings | `[CREDENTIAL]` |

Amounts, dates, categories, account names, statuses and opaque IDs stay, so an
agent can still analyse the data and follow up on a row. Card-merchant
descriptions stay unless they contain a known name or match a pattern.

Limits:

- The name heuristic and the patterns reduce exposure; they cannot guarantee
  it.
- `transaction list --search` matches the stored text, not the masked text.
- Every other party becomes the same `[COUNTERPARTY]`, so an agent cannot tell
  two payees apart. Totals and counts survive, but rankings by payee and counts
  of distinct recipients are not meaningful in redacted output.

Use redaction whenever the output goes to a hosted model.

## What needs the CLI or the dashboard

| Task | CLI | MCP | Dashboard |
| --- | :-: | :-: | :-: |
| Reading transactions, categories and cards | yes | yes | yes |
| Overview, PIX, portfolio, spending audit, safe SQL | yes | yes | no |
| Single-transaction corrections | yes | through a batch | yes |
| Multi-transaction correction batches | yes | yes | API only, no page |
| Plan views | yes | summary and detail | yes |
| Plan editing | yes | no | yes |
| Rules, owner aliases, categories, enrichment | yes | no | categories only |
| Classification review queue | no | no | yes |
| Sync and doctor | yes | no | no |
| Anything in read-only mode | reads only | read tools only | refuses to start |
