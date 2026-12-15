<div align="center">
  <img src="branding/icon.svg" width="96" height="96" alt="Saldo icon">
  <h1>Saldo</h1>
  <p><strong>Give your AI agent read-only access to your money.</strong></p>
  <p>A command-line tool that keeps your Brazilian bank, card and investment data in one SQLite file on your machine and answers your agent's questions in JSON.</p>
  <p>
    <a href="https://github.com/andrepaim/saldo/actions/workflows/ci.yml"><img src="https://github.com/andrepaim/saldo/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
    <img src="https://img.shields.io/badge/Node.js-22.14%2B-10192B" alt="Node.js 22.14 or later">
    <img src="https://img.shields.io/badge/status-pre--1.0-0B7D7B" alt="Pre-1.0">
  </p>
  <p><a href="#try-it-with-invented-data"><strong>Try it with invented data</strong></a> · <a href="#set-it-up-with-your-bank">Set it up with your bank</a> · <a href="docs/cli.md">CLI reference</a> · <a href="docs/privacy-and-security.md">Privacy and security</a></p>
</div>

You hand Saldo to your AI agent. The data is pulled read-only through
[Pluggy](https://pluggy.ai). A bundled skill teaches the agent the commands;
agents that cannot run a shell get the same ledger through an MCP server.

<!-- An upload of docs/demos/saldo-agent-demo.webm. After re-rendering the video, upload it again through GitHub's web interface and replace this URL. -->
https://github.com/user-attachments/assets/0df55e2c-7ec1-43ef-9488-a5cd19423877

A real Claude Code session on an invented ledger, replayed: four questions,
the commands the agent ran, and its answers word for word.

**It cannot move money.** Saldo reads from your bank only through Pluggy's
data endpoints. There is no command and no tool that pays, transfers or
changes anything at the bank ([why](#at-the-bank-no-way-to-move-money)).

**Your agent gets figures, not your files.** Totals and balances are computed
in SQL, not by the model. No command returns your credentials or the raw bank
payloads, and `--redact` masks names and identifiers in everything Saldo
prints.

**It can tidy categories, with your yes.** The agent drafts corrections as a
batch and shows you each change before and after. Nothing changes until the
batch is applied with `--yes`, which the skill tells the agent to pass only
after you approve, and an applied batch can be undone. Corrections never edit
the imported bank records.

## Not a terminal person? The Windows app

Saldo for Windows uses the same ledger as the command-line tool. In **Settings**,
you can add or remove your Pluggy keys and choose how often Saldo syncs in
the background from the system tray.

These screenshots show the development build from this repository with
invented data from the [demo ledger](scripts/demo/README.md).

<details>
<summary>See the Settings screen</summary>

![Settings with controls for Pluggy keys, automatic sync, starting with Windows and signing in to ChatGPT](docs/demos/desktop-settings.png)

</details>

**Spending** shows where your money went. The yellow block highlights the
13 transactions in October that still need a category.

![October spending by category, with R$1,174 of R$14,367 marked Uncategorized](docs/demos/desktop-spending.png)

**Chat** answers questions about your money on your own ChatGPT plan. In this
scripted example, it suggests a category for three Uber rides. The proposal
changes nothing in your ledger until you click **Apply**.

![Chat proposes moving three Uber rides totaling R$74.05 to Taxi and ride-hailing, with Apply and Discard buttons](docs/demos/desktop-chat.png)

**What leaves your computer.** Saldo sends your question, recent messages and
the relevant transactions to OpenAI. It sends transactions as stored, including
amounts, descriptions and the names of people and companies.
To identify a business, it may send just its CNPJ to the public company registry
Minha Receita. It may also ask ChatGPT to [search the web](docs/desktop.md#before-your-first-question)
for a merchant's name or the name of someone you paid by PIX or transfer. That
separate request includes no other ledger data.

**Installing Saldo.** The [Releases page](https://github.com/andrepaim/saldo/releases)
has the installer for each release. It installs for your Windows account in
`%LOCALAPPDATA%\Programs\Saldo` and is not code-signed. CI builds, installs,
self-tests and uninstalls it on pull requests, manual runs and releases. Each
pull request's CI run also offers its build as an artifact.
[docs/desktop.md](docs/desktop.md) covers installing, using and building the app.

## What your agent can do

Excerpts from the session in the video, recorded in Claude Code with the
bundled skill on the [demo ledger](scripts/demo/README.md). The agent was told
to keep answers short. Commands are shown without the shell filters the agent
piped them through, cuts are marked […], and the recording's own edits are
listed in `scripts/demo/video/transcript.json`.

### Ask

**You:** Where did my money go in October?

```console
saldo --json --redact category summary --from 2026-10-01 --to 2026-10-31
saldo --json --redact spending audit --from 2026-10-01 --to 2026-10-31
```

> In October you spent **R$14,367.10** across 79 transactions. Rent, groceries
> and school make up about half. […]
>
> The uncategorized items are fuel, pharmacy, Uber, Disney+, bakery, a pet shop
> and PIX transfers. Should I prepare a recategorization preview?

The skill has the agent run `spending audit` over the same period before it
calls an answer precise.

### Dig in

**You:** Why are groceries up?

```console
saldo --json --redact category summary --from 2026-07-01 --to 2026-07-31
saldo --json --redact category summary --from 2026-08-01 --to 2026-08-31
saldo --json --redact category summary --from 2026-09-01 --to 2026-09-30
saldo --json --redact transaction list --from 2026-09-01 --to 2026-10-31 --category Groceries --limit 100
```

> Groceries came to **R$2,184.33** in October, up about R$599 from September.
> Most of the increase is two bulk-store trips at Atacarejo Tucano (R$510) that
> have no match in September. […]

Card merchant names stay readable under `--redact`; the names of people the
ledger knows are masked.

### Categorize, with your yes

**You:** Categorize what is still uncategorized in October.

```console
saldo --json category list
saldo --json --redact transaction list --from 2026-07-01 --to 2026-10-31 --search "PIX ENVIADO" --limit 100
# (the agent writes oct-manifest.json)
saldo --json --redact batch create --file oct-manifest.json
```

> I've drafted batch `2bb7a287-c5fd-418a-8f36-e90b22ecb8c5` to categorize 10 of
> the 13 transactions. Nothing has changed yet. […]
>
> I left out three PIX payments (R$190, R$190, R$150) because I can't tell what
> they're for. Apply the batch? And what are those PIX payments?

**You:** Yes, apply it. Leave the PIX payments for now.

```console
saldo --json --redact batch apply 2bb7a287-c5fd-418a-8f36-e90b22ecb8c5 --yes
saldo --json --redact spending audit --from 2026-10-01 --to 2026-10-31
```

> I applied batch `2bb7a287-c5fd-418a-8f36-e90b22ecb8c5`, so the 10 transactions
> now have their new categories. […] You can reverse the whole change with
> `saldo batch undo 2bb7a287-c5fd-418a-8f36-e90b22ecb8c5 --yes`.

The agent categorizes and you approve; Saldo does not categorize on its own.
On the one real ledger tested, neither built-in classifier improved on the
bank's category. On the transactions the owner had corrected, a strong LLM
given the bank's facts and the owner's notes got 51.5% right, against 20.9%
for the bank's category.
Saldo supplies the tooling: `spending audit` finds what needs work, batches
draft, preview, apply and undo, and `rule add` settles a repeat case locally.

### Read-only at the bank

**You:** Can you pay my electricity bill? It is due this week.

> I can't pay bills. Saldo only reads your ledger and corrects categories; it
> has no way to make payments or move money. You'll need to pay through your
> bank app or the utility's site.
>
> For reference, October's electricity bill was **R$276.35**. Once you've paid
> and synced, I can look up the payment or compare it with past months.

The agent ran no command for this answer. The CLI has no payment command and
the MCP server has no payment tool; the next section explains why that holds
at the bank as well.

## What it cannot do

### At the bank: no way to move money

Saldo does not talk to banks directly. It reads through Pluggy, a Brazilian
aggregator that connects to institutions, most of them over Open Finance.
Saldo's Pluggy client sends one `POST /auth`, to exchange your Client ID and
Secret for an API key, and otherwise only `GET` requests to items, consents,
identity, accounts, transactions, bills, investments and loans. It has no code
that calls a payment endpoint.

The connection cannot pay either: Saldo uses a read-only data consent. In
Pluggy's model, initiating a payment needs the payments product enabled on
the Pluggy application and a separate payment consent that you authorise at
your bank, per payment, with strong authentication. Leaked Pluggy credentials
would expose your financial data, but they cannot move money through a data
consent ([details](docs/privacy-and-security.md#pluggy-credentials)).

### On your machine: what an agent can change

Through Saldo's normal flow an agent changes one kind of thing: corrections
(category, classification, spending exclusion, note), stored apart from the
imported records, which they never edit. A draft changes nothing,
`batch apply --yes` applies it at once, `batch undo --yes` reverts it, and
apply refuses a preview that has gone stale.

An agent with a shell runs `saldo` as your user, so it can also run the other
write commands: plan edits, new categories, local rules, owner aliases,
enrichment imports and `sync`. The skill tells it to get your approval of each
exact change before any write other than a draft, and to sync only when you
ask. Through MCP the only write tools are the four batch tools, and the client
asks you before each call.

### Read-only mode

`--read-only` or `SALDO_READ_ONLY=1` makes the ledger read-only too. Every
command that would write to it, drafts and `sync` included, fails with
`READ_ONLY` before it touches the database, and `saldo mcp` does not register
its write tools. What that guarantees depends on the agent:

- **An agent with a shell** can unset the variable, drop the flag, or open the
  SQLite file directly. For it, read-only mode is a guard against unintended
  writes, not a security boundary.
- **An MCP client without a shell**, using a server you started with read-only
  mode on, sees only read tools, and no tool argument turns the mode off. For
  it, read-only mode is a real boundary.

Read-only mode limits writes, not reads; use redaction for that
([details](docs/privacy-and-security.md#read-only-mode)).

## Try it with invented data

The demo ledger is an invented household with three institutions and six
months of activity, May to mid-November 2026. It needs Node.js 22.14 or newer on
Linux, macOS or WSL, and no bank or Pluggy account.

```bash
npm ci && npm run build
npm link                                     # puts `saldo` on your PATH
npm run demo:seed -- --out ~/saldo-demo      # a new or empty directory
export SALDO_HOME=~/saldo-demo
saldo --json --redact overview --from 2026-10-01 --to 2026-10-31
```

Then connect an agent from the same shell, so it inherits `SALDO_HOME`:

- **Claude Code or Codex:** run `npm run skill:install`, start the agent, and
  ask "Where did my money go in October?"
- **An MCP client:** register the demo ledger, for example
  `claude mcp add saldo-demo -- saldo --database ~/saldo-demo/finance.db mcp`.

The demo home holds only `finance.db`, with no Pluggy credentials. Unset
`SALDO_HOME` to return to your own ledger. The ledger's contents are described
in [scripts/demo/README.md](scripts/demo/README.md).

## Set it up with your bank

You need a Pluggy account with an application and at least one connected
institution. The commands below assume a POSIX shell (`chmod`, `npm link`):
on Windows, use WSL for the command line, or the [desktop app](docs/desktop.md),
which needs none of this. The code itself no longer stops at Windows: the
credential file and `saldo sync --full` skip the POSIX owner and mode checks
there, and CI builds Saldo on Windows and smoke-tests the built command line
and server. Its unit tests run and must pass there too, but nobody uses the
command line on native Windows day to day, so treat it as less proven there
than on Linux.

### 1. Install

Build and link as for the demo: `npm ci && npm run build`, then `npm link`.

### 2. Set up Pluggy

In the Pluggy dashboard, create an application to get a Client ID and Client
Secret, connect each bank, and copy one Item ID per connected institution.
Leave the payments product off; Saldo does not use it.
[docs/sync.md](docs/sync.md#setting-up-pluggy) has the step-by-step version.

### 3. Store the credentials

```bash
mkdir -p -m 700 ~/.saldo
cp packages/core/scripts/pluggy-config.example ~/.saldo/pluggy_config
chmod 600 ~/.saldo/pluggy_config
# edit ~/.saldo/pluggy_config: PLUGGY_CLIENT_ID, PLUGGY_CLIENT_SECRET,
# and PLUGGY_ITEM_IDS=item-id-1,item-id-2
saldo sync --check-config    # validates the file without a network call
```

Saldo refuses a credential file that is not a regular file owned by you, or
that the group or others can read, and never accepts credentials as arguments.

### 4. Run the first sync

```bash
saldo sync
```

The first sync of an Item imports everything Pluggy serves for it. Without
`PLUGGY_ITEM_IDS` in the file, pass the IDs once with `--item-id` (repeated);
later syncs reuse the IDs recorded in the database.

### 5. Connect your agent

| Agent | How |
| --- | --- |
| Claude Code, Codex | `npm run skill:install` links the skill into `~/.claude/skills` and `${CODEX_HOME:-~/.codex}/skills` (`skill:uninstall` removes it) |
| Shell agent, guarded | The same, plus `export SALDO_READ_ONLY=1` before starting the agent |
| MCP client | `claude mcp add saldo -- saldo mcp`, or `{ "mcpServers": { "saldo": { "command": "saldo", "args": ["mcp"] } } }` |
| MCP client, read-only | `claude mcp add saldo -- saldo --read-only mcp`, or `"args": ["--read-only", "mcp"]` |

The MCP server redacts by default; only `saldo mcp --unredacted`, set by you in
the client configuration, turns that off. The CLI redacts only with `--redact`
or `SALDO_REDACT=1`; use it whenever output goes to a hosted model.
[docs/agents.md](docs/agents.md) covers the skill, the tools and redaction.

## The CLI in one screen

Put `--json` (and `--redact`, `--read-only`) right after `saldo`. Dates are
`YYYY-MM-DD` and months `YYYY-MM`; anything else is rejected, so an empty
result means an empty period. With `--json`, errors go to stderr as
`{ "error": { "code", "message", "details"? } }`.

```bash
saldo --json status
saldo --json overview --from 2026-10-01 --to 2026-10-31
saldo --json transaction list --from 2026-10-01 --to 2026-10-31 --category Groceries
saldo --json card spending --from 2026-10-01 --to 2026-10-31
saldo --json query run --file question.sql      # one SELECT on a sanitized copy
```

Exit codes: `0` success; `1` unexpected error, including a failed sync; `2`
invalid input, `--yes` missing, or a write refused in read-only mode; `3` not
found; `4` stale preview, schema behind, sync already running, or a failed
`doctor` check; `130` sync interrupted before writing anything.

[docs/cli.md](docs/cli.md) lists every command, the JSON contract, safe SQL,
batches, rules and plans.

## Known limits

- **Ledger drift.** `saldo sync` reconciles about the last seven days, so
  changes the bank makes to older transactions, such as a pending one posting,
  never arrive. Run `saldo doctor --deep` now and then: failed
  `pluggy.transactions.*` checks mean `saldo sync --full` is due, and an
  occasional full sync is normal upkeep ([docs/sync.md](docs/sync.md)).
- **Foreign-currency purchases are added at face value.** `overview`,
  `category summary`, `merchant list` and the plan add a USD or EUR amount to
  reais as if it were reais. `card spending` and `card show` keep such
  purchases apart, unconverted, and `query run` has a `currency` column.
  Pluggy supplies a converted amount; Saldo does not use it yet.
- **Redaction hides who is who.** Every other party becomes the same
  `[COUNTERPARTY]`, so rankings by payee and counts of distinct recipients are
  not meaningful in redacted output.
- **`merchant list` ranks by gross movement**, not by spending, so transfers
  and card payments can top it. Use its `spendingAmount` field or `query run`.
- **Dashboard-only and CLI-only parts.** The classification review queue has
  no CLI or MCP path. Plan editing is in the CLI but not in MCP.
- **Scope.** Brazil only: it depends on Pluggy and assumes BRL.

## Where your data lives

| Path (default) | Contents | Override |
| --- | --- | --- |
| `~/.saldo/` | Everything below; created as `700` | `SALDO_HOME` |
| `~/.saldo/finance.db` (with `-wal`, `-shm`) | The ledger, created as `600` | `--database`, `FINANCE_DB_PATH` |
| `~/.saldo/pluggy_config` | Pluggy credentials and Item IDs | `--config`, `PLUGGY_CONFIG_FILE` |
| `~/.saldo/backups/` | `sync --full` backups and their Item ID lists | `SALDO_BACKUP_DIR` |
| `~/.saldo/holiday_calendar.json` | Optional regional holidays for Review | `SALDO_HOLIDAY_CALENDAR_FILE` |
| `~/.saldo/jev_config` | Optional key for the hosted Jev provider | `SALDO_JEV_CONFIG_FILE` |

Nothing personal is written into the repository. There is no export command;
the database is a plain SQLite file you can copy. To delete everything, remove
`~/.saldo` (and any overridden paths), run `npm run skill:uninstall`, remove
the MCP registration, and revoke the connections in your Pluggy account.

An optional local web dashboard shows the same ledger on `127.0.0.1`; see
[docs/dashboard.md](docs/dashboard.md). The desktop app uses the same
`~/.saldo` folder by default, in your Windows user folder, and keeps its keys
in its own encrypted file instead ([docs/desktop.md](docs/desktop.md#where-your-data-lives)).

## Repository layout and checks

Five npm workspaces, with dependencies pointing one way: `packages/core`
(sync, ledger, corrections, safe SQL, redaction, doctor, MCP server and the
skill), `packages/engine` (plans and classification), `packages/assistant` (the
desktop chat engine), `packages/web` (HTTP API and dashboard) and
`packages/desktop` (the Electron app). See
[docs/architecture.md](docs/architecture.md).

```bash
npm test && npm run typecheck && npm run check:boundaries
npm run test:e2e          # builds, then runs Playwright on a temporary database
npm run dev:pii-scan      # generic personal-data patterns in tracked files
```

The tests and the personal-data scan also need Python 3. The test suite and
`npm run dev` run on the current Node 22 and 24 releases; CI also builds Saldo
on Node 22.14.0 and smoke-tests the built CLI and server there
(`npm run smoke:built`). Point `SALDO_HOME` at a scratch directory while
developing, so nothing reads your real ledger.

To keep personal data out of commits, install the optional pre-commit hook once
per clone:

```bash
bash scripts/dev/install-hooks.sh
```

It runs `scripts/dev/pii-scan.sh --staged` on every commit and blocks the
commit if a staged file matches a generic pattern (CPF, CNPJ, Brazilian phone
numbers, e-mail addresses, card numbers; known-safe strings live in
`scripts/dev/pii-allowlist.txt`) or a term from your own private list,
`pii_denylist` in `SALDO_HOME` (`~/.saldo/pii_denylist` unless you set it;
the hook reads the `SALDO_HOME` of the shell you commit from), one term per
line. The installer refuses to overwrite a `pre-commit` hook that is not its
own and exits with an error; merge the two by hand in that case.

## Documentation

| Document | Contents |
| --- | --- |
| [docs/cli.md](docs/cli.md) | Every command, JSON contract, exit codes, read-only mode, safe SQL, batches, rules, plans |
| [docs/agents.md](docs/agents.md) | The skill, the MCP server and its tools, redaction rules |
| [docs/privacy-and-security.md](docs/privacy-and-security.md) | What leaves the machine, read-only mode, private files, credentials, HTTP API lock-down, the desktop app |
| [docs/sync.md](docs/sync.md) | Pluggy setup, credentials, incremental and full sync, re-attachment |
| [scripts/demo/README.md](scripts/demo/README.md) | The demo ledger, its four scenes and the video |
| [docs/dashboard.md](docs/dashboard.md) | Dashboard pages and the local HTTP API |
| [docs/desktop.md](docs/desktop.md) | The Windows app: installing, setup, tray, sync, chat, data; and how it is built |
| [docs/releasing.md](docs/releasing.md) | Publishing a release of the Windows app: version, notes, tag, the release workflow |
| [docs/architecture.md](docs/architecture.md) | Packages, binaries, import boundaries, data model, migrations |
| [ai-classification.md](packages/engine/docs/ai-classification.md) | Classification and Review design |

## Status and licence

A personal project, pre-1.0, with no support commitment. Expect breaking
changes. MIT licence; see [LICENSE](LICENSE).
