# Desktop app

Saldo for Windows: a window and a tray icon around the same ledger, with the
keys typed into a settings screen and a chat that runs on your own ChatGPT
plan. The first part is for the person using the app and needs no terminal.
The [second part](#for-developers) is for people building or changing it.

- [Using the app](#using-the-app)
- [For developers](#for-developers)

# Using the app

Saldo reads your Brazilian bank, card and investment data through
[Pluggy](https://pluggy.ai), keeps it on your own computer, and shows it as
charts and tables. It only reads: it cannot pay, transfer or change anything at
your bank.

## Installing

The installer is a per-user, one-click Windows installer. It has no pages to
click through and never asks for an administrator password: it installs for
your Windows account only, in `%LOCALAPPDATA%\Programs\Saldo`, adds a **Saldo**
shortcut to the Start menu (none on the desktop) and starts Saldo when it
finishes. The file is named `Saldo-Setup-<version>-x64.exe`.

When a version is released, its installer is published on the repository's
Releases page, with a `SHA256SUMS.txt` to check the download against and
notes on what is new ([releasing.md](releasing.md)). The project's CI also
builds the installer for every pull request and for manual runs, and offers it
as a build artifact named `saldo-windows-installer`, kept for seven days. These CI
builds are unsigned. Use a signed release for your personal ledger. Check
the installer's Windows digital signature and the published SHA-256.

### Trusting a private release

For a self-signed release, each Windows account needs to trust the public
certificate once. Obtain the public `.cer` file from the owner and compare
`Get-FileHash .\Saldo-private.cer -Algorithm SHA256` with the fingerprint
confirmed separately by the owner. Stop if they differ. Never accept a PFX
or password to install Saldo.

Use the certificate wizard to import the verified public certificate into
**Current User → Trusted Root Certification Authorities**. Check the
thumbprint on the Windows prompt before accepting. This trusts code signed
by that key across your account, including other programs it might sign.
To withdraw trust, use `certmgr.msc` to remove only the entry matching that
thumbprint under Trusted Root Certification Authorities. Keep the signing
key in Personal if you are the release owner.

## App updates

Install the first signed version manually if you use 0.1.0. Quit Saldo
first and back up your ledger. Use the same Windows account for the update.

Stable signed Windows builds offer **Check for app updates** and
**Automatically download app updates** in the tray menu. These controls
require [GitHub CLI](https://cli.github.com/) installed in its standard
Program Files location and signed in to GitHub.com with read access to
`andrepaim/saldo`. The repository is private. You can still install a
release from the Releases page directly.

Automatic downloads start disabled. Turning them on checks immediately,
on subsequent launches and every 24 hours while Saldo is running. This
preference is separate from your bank sync schedule. Saldo asks before
closing and installing. Save any open changes first. Choosing **Later**
discards the download and leaves the current app running. If a sync is
active, try again once it finishes.

After installing, Saldo opens its window. It also puts an icon in the system
tray, the row of small icons by the clock.

## First run

The first screen is "Welcome to Saldo". It asks for three things from Pluggy
and takes about ten minutes the first time. All of the Pluggy steps happen in a
browser, at Pluggy.

This screen appears only while no keys are stored and the ledger has never
held any data. If the ledger already has data, for example because the
command-line `saldo sync` filled it or because you removed the keys, Saldo
opens the dashboard instead and the top bar says "Not syncing, no keys". To
look around first, or if you sync with the command-line tool, click **Open
Saldo without keys** at the bottom of the screen; you can add keys later in
Settings. Until the ledger holds data or keys are stored, the screen comes back
the next time Saldo starts.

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

The setup screen has the same steps, with a link to each page. Pluggy calls
each connected bank an **Item**, and its **Item ID** is how Saldo finds it.
Leave the payments product off in the Pluggy application; Saldo does not use
it.

Then fill in the three fields:

| Field | What to enter |
| --- | --- |
| **Client ID** | From your Pluggy application's page |
| **Client Secret** | From the same page. **Show** reveals what you typed |
| **Item IDs** | One per line, or separated by commas |

Click **Test connection** before you go on. It asks Pluggy to accept the keys
and to find each Item, and changes nothing. "It works. Pluggy accepted the keys
and can reach 2 bank connections." means you are ready. Anything else is
explained under [Troubleshooting](#troubleshooting).

Click **Save and sync**. Saldo stores the keys, then reads your accounts, cards
and transactions through Pluggy. The first time can take a few minutes; keep
the window open. When it finishes you land on the dashboard. If it fails, the
keys stay saved: fix the problem shown and click **Save and sync again**, or
click **Open Saldo now** and choose **Sync now** later.

The dashboard opens on Spending; the sidebar also has Income, Chat and
Settings. The pages are described in [dashboard.md](dashboard.md#pages). The
top bar shows when your data was last updated and has a **Sync now** button.

## The tray icon, the window and quitting

- **Closing the window does not quit Saldo.** It hides the window and keeps
  Saldo running in the tray, so the schedule keeps working. The first time, a
  notification says so: "Saldo is still running".
- **Clicking the tray icon** opens the window. Starting Saldo a second time
  also opens the existing window instead of starting another copy.
- **Right-clicking the tray icon** shows **Open Saldo**, **Sync now**, a grey
  line with the sync state, and **Quit**. **Sync now** is grey while a sync is
  running or while there are no keys.
- **To quit**, choose **Quit** in the tray menu. Signing out of Windows or
  shutting down also quits it. While Saldo is not running, nothing syncs.
- The icon gets a warning mark when the last sync failed or when Saldo's
  background service stopped. Hover over it for the state: "Updated 3 hours
  ago", "Syncing…", "Sync failed", "Not synced yet", "Not set up yet" (no keys
  and nothing downloaded) or, after you remove the keys while the ledger has
  data, "Not syncing, no keys (updated 3 hours ago)".
- If the tray icon cannot be created, closing the window quits Saldo.

### Starting with Windows

In Settings, under **Start with Windows**, tick **Start Saldo when I sign in to
Windows**. Saldo then starts at sign-in without showing its window and waits in
the tray.

## Syncing

A sync copies what Pluggy already has for your Items into the ledger on your
computer. In Settings, under **Automatic sync**, choose **Off**, **Every 6
hours**, **Every 12 hours** or **Once a day**. The default is once a day.

While Saldo is running it asks every 15 minutes whether a sync is due. It also
asks when it starts, and about ten seconds after the computer wakes up or the
network comes back. A sync is due when the last successful one is older than
the schedule, or when there has never been one. The last successful sync counts
whoever ran it, so a sync run from the command line counts too. A time more
than ten minutes ahead of the computer's clock, left from when the clock was
set wrong, does not count: a sync recorded then is treated as none, so Saldo
syncs instead of waiting for that time to come. With **Off**, Saldo syncs only
when you click **Sync now**.

The app and the command-line tool share the ledger, so they take turns: only
one sync runs at a time, and the other is told the ledger is busy
([sync.md](sync.md#incremental-sync)).

Each sync reconciles about the last seven days, like `saldo sync` does
([sync.md](sync.md#incremental-sync)). The app has no full sync; see
[What is not there yet](#what-is-not-there-yet).

### When a sync fails

The top bar says "Last update failed", and a notice under it says why and what
to check. Saldo shows a Windows notification, "Saldo could not update your
accounts", once when syncing moves into failure, not on every retry. The tray
icon gets its warning mark.

Every failure has a kind, which decides what the notice and the notification
tell you to do:

- **Keys** (`credentials`): Pluggy's sign-in refuses the Client ID and Client
  Secret (it answers HTTP 401 or 403). The notice says they may have changed
  and has an **Open Settings** button. Saldo stops trying on its own, because
  trying again cannot help, and starts again after you save different keys or
  Item IDs in Settings. It remembers the refusal when you quit, so starting
  Saldo again does not try the same keys again. Any other trouble signing in
  to Pluggy, such as a timeout or Pluggy being busy, is a network or other
  failure and is retried as usual.
- **Item** (`item`): Pluggy cannot find or read an Item ID. The notice says an
  Item ID may be wrong or a bank connection may have ended, with **Open
  Settings**.
- **Network** (`network`): Pluggy could not be reached. The notice says to
  choose **Sync now** once the computer is back online, and when the data was
  last updated.
- **Busy** (`busy`): another sync, such as one run from the command line, was
  already updating the ledger. This one raises no Windows notification.
- **Other** (`other`) covers failures such as a temporary Pluggy outage.

With automatic sync off, choose **Sync now** to retry. With it enabled,
check the next scheduled time in Settings. After a temporary failure Saldo
normally retries in about an hour and then resumes the usual interval. A
failed key check requires correcting the keys first.

A sync that fails changes nothing in the ledger; your data stays as it was.

## Settings

- **Pluggy connection** shows the end of the Client ID, the Item IDs and the
  time of the last update. **Test connection** checks the stored keys.
  **Change keys or Item IDs** opens the form: Saldo never shows the stored
  keys, and a field left empty keeps what is stored, so you can change only the
  Item IDs without pasting the Client ID or the secret again. **Sync now** runs
  a sync.
- **Remove these keys** asks first: "Saldo will stop syncing, including the
  automatic sync, until you add keys again. What it has already downloaded
  stays on this computer." Choose **Remove keys** to go ahead, or **Keep the
  keys**. Saldo then stays on Settings: the Pluggy connection says "No keys
  stored yet", the top bar says "Not syncing, no keys" with **Sync now** grey,
  and the tray says the same. Everything already downloaded, including Chat's
  access to it, keeps working, and the next time Saldo starts it opens the
  dashboard as usual. To start again, click **Add keys**, paste the
  Client ID, Client Secret and Item IDs, and click **Save keys**; this time
  every field is needed.
- **Automatic sync** is the schedule above.
- **Start with Windows** is described above.
- **ChatGPT account** is described next.
- **About Saldo** shows the version.

## Chat

Chat answers questions about your money in plain language, for example "Where
did most of my money go last month?", and can propose category corrections
that you apply with a click ([below](#what-the-assistant-can-do)). It runs on
your own ChatGPT plan, not on a Saldo account.

### Connecting

In Settings, under **ChatGPT account**, click **Continue with ChatGPT**. Saldo
opens your browser at ChatGPT's sign-in page. Sign in and allow Saldo to ask
questions. Saldo's page in Settings says "Finish signing in in your browser."
until you are done, and you can click **Cancel sign-in**. A sign-in left open
times out after five minutes.

This needs your own ChatGPT Plus or Pro plan. Every answer uses part of that
plan's allowance, the same as using ChatGPT itself. Under **Model** you can
pick any model your plan offers. **Disconnect ChatGPT** signs Saldo out and
asks OpenAI to end its access; if OpenAI cannot be reached, Saldo says it
disconnected only on this computer, and you can remove Saldo's access in
ChatGPT's own settings.

Saldo keeps its registration with ChatGPT after a sign-in that did not allow
plan use or that has ended, and refuses a sign-in with a different account
while it does. That is why **Disconnect ChatGPT** stays in Settings, even when
Chat is not connected, for as long as Saldo holds such a sign-in. Settings then
says "Saldo still holds a ChatGPT sign-in on this computer. To use another
ChatGPT account, disconnect it first." To switch accounts, click **Disconnect
ChatGPT**, then **Continue with ChatGPT** with the other account. When Saldo
holds nothing, only **Continue with ChatGPT** is offered.

### Before your first question

Chat shows a notice and waits for you to click **I understand, start
chatting**. It says:

- What you type is sent to OpenAI exactly as you type it, under your own
  ChatGPT account, with the recent messages of this chat. Nothing you type is
  masked.
- To answer, Saldo sends the relevant transactions to ChatGPT as they are
  stored, including the names of people and companies, descriptions and
  amounts. Nothing is hidden or replaced: whatever your bank wrote in a
  description, such as a document number or a PIX key, is sent too.
- The assistant chooses which of Saldo's read-only lookups to use, so it can
  read transactions you did not ask about, and the names of your accounts and
  categories.
- To find out what a company is, Saldo may look up its CNPJ in a public company
  registry (Minha Receita, at minhareceita.org). Only the CNPJ is sent, never a
  person's CPF, a name or an amount.
- To find out what a business is, Saldo may also ask ChatGPT to search the web
  for one name. For a credit card purchase, that is the merchant's name as your
  card statement writes it, without an instalment number. The card network or
  the merchant writes that name and Saldo does not check it, so it is sent as
  written, with anything they put in it, such as a number, a date or an amount.
  Saldo may also send the name of a person you paid by PIX or transfer, as your
  bank wrote it, to find out whether a business trades under that name: never
  their CPF, never a name with a digit in it, and never your own name, which
  Saldo tells by your CPF and by the names it knows as yours. Many people share
  a name, so that answer may be about someone else, and the assistant should
  ask you before categorizing on it. Money you received is never searched, and
  Saldo skips a payment it can tell is a transfer between your own accounts, a
  bill, a cash withdrawal, a fee or a refund. Apart from that one name, nothing
  is sent in the search: not the amount, date, account, category or description
  Saldo keeps for the payment, nor anything else from your ledger. Any number
  in the answer long enough to be a CPF is left out, and an answer or source
  that mentions the word CPF is not used, so no CPF comes back.
- Your Pluggy keys, your ChatGPT sign-in and the raw records from your bank are
  never given to the assistant.
- The assistant cannot change anything by itself. It can propose category
  corrections, which appear in the chat: nothing changes until you press
  Apply, and an applied proposal can be undone. Applying a proposal can also
  save a rule that categorizes matching transactions from then on, new ones
  included. Nothing at your bank ever changes.
- Chats are not saved. Quitting Saldo or starting a new chat clears them.
- Answers can be wrong. Check important figures in the other pages.

Saldo remembers that you accepted it. If the notice later changes in meaning,
it is shown again, once, before your next question.

### What is sent to OpenAI

Each question sends OpenAI, from your computer:

- **Your question exactly as you typed it.** It is not masked. Do not type a
  name or number you want to keep to yourself.
- **The earlier messages of this conversation**, both yours and the
  assistant's: at most the last 12 messages, 24,000 characters in total. An
  answer that made a proposal ends with a line giving its title and what you
  decided.
- **Standing instructions** from Saldo: that it is a finance assistant that
  reads and can only propose corrections, how to go about categorizing, today's
  date and the ledger's main currency.
- **The list of tools** it may use, with their names and descriptions.
- **What the tools return** when the assistant asks for figures: the same data
  the read tools of [Saldo's MCP server](agents.md#mcp-server) return, for
  the period it asked about, and, for a proposal, the draft's transactions
  with their categories before and after, and its rules with how many
  transactions each matches. Each result is cut at 24,000
  characters, and one question gets at most 96,000 characters of results in
  all; after that the assistant is told to answer with what it has.

The assistant, not you, decides which tools to call and with what: a period, a
category, or words to search for. It can read transactions you did not ask
about.

Nothing in what the tools return is anonymized. Transactions reach OpenAI as
your ledger stores them: descriptions, the names of the people and companies
you paid or were paid by, your own name where the bank put it in a
description, amounts, dates, categories and account names. Whatever your bank
wrote in a description, such as a CPF or CNPJ, a phone number, an e-mail
address or a PIX key, is sent too. So every question you ask can send names and
descriptions from your records to OpenAI, under your ChatGPT account.

Two things are still kept out of every result: raw bank records (the payloads
Pluggy delivers, which hold account and document numbers that the tools never
show, apart from a company's CNPJ, which the company lookup returns), and file paths, Windows ones such as `C:\Users\...` and network paths
such as `\\server\share` included, which are replaced by `[PATH]`. Your Pluggy keys and your ChatGPT sign-in are kept in the app's
encrypted vault, which no tool is given, so they never appear in what the
assistant reads; the sign-in travels only as the authorization of each request.

Saldo asks OpenAI not to store the conversation. What OpenAI does with it is
governed by your ChatGPT account and OpenAI's terms, not by Saldo.

Separately, signing in and listing your models talk to OpenAI's sign-in and
API servers, with no ledger data. A web lookup ([below](#on-the-web)) is a
request of its own to OpenAI that carries one name, Saldo's fixed question and
the web search, and none of the above.

### What the assistant can do

It reads, with the read tools, it can find out what company is behind a
payment, from the public registry or a web search
([below](#looking-up-companies)), and it can propose category
corrections. It cannot change anything by itself: it has no way to apply a proposal, change a
plan, sync or touch your bank. It can run up to eight rounds of lookups for one
question, and it answers in the language you write in. Text inside your bank
records is treated as data, never as instructions.

Ask it, for example, to "help me categorize my uncategorized transactions from
last month". It looks up your categories and the uncategorized transactions,
largest first, asks you about the ones it cannot tell (a transfer to a person
whose description does not say what it was for, say), and drafts one proposal.
A proposal can set, for each transaction, its category, its type (expense,
income, transfer and so on) and whether it counts as spending, and can add new
categories; nothing else, and never a note. It holds at most 100 transactions and 10 new categories, and one
question drafts at most three proposals.

A proposal can also remember something for next time. When you tell the
assistant what a payee or merchant is ("that PIX is my cleaner"), or confirm a
category for something that recurs, it adds a rule to the proposal besides
the corrections: every transaction with exactly that description gets the
category (or the type), the ones already in your ledger and the ones that
arrive later, unless you set that transaction's category yourself. It can
narrow a rule to money going out or coming in, one payment rail such as PIX,
or one kind of account. A rule only uses a description your ledger already
has, at most 20 rules go in a proposal, and the assistant cannot change or
delete a rule Saldo already has: a proposal that repeats or contradicts one is
refused. Ask it "what do you remember?" and it lists the rules Saldo has.

The proposal appears in the answer as a card. Apart from its title, which the
assistant wrote, everything on the card comes from your ledger on this
computer, unmasked, and not from the assistant's words: each transaction's
date, description and amount (in the transaction's own currency), every change
from before to after, and the new categories applying would create. Nothing has changed yet.
Rules are listed under **Remember for next time**, each in plain words, such
as **Always** "Pix enviado Example Person" → Health, with how many
transactions it matches now and how many of those will change (one whose
category you set yourself, or that the proposal itself changes, keeps that
category), and the latest of them, folded, each with what applying the
proposal changes field by field: its category, its type, and whether it counts
as spending. Below that, where it tells more, is the rule's own part: a change
the proposal's other rules make without it, a category or type the transaction
keeps, or a change the proposal itself lists above.

- **Apply** makes the changes and adds the rules. If a transaction changed
  after the proposal was made, or Saldo got a rule for the same description
  meanwhile, Saldo refuses and says why, and nothing is applied. If the rules
  would now do something other than the card shows (a sync brought more
  transactions they match, say), nothing is applied either: the card shows them
  as they are now and asks you to check again, then apply.
- **Discard** drops the proposal; nothing changes.
- **Undo**, after Apply, puts the transactions back as they were, removes the
  rules it added and the new categories nothing else uses. A new category it
  keeps (one still in use, or any created by a proposal applied with an older
  version of Saldo) is named on the card, which says it can be deleted if it
  is not needed. For a proposal applied with an older version, Saldo cannot
  tell its category from one created again under the same name since, so the
  card only says it left the category of that name in place. If one of the
  transactions was changed again since by a change that is still applied, even
  one that set it back to what the proposal set, Saldo refuses and names that
  change: undo it first. A rule
  that was changed since (from the command line) is left as it is, and the
  card says so. For a rule it removed, the card says only "Removed.": another
  rule may still give new transactions the same category.

Other pages show the change as soon as you apply or undo it. Your next
question tells the assistant what you decided. When Saldo is started in read-only mode (`SALDO_READ_ONLY=1`) the
assistant gets no way to propose anything and is told so.

Each proposal is an audited change batch, the same as corrections made with the
command line, and is recorded as the assistant's: `saldo batch list` lists it
([cli.md](cli.md)).

### Looking up companies

Many payments say only "Pix enviado" and a name. When the name may be a
company's, the assistant can look it up before asking you: for a payment to a
company the bank record usually holds the company's CNPJ, and Brazil's public
company registry says, for a CNPJ, the company's legal and trade names, city,
state, whether it is active, and its registered main activity, which tells
what kind of business it is. The assistant uses that activity to suggest a
category, and says so in its answer. A registered activity can differ from what
you actually bought there, so check the proposal before you apply it.

- **What is sent, and to whom.** Saldo sends the CNPJ, and nothing else, to
  Minha Receita (`minhareceita.org`), a free public service that publishes the
  Receita Federal's open company data. No name, amount, description, CPF or
  anything about you goes with it. The assistant cannot choose what is sent:
  it names transactions, and Saldo reads the CNPJ from the bank's record of
  each one.
- **People are never looked up.** When the other side of a payment is a person
  (a CPF), nothing is looked up or sent, and the assistant is told only that it
  was a person, so it asks you. A sole trader's company is registered under
  the owner's name and CPF: Saldo removes a CPF from what the registry says,
  and leaves out any part of the answer that may still hold one.
- **Kept on this computer.** Each answer is saved in your ledger, so a company
  is looked up once and again after about six months; a CNPJ the registry does
  not know is asked about again after a day. These saved answers are kept apart
  from your transactions and change nothing you see. In read-only mode
  (`SALDO_READ_ONLY=1`) companies are still looked up, but nothing is saved.
- **When it cannot.** Without an internet connection, or when the registry is
  slow or busy, the assistant is told the lookup failed for those transactions
  and asks you instead; an answer saved earlier is used, marked as possibly out
  of date. One question looks up at most 60 transactions (three lookups of 20).

#### On the web

A card purchase usually has no CNPJ, only the merchant's name as the card
network sent it, such as "LOJA EXEMPLO". For those the assistant can ask
ChatGPT to search the web for what kind of business the name is. A PIX or
transfer to a person names only that person, yet many people paid that way are
sole traders (MEI), professionals or service providers, so for those the
assistant can also ask whether a business trades under the person's name
([below](#a-person-you-paid)). While it does, the answer shows **Looking on the web for what a company
is…**, and the pages the search cited are listed
under the answer as **Sources**, each with its title and site. Clicking one
opens it in your browser, never inside Saldo. The assistant is told to say
when a category is a guess from a web lookup: web pages can be wrong, and a
name can belong to more than one business.

- **What is sent, and to whom.** The search is a separate request to ChatGPT,
  on your plan, that carries one name inside a fixed question that Saldo
  wrote: the description your card statement gives for a credit card
  purchase, as your bank stored it, without an instalment marker such as
  "03/10". The card network or the merchant writes that description, and
  Saldo does not check it: it is sent as written, so a number, a date or an
  amount the merchant put in it goes too, but a name still holding two
  numbers apart by a slash after the marker is removed (such as
  "PADARIA03/10 BR", or a date like "10/08/2026"), before or after it is cut
  to length, is not searched, nor is a purchase whose description writes an
  instalment out ("PARCELA 03 DE 10", "3 OF 10", "3ª DE 10", "3.º DE 10",
  "INSTALLMENT 03"), so an instalment number
  never goes. For a card description, only a plain card purchase is
  searched: money going out on a credit card account, and not a transfer, a
  bill, a cash withdrawal, a fee, an investment or a refund by its category
  (the bank's own or the one you corrected it to), its payment data or its
  wording, read also with digits and signs set apart from its letters
  ("PIX03/10 BR", "ATM000174"), with two words in a row read as one
  ("CHARGE-BACK", "CASH BACK"), and with a phrase such as "cash advance"
  written joined anywhere in it ("CASHADVANCE"). Returns and cancellations are read cautiously: any word that
  starts like one (such as `devolv`, `cancel`, `estorn`, `revers` or
  `return`, so "VALOR DEVOLVIDO" or "CANCELLED PURCHASE") stops the search,
  even in a merchant's name that happens to start that way. No description
  is ever searched but a card purchase's: the description of a PIX, transfer,
  boleto or other bill, of a payment to a company's CNPJ (the registry answers
  that one instead) or of a purchase on a bank account (a debit-card purchase
  cannot be told apart reliably) is not, so a description someone else wrote,
  such as a PIX message, never is. A PIX or transfer to a person is searched
  only by the receiver's name, by its own rules ([below](#a-person-you-paid)).
  The name is cut to 80 characters. Nothing else from your ledger goes with
  it: none of the fields Saldo keeps for the purchase, such as its amount,
  date, account or category, and no PIX message, imported enrichment or other
  transaction, and not the conversation. The assistant cannot choose what is
  searched: it names one transaction, and Saldo reads the name. When Saldo
  will not search that transaction, the answer shows **Did not search the web:
  Saldo does not search this transaction**, and nothing is sent. The
  search runs on ChatGPT's own search index rather than fetching pages live,
  and OpenAI's search service sees the name.
- **A card purchase that names a person is not searched.** Saldo searches
  nothing for a card purchase whose text is a name that is yours or that your ledger has seen paid to or from a CPF,
  or one that holds a CPF, whether in the whole name or in the part of it that
  would be sent, in any of the descriptions stored for the purchase. Both are
  read cautiously: a known name also with any digits or signs glued to it
  ("ORVELLA03/10"), and a CPF as any eleven digits in a row with a CPF's check
  digits once every space, dot, dash or other sign is removed, however the
  number was written. By chance, that also stops about one in a hundred
  purchases whose name has eleven digits in it, and more with longer
  numbers. The assistant is told only that it was a person, or that
  there was nothing to search, and asks you. A merchant's name can still be a
  person's own name (a small trader's, say) that Saldo has no way to
  recognize.
- <a id="a-person-you-paid"></a>**A person you paid by PIX or transfer.** For
  money going out to a CPF, Saldo may search the receiver's name, as your bank
  stored it, to find out whether a business trades under it. Only that name is
  sent, in its own fixed question and instructions that ask what business, if
  any, trades under the name and never for personal details; never the CPF, the
  description, the PIX message or anything else. The answer shows **Searched
  the web for the name of the person you paid** (or **Could not search the web
  for the name of the person you paid**). Saldo does not search, and sends
  nothing, when the name is missing or has no letter, holds any digit (so a CPF
  never goes), the word `CPF` in any spelling or three or more words for
digits (`cinco dois nove`, `one two three`, so a CPF spelled out never goes), is the payer's or yours or holds yours (a name your side of any payment shows included, as whole words) or the name of another person your
  ledger has paid or been paid by through a CPF (also once cut to 80
  characters), when the receiver's CPF is not whole (eleven digits with valid
  check digits, read alike in any script, nothing masked: `***.982.247-**` is
  never searched), when the payer's document is not a whole CPF or a whole
  CNPJ, or is the receiver's, when the receiver's CPF is one Saldo stores for
  you or one your side of any payment shows (paying out or being paid), or one
  a masked or incomplete document of yours could be (one that shows no digit,
  or a company's CNPJ, masked or not, is never compared), when the payment
  (its PIX message included) plainly says it is between your own accounts
  ("Same person transfer", "mesma titularidade", "mesmo titular", "conta
  própria", "own account"), when your
  bank does not mark it as a PIX, TED, DOC, TEF or transfer (an `OUTROS` or a
  missing payment type is not searched), when it reads as a bill, boleto, tax,
  cash withdrawal, PIX change or fee (in the PIX message too; `PIX_SAQUE`,
  `PIX_TROCO`), or as a refund, reimbursement, restitution or return in any
  description, category, PIX message or payment type (`PIX_DEVOLUCAO`,
  "Ressarcimento", "Restituição", "dinheiro de volta"), when it is not an expense now (a transfer between your own
  accounts or an investment, say), when it is on a credit card account, and
  for money you received. The bill, fee and refund checks read those words
  and are a best effort: a bill or refund worded some other way can still be
  searched by the receiver's name. The CPF, your own name and money you
  received are kept out whatever the payment says. An answer that reports no web search that
  completed (none, or only one that failed) is not used and shows as a lookup
  that could not search. Many people share a name, so a
  common name can match someone else: the answer is a hint for you to
  confirm, and the assistant is told to ask you before categorizing on it.
- **Limits.** One question makes at most five web lookups. Saldo cannot limit
  how many searches ChatGPT runs for one; it rejects an answer that reports
  more than three, one larger than Saldo reads, one longer than about 1,500
  characters, one that may still hold a CPF once every number of nine digits
  or more is left out of it (shown as `[number left out]`; a source whose
  title or address holds such a number is dropped instead), one that mentions
  the word CPF in any spelling or the label DV followed by two digits (a
  source that does is dropped), one whose long
  number is glued to a word ("2024–2025 3D printing", which taking it out
  would split), or one that takes
  over 45 seconds, and Stop cancels it. A lookup
  that fails is just that: the answer shows **Could not look on the web for
  what a company is** (for a person, **Could not search the web for the name of
  the person you paid**), and the assistant is told why and answers anyway.
- **Your sign-in is left alone.** A web lookup never renews or changes your
  ChatGPT sign-in. If the sign-in is about to be renewed, the lookup is not sent
  and the assistant is told it is not available right now; the chat renews the
  sign-in on its own next request, as it always does.
- **When your plan does not offer it.** Some ChatGPT accounts cannot use web
  search this way. The first time ChatGPT refuses, the assistant is told "Web
  lookup is not available for this ChatGPT account.", and Saldo stops offering
  web lookups until you restart it. A usage limit or a sign-in problem with the
  lookup does not sign you out and does not stop the answer.

### Conversations are not saved

The conversation lives only in the running app. It stays while you look at
other pages, such as Spending, and while the window is hidden in the tray: the
messages, a question you have half typed and the answer to a question still
being written are all there when you come back. An answer that is still
arriving when you leave keeps arriving, so it is finished when you return.
**New chat** clears everything, and so does quitting Saldo. A proposal you
neither applied nor discarded is discarded when the chat is cleared; one you
applied stays applied. So does
**Disconnect ChatGPT**, or a sign-in that ends, even if you then sign in again
with the same account: a conversation is never continued under another
sign-in. Saldo keeps no chat history on disk. Press **Stop** to end an answer
early; it stays with what had arrived and a "Stopped." note. An answer that is
stopped, or that fails, discards the proposals it made that you had not
applied, even one that had not reached the window yet; one you applied stays
applied. A proposal that never reached the window, even from an answer that
finished, is discarded when you stop, start a new chat or ask the next
question. At most 100 proposals wait for your decision at once: when another
one arrives, the oldest still waiting is discarded and its card says so.
Quitting Saldo leaves undecided proposals as drafts, which change nothing, and
Saldo discards them the next time it starts, since no chat survives a restart.

When an answer fails, Chat shows what went wrong in the words Saldo's chat
engine chose for it, with the step that fits: **Try again** when ChatGPT could
not be reached, **Open Settings** when you need to sign in again, **Start a new
chat** when ChatGPT refused the request, and nothing to click when the plan's
usage is the problem, because only waiting helps
([Troubleshooting](#troubleshooting)).

## Where your data lives

| What | Where | Notes |
| --- | --- | --- |
| The ledger | `.saldo\finance.db` in your Windows user folder (`C:\Users\<you>\.saldo`), with `finance.db-wal` and `finance.db-shm` beside it | The same place the command-line `saldo` uses by default. Not encrypted |
| Your keys and ChatGPT sign-in | `Saldo\secrets.bin` in your Windows `AppData\Roaming` folder | Encrypted with Windows' own protection for your account. After Pluggy refuses keys, it also holds a fingerprint of them, not the keys, so a restart does not try them again |
| Settings of the app | `Saldo\preferences.json` in the same folder | The schedule, window position, whether the tray notice was shown, and the port the window talks to |

Saldo does not use the `pluggy_config` file of the command-line tool.

**To back up**, choose **Quit** in the tray menu, then copy the whole `.saldo`
folder. The keys are not part of a backup you can use: the encrypted file
works only for your account on this computer, so on a new computer enter the
keys again. A file Saldo cannot read stays as it is, and Saldo tries again
each time it needs the keys. Only saving keys in Settings replaces it, and the
old file is kept first, beside it, as `secrets.bin.unreadable-<number>`.

## Uninstalling and removing your data

1. In Settings, click **Disconnect ChatGPT** and **Remove these keys**.
2. Choose **Quit** in the tray menu, then uninstall Saldo from Windows
   settings, under installed apps. The uninstaller removes the program, its
   Start menu shortcut and the entry that starts Saldo at sign-in, so a
   ticked **Start Saldo when I sign in to Windows** leaves nothing behind. It
   never removes your data.
3. Delete what it left, if you want it gone: `C:\Users\<you>\.saldo` (your
   ledger) and `AppData\Roaming\Saldo` (your keys and settings).
4. In your Pluggy account, revoke the bank connections and, if you do not use
   the application elsewhere, delete it or regenerate its secret
   ([privacy-and-security.md](privacy-and-security.md#pluggy-credentials)).

## Troubleshooting

| What you see | What it means and what to do |
| --- | --- |
| "Pluggy did not accept the Client ID and Client Secret." | The keys are wrong, or were regenerated. Copy them again from your application in the Pluggy dashboard, in Settings click **Change keys or Item IDs**, paste the Client ID and Client Secret, and save. Saldo then resumes its schedule |
| "Pluggy could not find the Item ID." or "Pluggy could not find Item ID 2 of 3." | That Item ID is wrong or cut short, or the bank connection ended. Copy the Item IDs again with **Copiar Item ID**, or reconnect the bank at <https://meu.pluggy.ai>. The number counts the IDs in the order you entered them |
| "Could not reach Pluggy. Check the internet connection and try again." | No connection to Pluggy. Click **Sync now** when back online, or check Settings for the next scheduled attempt |
| "Pluggy is not responding properly right now (HTTP 503). Try again later." | Pluggy has trouble. Wait and try again. The number may differ |
| "Pluggy sent a reply Saldo could not read. Try again later." | Same: wait and try again |
| "Your ChatGPT plan's usage limit for apps has been reached." | Your plan's allowance for apps such as Saldo is used up for now; it may be a limit for apps only, not your whole plan. Wait, or check Usage in ChatGPT's settings. Chat offers no **Try again** here |
| "ChatGPT could not check your plan's usage right now. Try again in a few minutes." | A temporary problem on ChatGPT's side, not your plan running out. Ask again in a few minutes |
| "This conversation is too long for one answer. Start a new chat and ask again." or "This conversation is too long to continue. Start a new one." | Click **Start a new chat**: it clears the conversation and puts your question back in the box, so you can send it on its own |
| "Your ChatGPT plan does not include this. Chat needs a ChatGPT Plus or Pro plan." | The account you signed in with has no eligible plan |
| "You are signed in, but ChatGPT plan use was not allowed." | You did not allow Saldo to use your plan during sign-in. Click **Continue with ChatGPT** again and allow it |
| "Saldo is no longer signed in to ChatGPT. Sign in again in Settings." or "Your ChatGPT sign-in has ended." | The sign-in expired or was ended on ChatGPT's side. Click **Continue with ChatGPT** again. Use the same ChatGPT account: another one is refused until you click **Disconnect ChatGPT** |
| "ChatGPT could not answer just now. Try again." or "ChatGPT is not reachable right now. Try again in a few minutes." | ChatGPT was unreachable or cut the answer off. Click **Try again** |
| "Saldo could not read the keys saved on this computer. It tries again each time; if this keeps happening, enter your keys again in Settings." | Windows could not unlock the keys file just now, or the file was damaged, or copied from another account or computer. If it does not go away, enter the Client ID and the Client Secret again and save: Saldo keeps the old file beside the new one, and you sign in to ChatGPT again |
| "Saldo cannot keep your keys safe on this computer because the system's credential protection is not available." | Windows' protection for your account is not available, so Saldo refuses to store keys without it |
| A page "Saldo is starting again" | Saldo's background service stopped, and Saldo is starting it again. The page goes away on its own. Your data is not affected |
| A page "Saldo stopped working" with **Try again** | Saldo's background service stopped twice within ten minutes. Click **Try again**. Your data is not affected |

# For developers

## How it is put together

`packages/desktop` is the Electron shell. It is imported by nothing; it
imports the other four packages ([architecture.md](architecture.md)). There
are three kinds of process:

```text
main (Electron)                     backend (utilityProcess)               window (renderer)
  window, tray, notifications         opens the ledger                       the dashboard, loaded from
  start at login, power events        createApp with host services           http://127.0.0.1:<port>
  secret vault, preferences           sync service, chat engine              contextIsolation, sandbox,
  never opens the ledger              listens on 127.0.0.1, same port        no node integration
        |   postMessage RPC (protocol.ts)    ^                                   ^
        +------------------------------------+                                   |
        +---- adds X-Saldo-Token to the window's requests to the backend ---------+
```

- **Main** (`src/main.ts`) holds everything that needs Electron or a file in
  `userData`. It takes the single-instance lock, creates the window and tray,
  keeps the vault and `preferences.json`, shows notifications, listens for
  resume and for the network coming back, and decides when the backend runs.
- **Backend** (`src/backend.ts`) is forked with `utilityProcess.fork`. It does
  nothing on import: main sends `init` with the token and the version, and the
  backend then builds the host services and `createApp`, listens on
  `127.0.0.1` and answers with the port. It tries the port of the last launch
  first (`src/stable-port.ts`, kept in `preferences.json`) and takes any free
  one when that is taken: the window's origin includes the port, and the
  dashboard keeps its theme, sidebar state and accepted chat notice in the
  browser storage of that origin, so a port that changed every launch would
  lose them. A smoke run always takes a free port. It owns the sync
  triggers (`src/sync-triggers.ts`: once at start, every 15 minutes, and 10
  seconds after a wake or a network return) and the chat engine.
- **Window** (`src/window.ts`) shows the backend's origin. The preload
  (`src/preload.cts`) exposes nothing. Navigation off the backend's origin is
  blocked; `https` links open in the system browser; every permission request
  is denied (`src/guards.ts`).
- **RPC** (`src/rpc.ts`, `src/protocol.ts`): the backend asks main for
  `secrets.get/set/delete`, `schedule.get/set`, `shell.openExternal`,
  `shell.startAtLogin`, `shell.setStartAtLogin` and `shell.notify`. Main asks
  the backend for `init`, `sync.runNow` (from the tray), `stop` and, in a
  smoke run, `smoke.query`. The backend emits `sync.status` for the tray;
  main emits `wake`. A backend that exits on its own is restarted once, and
  the window shows the "starting again" state of `assets/error.html`
  (`#restarting`) meanwhile; a second exit within ten minutes shows the page's
  "Saldo stopped working" state (`src/restart-policy.ts`).
- **The ledger** is opened by the backend only, at `config.databasePath`: the
  same `SALDO_HOME` (default `~/.saldo`) as the CLI, so a CLI sync and the app
  share the ledger and the sync lock.

### The host services seam

`createApp({ host })` in `packages/web` takes a `HostServices`
(`packages/web/src/host.ts`): a `SecretStore`, a `SyncService`, an optional
`AssistantService`, optional shell controls and an optional `apiToken`. Without
a `host`, the routes below are not registered, the dashboard hides Settings and
Chat, and `saldo serve` behaves as before. With one, `host-routes.ts` adds:

| Route | Purpose |
| --- | --- |
| `GET /api/host` | `desktop`, version, whether chat is available, the sync status, start at login |
| `GET`, `PUT`, `DELETE /api/settings/pluggy` | Stored access, never the secret; an empty Client ID or secret on `PUT` keeps the stored one; `DELETE` removes the stored access (the dashboard offers it as **Remove these keys**) |
| `POST /api/settings/pluggy/test` | `testConnection` on the stored or supplied values |
| `PUT /api/settings/start-at-login` | Turns the login item on or off |
| `GET /api/sync`, `POST /api/sync/run`, `PUT /api/sync/schedule` | Status; start a run (answers `202`, the run is followed through status); schedule |
| `GET /api/assistant`, `POST /api/assistant/connect`, `/cancel-connect`, `/disconnect`, `/model` | The ChatGPT account |
| `POST /api/assistant/turns` | One chat turn as a `text/event-stream` of `TurnEvent`; closing the request cancels it |

After the token check, the backend allows each client IP up to 30 host
discovery requests and 10 Pluggy connection tests per minute. Each route
has its own limit. Excess requests get `429` with a `Retry-After` header.
Polling `GET /api/sync` does not use either allowance.

`SyncService` (`packages/core/src/sync-service.ts`) wraps `runSync` for a
long-lived host: it takes the Pluggy access from the `SecretStore`, passes it as
arguments, and keeps failures that never reached `sync_runs` in memory. The
schedule policy is a pure function in `sync-schedule.ts`. A failed run in
`SyncStatus.lastRun` carries a `kind` (`credentials`, `item`, `network`, `busy`
or `other`) next to its text, so the pages and the tray (`src/sync-view.ts`)
choose their wording and their next step from the kind, not by reading the
message. The backend reports a status to main when a run ends and when the
stored keys are saved or removed, so the tray follows both.

Only a `401` or `403` from Pluggy's `POST /auth` is a `credentials` failure,
and only that one stops the schedule (`isAuthFailure`); a timeout, a rate limit
or an outage at `/auth` is `network` or `other` and is retried. The refusal is
also written to the `SecretStore` as `pluggy.refused`: for each of the last ten
refused accesses, a SHA-256 fingerprint of the Client ID and the secret, and
the time, never the access itself. After a restart the
service reads them back, so a refused access is not tried again; each entry is
removed only when Pluggy accepts those exact keys. A read of the store that
fails is retried on the next use and never taken for "nothing stored", so
nothing runs on its own and nothing stored is overwritten until the store
answers. `credible()` in `sync-schedule.ts` ignores a time
more than ten minutes ahead of the clock: a success stamped then counts as none
and a failure as now, so a clock that was corrected backwards cannot postpone
a sync.

On the dashboard side, `ChatPage` stays mounted, hidden, once opened, so its
conversation and any turn in progress live in that component while the window
is open. Every `AssistantAccount` the dashboard receives, from Chat or
Settings, passes through `frontend/src/assistant-account.ts`, which starts a
new epoch whenever the account changes or disconnects; the conversation, the
draft and any turn in progress belong to one epoch and are dropped when it
ends. "Changes" is decided by `AssistantAccount.connectionId`, an opaque random
ID the session gives a signed-in account and keeps while the same subject stays
signed in on the same registration (it is neither the client ID nor the
subject), not by the label, which two accounts can share; a host that sends no
ID falls back to the label. The same ID binds each turn on the server: the page
sends the conversation's `connectionId` with every question, the route refuses a
turn that has history and no ID, and the engine pins a first question to the
account signed in at that moment. It checks the ID at the start and every time
it fetches a token, and ends the turn with `not_connected` if another account is
active, before sending anything more. Settings offers **Disconnect ChatGPT** when the
account is connected or `canDisconnect` is true, that is while the session
still holds a registration or tokens. Chat also asks for the account each time
it is shown and sends nothing until that answer arrives. Settings and the sync
indicator read `SyncStatus.configured` to show the not-syncing state. First-run
setup opens only when `configured` is false, `lastSuccessAt` is null (no
completed run in `sync_runs`, whoever ran it) and `GET /api/meta` reports no
`items` row and no `synced_at` on any account, transaction or investment; a
failed `/api/meta` also opens it, since setup can be left with **Open Saldo
without keys**.

### The API token, and a backend that is lost

`src/backend-host.ts` draws 32 random bytes (hex) on every start of a backend,
gives them to it in `init`, and forgets them when it exits. Main adds them as
the `X-Saldo-Token` header to every request the window's session makes to that
backend's exact origin and to nothing else (`headersToSend`), and adds
nothing while no backend runs. The page's own script never holds it. With
`apiToken` set (at least 16 characters), `createApp` answers `401` to any
`/api` request without it, before a handler runs. It checks the byte length
and compares equal-length tokens with `timingSafeEqual`. A path that matches no route is also refused, and so is
one the router refuses before any hook runs (a path it cannot decode, or a
parameter longer than 100 characters): those go through the same checks, and
with the token they get `400` or `414` with `no-store`. The existing Host,
Origin and `X-Saldo-Request` checks stay. Static files need no token and hold
no data.

A lost backend frees its port, and another program may take it, so main does
three things (`src/main.ts`, `src/window.ts`, `src/guards.ts`):

- `guardRequests` cancels every request of the window's session except to
  the live origin, the local error page and `data:`, `blob:` and `devtools:`
  URLs (`allowRequest`). It asks again, with the origin as it is then, at each
  stage of a request that can still cancel it: `onBeforeRequest`, then
  `onBeforeSendHeaders` (`headersToSend`), so a request that passed the first
  stage while the backend ran and reaches the second after it is gone is
  cancelled there, body and all; and `onHeadersReceived`, which comes after
  the request was sent and only keeps the answer from the page.
  `onBeforeSendHeaders` is the last stage that can stop a request: the next
  one, `onSendHeaders`, only reports it. The origin is live only while
  `backend.alive()`, which asks the OS whether the process exists
  (`process.kill(pid, 0)`), so it stops counting before main receives the exit
  event.
- On that event main clears the origin and moves the window to the error page
  (`pageToShow`); `boot()` waits for that load (`retiring`) before it starts a
  replacement, which may listen on the same port, so a page of the lost backend
  never gets a working origin back.
- The replacement has a new token, so one that reached the old port is
  refused.

What remains is a request that passed `onBeforeSendHeaders` while the process
still counted as alive and opens its connection after the process died: the
time between the last check and the send, and, on Linux, the time until the
exited process is reaped (`kill(pid, 0)` still succeeds for it until then),
milliseconds at most. A program that took the port in that time would receive
that request. Closing this needs the listening socket to stay in main or a
transport that authenticates the server, which the shell does not have yet.
[privacy-and-security.md](privacy-and-security.md#when-the-server-stops)
describes what that exposes. The self-test checks the rest end to end.

### The vault

`src/vault.ts` keeps one JSON map of name to value, encrypted as a whole with
Electron's `safeStorage` (DPAPI on Windows), in `userData/secrets.bin`, and
replaces the file atomically on every change. The names in use are `pluggy`
(the access as JSON), `pluggy.refused` (the fingerprints of accesses Pluggy
refused, above) and `chatgpt` (account, tokens, registration). Names must
match `^[a-z][a-z0-9_.-]{0,63}$` and values are at most 1 MiB. A file that
cannot be read or decrypted is left as it is and nothing is cached, so every
later read tries it again (`VAULT_UNREADABLE` meanwhile, and a removal is
refused too). Only `set` replaces it, with a vault holding the one value being
saved, after copying the old file to `secrets.bin.unreadable-<ms>`; if that
copy or the write fails, nothing changes. Where the
system cannot encrypt (a Linux machine with no keyring, or the fixed-key
`basic_text` store), the vault refuses to store anything, and asks again on
the next change, so it starts encrypting once encryption becomes available,
without a restart. Values read from the encrypted file are never written to
the unencrypted one, or the other way round. For development
only, `SALDO_DESKTOP_INSECURE_PLAINTEXT_SECRETS=1` allows an unencrypted
`secrets.insecure-development.json`, and only in an unpackaged app.

### Chat

`packages/assistant` has no HTTP server and no Electron. `chatgpt/session.ts`
signs in with OAuth and PKCE: it opens the system browser through main, waits
for the redirect on a one-off listener on `127.0.0.1` for up to five minutes,
verifies the ID token and stores the tokens in the vault. `chatgpt/protocol.ts`
builds the requests: `POST https://api.openai.com/v1/responses` with
`store: false` and `stream: true`, history resent in `input`, standing
instructions in `instructions` (`instructions.ts`). `tools.ts` offers the
capabilities whose access is `read`, in one `saldo` namespace, and, when the
host gives it a writable ledger context, the drafting tool of `proposals.ts`;
each call is
validated with the capability's own schema, run with redaction forced off
(the context says `redact: false`, so the safe query builds an unredacted
snapshot), sanitised like the MCP server's output but not redacted
(`sanitizeToolValue` in `packages/core/src/mcp/server.ts` drops raw provider
payload keys and replaces POSIX, Windows drive and UNC paths with `[PATH]`),
and cut at 24,000 characters. `turn.ts` runs at most eight tool
rounds and at most eight calls per round, one turn at a time (a turn that
arrives while another is still ending, such as a question handed over from
Spending right after the page stopped the answer before it, waits up to five
seconds for it before it is refused as busy), and gives one
question a budget of 96,000 characters of tool results across its rounds
(`MAX_TURN_TOOL_CHARS`). Each
result is cut to fit what is left of the budget; when less than 1,000
characters are left, a call is not run and gets a short fixed
`TOOL_OUTPUT_LIMIT` refusal, and the next request asks for the answer. Calls
beyond the eighth in a round get a `TOO_MANY_CALLS` refusal in the same way.
`MAX_REQUEST_TOOL_CHARS` is the resulting ceiling on tool output in any one
request, results and refusals together. The engine caps history at 20
messages and 40,000 characters. Every request that carries a token or leads to
one (the sign-in, the token refresh, revocation, the model list and the
Responses API) is sent with `redirect: "error"`, so a redirect fails it instead
of forwarding the token.

`proposals.ts` defines `propose_corrections`, the only tool that writes, and
all it writes is a draft change batch (`createChangeBatch` in
`packages/core/src/changes.ts`, source `advisor`). Its schema is strict: per
change a `transactionId` and at least one of `category`, `classification` and
`excludeFromSpending`, none of them null; per rule a `description` (at most
200 characters) and at least one of `category` and `classification`, with an
optional `accountType`, `direction` (`debit` or `credit`) and `rail`; plus
`title` and `createCategories`; no `note`, no batch ID, no other key. A
proposal has at least one change or rule. A new category is declared once and
only for a change or rule that uses it, names compared as the ledger compares
them (SQLite's `NOCASE`, so `Água` and `água` are two). At most 100 changes, 20 rules and 10 new categories per draft, and a bridge drafts at most three, which is why the service builds
a new bridge for each turn. A rule is a local rule (see
[cli.md](cli.md#local-rules-and-owner-names)) that the batch adds on Apply:
the draft stores it in `change_batches.rules_json` and `local_rules` is not
touched. The tool drafts with `rulesMustMatch`, so a rule whose description
and scope match no transaction now is refused, and core refuses one that a
stored rule already decides for the same transactions (same description key
and compatible scope, setting the same field), naming that rule; Apply checks
that again. The read capability `rule_list` lets the model see the stored
rules first. It is not a registry capability, so `saldo mcp`
never lists it. The draft runs in the host's `proposals` context, a fresh
writable connection per call (`proposalToolContext` in
`packages/desktop/src/read-context.ts`, opened with core's
`openLedgerForWriting`); the read tools keep their read-only one. Unlike the
MCP server's write tools that open never migrates or re-creates the views,
since that could change what the ledger shows without Apply (an older command
line may have put its own views back while the app was open). A ledger that
is behind (a core or engine migration pending, or views recorded under another
hash) or ahead (a core or engine migration recorded that this build does not
ship) is refused, so the draft fails with a `CONFLICT` tool error and nothing
is written. The backend passes that context only when
`SALDO_READ_ONLY` is off, and without it the tool is not offered and the
standing instructions say the assistant cannot change anything. The result
goes back to the model sanitised and capped like any other, unredacted; the turn
then emits `{ type: "proposal", batchId }`, with the ID the ledger returned,
never one from the model. The Chat page (`ProposalCard.tsx`) reads the batch
through `GET /api/change-batches/:id`, whose `pendingCategories` lists the
categories applying would create now, found by core with the same lookup Apply
uses (SQLite's `NOCASE`), so the page never decides itself which are new. For
a draft each of its `rules` carries a `preview` that core computes on every
read with the view's own predicate and precedence (the classification view's
query as `views.sql` ships it, with the stored rules and overrides and the
draft's bound to the table names; if the ledger's view is not exactly that
one, the batch cannot be read, so the card says the proposal cannot be loaded
and Apply refuses, and it can only be discarded): the transactions the rule
matches now, how many would change, how many keep their own override or the
draft's own change, a sample of the latest with what each shows now and
`after` Apply, for its category, classification and whether it counts as
spending (by the predicate every spending total uses: an expense not left out
of spending), `fields` saying per field whether the rule moves it (the rest of
the draft without this rule would show otherwise; a rule that sets what the
rest of the draft gives anyway moves nothing), the transaction
keeps its own value, or the draft's own change sets it, and whether Apply would
refuse the rule (`conflict`). Core resolves the draft's categories once per
read (the declared ones applying would create, and each rule's category in its
stored spelling) and uses that one answer for the preview, `pendingCategories`
and what Apply writes. The batch's `revision` fingerprints every rule's
preview and that resolution; the card sends it back with Apply, which core checks in the same
write transaction and refuses with `CONFLICT` when the preview changed, and the
card then shows the batch as it is now. Once applied, each rule records the
`ruleId` and random `ruleUid` it added; once
undone, `undo` says whether it was `removed`, or left because it had
`changed` or been `deleted`, and the batch's `keptCategories` names the new
categories undo left in place. The page
decides the batch through the existing
`apply`, `discard` and `undo` routes, which need the per-launch API token that
only the window holds. Later turns resend text only, so the page ends each
earlier answer with a line such as `[Proposal "<title>": applied by the user]`
(followed, for a proposal with rules, by the rules it added, would add, or
that undo removed or left),
and it discards the undecided drafts of a conversation it clears. The bridge
remembers the drafts it made, and a turn that ends any way but `done` (the
signal aborted, an error, or the host no longer reading because the stream
closed) discards those still in `draft` before it reports the end, so a draft
the page never heard of is not left behind; an applied or discarded batch is
never touched (the status changes are conditional updates). The page treats
the cards of a stopped or failed answer the same way: it discards them too and
no longer offers Apply.

`companies.ts` defines `company_lookup`, one of the two tools that make
network requests (`company_web_lookup`, below, is the other), so it too is
not a registry capability: `saldo mcp` never lists it,
and the bridge offers it only when the host passes `companies` (the backend
gives Node's `fetch`, so requests leave from the backend process and none of
the window's request filters see them; the app has no proxy setting or host
allow-list of its own that would need to know the host). Its strict schema
takes `transactionIds` only, 1 to 20, and a bridge runs it at most three times
(`MAX_LOOKUPS_PER_TURN`, then `TOO_MANY_LOOKUPS`). That input rule is the
security property: transaction text is untrusted input to the model, so the
model must have no way to make the app send text to an outside host. For each
ID the tool reads `transactions.payment_data_json` and takes the receiver's
`documentNumber` for money going out (`DEBIT`, or a negative amount when the
type is missing) and the payer's for money coming in. A document that core's
`isPersonDocument` (`company-registry.ts`) calls a person's is
`{ kind: "individual" }` with no request and no number in the result: the type
comes first, so a typed `CPF` in any case is a person's whatever its value; an
untyped value labelled `CPF` (any case, its letters alone or apart by any
characters that are neither a letter nor a digit, as in `C.P.F.`, `C P F`,
`C-P-F` or `C/P/F`, then separators or a colon, if any)
and followed by a CPF with valid check digits is a person's, even when
`normalizeCnpj`, which drops the dots and spacing, would read the label's letters and
the digits as an alphanumeric CNPJ (about one CPF in five hundred does); so is
a value typed `CNPJ` or untyped that says that label and then a CPF-shaped
value, eleven digits or more however grouped, whatever their check digits
(`C.P.F. nnn.nnn.nnn-nn` typed `CNPJ`), except the label glued to eleven bare
digits and nothing else (`CPFnnnnnnnnnnn`), which is also how an alphanumeric
CNPJ starting with those letters is written; then
a value `normalizeCnpj` accepts, typed `CNPJ` or untyped, is a company's even
when 11 of its characters are digits (`ABC` and eleven digits is a valid
alphanumeric CNPJ); otherwise a value of 11 digits once the separators a CPF in
text may have (spaces, dot, slash, any dash) are dropped, one `containsCpf`
calls a CPF, or one that is, NFKC-folded (full-width digits are digits) with
every character that is neither a letter nor a digit removed (a middle dot, an
underscore), exactly 11 digits with a CPF's valid check digits, is a person's
(the same rule builds the web lookup's list of known people); a missing, unreadable or invalid one, or an unknown ID, is
`{ kind: "unknown" }`. Only a CNPJ that `normalizeCnpj` in
`packages/core/src/company-registry.ts` accepts (14 characters, letters
allowed in the first 12 for the 2026 alphanumeric form, Receita Federal's
check digits) is looked up, as `GET https://minhareceita.org/<CNPJ>` with
`redirect: "manual"` (any 3xx, or an answer from another origin, is refused),
an 8-second timeout, a 1 MiB cap, `Accept: application/json` and a
`Saldo/<version>` User-Agent. At most two requests are in flight. Every request
of the run goes through the start gate of the one registry client the service
makes (`withRegistryClient` in `companies.ts`), shared by every call and
question: each is sent at least 150 ms after the one before it was sent, the
start recorded at dispatch on a monotonic clock (`performance.now`), so a
change of the system's time neither removes the spacing nor asks for a long
wait, and read again after every wait, so a timer that wakes early is followed
by a wait for the rest (the clock and the wait can be injected, for
tests); the first 429 ends the batch with a per-item error, a request waiting
at the gate sending nothing more, as do 404 (no such
company), 5xx, network failures and timeouts, each as a plain sentence. The
answer is parsed with zod into Saldo's own record (partners, addresses and
contacts are dropped) and its text is stripped of control and format
characters and of CPF-shaped numbers (a sole trader's company, an MEI, is
registered under the owner's name and CPF). One recognizer in
`company-registry.ts`, `cpfSpans`, decides what a CPF is in free text for
`containsCpf` and the removal alike. A token that is a valid CNPJ, numeric or
alphanumeric, bare or punctuated, is masked first, unless it overlaps a CPF
after the label `CPF` (spelled as above) with valid check digits
(`labelledCpfSpans`: the run's first eleven digits however grouped, the span
running from the label to the eleventh digit, so the label is removed with its
CPF and no later pass, nor cleaning the text again, reads it as labelling a
CNPJ that followed, and an instalment marker glued to the check digits or the
next token is not taken with it); each such CPF is one. In what is
left, each run of digit groups joined by whitespace, dots, slashes or dashes
(`\p{Pd}`, plus the dash-like characters outside it: the minus sign U+2212, its
superscript, subscript and heavy forms, the modifier minus and the hyphen
bullet) is read group by group, and consecutive groups holding exactly 11 digits are a CPF when they are
(a) the conventional 3-3-3-2 grouping, whatever numbers stand beside it and
whatever its check digits; (b) one group of 11 digits with only whitespace
between it and any other number; or (c) any other grouping whose CPF check
digits (mod 11, `validCpf`) are valid. A phone number, a date followed by a
reference and a boleto line's blocks are a CPF only by the rare chance of valid
check digits; a group of 12 digits or more, a card number in its usual
groupings and an amount with a decimal comma stay whole. After that removal
and the cut, `clean` sets every valid CNPJ token aside and drops the field
whole (`null`) when `mayHoldCpf` still finds what may be a CPF in what is left
(a CPF apart by middle dots or in full-width digits, which no removal reads,
or any eleven digits in a row with valid check digits once every sign is
removed, a boleto line or a card number included by chance); a legal name
dropped so makes the record unreadable (`invalid_response`), and a cached
record whose legal name `servable` drops is not served, so it is fetched
again. The run pattern's
groups and separators are disjoint, and one cursor walks the labelled spans
beside the CNPJ tokens, so it reads a long text in linear time.
`company-registry.test.ts` holds the must-strip and must-keep fixture table.
Removal repeats
until `containsCpf` finds none, and the text is checked again once cut to its
fixed length. `lookupCompanies` cleans every cached record the same way
before it serves it, fresh or stale, so a row an earlier build saved cannot
return what today's cleaning drops; this needs no migration. The bridge's abort signal reaches the
requests, so a stopped answer cancels them; everything the tool needs from the
read connection is read before its first request, since the bridge closes that
connection as soon as the call is stopped. The result goes through
`sanitizeToolValue` and the size caps like any other; a call in which no
transaction got an answer (all registry failures or unknown IDs; a person,
`unknown` or not found is an answer) is reported to the page as `failed`. Answers are cached in
`company_registry` (core migration 8: CNPJ, `found` or `not_found`, the record
as validated JSON, source, `fetched_at`): a found company for 180 days, a
not-found answer for a day, and an expired entry whose refresh fails is served
with `stale: true`. The table is linked to nothing and no view, read tool or
safe-query snapshot reads it, so a model-triggered write there cannot change
what the ledger shows. Reads of the cache go through the read connection;
writes go through `companyCache` from `chatLedger` in `read-context.ts`, opened
with `openLedgerForWriting` like the drafting context (never migrating, and
refusing a ledger whose schema is not this build's, when the answer is still
returned but not saved), and given only when `SALDO_READ_ONLY` is off.

`web-lookup.ts` defines `company_web_lookup`, offered when the host passes
`webLookup: true` to the service (the backend does); like `company_lookup` it
is not a registry capability. It is a sealed lookup. The strict schema takes
one `transactionId`. `searchedName` reads, before any request, one row of
`classified_transactions` in one query. The counterparty's document comes
first, with `counterpartyDocument` from `companies.ts`: a person's goes to
`personSearched` (below), and a CNPJ is `{ kind: "company", note }` telling the
model to use `company_lookup` (`USE_COMPANY_LOOKUP`), with no request, since
the name stored beside a CNPJ can be anything the payer wrote. Otherwise only a
card purchase is searched (`cardPurchase`, every field agreeing): account type
`CREDIT`; `transaction_type` `DEBIT`, the view's own direction for a card
account (a refund or bill payment is a `CREDIT`, and a row with no type is
not taken); `classification` and `inferred_classification` both `expense`;
neither the bank's own `category_name` nor `effective_category` (overrides
included) with a word below, so a correction cannot make a row the bank called
a transfer searchable; payment data that is
absent or an object whose every field is empty (null, blank text, or an empty
object or list), so a `paymentMethod`, `payer`, `receiver`, `reason` (a
refund's, say), `referenceNumber` or any other value stops it; an
`operation_type` that is empty, exactly `PAGAMENTO` (not `PAGAMENTO_FATURA`,
the bill's, nor anything else) or a card's (`CARTAO...`) with no such word in it
(so not `CARTAO_SAQUE`); and no `description`, `description_raw` or
`effective_description` with such a word, as stored or with its instalment
marker set apart (`detachInstalment`, below), since a marker glued to a word
(`CHARGEBACK03/10`, `PIX03/10`) hides it from a whole-word match. Whatever core's Cards page counts as
the issuer's fees and interest is not searched either: the same predicate,
`isCardIssuerCharge` in `packages/core/src/analytics.ts` (its fee categories,
and descriptions such as `ENC FINANC`, `MORA`, `ROTATIVO`, `ATRASO`, `IOF`,
`ANUIDADE`), is applied to the categories, the operation type and the
descriptions. The words (`NOT_A_PURCHASE`) are compared folded (no accents, lower
case), for a transfer: `pix`, `ted`, `doc`, `tef` as words, `transf`; a bill:
`boleto`, `bloqueto`, `fatura`, `settlement`, `invoice`, `mensalidade`, `convenio`,
`arrecada`, `cobranca`, `pagamento`, `pagto`, `pgto`, `payment`, `bill` and
`tax` as words, `imposto`, `tribut`; a cash withdrawal or advance: `saque`,
`withdraw`, `atm` as a word, `caixa eletronico`, `caixa 24`, `retirada`,
`em especie`, `adiantamento`, `cash advance`, `avance` as a word; a fee, interest or a
penalty: `fee`, `taxa`, `interest`, `multa` (each also plural) and `iof` as words,
`tarifa`, `anuidade`, `juros`, `encargo`; an investment:
`invest`, `aplicacao`, `resgate`, `renda fixa`, `fixed income`; a refund,
reversal or cancellation, by the stem so every feminine and plural form counts:
`refund`, `estorn`, `reembols`, `reimburs`, `ressarc`, `devoluc`, `cancelad`,
`cancelament`, `chargeback`, `cashback`, and `reversal`, `reversals`, `reversed`,
`reversao`, `reversoes` as words; and the words the classification engine
reviews as a possible reversal (`refundWords` in
`packages/engine/src/classification-provider.ts`: `refund`, `refunds`,
`reversal`, `reversed`, `chargeback`, `estorno`, `estornado`, `reembolso`,
`devolucao`, `cancelamento`, as whole words only, which the engine's review
keeps), and the words it reviews as possibly settling a card bill
(`settlementWords` in the same file). Every one of these, and `isCardIssuerCharge`'s descriptions, is
applied to three forms of each description, category and name (`notPurchase`):
folded; its words of letters alone, digits and signs set apart and dropped, so
`PIX03/10 BR` reads `pix br` and `ATM000174 LONDON` reads `atm london`; and
those words with each two in a row joined, so `CHARGE-BACK`, `CHARGE BACK` and
`CASH BACK` read `chargeback` and `cashback`. A fourth reading (`JOINED_PHRASES`):
every phrase of more than one word in `NOT_A_PURCHASE`, `settlementWords` and
the Cards page's fee pattern (`CARD_FEE_PATTERN`), derived from those patterns
with their spaces and word boundaries removed (`cashadvance`, `caixa24`,
`(?:creditcard|card)payment`, `encfinanc` and the rest), is looked for anywhere
in the text written joined, every space and sign removed, once as its letters
alone and once with its digits, so `CASHADVANCE` and `CASH-AD VANCE` count.
Joining can make a merchant's name no purchase too, on purpose. Returns and cancellations are also read the cautious way
(`RETURN_STEMS`): in the text's words of letters alone (digits and signs set
apart and dropped), any word that starts with `estorn`, `devolu`, `devolv`,
`cancel`, `chargeback`, `revers`, `reembols`, `refund` or `return` makes it no
purchase, a merchant whose name happens to start that way included, on
purpose: the lookup is optional. All of these are applied again to the
descriptor, the name without its marker and the cut name that would be sent.
Anything else is
`{ kind: "unknown" }`. The name
is the bank's own card text, `description_raw`, else `description`, cleaned of
control and format characters and without its instalment marker (core's
`cleanMerchant`, `packages/core/src/analytics.ts`, the rule the Spending page
groups instalments by, which composes the text (NFC) first, so an accented
letter written as a letter and a combining mark groups like the one character,
and takes the marker after whitespace or a
letter, as in `SOFA 4/6` or `SOFA4/6`, and after a digit or a separator only
when the row's own `creditCardMetadata.installmentNumber` and
`totalInstallments` are the number and total it states, so `…-2503/10` of the
3rd of 10 is `…-25` and `03/10`, a hyphen or dot just before such a marker
going with it (`LOJA-3/10` is `LOJA`), and otherwise never digits inside a
longer number); never a counterparty, an enrichment or the
effective description. Every description the row stores (`description`,
`description_raw` and `effective_description`, as stored and as one clean
line, each of those also with its instalment marker set apart from what it is
glued to, core's `detachInstalment` by the same rule, so `SILVA03/10` reads as
`SILVA 03/10` and a CPF's check digits stand whole), whichever is sent, so a
person named in the one not sent still stops the
search; the descriptor as one line before the marker is removed;
the name without it; and that name cut to 80 characters (`MAX_LOOKUP_NAME`),
the one that would be sent, are all checked: a CPF in any of them
(`containsCpf`, the registry text's rule, or `mayHoldCpf` in
`packages/core/src/company-registry.ts`, which removes every character that
is neither a letter nor a digit, after NFKC, and takes any eleven digits in a
row with valid CPF check digits, a digit other than 0-9 or more than 256
digits in all; it needs no instalment metadata and refuses about one run of
eleven digits in a hundred by chance), or a
name equal to one of `readRedactionNames`'s `ownerNames` or `personNames`
(accents, compatibility forms, case and punctuation folded, and compared
again as the text's words of letters alone, so `ORVELLA03/10` reads as
`orvella`; person names come from
`isPersonDocument`, the rule `company_lookup` uses), or holding a known name
of two words or more as whole words, is `individual`; a cut name with no
letters, or a line that still holds two numbers apart by a slash (NFKC-folded, any
whitespace around the slash, a fraction or division slash too: a marker that
does not end the text, as in `PADARIA03/10 BR`, or a date), checked both
before it is cut and once cut, so a cut between the two numbers does not hide
them, is `unknown`; so is a row any of whose descriptions writes an instalment
out (`writtenInstalment`: a word of letters starting `parc`, `prest`, `instal`
or `cuota`, so `INSTALMENT` and `INSTALLMENT` count, or digits, an ordinal
indicator after them or not (`ª`, `º` and `°`, which folding makes `a`, `o` and
a space, and English `st`, `nd`, `rd`, `th`), glued to the digits or apart from
them by the space folding leaves for a dot or any other sign, followed by `de` or
`of` and digits, folded, as in `PARCELA 03 DE 10`, `03DE10`, `3 OF 10`,
`3ª DE 10`, `3.ª DE 10`, `3 º DE 10` or `3RD OF 10`), the one sent or not.
The Spending page's grouping (`cleanMerchant`) is unchanged. Nothing else of the transaction is read. Every such
result is marked declined: the turn reports the call as `declined`, which the
page shows as "Did not search the web: Saldo does not search this
transaction", apart from `done` (a search was made) and `failed`, and the model
still reads the result.

A person's document (`personSearched`) gives `{ kind: "person", name }` only
when every rule holds, else `{ kind: "individual" }` with no request: money
going out by `moneyGoesOut` (the direction rule `counterpartyDocument` reads
the receiver by, exported from `companies.ts`); not a `CREDIT` account;
`operation_type` and the payment method, each one present and at least one,
match `TRANSFER_RAIL` folded (`pix`, `ted`, `doc`, `tef` as a first word, or a
first word starting `transfer`), so `OUTROS` or no rail at all is refused; the
receiver's document is a whole CPF (`wholeCpf`: core's `documentDigitsOf`,
NFKC and any script's decimal digit as its ASCII digit, gives exactly eleven
digits with core's `validCpf` check digits, and `bareDocument`, the value with
a leading `CPF` label and its separators dropped, is those digits and nothing
else, so no mask, and not one digit repeated, such as all zeros); the
payer's is a whole CPF the same way or a whole valid CNPJ (`normalizeCnpj`,
which refuses one repeated character), never one labelled `CPF`
(`labelledCpf`: the label before its value, except glued to eleven bare
digits and nothing else, which stays readable as an alphanumeric CNPJ), and
not the receiver's; the receiver's CPF is none of
core's `ownerDocuments` (`identities.tax_number`, `identities.document`,
`accounts.tax_number`, as stored) nor any document `ownerSide` reads (the
`documentNumber.value` of the owner-side party of every payment, as for its
names below) by `mayBeOwners`: equal to one held whole
(eleven digits or more once bare), or `compatible` position by position with
one masked or incomplete that shows at least one digit (a pattern of another
length: each run of visible digits found in it), a company's document
(`companyDocument`: a whole CNPJ, one of a CNPJ's 2-3-3-4-2 shape or fourteen
places once bare, masked or not, or one typed `CNPJ` that is not eleven
places; both readers keep the document's type) never counting unless it is
labelled `CPF`, when it is compared as a CPF; no
description, category, PIX `reason`, `operation_type` or payment method
matches `OWN_TRANSFER` (core's `SAME_OWNER_TRANSFER_PHRASES`, `mesmo
titular`, `conta propria`, `contas proprias`, `own account(s)`, words apart or
joined, each ending at a word boundary, so `Own Accounting software` is not
one; nothing that may say either, such as `entre contas`) or `NOT_A_TRANSFER` (the card path's `BILL_WORDS`,
`TAX_WORDS`, `CASH_WORDS`, `FEE_WORDS`, `cash` and `troco` as a word start, so
`PIX_TROCO` and `PIX_SAQUE` are refused, read as `notPurchase` reads text);
the view's
effective `classification` (overrides included) is `expense`, the only one of
core's `CLASSIFICATIONS` (`expense`, `income`, `internal_transfer`,
`investment`, `debt_payment`, `other`) that can pay a business; the receiver's
`name` from `payment_data_json` (never a description, the PIX `reason` or the
document), NFC, `lookupName`, cut by `cutName` (the card path's cut), with a
letter and, as stored, as a line and once cut, no `\p{N}` digit, nothing
`containsCpf` or `mayHoldCpf` flags and no `CPF_LABEL` (the label as a word of
its own, folded, its letters together or apart by any spacing or sign) and
fewer than three words for digits (`spellsDigits`: `NUMBER_WORDS`, zero to nine
in Portuguese and English, `um`/`uma`, `dois`/`duas` and `tres` included,
counted among its folded words of letters alone); not the owner's or another person's name
by `knownPersonTest` (the card path's matcher, folded and as letters alone,
a name of two words or more also inside a longer one) over the payer's name,
`ownerSide`'s names (the payer's name of every payment going out and the
receiver's of every payment coming in, by `moneyGoesOut`'s rule, never
exempted), `ownerNames` and
`personNames` minus the receiver's own whole name (as stored and as one line,
never its cut form) in its folded and letters forms, since `personNames` (every
name paid to or from a CPF) always holds it, and with `ownerNames` and
`ownerSide`'s names also by `holdsNameTest` (as whole words, a one-word name
too, so `Dandara (MEI)` is refused with the alias `Dandara`, or when `Dandara`
is only an owner-side payment's name), checked against the name as stored,
as a line and once cut; and no description, category, PIX `reason`,
`operation_type` or payment method that `readsAsReturn` (the card path's
`REFUND_WORDS` with, for a person only, `restitui`, `restitution` and
`dinheiro de volta`, the engine's `refundWords` or a word starting with one of
`RETURN_STEMS`, folded, as letters alone and with two words joined). The
bill, fee and refund words are a best effort, for relevance, not privacy: a
bill or refund worded otherwise can still be searched, while the CPF, the
owner's name and money coming in are kept out by the document, name and
direction rules whatever the words.
`createWebSearch` returns a person's completed answer with no
`web_search_call` that completed (`completedSearch`: in the completed list
and the items `response.output_item.done` streamed together, one whose
`status` is `completed`, or that has no `status` and whose action type, as
given and never cleaned (`search!` does not count), is one
of `WEB_SEARCH_ACTIONS` in `chatgpt/protocol.ts`, the types the Responses API
declares for web work: `search`, `open_page`, `find`; one `failed`, only
started, with no status and any other action or none, or known only from a
progress event does not count) as an error ("The web lookup answered without searching
the web, so its answer was left out."); every search reported, whatever its
status, still counts toward `MAX_SEARCHES`. `lookupCompanyOnWeb` then calls the
search with subject `"person"` and returns `{ kind: "individual",
searchedFor, summary, sources, note: PERSON_NOTE }` (many people share a name;
ask the owner before categorizing on it), or the lookup's error. For a person
and a card purchase alike, `lookupCompanyOnWeb` replaces every masked CPF in
a summary that `saysCpf` in any of its `decodings` (`CPF_LABEL` in folded
text: `c ?p ?f` with no letter right before or after it, so `nr_cpf`,
`CPF_529`, `C.P.F.` count and `cpfl-energia` does not) or `saysCheckDigits`
(`DV_DIGITS` in folded text: `d ?v ?` and two digits, with no letter right
before it, so `(DV: 25)`, `d.v. 25` and `dv=25` count and `DVD` does not) is
the error `MAY_HOLD_CPF` first. Otherwise it replaces every masked CPF in
a summary (`MASKED_CPFS`: a CPF's 3-3-3-2 shape whose places are digits or the
mask characters `*`, `x`, `X`, `•`, `#`, `_`, with no letter or digit right
before or after it, so inside emphasis or a file name too, counted by
`maskedCpf` only when it shows at least one digit and hides at least one,
such as `***.982.247-**`), and then every run of nine digits or more
(`LONG_NUMBER`: `\p{N}` digits, each apart from the next by nothing or by one
character that is neither a letter nor a digit, so a CPF's first nine digits
as written, and any longer number; a longer gap such as `, ` ends the run)
with `NUMBER_LEFT_OUT` (`[number left out]`) (when a run has a letter or a
digit right before or after it, `withoutNumbers` returns null and the
answer is the error `GLUED_NUMBER` instead), and then gives the error
`MAY_HOLD_CPF` when `mayHoldNumber` flags what is left: any of its `decodings`
(as given and percent-decoded up to three times, each run of valid escapes
decoded on its own so a stray `%` changes nothing, stopping once stable and
never throwing, each also with `+` read as a space) that still holds such a
run, either label (`saysCpf`, `saysCheckDigits`) or a masked CPF, or that `containsCpf` (NFKC) or
`mayHoldCpf` flags, and any text that still changes after the third
decoding. `webSource` first drops a citation whose title, as given or
decoded, holds such a run or either label (`longNumberOrCpf`), then takes the
masked CPFs out of the title, then drops a
citation whose title, or whose URL as given or serialized, `mayHoldNumber`
flags; a URL part that says `cpf` is dropped too, but not one where a letter
follows (`/empresa/cpfl-energia`). The bridge
marks the result `person` and the turn's `tool` event carries `about:
"person"`, which the page shows as "Searched the web for the name of the
person you paid" (or "Could not search the web for the name of the person you
paid"). The card path changes in these ways, and no others: its refund
stems (`REFUND_WORDS`) now include `ressarc`, so a card row that says
"Ressarcimento" is not a purchase and is not searched (`restitui` is read on
the person path only, so "INSTITUTO RESTITUIR" is searched as before); the
result-side rule above applies to a card purchase's lookup as to a person's
(every run of nine digits or more in a summary left out as `[number left
out]`, `MAY_HOLD_CPF` for a summary that still may hold a CPF or says the
label, `GLUED_NUMBER` for one whose run is glued to a word, `webSource`
dropping a source whose title or URL holds such a run or the label); and core's better CPF
recognition (`isPersonDocument` reading a value typed `CNPJ` that says the
label `CPF` and then a CPF-shaped value as a person's, and the label read
with its letters apart by any sign, `C-P-F` or `C/P/F`, there and in free
text by `containsCpf`) widens the people the card gate knows: a name the
ledger has seen paid to or from such a document, or a descriptor that holds
such a labelled CPF, is now `individual` and not searched. Otherwise it gates
and searches as before. The search is
`createWebSearch`: one Responses request through the same client and session,
under the turn's `connectionId`, model and abort signal, with `refresh: false`
and `maxBytes`. With `refresh: false` the session's `accessToken` returns the
current token only while it is valid for that connection, not within the
two-minute refresh margin and with no refresh under way; otherwise it fails
`unavailable` with code `sign_in_not_current` and nothing is sent, so a lookup
never refreshes the sign-in nor changes the stored tokens, and a 401 forces no
refresh either. The lookup then says "The web lookup is not available right
now. Try again in a moment." Its body comes only from
`webLookupRequest` in `chatgpt/protocol.ts`: `model`, the fixed
`WEB_LOOKUP_INSTRUCTIONS`, one user item (`webLookupQuestion`: the name as a
JSON string inside fixed words), or for `subject: "person"` the fixed
`PERSON_LOOKUP_INSTRUCTIONS` and `personLookupQuestion` instead (any other
subject throws), `tools: [{ type: "web_search",
external_web_access: false, search_context_size: "low" }]`, `store: false`,
`stream: true`; the body is frozen and recorded in a `WeakSet`, and the client
refuses to send any body that offers a hosted tool (anything but function
tools, in `tools`, a namespace or an `additional_tools` item) unless it is one
of those (`carriesHostedTool`, `isSealedLookup`; the error is `internal` with
code `hosted_tool_refused`). So a request that carries the ledger tools, the
conversation or a tool result can never offer web search, and the lookup's
model never sees the ledger. The stream is read with our limits. Saldo cannot
limit how many searches the provider runs; it stops reading, and rejects, a
response that reports more than three `web_search_call` items
(`MAX_SEARCHES`). Items are counted once across the streamed items and the
completed output, by type and `id` (an item with no `id` counts on its own),
so a search reported in only one of them still counts; a search counts from
the first event that reports its id, as the stream parser turns an added
`web_search_call` item and each `response.web_search_call.*` event into a
`search` event, so searches the completed list leaves out still count. It also rejects one
over 1 MiB (`MAX_RESPONSE_BYTES`, counted by the event-stream parser before it
buffers a chunk, which ends the stream with `stream_too_large`) or 32 distinct
output items (`MAX_ITEMS`), and 45 seconds (`LOOKUP_DEADLINE_MS`), more than 1,500
characters of text (`MAX_SUMMARY_CHARS`) or the turn's Stop each end it; each
read is raced against the signal, and unknown events and item types are
ignored. For every request, the parser refuses an event frame over 4 MiB
before parsing it, measured in UTF-8 bytes of the frame without its blank line
and kept as text arrives, so the same frame passes or fails wherever the
chunks are cut; the client reads at most 64 KiB of a failed request's body for
its error code, asking for no more once that much is in and keeping only the
bytes within it. A function call, an empty answer, a cut-off stream or
any error becomes a plain lookup error; nothing the lookup does can end the
turn. Sources are taken only from the answer's `url_citation` annotations:
never parsed out of the text, and never from a search action's
`action.sources`, which names pages the answer may not rest on (it is parsed,
for the live check's counts, and dropped). They are kept only when `https:`,
with no credentials and at most 500 characters as serialized (`parsed.href`,
the address opened), titles (else the host) cleaned and cut to 120 characters,
at most five (`MAX_SOURCES`). `sanitizeToolValue`'s path masking, which every
tool result passes through on its way to the model, must leave a source
unchanged: a URL it would mask is dropped and such a title gives way to the
host, so the model and the page never get different sources. `lookupCompanyOnWeb` checks whatever the search
returned once more with the same `webSource`, which leaves its own output
unchanged, and gives that one list to the model and the bridge. The result is `{ transactionId, kind:
"company", searchedFor, summary, sources, note }` or `{ transactionId, kind:
"company", searchedFor, error }`, through `sanitizeToolValue` and the size caps
and turn budget like any other; a call that ends in an error is reported to
the page as `failed`, its error still the model's result. A bridge runs at most five
(`MAX_WEB_LOOKUPS_PER_TURN`, then `TOO_MANY_WEB_LOOKUPS`). The bridge checks the
sources again. The turn fits the result to what is left of the question's
budget before it gives either copy (`fitResult` in `turn.ts`): a result that
does not fit loses its sources from the last until it does, and is cut with
none when even that does not fit; it then emits `{ type: "sources", sources }`
with exactly the sources the model's copy lists, and nothing when it lists none. The
page checks them a third time, lists at most 25 an answer and opens one as a
`target="_blank"` link, which the window's `setWindowOpenHandler` answers with
`openOutside` (`guards.ts`): it hands the URL to `shell.openExternal` when it is
https with no credentials, and denies the window either way. `FormattedText` still renders no
links or images. A refusal of the capability
(`subscription_sharing_unsupported_capability`, any `entitlement` failure, or
a request error whose `param` names `tools`) gives "Web lookup is not available
for this ChatGPT account." and sets a flag in the service: later calls in that
turn get the same answer without a request, and later turns neither offer the
tool nor mention it in the instructions, until the service is made anew. A
quota error and a 401 are plain lookup errors and sign nobody out. What rests
on documentation only, since no web search request on this route has been
seen accepted: that the plan route takes `web_search` at all, that
`external_web_access: false` is honoured there, the shape of the refusal, and
that `web_search_call` items arrive as `response.output_item.done` events. The
live check's `web-search` scenario ([below](#the-live-check)) settles them.

The service also keeps, for the whole run, the drafts its turns made that may
still be drafts (`drafts.ts`); a draft leaves that list only when a discard
succeeds or it is seen to be no longer a draft, so a cleanup that fails is
retried by the next. Every turn request carries a number (`turn`, a positive
safe integer), higher than any the page sent before, and names the undecided
proposals the page shows (`openProposals`, at most 100 batch IDs); each draft
is listed with the number of the turn that made it. Before the turn runs the
service discards every listed draft of an earlier turn that is not named, so a
draft whose event never reached the page (the stream stopped after the server
queued `done`, say) goes as soon as the person asks anything else. With no
question to send, on Stop, New chat or another account, the page posts the
same list to `POST /api/assistant/proposals/sweep` with `through`, the last
turn number it had sent when it made the list, and only drafts of turns up to
`through` are discarded: a sweep that arrives late, after a later question has
drafted, never discards that question's draft, which the list could not name.
The page counts its turns from the time it loaded (`Date.now()`), so after a
reload its numbers are above every number the page before it used: a late
sweep from the old page cannot reach the new page's drafts, and the new page's
first question or sweep discards the old page's. If a turn arrives numbered no
higher than one already started (the clock was set back between two loads),
the service takes it for a page loaded since and discards every numbered draft
it does not name. A draft whose turn carried no number (no caller but the page
sends turns, and the page always numbers them) is never swept; its own turn's
cleanup and the start-up discard still end it. The page never shows more cards
that offer Apply than the list can hold: before a new proposal would make 101
wait for a decision, it discards the oldest through the ordinary discard route
and shows it discarded, so every card offering Apply is on the list (the limit
is `MAX_OPEN_PROPOSALS` in `host-turns.ts` and `MAX_SHOWN_PROPOSALS` in
`ChatPage.tsx`, which the frontend cannot import, so change both together). A
card whose draft the server has already discarded, by a sweep or otherwise,
offers Apply at most until it is pressed: the server refuses, and the card
shows the refusal and then the batch as discarded. The list can only keep a
draft: an ID the service did not draft is ignored, and the model has no way to
reach either.
Cleanup writes through core's `openExistingLedger`, which neither migrates nor
checks the schema, and only through `discardDraft`, a conditional update of
the batch's status that reads no view, so it still works on a ledger the
drafting open refuses. When the backend starts, before the server listens, it
discards the `advisor` drafts an earlier run left (`discardAdvisorDrafts`):
only the chat's drafting tool makes them, and drafts an older advisor recorded
with a saved conversation or message are left alone. In read-only mode none of
this writes anything.

## The scripts

All run from the repository root after `npm ci`.

| Script | What it does |
| --- | --- |
| `npm run desktop:start` | Builds everything, then starts the real app with Electron (`npm start --workspace @saldo/desktop`) |
| `npm run desktop:smoke` | Builds, then runs the self-test below on this checkout |
| `npm run desktop:dist` | Builds, then packages the app into `packages/desktop/out/` (see [Building the installer](#building-the-installer)) |
| `npm run smoke:packaged --workspace @saldo/desktop` | Runs the same self-test on the app `desktop:dist` left in `out/`, from a copy in a temporary directory |
| `npm run assistant:live-check` | The check of chat against the real ChatGPT service ([below](#the-live-check)) |

`desktop:start` runs the real app against your real profile: `userData` is the
Windows `AppData\Roaming\Saldo` folder (on Linux, Electron's equivalent), and
the ledger is `SALDO_HOME`, `~/.saldo` unless you set it. Point `SALDO_HOME` at
a scratch directory, for example one made by `npm run demo:seed -- --out
<dir>`, before you try it. A Linux machine needs a display and a keyring, or
the development override above, for the vault.

## The self-test

```bash
npm run desktop:smoke
```

Starts the app with `--smoke`: `userData` and `SALDO_HOME` are in a new
temporary directory, every `SALDO_*` and `FINANCE_*` variable is dropped, and
nothing is registered for start at login. It runs twelve checks, in order
(`packages/desktop/src/smoke.ts`, run by `smoke-checks.ts`):

1. **tray icons**: both tray images load.
2. **backend starts**: the backend answers `init` with its port.
3. **ledger is in the temporary SALDO_HOME**: the empty ledger exists there.
4. **health answers with the token**: `/api/health` with the backend's token.
5. **health refuses a request without the token**: `401`.
6. **host reports desktop**: `/api/host` says `desktop: true`.
7. **window opens on first-run setup**: the window loads the backend's page
   and, within 30 seconds, shows first-run setup and nothing else of the
   screens below. The profile is empty, so the dashboard here would mean setup
   was skipped, and it fails the check, as does the start failure.
8. **window requests carry the token**: a `fetch` from the page gets `200`.
9. **safe query runs in the backend**: in its worker thread.
10. **a page of a lost backend reaches nothing on its port**: a second window,
    which main does not know of, holds a page of the backend; the check kills
    the backend, listens on its port as another program could, and has that
    page send a settings save. A third window, in a session of its own guarded
    the same way, has sent a settings save before the kill, held after
    `onBeforeRequest` let it through and released once the backend is gone.
    Both requests must be cancelled and the new listener must see nothing of
    either.
11. **main's window leaves the lost backend's page**: main's own window is on
    the error page, and the page shows only "Saldo stopped working", or only
    "Saldo is starting again" in its `#restarting` state.
12. **a restarted backend takes a new token**: a new backend starts, refuses
    the old token with `401`, and the window's requests reach it again.

It prints one `ok` or `FAIL` line per check (and, when check 10 kills the
backend, main's own line that the background service stopped unexpectedly), and
exits `0` only if all pass; a run that hangs is ended after 90 seconds. On
Linux it needs a display (CI uses a virtual one; the script uses `xvfb-run`
when there is none and it is installed). The temporary directory is removed
after the process exits.

The dashboard marks what it has rendered with one `data-testid` per screen,
which a check can wait for to know the bundle mounted rather than only that
`index.html` arrived:

| Selector | Rendered when |
| --- | --- |
| `[data-testid="saldo-setup"]` | First-run setup is showing (no keys and a ledger that never held data, as in a smoke run); its **Save and sync** button is inside it |
| `[data-testid="saldo-dashboard"]` | The dashboard shell, with the sidebar and the page title, is showing |
| `[data-testid="saldo-start-failed"]` | The dashboard could not ask the backend for `/api/host` and shows "Saldo could not start" |

Exactly one of them is present once the dashboard has asked the backend what
to show (`/api/host`, and `/api/meta` when no keys are stored); before that the
page shows only a loading indicator.

`smoke:packaged` runs the same checks on the packaged app. It copies the
unpacked app to a temporary directory first, so a package missing from the
app cannot be found in the checkout's `node_modules` and pass for the wrong
reason. It needs `desktop:dist` to have run on the same platform.

## Building the installer

```bash
npm run desktop:dist
```

stages the production tree (`packages/desktop/scripts/stage.mjs`) and runs
electron-builder with `packages/desktop/electron-builder.yml`, for the app ID
`app.saldo.desktop`, which is also what main passes to `setAppUserModelId`, so
notifications and the taskbar group under it. The output is in
`packages/desktop/out/`:

- **On Windows (x64)**: the installer `Saldo-Setup-<version>-x64.exe` and the
  unpacked app in `win-unpacked/`.
- **On Linux (x64)**: only the unpacked folder `linux-unpacked/`. It is not an
  installer and not something to hand to a user; it exists so that
  `smoke:packaged` can run on a Linux machine. Other platforms and
  architectures are refused.

The installer is NSIS, one click and per user: no administrator prompt, no
choice of folder, installed in `%LOCALAPPDATA%\Programs\Saldo`, with a Start
menu shortcut. electron-builder names that folder after the `name` in the
staged `package.json`, not after the product name, so
`packages/desktop/scripts/stage.mjs` writes `"name": "Saldo"` there; the app ID
(`app.saldo.desktop`) and the settings folder (`main.ts` sets `%APPDATA%\Saldo`
itself) do not depend on it. Tagged builds require a timestamped Windows signature. The uninstaller removes the program, the shortcut and the
start-at-login entry (`packages/desktop/build/installer.nsh` deletes the value
under the user's `Run` key, except during an update, so an update keeps it). It
leaves the ledger in `.saldo` and the settings and secrets in `AppData\Roaming\Saldo`
(`deleteAppDataOnUninstall` is off).

CI builds the installer on a Windows runner for every pull request, for
manual runs and for releases, not for pushes to `main`, runs `smoke:packaged`
on it and offers the file as the `saldo-windows-installer` artifact (kept for
seven days). A release run publishes that same file on the Releases page
([releasing.md](releasing.md)). The same job runs each suite of `npm test` as
a step of its own, and a failing suite fails the job; the job's summary has the
counts per suite and the failing tests.

After the clean install check, CI repeats the process with
`-PreviousInstaller` using the verified baseline in `scripts/dev/upgrade-baseline.json`.
It compares the installed archive with the candidate and checks that the
profile and start-at-login selection survived the in-place upgrade.

The clean install check runs `packages/desktop/scripts/installer-check.ps1
-DisposableMachine`, which uses the installer as a user would, on the runner's
real profile:

1. it writes stand-ins for a user's data, with known random contents, under
   the names and in the folders the app uses: `finance.db` and
   `finance.db-wal` in `%USERPROFILE%\.saldo`, `secrets.bin` and
   `preferences.json` in `%APPDATA%\Saldo`, and a marker named for the run in
   each, and records the SHA-256 of each file;
2. it installs silently (`/S`) and checks the single uninstall entry named
   Saldo, the folder `%LOCALAPPDATA%\Programs\Saldo` (listed with that exact
   case), `Saldo.exe`, the uninstaller and the Start menu shortcut, that the
   silent install did not start Saldo, and that the data folders did not
   change;
3. it runs the installed app's self-test (`node
   packages/desktop/scripts/smoke.mjs --app <Saldo.exe>`), and checks that
   nothing in the data folders changed;
4. it writes the start-at-login value Electron would write, uninstalls
   silently (`/currentuser /S`), waits for the uninstaller to finish, and
   checks that the program folder, the uninstall entry, the shortcut and the
   start-at-login value are gone and that every data file is still there,
   byte for byte, and nothing else in the data folders changed.

At the end, pass or fail, it removes what it created: a data folder that was
not there before, the login value it wrote, and the program if the check
stopped before the uninstall. It refuses to run where Saldo is running, and
also, unless given `-DisposableMachine`, where the program folder, an
uninstall entry named Saldo, the start-at-login value or either data folder
already exists, since the uninstall deletes the program folder and the check
writes into the data folders. With `-DisposableMachine` it never replaces a
data file that is already there; it checks it like a stand-in. It cannot run
outside Windows.

## The live check

```bash
npm run assistant:live-check
```

is the one-time check of chat against the real ChatGPT service. Unit tests of
chat use scripted responses; only this proves tool calling end to end. It
seeds the invented demo ledger in a temporary directory, opens your browser for
you to sign in, lists your models, asks "How much did I spend in each spending
category last month?" and prints every turn event and a verdict. The account
lives in memory only and is signed out at the end.

OpenAI does not document how reasoning items must be carried across a tool
call when nothing is stored. The script therefore tries the ways of asking
until the service accepts one, and reports which. It starts with the tools
offered as one `saldo` namespace and tries each way of echoing earlier output
(`output`, `output+include`, `calls`) in turn. If the service refuses the
first request, which is about the tools themselves, it moves on to offering
them as an `additional_tools` input item and tries the three again. The
verdict names the request variant and the tool placement the service accepted,
and anything it refused first. It passes only if the model called a tool and
the answer quoted a figure the tool returned. The code uses `TOOL_PLACEMENT`
and `REPLAY_MODE` in `packages/assistant/src/chatgpt/protocol.ts`; changing the
default means editing those two constants to the combination the verdict
names. Run it before the first release, and again after any change to
`protocol.ts` or when OpenAI changes the programme. Options: `--model <slug>`,
`--question <text>`, and `--dry-run [--scenario
accept|reject-reasoning|reject-namespace|reject-replay|no-amount|count-only|web-search|web-search-refused]`,
which answers from a scripted server and needs no ChatGPT account.

```bash
npm run assistant:live-check -- --scenario web-search
```

checks the web lookup instead. It seeds no ledger. After the sign-in it sends
the sealed lookup once, for a well-known public brand's name fixed in the
script, and prints shapes only: whether your plan accepted the request or the
status, code and parameter it refused it with, the output item types, the
search action types (`search`, `open_page`, `find_in_page`), how many searches
the response reported, whether `url_citation` annotations came back and how many https sources
Saldo kept, whether Saldo's own limits stopped it, and for a failure the
sentence the app would show. It never prints the answer's text, a URL or a
token. It passes when the lookup was accepted and usable. A refusal fails the
check and tells you the feature is unavailable on that account (the app then
says so once and stops offering it); a refusal whose parameter is not `tools`
may mean a field of the request needs to change in `webLookupRequest`.

## What is not there yet

- Installers for macOS and Linux. The shell runs on Linux for development and
  the smoke test only.
- Connecting banks inside the app. Item IDs are copied by hand from Pluggy.
- Write actions from chat beyond proposing category corrections and rules,
  and saved chat history. Rules are listed with `saldo rule list` and deleted
  with `saldo rule delete`; the app has no page for them yet.
- A full sync, `doctor` and the drift check in the app: it runs incremental
  syncs only, so changes a bank makes to older transactions never arrive. Run
  the command-line tool against the same `~/.saldo` for that, `saldo sync
  --full` included ([sync.md](sync.md#drift-and-the-full-sync)).
- Magie import, and the hosted Jev category provider (it needs environment
  variables the app does not set).
- A lock on the app itself. Anyone at your unlocked Windows session sees the
  ledger.
- A Portuguese interface.
