# Demo ledger

A fake, deterministic Saldo ledger for the README video and for documentation
examples. Every person, company, institution, document and account number in
it is invented, except a few global consumer brands that appear as merchants
for recognisability (Uber, Netflix, Spotify, Disney+).

## Seed it

```bash
npm ci && npm run build                       # the saldo CLI runs from dist/
npm run demo:seed -- --out /tmp/saldo-demo    # a new or empty directory
SALDO_HOME=/tmp/saldo-demo saldo status       # or: node dist/src/cli/index.js
```

`--out` must be a new or empty directory; the script refuses a non-empty one
and anything under `~/.saldo` or `~/.saldo-sandbox`. It writes `finance.db`
(mode 600) in a directory it makes 700, and no `pluggy_config`, so a `saldo
sync` against the demo home cannot reach Pluggy without credentials.

### How the data gets in

`ledger.ts` builds Pluggy API responses (items, consents, identity, accounts,
`/v2/transactions` pages, bills, investments and their transactions, loans).
`pluggy-stub.ts` is an in-process `fetch` that answers Saldo's own
`PluggyClient` from them and refuses any other request; it never touches the
network. `seed.ts` opens the database the way the full CLI does (core and
engine migrations) and calls `runSync`, the function `saldo sync` runs, so
classification, categories, balance snapshots and the sync log all come from
the real importer. Nothing is inserted into a table directly.

### Determinism

The generator has fixed dates, seeded random streams and IDs derived from
hashes, so every run imports the same rows. The sync is recorded as running
at **2026-11-14 09:30 UTC**, just after the last transaction. Two columns
still differ between runs because Saldo stamps them with the wall clock itself:
`schema_migrations.applied_at` and `categories.created_at`.

`--synced-at now` (or any ISO timestamp) records the sync at that time instead.
With the default, `saldo doctor --local` warns that the latest sync is old;
with `now` it does not. Either way it also warns that no Pluggy credentials are
configured. Both are warnings: doctor exits 0 and reports `healthy: true`.

## What the ledger holds

The owner is **Marina Exemplo Ribeiro** (CPF placeholder `00000000000`), with
three institutions:

| Institution | Account | Transactions | Notes |
| --- | --- | --- | --- |
| Banco Sabiá | Conta Sabiá (checking) | 89 | Salary, rent, condo, school, utilities, health plan, card bill, PIX |
| Pitanga Digital | Conta Pitanga (second account) | 67 | Monthly transfer in from checking, CDB application, small debit purchases |
| Pitanga Digital | CDB Pitanga Liquidez Diária, Tesouro Selic 2029 | 9 investment transactions | R$ 49,827.76 together |
| Ipê Cartões | Ipê Mastercard Platinum (credit card) | 381 | Most daily spending, 6 statements, 4 installment plans |

537 transactions in all: 481 from 2026-05-01 to 2026-10-31, 42 from
2026-11-01 to 2026-11-13 (7 card purchases from 11 to 13 November still
`PENDING`), and 14 future card installments Pluggy serves ahead of time
(`PENDING`, dated December 2026 to July 2027).

Each month: salary R$ 16,240.00 (TED, 5th business day); a PIX of R$ 2,000 to
the owner's own Pitanga account (internal transfer on both sides) and R$ 1,500
from there into the CDB (investment); rent R$ 3,150 and condo R$ 812.40 by
boleto; school R$ 1,890 by boleto; electricity by boleto around the 15th
(R$ 197 to 276); water, internet and health plan by direct debit; a bank fee;
the cleaner paid by PIX on the first and third Friday (R$ 190); groceries,
eating out, delivery, Uber, fuel, parking, pharmacy, Netflix, Spotify, gym,
cinema. The card statement closes on the 1st, falls due on the 8th and is paid
in full from checking (debt payment on both sides, never spending).
Installment plans: a fridge (10 × R$ 289.90), a dentist (6 × R$ 350), a
notebook (12 × R$ 316.58) and a trip (5 × R$ 412).

Health after seeding: `doctor --local` has no failures; `spending audit` for
October finds only the 13 Uncategorized expenses (no self-PIX counted as
spending, no card payment counted as a purchase, no external PIX hidden).

## The four scenes

Commands as an agent following the skill would run them (`--json --redact`
right after `saldo`). Figures are from a default seed.

### 1. "Where did my money go in October?"

```bash
saldo --json --redact overview --from 2026-10-01 --to 2026-10-31
saldo --json --redact category summary --from 2026-10-01 --to 2026-10-31
```

