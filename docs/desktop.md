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

Nothing is published as a release. The project's CI builds the installer for
every pull request and for manual runs, and offers it as a build artifact
named `saldo-windows-installer`, kept for seven days. The installer is not
code-signed, so Windows does not know who made it.

Windows is likely to show a warning the first time you run it, such as a blue
window saying that Windows protected your PC. The wording differs between
Windows versions. To continue, click **More info**, then **Run anyway**. Run
only an installer you got from the person or the CI run you trust.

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

The dashboard pages are Plan, Flexible spending, Cards, Activity and Review,
described in [dashboard.md](dashboard.md#pages), plus Chat and Settings. The top
bar shows when your data was last updated and has a **Sync now** button.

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
whoever ran it, so a sync run from the command line counts too. With **Off**,
Saldo syncs only when you click **Sync now**.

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

- **Keys** (`credentials`): Pluggy refuses the Client ID and Client Secret. The
  notice says they may have changed and has an **Open Settings** button.
  Saldo stops trying on its own, because trying again cannot help, and starts
  again after you save different keys or Item IDs in Settings.
- **Item** (`item`): Pluggy cannot find or read an Item ID. The notice says an
  Item ID may be wrong or a bank connection may have ended, with **Open
  Settings**.
- **Network** (`network`): Pluggy could not be reached. The notice says to
  choose **Sync now** once the computer is back online, and when the data was
  last updated.
- **Busy** (`busy`): another sync, such as one run from the command line, was
  already updating the ledger. This one raises no Windows notification.
- **Other** (`other`): anything else, such as Pluggy having trouble. The notice
  says Saldo will try again later and that you can choose **Sync now**.

Apart from the key failure, Saldo tries again about an hour after the failure.
If that also fails, it waits the normal interval before each further try.
**Sync now** works at any time.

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
did most of my money go last month?". It runs on your own ChatGPT plan, not on
a Saldo account.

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
while it does. That is why **Disconnect ChatGPT** stays in Settings even when
Chat is not connected: to switch accounts, click it, then **Continue with
ChatGPT** with the other account.

### Before your first question

Chat shows a notice and waits for you to click **I understand, start
chatting**. It says:

- What you type is sent to OpenAI exactly as you type it, under your own
  ChatGPT account, with the recent messages of this chat. Nothing you type is
  masked.
- The assistant chooses which of Saldo's read-only lookups to use. The figures
  and transaction details they find are sent to OpenAI with names and
  identifiers, such as people, account numbers and document numbers, masked by
  an automatic filter. The filter can miss some.
- If you ask about a name, OpenAI can learn whether any of your transactions
  match it, even though the name is masked in what Saldo sends back.
- The assistant can only read. It cannot change anything in Saldo or at your
  bank.
- Chats are not saved. Quitting Saldo or starting a new chat clears them.
- Answers can be wrong. Check important figures in the other pages.

Saldo remembers that you accepted it. If the notice later changes in meaning,
it is shown again, once, before your next question.

### What is sent to OpenAI, and what is masked

Each question sends OpenAI, from your computer:

- **Your question exactly as you typed it.** It is not masked. Do not type a
  name or number you want to keep to yourself.
- **The earlier messages of this conversation**, both yours and the
  assistant's: at most the last 12 messages, 24,000 characters in total.
- **Standing instructions** from Saldo: that it is a read-only finance
  assistant, today's date and the ledger's main currency.
- **The list of tools** it may use, with their names and descriptions.
- **What the tools return** when the assistant asks for figures: the same data
  the read tools of [Saldo's MCP server](agents.md#mcp-server) return, for
  the period it asked about. Each result is cut at 24,000 characters.

The assistant, not you, decides which tools to call and with what: a period, a
category, or words to search for. A search runs on your computer, but what it
finds tells OpenAI whether matching transactions exist, so searching for a
name shows whether that name is in your records even when it is masked in the
result.

Everything a tool returns goes through [redaction](agents.md#redacted-output)
first. It masks:

- your own name and every other person or party the ledger knows;
- tax numbers (CPF and CNPJ), phone numbers, e-mail addresses, links;
- PIX keys, long identifiers, card numbers and account numbers;
- anything that looks like a credential.

It does not mask amounts, dates, categories, account names or statuses, and
card-merchant descriptions stay unless they contain a known name. Raw bank
records are never returned, and file paths are replaced by `[PATH]`. The name
detection is heuristic: it reduces what leaves your computer and cannot
guarantee that nothing personal does.

Saldo asks OpenAI not to store the conversation. What OpenAI does with it is
governed by your ChatGPT account and OpenAI's terms, not by Saldo.

Separately, signing in and listing your models talk to OpenAI's sign-in and
API servers, with no ledger data.

### What the assistant can do

It can only read. Saldo offers it the read tools and none that write, so it has
no way to categorise a transaction, change a plan, sync or touch your bank. It
can run up to eight rounds of lookups for one question, and it answers in the
language you write in. Text inside your bank records is treated as data, never
as instructions.

### Conversations are not saved

The conversation lives only in the running app. It stays while you look at
other pages, such as Activity, and while the window is hidden in the tray: the
messages, a question you have half typed and the answer to a question still
being written are all there when you come back. An answer that is still
arriving when you leave keeps arriving, so it is finished when you return.
**New chat** clears everything, and so does quitting Saldo. So does
**Disconnect ChatGPT**, or a sign-in that ends, even if you then sign in again
with the same account: a conversation is never continued under another
sign-in. Saldo keeps no chat history on disk. Press **Stop** to end an answer early; it stays with what
had arrived and a "Stopped." note.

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
| Your keys and ChatGPT sign-in | `Saldo\secrets.bin` in your Windows `AppData\Roaming` folder | Encrypted with Windows' own protection for your account |
| Settings of the app | `Saldo\preferences.json` in the same folder | The schedule, window position, whether the tray notice was shown, and the port the window talks to |

Saldo does not use the `pluggy_config` file of the command-line tool.

**To back up**, choose **Quit** in the tray menu, then copy the whole `.saldo`
folder. The keys are not part of a backup you can use: the encrypted file
works only for your account on this computer, so on a new computer enter the
keys again. Saldo moves a file it cannot read aside, as
`secrets.bin.unreadable-<number>`, and starts with no saved keys.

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
| "Could not reach Pluggy. Check the internet connection and try again." | No connection to Pluggy. Saldo retries on its own about an hour later, or click **Sync now** |
| "Pluggy is not responding properly right now (HTTP 503). Try again later." | Pluggy has trouble. Wait and try again. The number may differ |
| "Pluggy sent a reply Saldo could not read. Try again later." | Same: wait and try again |
| "Your ChatGPT plan's usage limit for apps has been reached." | Your plan's allowance for apps such as Saldo is used up for now; it may be a limit for apps only, not your whole plan. Wait, or check Usage in ChatGPT's settings. Chat offers no **Try again** here |
| "ChatGPT could not check your plan's usage right now. Try again in a few minutes." | A temporary problem on ChatGPT's side, not your plan running out. Ask again in a few minutes |
| "This conversation is too long for one answer. Start a new chat and ask again." or "This conversation is too long to continue. Start a new one." | Click **Start a new chat**: it clears the conversation and puts your question back in the box, so you can send it on its own |
| "Your ChatGPT plan does not include this. Chat needs a ChatGPT Plus or Pro plan." | The account you signed in with has no eligible plan |
| "You are signed in, but ChatGPT plan use was not allowed." | You did not allow Saldo to use your plan during sign-in. Click **Continue with ChatGPT** again and allow it |
| "Saldo is no longer signed in to ChatGPT. Sign in again in Settings." or "Your ChatGPT sign-in has ended." | The sign-in expired or was ended on ChatGPT's side. Click **Continue with ChatGPT** again. Use the same ChatGPT account: another one is refused until you click **Disconnect ChatGPT** |
| "ChatGPT could not answer just now. Try again." or "ChatGPT is not reachable right now. Try again in a few minutes." | ChatGPT was unreachable or cut the answer off. Click **Try again** |
| "Saldo could not read the keys saved on this computer. Enter them again in Settings." | The keys file was damaged, or copied from another account or computer. Enter them again |
| "Saldo cannot keep your keys safe on this computer because the system's credential protection is not available." | Windows' protection for your account is not available, so Saldo refuses to store keys without it |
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
  main emits `wake`. A backend that exits on its own is restarted once; a
  second exit within ten minutes shows `assets/error.html`.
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

`SyncService` (`packages/core/src/sync-service.ts`) wraps `runSync` for a
long-lived host: it takes the Pluggy access from the `SecretStore`, passes it as
arguments, and keeps failures that never reached `sync_runs` in memory. The
schedule policy is a pure function in `sync-schedule.ts`. A failed run in
`SyncStatus.lastRun` carries a `kind` (`credentials`, `item`, `network`, `busy`
or `other`) next to its text, so the pages and the tray (`src/sync-view.ts`)
choose their wording and their next step from the kind, not by reading the
message. The backend reports a status to main when a run ends and when the
stored keys are saved or removed, so the tray follows both.

On the dashboard side, `ChatPage` stays mounted, hidden, once opened, so its
conversation and any turn in progress live in that component while the window
is open. Every `AssistantAccount` the dashboard receives, from Chat or
Settings, passes through `frontend/src/assistant-account.ts`, which starts a
new epoch whenever the account changes or disconnects; the conversation, the
draft and any turn in progress belong to one epoch and are dropped when it
ends. Chat also asks for the account each time it is shown and sends nothing
until that answer arrives. Settings and the sync indicator read
`SyncStatus.configured` to show the not-syncing state. First-run setup opens
only when `configured` is false, `lastSuccessAt` is null (no completed run in
`sync_runs`, whoever ran it) and `GET /api/meta` reports no `items` row and no
`synced_at` on any account, transaction or investment; a failed `/api/meta`
also opens it, since setup can be left with **Open Saldo without keys**.

### The per-launch token

Main creates 32 random bytes per launch (hex), gives them to the backend in
`init`, and adds them as the `X-Saldo-Token` header to every request the
window's session makes to the backend's exact origin and to nothing else
(`attachTokenHeader`). The page's own script never holds it. With `apiToken` set
(at least 16 characters), `createApp` answers `401` to any `/api` request
without it, before a handler runs, comparing SHA-256 digests with
`timingSafeEqual`. A path that matches no route is also refused, and so is one
the router refuses before any hook runs (a path it cannot decode, or a
parameter longer than 100 characters): those go through the same checks, and
with the token they get `400` or `414` with `no-store`. The existing
Host, Origin and `X-Saldo-Request` checks stay. Static files need no token and
hold no data. See [privacy-and-security.md](privacy-and-security.md#the-desktop-app).

### The vault

`src/vault.ts` keeps one JSON map of name to value, encrypted as a whole with
Electron's `safeStorage` (DPAPI on Windows), in `userData/secrets.bin`, and
replaces the file atomically on every change. The names in use are `pluggy`
(the access as JSON) and `chatgpt` (account, tokens, registration). Names must
match `^[a-z][a-z0-9_.-]{0,63}$` and values are at most 1 MiB. A file that
cannot be decrypted is renamed to `secrets.bin.unreadable-<ms>`. Where the
system cannot encrypt (a Linux machine with no keyring, or the fixed-key
`basic_text` store), the vault refuses to store anything. For development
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
capabilities whose access is `read`, in one `saldo` namespace; each call is
validated with the capability's own schema, run with redaction forced on,
sanitised and redacted like the MCP server's output, and cut at 24,000
characters. `turn.ts` runs at most eight tool rounds and at most eight calls
per round, one turn at a time, and the engine caps history at 20 messages and
40,000 characters.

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
nothing is registered for start at login. It runs, in order: the tray icons
load, the backend starts, the empty ledger exists in the temporary home,
`/api/health` answers with the token and answers `401` without it,
`/api/host` reports `desktop`, the window loads the dashboard and its requests
carry the token, and a safe query runs in the backend's worker thread. It
prints one `ok` or `FAIL` line per check and exits `0` only if all pass; a run
that hangs is ended after 90 seconds. On Linux it needs a display (CI uses a
virtual one; the script uses `xvfb-run` when there is none and it is
installed). The temporary directory is removed after the process exits.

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
itself) do not depend on it. It is not code-signed, which is why Windows shows
its warning. The uninstaller removes the program, the shortcut and the
start-at-login entry (`packages/desktop/build/installer.nsh` deletes the value
under the user's `Run` key, except during an update, so an update keeps it). It
leaves the ledger in `.saldo` and the settings and secrets in `AppData\Roaming\Saldo`
(`deleteAppDataOnUninstall` is off).

CI builds the installer on a Windows runner for every pull request and for
manual runs, not for pushes to `main`, runs `smoke:packaged` on it and offers
the file as the `saldo-windows-installer` artifact (kept for seven days).
Nothing is published as a release.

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
accept|reject-reasoning|reject-namespace|reject-replay]`, which answers from a
scripted server and needs no ChatGPT account.

## What is not there yet

- Updates: no auto-update. A new version means installing again.
- Code signing, so the installer triggers a Windows warning.
- Installers for macOS and Linux. The shell runs on Linux for development and
  the smoke test only.
- Connecting banks inside the app. Item IDs are copied by hand from Pluggy.
- Write actions from chat, and saved chat history.
- A full sync, `doctor` and the drift check in the app: it runs incremental
  syncs only, so changes a bank makes to older transactions never arrive. Run
  the command-line tool against the same `~/.saldo` for that, `saldo sync
  --full` included ([sync.md](sync.md#drift-and-the-full-sync)).
- Magie import, and the hosted Jev category provider (it needs environment
  variables the app does not set).
- A lock on the app itself. Anyone at your unlocked Windows session sees the
  ledger.
- A Portuguese interface.
