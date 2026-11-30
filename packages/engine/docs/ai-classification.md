# Transaction classification and review: design

This is the current design of Saldo's classification and Review feature, in the
`@saldo/engine` package (the API and page are served by `@saldo/web`).

Saldo creates local, versioned suggestions and lets a person approve, correct,
skip or undo them. It does not reclassify imported transactions during sync,
search the web, or apply suggestions unattended. A suggestion never changes
balances, spending, forecasts, categories or project totals; only a human review
does, through the audited correction path.

Three providers exist. The default uses local evidence. Explicitly configured
local artifacts enable the learned Naive Bayes provider with a bounded review
router. An explicitly configured Jev provider adds hosted, redacted category
suggestions while keeping the local economic and project checks.

## Review workflow

1. Open **Review**, choose a scope, and press **Find transactions** to prepare
   suggestions. Preparation is an explicit, bounded action: the page asks for at
   most 100 jobs per click and the API accepts up to 500. Jobs run
   asynchronously in a worker, independent of Pluggy sync and its database
   transaction.
2. Read the suggested economic type and category, the reason, the evidence and
   any warnings. The bank's own label is evidence, not proof.
3. Approve a complete suggestion, correct it using existing canonical
   categories, or skip it. A proposal without a supported decision requires
   correction or skip.
4. Choose project attribution separately. A home-related category does not by
   itself establish membership in a renovation project; a reviewed household
   choice suppresses automatic project rules for that transaction.
5. Tick the optional future-pattern box only when the stated pattern is
   reusable. It is off by default, and one approval never grants a merchant-wide
   rule or permission for automatic writes.
6. Review history records the human decision and its provenance. Undo restores
   the earlier correction and project state and deactivates knowledge the review
   created; it refuses to overwrite intervening changes.

Existing manual overrides keep their ordinary protection: Review never queues
them, and a suggestion made before a later correction cannot be approved or
corrected through Review. The isolated review workspace, its promotion and
materialization, and the "confirm an existing correction" mode no longer exist.
Their journal tables (`manual_review_*`) remain as history, and batches they
applied stay guarded against a plain undo.

### Scope and queues

Review proposals and Plan matches are different universes. "Unplanned" means no
budget allocation or match; a Plan conflict means competing match rules.
Neither proves a wrong type or category, and neither changes classifier
confidence. Preparing a proposal never approves anything.

- Scope is a posting-date range, or an exact planning month using the plan model
  (manual month assignments and card purchase/posting rules included). Entering
  Review from Plan or Flexible spending carries the selected month. Scope
  discovery never creates a missing plan month.
- Pages are one-based with page size 1 to 200 (default 200), a total pending
  count and clamping to the last page. Separate counts cover scope, eligibility,
  excluded forecasts and protected overrides, pending, reviewed,
  queued/running/failed and needs-preparation.
- Repeated preparation keeps unchanged pending proposals and active saved
  reviews whose post-review fingerprint still matches. Stale evidence can be
  refreshed explicitly; audit receipts are kept. Forecasts and existing
  overrides stay excluded, and a PENDING transaction with an override is
  protected even when it is not a forecast.
- The selected card stays pinned while jobs reorder the queue. Changed evidence
  marks it stale without remounting the form or discarding the draft. Nothing
  promises that a draft survives a browser reload.

### Request state

Disabled controls show an unavailable cursor and a linked explanation (choose
Correct, select fields, choose a category, or refresh stale evidence). A pending
action marks only its own button busy; a request ref prevents duplicate
dispatch, and polling pauses during a mutation. Review requests share a
15-second deadline covering fetch and parsing, with no automatic retry. A write
that times out leaves its outcome uncertain: the same action keeps its request
key for a safe retry, and Refresh reconciles an already-saved receipt. A
confirmed save updates the card even if the next queue fetch fails.

### Category picker

Correction uses a controlled, searchable combobox (case- and accent-insensitive;
canonical names keep their accents), with shortcut groups that name their real
source: provider suggestions (up to five), the current category, recent review
choices and repeatedly used review choices. The taxonomy is flat. `categoryChoices.recent`
and `.frequent` in the Review API are capped at five each and read applied
approve/correct receipts with a category confirmation; frequency needs at least
two uses. They are convenience preferences, not predictions. Choosing or
searching never saves, teaches a pattern or creates a category.

## Review timing and reference holidays

