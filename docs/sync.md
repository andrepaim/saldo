# Sync

How Saldo gets data from Pluggy, how to keep the ledger current, and what to do
when a bank re-issues a transaction. Commands are in [cli.md](cli.md).

## How Saldo reads from Pluggy

Saldo does not talk to banks. It reads through [Pluggy](https://pluggy.ai), a
Brazilian aggregator that connects to institutions, most of them over Brazil's
Open Finance network. Whether a given connection is a regulated Open Finance
consent depends on Pluggy and the institution.

Saldo's Pluggy client sends one `POST /auth` to exchange your Client ID and
Secret for an API key, and otherwise only `GET` requests to items, consents,
identity, accounts, transactions, bills, investments and loans. It never calls
a payment endpoint, so it cannot move or change anything at the bank. The
`POST /auth` carries the Client Secret and every `GET` the API key, so none of
them follows a redirect: Pluggy answering with one fails the request instead of
sending the secret or the key to wherever it points.

You set up two things once:

- An **application** in the Pluggy dashboard, which gives a Client ID and a
  Client Secret.
- One **Item** per institution you connect. Each Item has an Item ID, which is
  what Saldo syncs.

Every consent can be revoked from your Pluggy account.

## Setting up Pluggy

All of this happens in the browser, at Pluggy.

1. Sign up at <https://dashboard.pluggy.ai>. A team workspace is created for
   you.
2. Open **Applications** and create one. Note the **Client ID** and **Client
   Secret**. The secret gives access to financial data; treat it as a
   password.
3. Go to <https://meu.pluggy.ai>, log in, and connect each institution through
   the Open Finance flow: you enter your CPF, then authorise the connection on
   the bank's own page.
4. Back in the Pluggy dashboard, open your application and click **Ir para
   Demo**. In the three-dot menu at the top right, choose **Copiar Item ID**.
   There is one Item per connected institution; copy each one.

Pluggy's pricing and trial terms change; check them before you connect.

The [desktop app](desktop.md#first-run) asks for the same three things on its
setup screen and keeps them in its own encrypted file, not in `pluggy_config`.
It runs the incremental sync on a schedule; it has no `sync --full`, which
you can still run from the command line against the same ledger. Its keys can
be changed or removed in Settings; each failed sync carries a kind
(`credentials`, `item`, `network`, `busy` or `other`) that decides what the app
tells you to do ([desktop.md](desktop.md#when-a-sync-fails)). Only Pluggy
refusing the Client ID and Secret at `POST /auth`, with HTTP 401 or 403, is a
`credentials` failure. It stops the app's automatic sync until different keys
or Item IDs are saved, and the app remembers it across restarts as a
fingerprint of the refused keys in its encrypted file. Any other failure to
authenticate (a timeout, a rate limit, an outage) is retried. A last sync
recorded more than ten minutes ahead of the computer's clock, as after a clock
that was set wrong and corrected, counts as none, so it cannot postpone the
next one.

## Credentials

Put the credentials and Item IDs in `~/.saldo/pluggy_config` (see the
[setup steps](../README.md#3-store-the-credentials)):

```text
PLUGGY_CLIENT_ID=replace-with-your-client-id
PLUGGY_CLIENT_SECRET=replace-with-your-client-secret
PLUGGY_ITEM_IDS=item-id-1,item-id-2
```

The file is read as `KEY=value` lines and never executed. Only these three keys
are accepted; blank lines and `#` comments are ignored. Saldo refuses the file
when it is not a regular file, is owned by another user, or has any group or
other permission bit (`600` and `400` both pass). On Windows the owner and
permission checks are skipped, because Windows has no such bits and Saldo does
not inspect NTFS permissions, so keep the file inside your own user profile.
It also refuses the placeholder values from the example.
`saldo sync --check-config` validates the file, including that both
credentials are present, without a network call.

Where each value comes from:

| Value | Order of precedence |
| --- | --- |
| API key | `PLUGGY_API_KEY` (an already-minted key, for scripts), else one minted from the Client ID and Secret on each run |
| Client ID, Client Secret | `PLUGGY_CLIENT_ID` and `PLUGGY_CLIENT_SECRET`, else the credential file, else a prompt on the terminal (the secret is not echoed) |
| Credential file | `--config <path>`, else `PLUGGY_CONFIG_FILE`, else `pluggy_config` in `SALDO_HOME` |
| Item IDs | `--item-id` flags (they replace every other source), else `PLUGGY_ITEM_IDS` in the environment, else `PLUGGY_ITEM_IDS` in the file, else the IDs recorded in the database by earlier syncs |

Credentials are never accepted as command arguments. Saldo does not store the
API key. A failed sync records only an error code and, for HTTP failures, the
status, never Pluggy's response text.

`PLUGGY_ITEM_IDS` in the file is optional but recommended: it keeps the IDs
even if the database is lost.

## Incremental sync

```bash
saldo sync                       # asks for confirmation on a terminal
saldo sync --yes
saldo sync --since 2026-07-01    # reconcile from this date instead
saldo sync --lookback-days 14    # a wider window (minimum 4, default 7)
```

For each Item, sync reconciles transactions dated from seven days
(`--lookback-days`) before the last successful sync that included that Item. It
asks Pluggy for transactions from one day earlier than that, so every
transaction it may remove was inside the request. Within the window, a stored
transaction Pluggy no longer returns is removed; transactions are matched by
ID. An Item that has never completed a sync is fetched in full.

Sync fetches everything from Pluggy first, with no transaction open, then
writes it in one short write transaction. The dashboard can stay open. Ctrl-C
or SIGTERM stops the run before anything is written; it exits `130` with
`INTERRUPTED` and the run is recorded as interrupted.

Only one sync of a database runs at a time, whether the command line or the
[desktop app](desktop.md#syncing) runs it, since both use the same ledger; a
second sync exits with `CONFLICT`. For the whole run, sync holds an exclusive
lock on `finance.db.sync.lock`, a small empty SQLite database next to the
ledger. The lock belongs to the operating system (fcntl locks on Linux and
macOS, LockFileEx on Windows), which drops it the moment the process ends,
however it ends, so a crash never leaves a lock behind and nothing is ever
decided from a process ID or a file's age. The lock is named after the ledger's
real path, so a ledger reached through a symbolic link, to the file or to a
folder above it, or a Windows junction still has one lock. Two hard links to
one ledger do not share it.

While it runs, sync also holds `finance.db.sync.status`, a second empty
database that `saldo doctor` and the desktop app read to show
that a sync is running. They never open the lock itself, so a status check,
even one that is paused while it reads, cannot keep a sync from starting: if a
check is in the way, sync runs without the status database, and the status
says no sync is running until the next one.

Earlier versions of Saldo lock differently: they create `finance.db.sync-lock`,
a file naming their process ID, and count it as held while that process is
alive. Once it holds its own lock, sync also respects that file: it refuses to
run while the file names another live process (or cannot be read yet and is
less than two minutes old), so it never runs beside an earlier version's sync
or marks that sync's run as interrupted. It then writes the same file itself,
whole at once, for the length of the run, so an earlier version that starts
meanwhile refuses, and removes it at the end only if it is still its own. The
one case this cannot cover is a race inside the earlier version's own
protocol: an earlier version that finds a dead holder's file removes whatever
file is at that path, so if this version replaces the dead file in that same
instant, both can run. Where the file system has no hard links, the file is
written in two steps, and an earlier version can mistake the instant between
them for a dead lock in the same way. Syncs of this version never rely on that
file among themselves.

What sync keeps:

- Accounts and investments Pluggy stops returning stay in the ledger.
- History older than the window is never touched.
- Your corrections to a removed transaction are archived and restored if the
  same transaction ID comes back.

Sync imports what Pluggy already has. It does not ask the institution for a
fresh update; Pluggy schedules those itself. Each sync also records a balance
snapshot of every account and investment.

## Drift and the full sync

Banks change transactions after the fact: a pending transaction posts, often
under a new date or with a payment type added; amounts and dates are adjusted;
transactions are added inside history the ledger already covers. An
incremental sync sees only its window, so changes older than that never
arrive. On the one real ledger tested, a full sync after months of incremental
syncs changed about a fifth of the stored transactions.

Check for drift with `saldo doctor --deep`. It fetches every transaction Pluggy
currently serves and compares it with the ledger. Failed
`pluggy.transactions.complete` (missing locally), `pluggy.transactions.stale`
(stored but no longer served) or `pluggy.transactions.fields` (imported fields
differ) checks mean a full sync is due.

```bash
saldo sync --full
```

A full sync is normal upkeep. It:

1. authenticates first, so a bad credential costs no backup;
2. backs up the database, when one exists, to `~/.saldo/backups/`
   (`SALDO_BACKUP_DIR`) as `finance.db.<timestamp>.bak` with a
   `.bak.items.txt` list of the Item IDs beside it; the directory is made
   `700` and the files `600` (on Windows the modes are not checked);
3. fetches everything Pluggy serves for every Item;
4. reconciles by transaction ID in one write transaction, with foreign keys
   on, so a failure leaves the database unchanged.

Per account, a stored transaction is removed only when Pluggy did not return it
and it is dated on or after the earliest transaction Pluggy returned for that
account in this run. History older than what Pluggy still serves is kept, with
its corrections. `--full` cannot be combined with `--since`. Remove old backups
yourself once the ledger looks right.

## Re-attaching corrections

Banks often re-issue a transaction under a new ID instead of updating it,
typically when a pending transaction posts. Sync remembers each corrected
transaction it removes. When the same sync or a later one adds a transaction on
the same account with the same amount, the same direction and the same
description as one whose corrections are still archived, it records a
re-attachment candidate if either:

- both are card installments with the same purchase date, installment number
  and installment count, however far apart they are dated (banks project a
  future installment as pending and post it later, often a month or more
  earlier); or
- otherwise, they are dated at most five days apart.

Installments with different numbers never match, and nothing matches on amount
alone. Nothing is moved automatically. `saldo status` counts the candidates and
how many are ambiguous (several compete for one transaction), and
`saldo doctor` warns about them. Review and apply them as a batch:

```bash
saldo reattach list               # open candidates; --all adds dismissed and applied
saldo reattach draft <candidate-id>   # or --ready for every unambiguous one
saldo batch show <batch-id>       # what goes back where
saldo batch apply <batch-id> --yes    # undo later with saldo batch undo
saldo reattach dismiss <candidate-id> --yes
```

An ambiguous candidate can be drafted only by ID, never with `--ready`.

## Adding a bank

Connect the institution at <https://meu.pluggy.ai>, copy its Item ID as in
[Setting up Pluggy](#setting-up-pluggy), and add it to `PLUGGY_ITEM_IDS` in the
credential file. The next `saldo sync` fetches the new Item in full and keeps
the others incremental. To pull only the new bank now:

```bash
saldo sync --item-id <new-item-id>
```

## Asking an agent to sync

`saldo sync` is an ordinary command, so you can ask an agent to run it. The
bundled skill tells agents to sync, run `sync --full` or run `doctor` without
`--local` only when you ask in that conversation, because these reach Pluggy and
sync writes to the ledger. The MCP server has no sync tool. The skill's
`scripts/sync.sh` runs the built core `saldo sync` with the arguments it is
given.