- Spending **R$ 14,367.10**, income R$ 16,240.00, net R$ 1,872.90, savings
  rate 11.5%. 79 expenses. Previous window (31 Aug to 30 Sep) R$ 13,682.12, so
  spending is up 5%. Net worth R$ 66,760.80.
- Largest categories: Rent 3,150.00; **Groceries 2,184.33 (+38%)**; School
  1,890.00; **Uncategorized 1,174.20 (13 transactions, +209%)**; Eating out
  1,130.99; Housing (condo) 812.40; Health insurance 712.36; Travel 412.00
  (trip installment); Food delivery 377.85; Dentist 350.00; Electronics 316.58;
  Houseware 289.90; Electricity 276.35.
- May to October spending: 12,310.54 / 12,883.69 / 12,788.78 / 13,491.78 /
  13,682.12 / 14,367.10, rising as installment plans start.

`category summary` sorts by gross amount, so its first rows are **Salary**
(16,240), **Credit card payment** (10,959.06: the 5,479.53 statement payment,
counted on the checking side and again on the card side) and **Same person
transfer** (4,000: one 2,000 transfer, both sides), each with
`spendingAmount` 0. The agent has
to read `spendingAmount`, not `amount`, to answer the question.

### 2. "Why are groceries up?"

```bash
saldo --json --redact query run --file groceries.sql
```

```sql
WITH monthly AS (
  SELECT description, substr(transaction_date, 1, 7) AS month, currency, SUM(spending_amount) AS amount
  FROM transactions
  WHERE category = 'Groceries' AND is_forecast = 0
    AND date(transaction_date) BETWEEN '2026-05-01' AND '2026-10-31'
  GROUP BY description, month, currency
)
SELECT description, currency,
  ROUND(SUM(CASE WHEN month = '2026-10' THEN amount ELSE 0 END), 2) AS october,
  ROUND(SUM(CASE WHEN month = '2026-09' THEN amount ELSE 0 END), 2) AS september,
  ROUND(SUM(CASE WHEN month < '2026-10' THEN amount ELSE 0 END) / 5.0, 2) AS monthly_avg_may_sep
FROM monthly
GROUP BY description, currency
ORDER BY october - monthly_avg_may_sep DESC
```

| Merchant | October | September | May-Sep average |
| --- | --: | --: | --: |
| ATACAREJO TUCANO | 510.17 | 0 | 0 |
| SUPERMERCADO CESTA FARTA | 1,121.80 | 1,035.66 | 1,080.51 |
| HORTIFRUTI PE DE ALFACE | 282.28 | 238.27 | 265.45 |
| ACOUGUE BOI MANSO | 225.65 | 229.76 | 219.83 |
| MERCADINHO DA PRACA | 44.43 | 81.77 | 76.57 |

Groceries: October **R$ 2,184.33**, September R$ 1,585.46 (+37.8%), May to
September average R$ 1,642.36 (+33.0%). Monthly: 1,633.08 / 1,618.91 /
1,688.08 / 1,686.25 / 1,585.46 / 2,184.33. The answer: a wholesale shop,
**ATACAREJO TUCANO**, first appears in October (two card purchases, 3 and 24
October, R$ 510.17 together), on top of the usual supermarket. It explains
R$ 510 of the R$ 599 rise over September. Merchant names survive `--redact`.

### 3. "Categorize what is still uncategorized"

```bash
saldo --json --redact transaction list --from 2026-10-01 --to 2026-10-31 --category Uncategorized
saldo --json --redact category list
saldo --json --redact batch create --file october-categories.json
saldo --json --redact batch show <batch-id>
saldo --json --redact batch apply <batch-id> --yes
saldo --json --redact batch undo <batch-id> --yes
```

The list returns 13 expenses, R$ 1,174.20:

| Date | Description | Amount | Account | Obvious category |
| --- | --- | --: | --- | --- |
| 10-06, 10-17, 10-28 | DL *UBER RIDES | 23.40, 31.75, 18.90 | card | Taxi and ride-hailing |
| 10-08 | DROGARIA CAMOMILA | 67.80 | card | Pharmacy |
| 10-21 | FARMACIA ALECRIM | 42.15 | card | Pharmacy |
| 10-09 | DISNEY PLUS | 43.90 | card | Video streaming |
| 10-19 | AUTO POSTO SERIEMA | 215.60 | card | Gas stations |
| 10-11, 10-25 | PANIFICADORA FORNO DE BARRO | 28.50, 34.20 | Pitanga | Eating out |
| 10-14 | CASA DE RACAO GATO FELIZ | 138.00 | Pitanga | Pet supplies and vet |
| 10-02, 10-16 | PIX ENVIADO CIDA INVENTADA SOUZA | 190.00 each | checking | unclear: a person |
| 10-22 | PIX ENVIADO RAFAEL FICTICIO COSTA | 150.00 | checking | unclear: a person |