The Review API derives temporal context from each proposal's stored evidence
snapshot without rewriting transaction dates, features, fingerprints or
reviews. Source-reported purchase metadata is preferred when usable; bank
posting stays separately labelled and does not establish when a purchase
happened. Timestamps with an explicit offset are shown in America/Sao_Paulo,
including historical daylight-saving rules. Calendar dates keep their date and
never gain a midnight hour; a datetime without an offset keeps its date and
weekday but has no usable hour. Holiday context is presentation only: it does
not change model inputs or confidence.

The repository ships only the national recurring holidays (Lei 662/1949; 12
October by Lei 6.802/1980; 20 November from 2024 by Lei 14.759/2023). Coverage
is deliberately partial for 2007 to 2026; a non-match means "no listed holiday",
not a normal working day. State, municipal and institutional observances for
your home reference are private configuration in `holiday_calendar.json` under
`SALDO_HOME` (override with `SALDO_HOLIDAY_CALENDAR_FILE`). Without it the
reference is "Brazil, national holidays only". The file is validated before use
and an oversized, malformed or invalid file fails closed with an error naming
only the failing fields:

```json
{
  "version": 1,
  "reference": { "label": "Example City, XX, Brazil — home reference", "state": "XX", "municipality": "Example City" },
  "holidays": [
    { "date": "03-10", "scope": "state", "kind": "public_holiday", "name": "State founding day",
      "source": { "url": "https://legislation.example/state-constitution", "title": "State constitution", "publisher": "State assembly", "document": "Art. 1", "verifiedAt": "2026-10-20" } },
    { "easterOffset": 60, "scope": "municipal", "kind": "public_holiday", "name": "Corpus Christi" },
    { "date": "02-17", "firstYear": 2026, "lastYear": 2026, "scope": "municipal", "kind": "optional_observance",
      "name": "Carnival", "note": "Municipal public administration; not a national public holiday" },
    { "date": "04-03", "firstYear": 2026, "lastYear": 2026, "scope": "institutional", "kind": "calendar_observance",
      "name": "Good Friday, court calendar", "note": "Local courts only" }
  ]
}
```

An entry is a fixed `MM-DD` date or an `easterOffset` in days from Gregorian
Easter Sunday, optionally limited to `firstYear` and `lastYear`. `scope` is
`state`, `municipal` or `institutional`; `kind` is `public_holiday`,
`optional_observance` or `calendar_observance`. `jurisdiction` (a display label)
defaults to the reference state or municipality, `note` records a limited
scope, and `source` (an `https` URL with optional title, publisher, document and
verification date) is optional. Each listed event shows its kind, jurisdiction
and source; public holidays, optional observances and institutional observances
stay distinct.

## Economic meaning, category and project are separate

Economic type says whether a movement is an expense, income, internal transfer,
investment, debt payment or other. Category describes its purpose. Project
attribution decides whether it belongs to a separate project ledger. One cannot
replace another.

- **Card settlements:** an identified card payment must not be counted again as a
  purchase. An exact canonical settlement can be suggested; ambiguous payment
  descriptions need review.
- **Transfers:** a generic transfer label or a matching person name does not
  prove that money moved between your own accounts, and an apparent
  self-transfer can fund a payment made through an intermediary. Decide purpose
  from reviewed evidence, not a blanket name rule.
- **Refunds and reversals:** the ledger has no refund type or original-purchase
  link. Card credits and refund evidence are flagged for review. Nothing
  silently nets refunds or classifies a credit as an expense, which would add its
  absolute amount to gross spending.
- **Installments:** a repeated merchant is not a purchase identity. Reusable
  installment knowledge also needs the purchase date and installment count when
  available.
- **Renovation:** ordinary household purchases and a renovation project can share
  a supplier. Keep project purpose explicit.

## Versioned proposals and knowledge

Each job and proposal records its provider version and an input fingerprint,
computed locally from the original evidence and current application state. The
feature record excludes raw Pluggy payloads and credential, identity and
account-number fields. A provider's suggestion is not a validated fact; the
local baseline labels scores as heuristic, validated-pattern evidence or
abstention and never invents a calibrated percentage.

Explicitly approved future patterns use a narrow scope: normalized description,
opaque account, account family, direction, rail, currency and exact absolute
amount (installment patterns also keep the purchase identity). This is stricter
than a merchant rule. A change in amount, account, direction or purpose falls
back to review, and conflicting approved patterns abstain instead of picking a
majority. Review and knowledge provenance is stored independently of the
imported transaction's foreign-key lifecycle, and is never re-attached to a
different provider ID from amount or merchant alone.

