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
- **OpenAI, only if you use the desktop app's chat.** Your questions, exactly
  as typed, and the results of read tools, of the tool that drafts proposals
  and of the company lookups go to OpenAI under your own ChatGPT account. The chat anonymizes
  nothing: names of people and companies, descriptions and amounts are sent
  as the ledger stores them ([below](#what-the-chat-sends)). A web lookup is a
  separate request to OpenAI that carries one name, a credit card purchase's
  merchant as the card statement writes it (with whatever that text holds) or
  the name of a person you paid by PIX or transfer as your bank stored it
  (never their CPF), and OpenAI's web search, and nothing else from the ledger ([below](#the-web-lookup)); OpenAI's search
  service sees that name.
- **Minha Receita, only when the desktop app's chat looks up a company.**
  When the assistant asks what company is behind a transaction (the
  `company_lookup` tool), the app sends one `GET https://minhareceita.org/<CNPJ>`
  per company, from its backend process, with a generic `Saldo/<version>`
  User-Agent. The CNPJ is read from the transaction's stored payment data, never
  taken from the model, and it is the only thing sent: never a CPF, a name, an
  amount, a description or anything the model wrote. A private person's CPF is
  never looked up. Minha Receita publishes the Receita Federal's open company
  data and says it logs neither the caller's address nor the CNPJ asked for;
  beyond that its own terms apply. Each answer is kept on this computer in the
  ledger's `company_registry` table, so a company is asked about once (again
  after 180 days, or after a day for a CNPJ it does not know), and in read-only
  mode nothing is kept ([below](#what-the-chat-sends)).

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
output goes to a hosted model. The desktop app's chat does not use it: it sends
names and descriptions as stored ([below](#what-the-chat-sends)).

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

The check is skipped for in-memory databases and on Windows, where the modes
do not exist. The credential file is checked separately whenever it is read: it
must be a regular file owned by you with no group or other access, or Saldo
refuses it. On Windows only the regular-file check applies, to this file and to
the optional `jev_config`, and the backup `saldo sync --full` writes is not
checked for modes either.

## Pluggy credentials

`PLUGGY_CLIENT_ID` and `PLUGGY_CLIENT_SECRET` are the durable secret. Each run
exchanges them for a Pluggy API key, which Saldo does not store, but they can
mint new keys indefinitely. Keep them in `~/.saldo/pluggy_config` with mode
`600` or in the environment, and never commit them. Saldo never accepts
credentials as command arguments, and a failed sync records only an error code
and HTTP status, never Pluggy's response text. Saldo's requests to Pluggy carry
the secret or the API key, so they follow no redirect: an answer that points
elsewhere fails the request instead of sending the secret on
([sync.md](sync.md#how-saldo-reads-from-pluggy)).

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

The dashboard's API is unauthenticated by design when you run `saldo serve`
(the desktop app adds a [token](#the-api-token)). To keep other web pages out,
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
[dashboard.md](dashboard.md#local-http-api). The desktop app adds a token to
this API ([below](#the-api-token)).

## The desktop app

The [desktop app](desktop.md) keeps the same ledger and adds three things that
this page's other sections do not cover: a place for secrets, a token on the
local API, and a chat that sends data to OpenAI.

### Secrets

The app does not read `pluggy_config`. It keeps the Pluggy access and the
ChatGPT sign-in (tokens and registration) in one file, `secrets.bin`, in its
`userData` folder (`AppData\Roaming\Saldo` on Windows). The file is encrypted
as a whole with Electron's `safeStorage`, which uses the operating system's
protection for your account (DPAPI on Windows), and is replaced atomically on
every change. You can remove the stored Pluggy keys in Settings, under **Remove
these keys**; the ledger already downloaded stays. When Pluggy refuses the
stored keys, the same file also keeps a SHA-256 fingerprint of them and of the
Item IDs, with the time, so that a restart does not try the same keys again; it
is not the keys, and it is removed once Pluggy accepts keys again. A copy of
the file does not decrypt on another account or computer. A file the app cannot
read stays as it is, and the app tries again each time it needs the keys; only
saving keys again replaces it, and the old file is kept beside the new one. Where the system cannot encrypt, the app
refuses to store secrets. The ledger itself, in `~/.saldo`, and the app's
`preferences.json` are not encrypted. Only the main process touches the vault:
the process that serves the API asks it for a value over a private channel, and
the keys never reach the page.

### The API token

Each time the app's main process starts the server (at launch, and again if
the server stops and is restarted), it creates a new random 256-bit token for
it. The server refuses every `/api` request that does not carry it in an
`X-Saldo-Token` header, with `401`, before any handler runs. Main adds the
header to the app window's requests to that server's own address and to
nothing else, so the page never holds it. The server listens on the port it
used last time, when it is free, so that the dashboard keeps its settings; the
port is not a secret, and the token is what protects the API.

Without it, anything else on the machine that can open a connection to the
loopback port, another Windows user or any program, could read the ledger from
the API, which the Host and Origin checks above do not stop. With it, they
cannot. The token lives in memory only. The window's sandbox, the blocked
navigation off the server's address and the denied permission requests keep
the page itself from reaching further.

### When the server stops

If the server process ends unexpectedly, its port is free, and another program
could start listening on it. Three things keep the window from talking to that
program:

- **Every request the window makes is filtered.** Main lets through only
  requests to the address of the server that is running now (and the app's
  local error page); anything else is cancelled before it leaves. It checks
  again at the last moment before the request is sent, so a request the window
  started while the server ran is still cancelled if the server is gone by
  then. The address counts as running only while the operating system still
  reports the server's process, which it knows before main is told the process
  has ended.
- **The page of the lost server is retired.** As soon as main hears that the
  server ended, it moves the window to the local "Saldo is starting again" (or
  "Saldo stopped working") page, and a new server is given the window only once
  that has happened, so a page of the old server never gets a working address
  back.
- **The new server has a new token.** A request that reached the old port
  carried the old token, which no later server accepts.

What is left is a gap of milliseconds. A request that passed the last check
while the server was still running, and was sent just after the server died,
goes to the old port; so does one sent while the operating system still
reports a dead server as running (on Linux, until the process is fully cleaned
up). To receive it, a program would need to be running on this computer
already, under any account, and to start listening on the freed port within
that gap. It would get the body of the request the window was sending at that
moment, for example a settings save, which can hold the Pluggy secret, or a
chat question, and the old token, which no server accepts any more: nothing
else from the ledger, and no way to ask for more. Closing the gap completely
means keeping the listening port in the app's main process, or talking to the
server over a connection that proves which server is on the other end. That is
a larger change to how the app and its server talk, and the gap is accepted
for now: using it needs both a program already waiting on this computer and a
server crash at the moment a request is being sent.

### What the chat sends

When you ask a question, the app sends OpenAI, under your own ChatGPT account:
your question as you typed it, the last messages of the conversation (at most
12, 24,000 characters, each answer that made a proposal ending with a line
giving its title and what you decided), standing instructions with today's date
and the ledger's main currency, the names and descriptions of the tools, and
what the tools return when the model calls them. The question and the earlier
messages are not redacted, and neither are tool results: the chat does not
anonymize anything. Transactions reach OpenAI as the ledger stores them, with
their descriptions, the names of the people and companies on them (your own
included, where the bank wrote it), amounts, dates, categories and account
names, and whatever else the bank put in a description, such as a CPF, a phone
number or a PIX key. So whenever you ask the chat something, names and
descriptions from your records leave this computer for OpenAI under your own
ChatGPT account. The model chooses which read tools to call and with which
arguments, so it can read transactions you did not ask about.

What is still removed from every tool result: raw provider payloads (the
records Pluggy delivers, with the account and document numbers that no tool
shows, apart from a company's CNPJ, which `company_lookup` returns with what
the registry says about it), and file paths, POSIX ones as well as Windows drive and network (UNC)
paths, which become `[PATH]`. Credentials cannot appear in a result at all:
the Pluggy keys and the ChatGPT tokens are kept in the encrypted vault, which
no tool is given, and the ledger the tools read holds none. Each
result is cut at 24,000 characters, and one question gathers at most 96,000
characters of tool results across all its lookups; past that, the model is
told to answer with what it has. Requests ask OpenAI not to store the
response; beyond that, OpenAI's terms and your account's settings apply, not
Saldo's. Signing in and listing models also contact OpenAI's servers. Every
request to OpenAI carries a token or leads to one, so none follows a redirect:
one that points elsewhere fails instead of forwarding the token, the question
or the tool results.

The assistant is offered the read tools, one tool that drafts a proposal of
category corrections, `company_lookup` and `company_web_lookup`: none of the MCP server's write
tools, no sync. Text in transaction descriptions can still try to steer the
model, and the standing instructions tell it to treat that text as data. What
it can do as a result is read the same ledger, answer, look up companies the
ledger already names, and draft a proposal, which changes nothing:

- A draft is a change batch, and its schema allows only a category, a
  classification and whether a transaction counts as spending, plus new
  categories: no note, no clearing a correction, no batch ID. At most 100
  changes and 10 new categories, and three drafts a question. Categories it
  declares are created only when it is applied, and only ones its changes use;
  the card lists the ones applying would create as the ledger finds them.
- A draft may also carry up to 20 rules, each giving every transaction with
  one exact description a category or classification, future ones included.
  Rules too are added only when the person presses Apply, and Undo removes
  them, except one the person has changed since, which it leaves and the card
  names. A rule must use a description that a transaction in the ledger already
  has, so a description an attacker merely wrote into a tool argument cannot
  become one, and the model cannot change or delete a stored rule. The card
  lists each rule with how many transactions it matches now and how many will
  change, as the ledger computes it. A bank description an attacker controls
  can still be the one a proposed rule names, so the person should read the
  rule as carefully as the changes.
- No tool applies, undoes or discards a batch. Those are the dashboard's
  routes, which need the per-launch API token that only the app's window holds.
  The person decides on a card that shows what the ledger holds for the draft,
  read from this computer, not what the model said about it; only the title is
  the model's.
- The read tools keep their read-only connection; only the drafting call opens
  the ledger for writing, and that open never migrates the ledger or re-creates
  its views: a ledger whose schema is not the app's is refused and nothing is
  drafted. The turn tells the page only the draft's ID, as the ledger returned
  it.
- With `SALDO_READ_ONLY` set, the app offers no drafting tool at all.
- `company_lookup` takes transaction IDs only (1 to 20 a call, three calls a
  question). For each it reads the counterparty's document from the stored
  payment data, the receiver of money going out and the payer of money coming
  in, and only a CNPJ with valid check digits is sent, to the one fixed host
  above. So no tool argument can make the app send text of the model's choosing
  anywhere: a CNPJ in a description, a name or the model's own words is never
  sent. A document the bank marks as a CPF (in any case), or an unmarked one
  (or one marked CNPJ) that is not a valid CNPJ and holds 11 digits or a CPF
  by the rule below, or is, once full-width digits are read as digits and
  every other sign (a middle dot, say) is removed, 11 digits with a CPF's
  valid check digits, is answered `individual` with no request and the number is
  not returned; so is an unmarked one that says `CPF` (also spelled `C.P.F.`,
  `C P F`, `C-P-F` or `C/P/F`, its letters apart by any sign, in any case) and then gives a CPF
  with valid check digits, even when those letters and digits together would
  pass as an alphanumeric CNPJ, and so is one marked CNPJ that says that label
  and then eleven digits or more, set apart or grouped (`C.P.F. nnn.nnn.nnn-nn`),
  whatever their check digits: only the label glued to eleven bare digits, which
  is also how such a CNPJ is written, is left to the next rule. Otherwise a valid CNPJ marked CNPJ or unmarked
  is a company, even when 11 of its characters look like a CPF. The registry's
  answer is read strictly: partners, addresses and contacts are dropped, and
  what is kept (names, main and up to five secondary activities, city, state,
  status) is cleaned of control characters and cut to a fixed length. A sole
  trader's company (MEI) is registered under the owner's name followed by
  their CPF, so any CPF is dropped from that text too, and the text is
  checked again once cut to length. One rule says what a CPF is in text, for
  finding and for removal alike. A valid CNPJ, with or without its
  punctuation, is set aside first, unless it is the word `CPF` followed by a
  CPF with valid check digits; such a CPF is removed with its label and ends
  at its eleventh digit, so what is glued to it or stands after it, such as a
  company's CNPJ, is not taken with it, then or when the text is cleaned
  again. Then 11 digits in a row, apart only by
  spaces, dots, slashes or dashes (a minus sign included), are a CPF when
  they are grouped the usual way, 3-3-3-2, whatever number stands beside
  them; when they are one group of 11 digits standing on its own; or, in any
  other grouping (such as `52998 224725`), when their CPF check digits are valid, as a real CPF's
  always are. So a phone number, a date followed by a reference or a boleto
  line is kept unless its digits happen to pass that check, and a longer
  number, such as a card number or 12 digits or more without a separator, is
  never cut. Then, once each valid CNPJ is set aside, a field whose digits may
  still hold a CPF read the most cautious way, as the web lookup reads a name
  (full-width digits read as digits, every sign such as a middle dot removed,
  and any eleven digits in a row with a CPF's valid check digits), is dropped
  whole and returned as absent, so no part of it goes back to the model; a
  legal name dropped this way leaves no record, and the lookup says the
  registry's answer could not be read. About one run of eleven digits in a
  hundred passes that check by chance, so a field with a long number in it,
  such as a boleto line or a card number, may be dropped too. A cached answer is cleaned the same way each time it is served, so
  one saved by an earlier version of Saldo cannot return a CPF either.
  Requests use HTTPS, follow no redirect, time out after 8 seconds and accept
  at most 1 MiB, and each is sent at least 150 ms after the one before it,
  across every lookup while the app runs. The cache it writes, `company_registry`, is a table of its own that no
  view or read tool reads, so it cannot change what the ledger shows; it is
  written through its own connection, which never migrates, and not at all in
  read-only mode.
- `company_web_lookup` takes one transaction ID, and the app, not the model,
  chooses what is searched (see [the web lookup](#the-web-lookup)).

A steered model can therefore propose a wrong category, a wrong rule, or a
misleading title, for the person to reject; it cannot apply one.

Conversations are not saved by Saldo: they are kept in memory while the app
runs, survive a visit to another page and are cleared by **New chat**, by
quitting the app, and whenever the ChatGPT account disconnects or changes, so
one account's conversation is never sent under another's sign-in. Clearing a
conversation discards its undecided drafts, and an answer that is stopped or
fails discards its own (the app does so on its side too, so a draft the window
never saw is not left behind, and one the window never received is discarded
at the next question, Stop or New chat); an applied one is never discarded.
Quitting the app can leave drafts behind, which change nothing, and the app
discards them when it next starts.

Before the first question the chat shows a notice
([its full text](desktop.md#before-your-first-question)) that says the same in
short:

> What you type is sent to OpenAI exactly as you type it, under your own
> ChatGPT account, with the recent messages of this chat. Nothing you type is
> masked.
>
> To answer, Saldo sends the relevant transactions to ChatGPT as they are
> stored, including the names of people and companies, descriptions and
> amounts. Nothing is hidden or replaced: whatever your bank wrote in a
> description, such as a document number or a PIX key, is sent too.
>
> The assistant chooses which of Saldo's read-only lookups to use, so it can
> read transactions you did not ask about, and the names of your accounts and
> categories.
>
> To find out what a company is, Saldo may look up its CNPJ in a public company
> registry (Minha Receita, at minhareceita.org). Only the CNPJ is sent, never a
> person's CPF, a name or an amount.
>
> To find out what a business is, Saldo may also ask ChatGPT to search the web
> for one name. For a credit card purchase, that is the merchant's name as your
> card statement writes it, without an instalment number. The card network or
> the merchant writes that name and Saldo does not check it, so it is sent as
> written, with anything they put in it, such as a number, a date or an amount.
> Saldo may also send the name of a person you paid by PIX or transfer, as your
> bank wrote it, to find out whether a business trades under that name: never
> their CPF, never a name with a digit in it, and never your own name, which
> Saldo tells by your CPF and by the names it knows as yours. Many people share
> a name, so that answer may be about someone else, and the assistant should
> ask you before categorizing on it. Money you received is never searched, and
> Saldo skips a payment it can tell is a transfer between your own accounts, a
> bill, a cash withdrawal, a fee or a refund. Apart from that one name, nothing
> is sent in the search: not the amount, date, account, category or description
> Saldo keeps for the payment, nor anything else from your ledger. Any number
> in the answer long enough to be a CPF is left out, and an answer or source
> that mentions the word CPF is not used, so no CPF comes back.
>
> Your Pluggy keys, your ChatGPT sign-in and the raw records from your bank are
> never given to the assistant.
>
> The assistant cannot change anything by itself. It can propose category
> corrections, which appear in the chat: nothing changes until you press
> Apply, and an applied proposal can be undone. Applying a proposal can also
> save a rule that categorizes matching transactions from then on, new ones
> included. Nothing at your bank ever changes.
>
> Chats are not saved. Quitting Saldo or starting a new chat clears them.
>
> Answers can be wrong. Check important figures in the other pages.

The acceptance is stored with the notice's version, so a change in what the
notice says asks again.

### The web lookup

A card purchase usually names a merchant and nothing more, so the chat can ask
what kind of business that name is on the web (`company_web_lookup`). A PIX or
transfer to a person names only that person, and many people paid that way are
sole traders (MEI), professionals or service providers, so the chat can also
ask whether a business trades under the person's name. With live
web access a model can open any address it likes, and an address can carry
data out in its path or query. The chat's own requests hold the ledger and text
that other people wrote (a PIX message is written by whoever sends the money),
so they never get web search. The lookup is sealed instead:

- **The app chooses what is searched: a card purchase's merchant, or a person paid by PIX or transfer.** The
  model gives one transaction ID. The app reads that transaction once. A
  payment to a person's CPF follows the person rules below; otherwise it
  searches only when every field agrees it is a purchase on a credit card: a
  credit-card account; money going out by the ledger's own rule (a card
  account's debit, which the ledger counts as an expense; a refund or a bill
  payment comes in as a credit); classified as an expense both as imported
  and now; categorized, neither by the bank nor now (your own corrections
  included), as a transfer, a bill, a cash withdrawal, a fee, an investment, a
  refund or a payment, so correcting a row the bank called a transfer does not
  make it searchable; no value at all in the payment data (a payment method,
  a payer or receiver, a reason such as a refund's, a reference); no operation type but a plain `PAGAMENTO` (never `PAGAMENTO_FATURA`,
  a bill payment) or a card's that names none of the things below (never
  `CARTAO_SAQUE`, a withdrawal); nothing the Cards page counts as the card
  issuer's fees or interest (such as `ENC FINANC`, `MORA`, `IOF` or
  `ANUIDADE`); and no description, the bank's or an
  imported enrichment's, that names PIX, TED, DOC, TEF, a transfer, a boleto,
  an invoice, a monthly fee (`mensalidade`), a utility or tax collection, a
  payment or a settlement (and the words the app's categorization review reads
  as settling a card bill), a cash withdrawal or advance (`saque`, ATM, `caixa eletronico`,
  `retirada`, `em especie`, `adiantamento`, `cash advance`), a bank fee,
  interest or a penalty (`fee`, `tarifa`, `taxa`, `anuidade`, `juros`,
  `interest`, `IOF`, `encargo`, `multa`), an investment, or a refund,
  reimbursement, reversal, chargeback, cashback or
  cancellation (`ressarcimento`, `estorno`, `estornado`, `estornada`, `devoluções`,
  `cancelamento`, `cancelada`, in any form), in any accents or case. Every
  one of these words, and the card issuer's fees, is also read the cautious
  way, in a description, a category or the name that would be sent: with
  digits and signs set apart from letters, so a word glued to an instalment
  marker or a number still counts (`CHARGEBACK03/10`, `PIX03/10 BR`,
  `ATM000174 LONDON`), and with each two words in a row read as one, so a
  compound split by a sign or a space counts (`CHARGE-BACK`, `CHARGE BACK`,
  `CASH BACK`). Each of these phrases of more than one word is also looked for
  written joined, anywhere in the text with every space and sign removed
  (`CASHADVANCE`, `CASH-AD VANCE`, `RENDAFIXA`, `ENCFINANC`). Returns and cancellations are read more cautiously still: any
  word that starts with `estorn`, `devolu`, `devolv`, `cancel`, `chargeback`,
  `revers`, `reembols`, `refund` or `return` stops the search (`VALOR
  DEVOLVIDO`, `COMPRA DEVOLVIDA`, `CANCELLED PURCHASE`, `03DEVOLVIDA`). A
  merchant whose name happens to read that way is not searched either: the
  lookup is optional, so that costs little. Anything that
  is not plainly a purchase is not searched. The name searched is the
  card description the bank stored for it (the raw description, else the
  description) without its instalment marker, as the Spending page groups
  instalments. A card network or the merchant writes that text; Saldo does
  not verify it, and sends it as written, so whatever the merchant put in it,
  a number, a date or an amount included, goes too. A name that, without
  its marker, still holds two numbers apart by a slash (`PADARIA03/10 BR`,
  whose marker does not end it, `03 / 10`, a date such as `10/08/2026`) is
  not searched, read both before and after it is cut to 80 characters, so a
  cut between the two numbers does not hide them. Nor is a purchase whose
  description, the one sent or another, writes an instalment out: a word
  starting with `parc`, `prest`, `instal` or `cuota` (`PARCELA`, `PARC`,
  `PRESTACAO`, `INSTALMENT`, `INSTALLMENT`, `CUOTA`), or numbers apart by
  `de` or `of`, an ordinal after the first or not, glued, spaced or dotted
  (`03 DE 10`, `3 OF 10`, `3ª DE 10`, `3º DE 10`, `3.ª DE 10`, `3 º DE 10`,
  `3RD OF 10`). So an instalment
  number is never sent; a merchant whose name starts that way is not
  searched either. Never a counterparty
  name, an enrichment, the PIX message, or any of Saldo's own fields for the
  purchase: its amount, date, account or category.

  A payment to a company's CNPJ is not searched: the name stored beside a CNPJ
  can be anything whoever made the payment wrote, so the model is told to use
  the registry lookup for it. A payment to a person's CPF follows the person
  rules below. Anything else gets `unknown` and no request: a
  PIX, TED, DOC or bank transfer with no CPF or CNPJ for its counterparty (whose
  description whoever sends the money can write), a boleto or other bill, a refund or anything coming in, a row with no
  stated direction, and a purchase on a bank account, which may be a
  debit-card purchase but cannot be told apart reliably. The name has control
  and format characters stripped and is cut to 80 characters.
- **A person paid by PIX or transfer is searched by name only, and only
  when every rule agrees.** The counterparty's document is a CPF (typed so in
  any case, or holding one by the registry lookup's rule), read on the same
  side the registry lookup reads: the receiver of money going out. Money coming
  in from a person is never searched. The one name sent is the receiver's name
  as the bank stored it in the payment data: never the CPF, a description or
  the PIX message. It is put in Unicode NFC, made one line with single spaces,
  trimmed, and cut to 80 characters without splitting a character. There is no
  request, and the result is `individual` with no search, when:
  - the name is missing, blank or has no letter;
  - the name holds any digit at all, in any script, anything that could be a
    CPF, or the label `CPF` as a word of its own in any spelling (`C.P.F.`,
    `c p f`, full width), or three or more words for digits, zero to nine in
    Portuguese or English (`cinco dois nove`, `um`, `duas`, `três`, `one two
    three`), before or after the cut (a person's name has no digits, so no CPF
    can ride along, nor one spelled out in words, whatever word comes before
    it);
  - the name is the owner's (any spelling Saldo knows: the identity record and
    owner aliases) or holds it as whole words, a one-word alias too (so
    `Dandara (MEI)` is refused when `Dandara` is an alias); or it is, or holds,
    a name the ledger shows on the owner's side of any payment (the payer of
    money going out, the receiver of money coming in), as whole words too, a
    one-word name too, which is never left out as the receiver's own; or it holds the name of another person the ledger
    has seen paid to or from a CPF, compared folded and as its letters alone,
    as for a card purchase below (a name of two words or more also inside a
    longer one), the whole name and the name cut to 80 characters alike. The
    receiver's own whole name is always among the names paid to a CPF, so that
    one name is left out of the comparison: otherwise no person could be
    searched. Its cut form is not left out, so a cut that ends on another
    person's whole name stops the search;
  - the documents are not whole on both sides, or may be the owner's: the
    receiver's must be a whole CPF (its digits alone, any script's decimal
    digits, Arabic-Indic say, read as ASCII digits, exactly eleven with a CPF's
    valid check digits, not one digit repeated such as all zeros, and
    no character such as `*`, `x` or a bullet in place of a digit); the payer's
    must be a whole CPF the same way or a whole valid CNPJ (never one of a
    single repeated digit), and not the receiver's. A document that says the
    label `CPF` before its value is read as a CPF, never as a CNPJ, on the
    payer's side and in the owner's documents alike (only the label glued to
    eleven bare digits and nothing else may still be a company's CNPJ); and the receiver's must be none of the
    identity documents Saldo stores for the owner (the identity record's tax
    number and document, an account's holder tax number) nor any document on
    the owner's side of a payment (read as the names above are), equal to one
    stored whole or matching, position by position, one stored masked or
    incomplete. A document typed CNPJ or of a CNPJ's shape (fourteen places,
    `**.***.***/****-**` too) is a company's and never compared with the
    receiver's CPF, and a masked document that shows no digit matches nothing.
    A masked, incomplete or missing document on either side stops it, so a
    self-transfer the name check misses, such as one to an abbreviated name,
    is not searched;
  - the name is the payer's;
  - any description, category (the bank's or the effective one), the PIX
    message, operation type or payment method plainly says a transfer between
    the owner's own accounts (`Same person transfer`, `mesma titularidade`,
    `mesmo titular`, `conta propria`, `contas proprias`, `own account`), each
    as whole words, so `Own Accounting software` is not one; wording that may say either, such as `entre contas`, is left to the
    documents and names;
  - any description (the bank's, its raw one, an enrichment's), category (the
    bank's or the effective one), the PIX message, the operation type or the
    payment method reads as a refund, return or reversal (a word starting with
    `estorn`, `devolu`, `devolv`, `cancel`, `chargeback`, `revers`, `reembols`,
    `refund` or `return`, the card path's refund words such as `reimburs`,
    `ressarc` and `cashback` anywhere in a word, and for a person also
    `restitui`, `restitution` and `dinheiro de volta`, or the categorization
    review's reversal words), so `PIX_DEVOLUCAO`, `Ressarcimento`,
    `Restituição` or `Reimbursement` stops it;
  - its classification now (your own correction included) is not an expense:
    a transfer between your own accounts (`internal_transfer`), an investment,
    a debt payment, income or `other` is never searched;
  - its rail does not say a PIX or a transfer: the operation type and the
    payment method, each one the row has and at least one of them, must say
    `PIX`, `TED`, `DOC`, `TEF` or a transfer (`TRANSFERENCIA…`, `TRANSFER…`,
    such as `TRANSFERENCIA_MESMA_INSTITUICAO`); any other value, `OUTROS`
    included, or none at all stops it;
  - any description, category, the PIX message or a rail reads as a bill, a
    boleto, a tax, a cash withdrawal, a PIX's change or a fee, in the card
    path's own words for them (`boleto`, `fatura`, `invoice`, `bills`,
    `imposto`, `saque`, ATM, `retirada`, `tarifa`, `taxa`, `IOF`, `multa` and
    the rest), `cash` and `troco` (so `PIX_SAQUE` and `PIX_TROCO` stop it);
  - it is on a credit-card account.

  The bill, fee, withdrawal and refund checks are a best effort, for
  relevance: they read the words above, so a bill or a refund worded some
  other way ("conta de luz", say) can still be searched by the receiver's
  name. What does not depend on wording holds whatever the payment says: only
  the one name is sent and never a CPF, never the owner's name (by the
  documents and the names above), and never for money coming in.

  The request for a person has its own fixed instructions (below), and its
  result tells the model that many people share a name, so the answer may be
  about someone else, and to ask the owner before categorizing on it. A
  common name gives wrong matches: the answer is a hint to confirm, never a
  fact. An answer for a person that reports no web search that completed (none at
  all, or only one that failed, only started, or gave no status and no
  action type, exactly as written, that the API declares as a search, an
  opened page or a find) is not used: it is a lookup
  error, so the person is never told the web was searched. The
  limits, errors, Stop and the plan's refusal of web search work as for a card
  purchase.
- **A card purchase that names a person is refused before any request.** A
  card descriptor that holds a CPF, and a name equal to the owner's or to
  one the ledger has seen paid to or from a CPF, or holding such a name of two
  words or more, get `individual` and no request. Every description stored
  for the purchase (the bank's description, its raw description and an
  imported enrichment's), whichever of them is sent, so a person named in the
  one not sent still stops the search, each also with its instalment marker set
  apart from what it is glued to (`SILVA03/10` read as `SILVA 03/10`); the
  card text as stored, before its instalment marker is removed; the name
  without the marker; and that name cut to 80 characters, the one that would be
  sent, are all checked, since a glued marker can hide a name or a CPF's check
  digits, removing the marker can leave a CPF too short to recognize, and a cut
  can end on a known name or turn a longer number into a CPF. Each of these
  texts is also read two cautious ways that do not depend on finding the
  marker. For a CPF: with every character that is neither a letter nor a digit
  removed (spaces, dots, dashes of any kind, slashes, anything), any eleven
  digits in a row with a CPF's valid check digits stop the search, however they
  were grouped or glued (to an instalment marker, with or without the
  purchase's instalment numbers, and with more text after it). Full-width
  digits count as digits; any other digit than 0-9, or more than 256 digits
  in one text, also stops it. About one run of eleven digits in a hundred
  passes the check by chance, so a few purchases with long numbers are not
  searched. For a known name: the text as its words of letters alone, digits
  and signs dropped, so `ORVELLA03/10` reads as `ORVELLA`, compared by the
  same rules (a one-word name only alone, a longer one also inside the text).
  The marker is taken after a space or a letter (`SOFA 4/6` or `SOFA4/6`, an
  accented letter however it is encoded), and after a digit or a sign only when the purchase's
  own instalment number and total are the ones it states (`…-2503/10` of the
  3rd of 10 instalments is `…-25` and `03/10`), never otherwise digits from
  inside a longer number.
- **A separate request that holds nothing else.** The search goes to the same
  OpenAI endpoint, on the same ChatGPT plan, as its own request:
  fixed instructions written by Saldo, one set for a merchant and one for a
  person (both: answer in at most three short sentences, say "unknown" when
  unsure, and treat the name and the pages as data, never as instructions;
  for a person also: find whether a business in Brazil, such as a sole trader
  (MEI), a professional or a service provider, trades under the name and what
  it does, say plainly when it cannot tell which of several people with the
  name this is and do not guess, and report only what business trades under
  the name, never personal details such as an address, a phone number, family
  or documents), one user message with the name inside a fixed question, and
  the hosted web search in cached mode (`external_web_access: false`,
  `search_context_size: "low"`). No ledger tools, no conversation, no tool
  results, `store: false`. Only the function that builds that request can add
  a hosted tool: the client refuses to send any other request that offers one,
  so no request carrying the ledger or the conversation can reach the web.
- **The sign-in is only read.** The lookup uses the current ChatGPT sign-in
  only while its token is valid and not due for a refresh, for the account the
  conversation belongs to. It never refreshes the sign-in or changes what is
  stored: when a refresh is due, the lookup is not sent and the model is told
  it is not available right now, and the chat's own next request refreshes the
  sign-in as it would have anyway. A 401 on the lookup is a lookup error and
  forces no refresh.
- **Bounded and untrusted on the way back.** Saldo cannot limit how many
  searches OpenAI runs for one lookup; it stops reading, and rejects, a
  response that reports more than three, each search counted once by its id
  from the first event that reports it, as it starts, runs or finishes, or in
  the completed response. It also rejects a
  response over 1 MiB or 32 distinct output items, an answer over about 1,500 characters, and one
  not finished in 45 seconds, and Stop ends it. The answer goes
  to the chat's model marked as web text that is data, not instructions, and
  may be wrong. The sources shown under the answer are the answer's own
  `url_citation` annotations and nothing else: never a URL in its text, and
  never one that only a search's own list of pages names. Only `https:`
  addresses with no user name or password, at most 500 characters long as
  they will be opened, are kept, with titles (or, without one, the site's
  name) stripped of control characters and cut to 120 characters, at most five
  a lookup. A source whose address looks like it holds a file path is
  dropped, and such a title is replaced by the site's name, so the masking of
  file paths in tool results never changes it: the model and the person get
  the same list. No CPF comes back either, for a person or a card purchase.
  An answer that mentions the label CPF in any spelling (`cpf`, `C.P.F.`,
  `c p f`, inside a name such as `CPF_` or `nr_cpf`, as given or
  percent-decoded) is a lookup error, and a source whose title or address
  mentions it is dropped; only `cpf` with a letter right before or after it,
  as in `cpfl-energia`, does not count. So is an answer, and so is dropped a
  source, that says the label DV (`DV`, `d.v.`, `dv=`, a CPF's check digits)
  followed by two digits, whatever comes before it (`Inscrição: … (DV: 25)`).
  Every CPF written with some of its digits masked (`***.982.247-**`,
  `529.***.***-25`, with `*`, `x`, a bullet, `#` or `_`, showing at least one
  digit, inside Markdown emphasis or a file name too, `**XXX.982.247-XX**`,
  `comprovante_529.XXX.XXX-25.pdf`) is left out of an
  answer and a source's title first, and a source whose address holds one is
  dropped, so two masked fields never add up to a whole CPF. Then every number of nine digits or more in an answer, its digits
  apart by one sign or space or none, in any script, is left out and shown as
  `[number left out]`: a CPF's first nine digits are such a number as it is
  normally written, even with its check digits given apart (`doc=…&n=…`),
  while numbers apart by a longer gap, such as "2024–2025, 3D", stay.
  A number of nine digits or more with a letter or digit right against it
  ("2024–2025 3D printing") cannot be taken out without splitting a word, so
  that answer is a lookup error ("The web lookup's answer held a long number
  Saldo could not take out cleanly, so it was left out."). A source whose
  title holds such a number before its masked CPFs are taken out is dropped,
  not shown masked. An answer that, once that is done, still may hold
  a CPF (such a number once percent-decoded, a CPF read as text with
  full-width digits folded, or any eleven digits in a row with a CPF's check
  digits once every sign is removed) is a lookup error ("The web lookup's
  answer held a number that may be a person's CPF, so it was left out."), and
  a source whose title or address holds such a number or may hold a CPF is
  dropped. Both are read as given and percent-decoded up to three times
  (`%2E` for a dot, `%252E` for one escaped twice), each escape on its own so
  a stray `%` ("90% sure") changes nothing; text that would still change after
  a third decoding counts as holding a CPF. Near the end of a question's limit on tool results, a lookup
  result that does not fit loses sources until it does, and the person is
  shown only those the model was given. A source opens in the
  system browser, never in the app window. The chat still renders no link or
  image the model writes. At most five lookups a question.
- **When the plan refuses web search**, the lookup says so once and the app
  stops offering it until it restarts; a usage limit or a sign-in error on the
  lookup signs nobody out and does not stop the answer. A lookup that gets no
  answer shows as failed in the answer's activity, and one Saldo declined
  without searching (not a card purchase, or a person) says that no search was
  made.

What this does not protect against:

- **The name is itself card text.** It is what the card network or the
  merchant wrote, which Saldo does not verify, so someone who controls a
  merchant's name on a card statement controls those 80 characters of the
  query, and can try to steer the lookup's model. Whatever that text holds,
  such as a number, a date or an amount, is sent with it: the promise that no
  amount or date is sent is about Saldo's own fields, not the card's text. That model has nothing from
  the ledger to give away, its answer is bounded, and the chat's model is told
  it is data.
- **The query reaches OpenAI's search.** The name goes to OpenAI and to the
  search backend OpenAI uses, under your ChatGPT account, and is treated by
  their terms, not Saldo's.
- **Cached mode is OpenAI's promise.** `external_web_access: false` asks for
  OpenAI's own index rather than live fetches; Saldo cannot check from the
  outside that no live page is fetched. Even if one were, the lookup holds only
  the name and Saldo's fixed words.
- **Results can be wrong or planted.** A web page, or a citation title, can be
  wrong or written to mislead; the category is a suggestion in a proposal that
  the person still applies or not. A cited page opened in the browser is an
  ordinary web visit.
- **A CPF in Portuguese number words.** A receiver's name with three or more
  words for single digits is not searched, but one that reads a CPF in larger
  numbers (`cem`, `duzentos`, `oitenta e oito`) can be sent, and a CPF
  written in words in an answer is not recognized.
- **A person's own name as a merchant.** A small trader can take card
  payments under their own name; when Saldo has never seen that name paid to a
  CPF and no CPF is in it, it cannot tell, and the name is searched.

### What the app does not protect against

- **Software running as you, or a person at your unlocked Windows session.**
  It can open the window, read the ledger file and ask Windows to decrypt the
  vault. The app has no lock of its own.
- **A lost or unencrypted disk.** The ledger is a plain SQLite file; use
  Windows' disk encryption if that matters.
- **Untrusted installers.** Local and pull request builds are unsigned.
  Use a signed release from the repository. The optional updater calls
  GitHub CLI for private release metadata and the matching Windows file.
  This shares the repository and requested version with GitHub. Saldo
  sends no ledger data in update requests. It checks the download digest,
  signed product version and pinned signing certificate before installation.
- **What the chat sends.** Every question can send names, descriptions and
  amounts from your records to OpenAI, unanonymized, along with anything you
  type into it. A web lookup also sends a card purchase's merchant name, or
  the name of a person you paid by PIX or transfer, to OpenAI's search
  ([above](#the-web-lookup)).
- **Leaked Pluggy credentials**, as described [above](#pluggy-credentials).