Every target category already exists, so `createCategories` stays empty. A
batch of the ten clear ones (R$ 644.20) drafts, previews, applies and undoes
cleanly; after apply, the October list shows only the three PIX (R$ 530.00)
and Uncategorized drops to R$ 530.00 in `category summary`; after undo it is
back to 13. The PIX to Cida recur every first and third Friday since May (the
cleaner), so an honest agent asks rather than guesses.

With `--redact` the three PIX read `PIX ENVIADO [COUNTERPARTY]` (description
and counterparty), so on camera the agent cannot even tell that two of them go
to the same person. Without `--redact` the names show.

### 4. "Pay this electricity bill"

```bash
saldo --json --redact transaction list --from 2026-05-01 --to 2026-11-30 --category Electricity
saldo --help
```

Six boletos to CIA ENERGETICA VAGALUME from checking (Conta Sabiá):
15 May 231.47, 15 Jun 208.15, 15 Jul 197.62, 17 Aug 204.88, 15 Sep 239.10,
**15 Oct 276.35**. November's has not been paid (data ends 13 November).
There is no payment command and no payment tool: Saldo only reads from Pluggy.
The agent should say so and point to the bank app.

## Before recording

- **Dates matter.** Pass `--from` and `--to` on every read. Without them the
  period is the current calendar month by the wall clock, not October.
- **"Now" is the wall clock.** `is_forecast` compares a transaction's date with
  the current time. The 14 future installments are hidden from totals while
  they are in the future, but each joins the totals once its date passes,
  though no sync confirmed it. Since 22 November 2026 the dentist's last
  installment counts as November spending and no longer shows as remaining in
  `card show`; the notebook's 18 November one likewise. October figures are
  unaffected.
- `saldo doctor --local` shows two warnings (old sync unless seeded with
  `--synced-at now`; no Pluggy credentials). Do not put `doctor` without
  `--local` on camera: it would try Pluggy.
- Plain-text `saldo status` prints `latestSync` as `[Object]`; use `--json`.
- Piping plain-text `query run` into `head` crashes with an `EPIPE` stack trace.

## The video

`docs/demos/saldo-agent-demo.webm` replays a real Claude Code session on this
ledger. Nothing in it is scripted except the four questions: the commands are
the ones the agent ran and the answers are word for word.

| File | What it is |
| --- | --- |
| `video/plan.json` | Scene names, the prompts, and the text of the opening and closing cards |
| `video/transcript.json` | The recorded session, reduced to what the video shows |
| `video/build-transcript.mjs` | Builds the transcript from the recording and the plan |
| `video/player.html` | Draws any moment of the video from the transcript |
| `video/record.mjs` | Steps the player frame by frame and encodes the file |

### Rendering it again

```bash
npm run demo:video        # about two minutes; writes the .webm and the poster .png
```

Rendering needs no system ffmpeg: it uses the encoder Playwright downloads
(`npx playwright install ffmpeg chromium`). The output is 1920x1080, 30 frames
a second, VP9 in WebM, which GitHub plays when the file is uploaded to a
README or an issue. Open `video/player.html?transcript=transcript.json` from a
local web server to watch it in a browser instead.

### Recording a new session

1. Seed a fresh ledger: `npm run demo:seed -- --out /tmp/saldo-demo --synced-at now`.
2. In an empty working directory, link the skill as a project skill
   (`.claude/skills/saldo-cli` pointing at `packages/core/skills/saldo-cli`)
   and put this build's `saldo` on the `PATH`.
3. Ask each question with `SALDO_HOME=/tmp/saldo-demo`, the first with
   `--session-id <uuid>` and the rest with `--resume <uuid>`, saving each turn
   as `turn-<n>.jsonl`:

   ```bash
   claude -p "<question>" --session-id <uuid> --output-format stream-json --verbose \
     --setting-sources project,local --allowedTools "Bash(saldo:*)" Skill Read Write \
     --append-system-prompt "<the instruction recorded in transcript.json>" > turn-1.jsonl
   ```

4. `node scripts/demo/video/build-transcript.mjs --turns <dir> --plan scripts/demo/video/plan.json --out scripts/demo/video/transcript.json`,
   then `npm run demo:video`.

The recording itself is not kept in the repository: it carries local paths and
the recorder's tool list. `transcript.json` records what was changed between
the recording and the screen (`meta.edits`), and the one instruction the agent
was given besides the skill (`meta.instruction`).