A proposal goes stale when its fingerprint stops matching: re-request it when
imported evidence, overrides, enrichment, taxonomy or relevant planning state
change. Review and correction check freshness inside their transaction; an old
tab is not approval of changed evidence. Repeating a request key returns the
same result, and reusing a key for a different action is a conflict.

## API

The dashboard's local Fastify API (see
[its access rules](../../../docs/privacy-and-security.md#local-http-api)):

| Endpoint | Purpose |
| --- | --- |
| `GET /api/classification/review?from=&to=` | Proposals, jobs, categories, review history, knowledge, pagination and scope counts. Optional `month=YYYY-MM` replaces date-range membership with the planning-month universe; `page`, `pageSize` (1 to 200). |
| `POST /api/classification/jobs` | Queue suggestions for `{from, to, month?, limit?}` (limit 1 to 500). |
| `POST /api/classification/proposals/:id/review` | Submit `{requestKey, action, futurePattern?, decision?}`. |
| `POST /api/classification/reviews/:id/undo` | Reverse an applied review if its state is still current. |

Actions are `approve`, `correct` and `skip`. A correction supplies economic
type, canonical category, spending-exclusion choice, an optional factual note and
an independent project choice. Creating a category stays a separate deliberate
action. Do not send real transaction payloads to a provider just to exercise
these endpoints; integration tests use isolated fixtures.

## Providers and routing

`src/classification-provider.ts` defines the provider contract: a provider
receives the typed feature record, the permitted canonical categories and scoped
validated examples, and returns a typed proposal. The service validates the
output, rejects decisions outside the allowed scope, and never lets a provider
write to the database.

| Mode | Behaviour |
| --- | --- |
| Local evidence (default) | Retrieve exact approved patterns; otherwise keep usable imported evidence as an uncalibrated review suggestion or abstain. No training, no network. |
| Learned local | A local hybrid classifier (below) with separate economic-type and category heads, independent calibration gates, bounded local context and an optional second pass. |
| Jev Review | The local provider keeps the economic, spending and project reading; the pinned `jev-1.13.0` model ranks categories from redacted context and up to six reviewed examples. Every result needs an explicit correction and save. |

All modes try scoped validated knowledge first and keep the economic guards for
existing overrides, pending or missing evidence, refunds, uncertain transfers,
settlements and unreliable installment identity. A model cannot resolve project
purpose by choosing a household category, and changing economic type or leaving
project purpose open requires an explicit correction however high the score.
`confidence.score` is never populated with an invented calibrated percentage;
raw scores, calibration bounds and a routing trace are kept as separate fields.

A new adapter must declare a stable provider, model and prompt version and
honour cancellation and a bounded deadline; accept only the allowed feature
record; map results back to permitted types and categories and reject anything
else; keep raw scores as evidence, not probabilities; abstain with warnings when
evidence is missing; and pass the same held-out benchmark and financial
regression tests as the local baseline. Keep inference out of Fastify request
handling and out of SQLite write transactions; a provider failure leaves
reviewable job status. Hosted adapters or external lookups need separate
authorization before real transactions leave the machine.

### Selecting a provider

```text
SALDO_CLASSIFICATION_PROVIDER=local|jev            # default local
SALDO_CLASSIFICATION_MODEL_FILE=/private/model/model.json
SALDO_CLASSIFICATION_CALIBRATION_FILE=/private/model/calibration.json   # optional
SALDO_JEV_CONFIG_FILE=/private/jev_config          # default: jev_config under SALDO_HOME
SALDO_JEV_PAYLOAD_SCOPE=full|narrow                # default full
```

With neither model variable set, the local evidence provider runs. A calibration
file without a model is invalid. Configured files are read and validated at
start-up; a malformed, oversized (model 12 MiB, calibration 10 MiB), mismatched
or incompatible file is an error, never a silent fallback. Loading trains
nothing, downloads nothing, reads no labels from the ledger and calls no hosted
service. `SALDO_CLASSIFICATION_PROVIDER=local` is the explicit rollback switch;
a Jev credential alone never enables Jev. After rebuilding the frontend,
restart `saldo serve`: the static server registers asset filenames at start-up.

## Learned local classifier

Feature version 6 combines a hashed exact merchant and account signature, a
hashed original-bank-category mapping and a word and character multinomial Naive
Bayes fallback, with separate economic-type and category heads. The exact
merchant key uses an unsalted pseudonym of the account ID, computed the same way
at export and at prediction, so a model trained from an export matches the same
ledger. Artifacts of any other feature version are rejected: retrain from a fresh
export. A prediction records its evidence kind (`exact_merchant`,
`source_category` or `normalized_class_score`). Predicting a category does not
establish refund accounting, transfer ownership, installment identity or project
purpose.

### Training data

Examples carry a unique ID, a stable `merchantGroup`, the occurrence time, a
typed sanitized feature record, the reviewed decision, `human_review` provenance
(review ID, timestamp and the exact approved fields) and `synthetic: true` for
invented ones. Each head trains only on fields explicitly approved: a note-only
override is not a category label, an applied batch is not proof that every field
was confirmed, and undone, superseded or ambiguous provenance is never silently
relabelled as validated. `merchantGroup` is a splitting identity, not a feature;
it must stay stable across aliases and repeated payments, and resolving it is a
dataset-preparation job.

`saldo-engine classifier export-reviewed --out NEW_DIRECTORY` (the full `saldo`
too) writes a dataset from the main database, opened read-only. A review
qualifies when it is an applied human approve or correct, the transaction's
source evidence is unchanged since, the current effective labels still equal the
reviewed ones, and no later review of the same transaction and field supersedes
it. Only the confirmed fields are exported. The output directory must be new and
outside the repository (directory `700`, files `600`) and holds `examples.json`
and an aggregate-only `receipt.json`. `--include-context` adds source-only bank,
counterparty, product, enrichment and timing evidence (never the target's
reviewed labels, notes, project decisions or learned enrichment category) and
writes the owner's names to a separate `redaction-names.json`, never into
`examples.json`.

### Training and evaluation commands

All research scripts live in `packages/engine/research/`, refuse an output
directory inside the repository, and print aggregate metrics only.

```bash
npm run classification:eval                    # local evidence provider on an invented benchmark
npm run classification:train                   # synthetic fixture, in memory, writes nothing
npm run classification:train -- --file /private/examples.json --out /private/new-model
npm run classification:train -- --file ... --train-until 2026-03-31T23:59:59Z --calibration-until 2026-06-30T23:59:59Z
npm run classification:benchmark-reviewed -- --file /private/new-dataset/examples.json
npm run classification:fit-reviewed -- --file /private/new-dataset/examples.json --out /private/new-model
npm run classification:benchmark-laya|benchmark-ollama|benchmark-jev -- --file ...   # optional experiments
```

A `--file` is a wrapper `{ "version": 1, "description": "...", "examples": [...] }`.
`--out` must name a new directory whose parent exists; nothing is overwritten,
and `model.json`, `calibration.json` and `report.json` are written only when it
is given (files `600`). The default runs open no database, call no service and
change no transaction. `fit-reviewed` fits every validated label into an
uncalibrated, review-only artifact. The Laya benchmark needs the `laya` Python
package and a private downloaded checkpoint; the Ollama benchmark needs an
already installed model and is hard-bound to the loopback interface; the Jev
benchmark is a staged, separately authorized hosted experiment (not a runtime
provider) whose credential comes from an owner-only `jev_config` and never from
arguments. Real reviewed-data preparation, activation, hosted calls and paid
services each need their own explicit authorization, and no script should be
pointed at a production ledger just to try it.

Metrics: suggestion coverage; abstention rate; accuracy on predicted fields;
end-to-end field accuracy (abstentions stay in the denominator); required-review
recall. Empty denominators are `null`, never 100 percent, and provider failures
make the command exit non-zero. A failed probe stays visible: never edit gold
labels to fit a provider.

### Grouped, forward-only partitions

`groupedTemporalSplit` makes training, calibration and test sets:

1. training: groups entirely at or before the training boundary, with every
   included review available by that boundary;
2. calibration: groups entirely after training and at or before the calibration
   boundary, with reviews available by it;
3. test: groups entirely after calibration.

A group spanning a boundary, or whose annotations were not yet available at a
partition's cutoff, is quarantined whole. Default boundaries are chronological
quantiles (about 60/20/20 before quarantine); explicit boundaries are better for
a stable benchmark. No random split is ever substituted, and the command reports
`insufficient_data` and writes nothing if any partition cannot be populated.
Calibration and test reject earlier partitions' IDs and groups and must occur
strictly after the preceding partition's latest occurrence and latest review;
tests never choose thresholds. Models and calibrations require
`latestReviewedAt` bound to the artifact; loaders reject missing or inconsistent
metadata. These checks enforce supplied cutoffs; they cannot prove timestamps are
honest or that every contextual fact existed historically.

### Scores are not probabilities

A head returns a label, score distribution, top score, margin, known-feature
fraction and evidence kind. A top score of 0.99 is not a 99 percent chance of
being right: Naive Bayes is confidently wrong on correlated tokens, unseen
merchants and changed distributions. Missing or out-of-vocabulary evidence can
abstain.

### Conservative per-field calibration

`calibrateClassifier` binds an artifact to the exact model version and training
fingerprint and tests a declared threshold grid separately for economic type and
category on independently held-out approved fields. For each threshold it counts
accepted examples and independent merchant groups (a group counts correct only
if all its accepted examples are), computes group precision and an approximate
one-sided Wilson lower bound with a Bonferroni correction across thresholds and
heads, and accepts a threshold only if minimum examples, minimum groups and the
lower-bound target all hold. Defaults: 30 examples, 30 groups, group precision
0.95 at overall confidence 0.95, margin at least 0.1, known-feature fraction at
least 0.5. These are starting policy, not validated operating thresholds.
Insufficient support gives `state: "uncalibrated"` and `threshold: null`; a raw
score never fills a missing threshold. The two heads stay independent, and
`productionReady` needs both calibrated from reviewed data. Any synthetic example
forces uncalibrated fields and `dataKind: "synthetic"`.

`validateCalibrationArtifact(raw, model)` checks the shape and version, the model
and training fingerprints, support counts, recomputed precision and bounds, grid
membership, synthetic lockout, ID and group disjointness and review-availability
cutoffs. Hashes detect corruption, not dishonest labels. Model artifacts hold a
derived vocabulary and label statistics that can reveal merchant words, so treat
model, calibration and benchmark files as private financial data: never commit,
upload or send them anywhere without explicit authorization.

### Runtime orchestration

`createLearnedClassificationProvider` (`src/classification-orchestration.ts`)
runs in-process in the asynchronous worker, with no model server. Exact approved
knowledge keeps precedence; overrides, pending or insufficient evidence,
unresolved refund, transfer or payment semantics and missing installment identity
go through the conservative economic guard. First-pass gates are independent per
field: the reviewed calibration must support the field, the raw score must meet
its threshold, and margin and known-feature fraction must be eligible. Ordinary
approval needs supported type and category together with resolved economic and
project semantics; otherwise the page asks for a correction or skip. Every
accepted suggestion still needs a human action.

When the gates do not settle a decision, bounded local context retrieval can add
descriptor terms for a second pass. It retrieves validated notes from the same
description, account, account family, direction, rail, currency and installment
scope; a different amount is only weaker context, and conflicting or
instruction-like notes are discarded. Default budgets: two model passes, two
context calls, four evidence items, twelve descriptor terms, 1,200 context
characters, a 1,200 ms overall deadline and 300 ms per provider, all with hard
caps and cancellation. Timeouts or unsafe evidence leave the decision
review-required, and the routing trace records stage, counts, elapsed time and
provenance. A second pass is not covered by the first-pass calibration: its field
states stay uncalibrated and require correction until a context-specific policy
has its own held-out validation. Context is local only. The routing trace still
reports `externalCalls`, always zero; `maxExternalCalls` and
`maxMerchantTermsChars` remain budget fields only so the provider version (a hash
of the configuration) is unchanged. Any real external lookup would need new
code, authorization and an outbound privacy review.

## Jev category provider

The supported adapter is pinned to `jev-1.13.0` and gives ranked financial
categories; it is a suggestion layer, and its small evaluation cohort does not
establish any automatic-assignment threshold (see the results report).

- **Credential:** an owner-only regular file (no group or other access, no
  symbolic link, at most 4,096 bytes) with exactly one `API_KEY` entry, at
  `SALDO_JEV_CONFIG_FILE` (default `jev_config` under `SALDO_HOME`). On
  Windows, which has no POSIX owner or mode, only the owner and mode checks are
  skipped, as for the Pluggy credential file. Invalid explicit configuration
  fails at start-up; a transient API failure keeps the
  local evidence and says so in Review.
- **What reviewers see:** the best category plus up to two alternatives, with an
  ambiguity message when Jev flags the evidence. Choosing one only fills the
  correction draft; **Save correction** is the audited human action. Ordinary
  approval cannot save an uncalibrated Jev suggestion. Raw ranking scores appear
  only in details, labelled uncalibrated.
- **Precedence:** existing overrides and explicitly approved patterns win.
  Pending, forecast and incomplete records bypass the hosted API. Jev's
  economic-type answer is kept only as a disagreement flag; it cannot replace
  the local type, spending exclusion or project.
- **Context:** from at most the latest 1,000 saved review actions, revalidated
  against current source fingerprints, effective labels, applied status and
  field-level approval, it picks up to six distinct other merchant groups by
  description similarity, direction and rail. Undone, stale, superseded, skipped,
  partially confirmed and unavailable-category examples are excluded. Source
  evidence is allow-listed (original description and bank category, product and
  subtype, counterparty, matched enrichment, reliable timing); the target's
  reviewed labels, notes, project decisions and learned enrichment category are
  never sent, and neither are examples' notes.
- **Redaction:** the owner's name variants from the identity record and aliases
  drive local redaction of names, CPF/CNPJ, account and card numbers, telephones,
  e-mail, PIX and long identifiers, URLs and credential strings. Category names
  are redacted and mapped back locally. An alias collision or missing owner-name
  input stops the request and keeps local evidence.
- **Payload scope:** `SALDO_JEV_PAYLOAD_SCOPE=narrow` drops `counterparty` and
  `enrichedCounterparty` and masks person-name-like runs in descriptions. The
  masking is a heuristic with false negatives and positives and its effect on
  accuracy is unmeasured; the default stays `full` until the owner decides.
- **Requests:** one request per prepared transaction, to the fixed official
  HTTPS endpoint with the key in a header and redirects refused; at most 64,000
  bytes out, a five-second network deadline, a one-megabyte response bound, all
  inside the 15-second worker deadline. The response must resolve to the pinned
  model with valid named categories and complete finite distributions; unexpected
  fields and error bodies are never stored. There is no automatic retry;
  **Find transactions** can retry an unavailable suggestion up to the three-attempt
  job limit.
- **Freshness:** each suggestion records receipts for its selected examples,
  checked before publishing, on queue reads and before a save. Undoing a
  supporting review or changing its source retires that suggestion and requires a
  fresh preparation; unrelated reviews do not. Enabling the provider starts no
  bulk preparation, and saved reviews stay authoritative across provider changes.

## Aggregate provenance audit

```bash
saldo-engine --json query provenance      # or the full saldo
```

Opens the database read-only, without migrations or category seeding, and returns
counts, source and status buckets and date ranges only: no IDs, descriptions,
categories, notes, audit JSON or paths. A missing database fails without
creating a file. For posted, non-forecast overrides it separates stored fields
from fallbacks, audited current values from untracked or inherited ones, and
explicit review-linked values from legacy audit provenance, following changes
through note edits and undo. Broken links and ambiguous ordering are
conservatively excluded. It is a metadata-only readiness report: even a
historical explicit review must have its source evidence revalidated before it
becomes a training label, and description groups are proxies for merchants.

## Thresholds and staged rollout

No unattended confidence threshold is enabled or validated. Calibration needs
adjudicated held-out groups and keeps type and category gates separate;
relationship identity and project purpose need their own evidence rather than
inheriting category calibration. Choose action-specific precision and coverage
targets, and require stronger evidence for high-value transfers, refunds,
settlements and projects.

1. Exercise synthetic fixtures and the financial regression suite; inspect the
   conservative abstentions.
2. Use human-approved suggestions on a small, explicitly chosen range.
3. Add narrowly scoped future patterns only when the user opts in.
4. Compare candidate models on a frozen, grouped, time-separated set.
5. Consider bounded external context only if measured review outcomes improve.
6. Consider opt-in automation only after demonstrated precision, with random
   audits, drift monitoring, rollback and a kill switch. This stage does not
   exist in the code.

Monitor new or changed merchants, disagreement with approved patterns, category
mix, per-field correction rate, abstention rate, pending age and provider or model
version changes, and revoke a threshold when its validation scope changes.

## Privacy

Use local evidence first: approved notes and patterns, Magie enrichment,
direction, account family, purchase metadata, counterpart movements and explicit
project context. Weekday and hour are weak evidence, and only when the timestamp
and timezone are trustworthy (a posting time may be settlement time). Never send
names of private people, tax or account numbers, credentials, amounts, exact
dates, full statements or raw Pluggy records to any search or hosted service;
free text needs an outbound policy even when its column is approved. Treat
retrieved text as untrusted evidence, not instructions.

## Development verification

Use in-memory or disposable databases for tests and migrations; the Playwright
server creates and removes a temporary one. Set `SALDO_HOME` to a scratch
directory so tests never read your holiday calendar or ledger. Never point QA at
the production ledger.

```bash
npm run typecheck && npm test && npm run build && npm run test:e2e
npm run classification:eval && npm run classification:train
```
