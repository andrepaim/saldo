# Privacy and security

What leaves your machine, what an agent can see, what read-only mode
guarantees, how Saldo protects its files, and what leaked Pluggy credentials
allow. Redaction rules are in
[agents.md](agents.md#redacted-output).

## What leaves the machine

- **Pluggy.** `saldo sync` and `saldo doctor` (without `--local`) call Pluggy's
  API: one authentication request, then read-only requests
  ([sync.md](sync.md#how-saldo-reads-from-pluggy)).
- **Jev, only if you enable it.** The optional hosted Jev category provider
  sends one request per transaction prepared for review on the dashboard's
  Review page. It runs only when `SALDO_CLASSIFICATION_PROVIDER=jev` is set and
  a private `jev_config` file holds its own `API_KEY`; a key alone never
  enables it. Names and identifiers are redacted locally before sending. By
  default (`SALDO_JEV_PAYLOAD_SCOPE=full`) the redacted counterparty fields are
  included; `narrow` drops them. Jev's answers are suggestions that need an
  explicit human save. Details are in
  [the classification design](../packages/engine/docs/ai-classification.md#jev-category-provider).
- **Your agent's model.** Whatever a `saldo` command or MCP tool returns goes
  to the agent you connected, and from there to its model provider.

Nothing else is uploaded. The dashboard and its API listen on `127.0.0.1` by
default.

## What an agent can see

An agent sees only command and tool output. No command returns raw Pluggy
payloads or credentials. `query run` works on a sanitized in-memory snapshot
without raw payloads, identity records or file paths. MCP results also have
raw payload fields removed and file paths replaced with `[PATH]`.

Without redaction, transaction descriptions and counterparty names are returned
as stored, and bank descriptions can contain names and numbers. Redaction is
off by default in the CLI and on by default in the MCP server; use it whenever
output goes to a hosted model.

The ledger has no access control of its own. Anything that can run `saldo` as
your user, or read `~/.saldo`, can read everything.

## Read-only mode

At the bank Saldo is always read-only: it calls only Pluggy's data endpoints
([sync.md](sync.md#how-saldo-reads-from-pluggy)). `--read-only` or
`SALDO_READ_ONLY=1` makes the local ledger read-only as well. Every command
that would write to it, including `sync`, `migrate` and the dashboard
(`serve`), fails with `READ_ONLY` before it touches the database, and
`saldo mcp` does not register its write tools
([cli.md](cli.md#read-only-mode), [agents.md](agents.md#read-only-server)).

What that guarantees depends on the agent:

- **An agent with a shell** can unset the variable, drop the flag, or open
  the SQLite file directly. For it, read-only mode is a guard against
  unintended writes, not a security boundary.
- **An MCP client without a shell**, using a server you started with
  read-only mode on, sees only read tools, and no tool argument turns the mode
  off. For it, read-only mode is a real boundary.

Read-only mode limits writes to the ledger, not what can be read: use
redaction for that.

## Private files

Saldo treats its data directory as private:

- it creates the database's directory (`SALDO_HOME` by default) as `700` and a
  new database as `600`; SQLite gives the `-wal` and `-shm` files the
  database's mode;
- it never changes the mode of a directory or database that already exists, so
  an install that predates these defaults keeps its old modes until you fix
  them;
- `sync --full` writes its backup and Item ID list as `600` and makes the
  backup directory `700`, tightening it if it already exists, and aborts if it
  cannot;
- the sync lock file is created as `600`.

`saldo doctor`, including `--local`, fails the `files.private_modes` check when
the database's directory or the `finance.db`, `-wal` or `-shm` file is readable
by group or others, and prints the commands to fix it:

```text
[FAIL] files.private_modes: 1 data path is readable by other users
       Run: chmod 700 '/home/you/.saldo'
```

The check is skipped for in-memory databases and on Windows. The credential
file is checked separately whenever it is read: it must be a regular file owned
by you with no group or other access, or Saldo refuses it.

## Pluggy credentials

`PLUGGY_CLIENT_ID` and `PLUGGY_CLIENT_SECRET` are the durable secret. Each run
exchanges them for a Pluggy API key, which Saldo does not store, but they can
mint new keys indefinitely. Keep them in `~/.saldo/pluggy_config` with mode
`600` or in the environment, and never commit them. Saldo never accepts
credentials as command arguments, and a failed sync records only an error code
and HTTP status, never Pluggy's response text.

If the credentials leak:

- **Someone can read your financial data.** The credentials expose everything
  Pluggy holds for your connected Items: transactions, balances, statements,
  investments, and personal identifiers such as account numbers and your CPF.
  This is the real risk of a leak.
- **They cannot move money through Saldo's consent.** Saldo uses a read-only
  data consent. In Pluggy's model, initiating a payment needs the payments
  product enabled on the application and a separate payment consent that you
  authorise at your bank, per payment, with strong authentication. Keep
  payments disabled on the application.

If a credential is exposed, regenerate the Client ID and Secret in the Pluggy
dashboard (the old pair stops working), update `~/.saldo/pluggy_config`, and
revoke and reconnect the affected consents from your Pluggy account.

## Local HTTP API

The dashboard's API is unauthenticated by design. To keep other web pages out,
it:

- answers only to a loopback `Host` header (`127.0.0.1`, `localhost`,
  `[::1]`) or the configured bind host, which defeats DNS rebinding;
- refuses any request whose `Origin` is a different host;
- requires an `X-Saldo-Request: 1` header on every `POST`, `PATCH`, `PUT` and
  `DELETE`, which a cross-site page cannot add without a CORS preflight the
  server never answers;
- returns `403` with code `FORBIDDEN` for any of these;
- sends `Cache-Control: no-store` on every `/api/` response;
- does not log request URLs, which carry search terms and IDs; it logs only
  rejected and failed requests, by method or route pattern.

Binding to another address with `saldo serve --host` exposes the
unauthenticated API to that network. Routes are listed in
[dashboard.md](dashboard.md#local-http-api).
