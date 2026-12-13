# Extended checks

Run `npm ci` in the repository root first. The normal `npm test` includes
the short financial scenarios, migration replay, update logic and release
tests. All ledger checks use synthetic data.

| Command | What it checks |
| --- | --- |
| `npm run test:finance` | 16 combinations of month previews and 6 edit orders, plus 12 generated ledgers by default |
| `npm run test:replay` | Every viable pair of core and engine migration prefixes. Compares data, schema, constraints and a second run |
| `npm run test:sync` | Provider errors, retry behavior, lock contention and recovery |
| `npm run test:e2e` | Browser journeys, viewport bounds and failure handling using Chromium |
| `npm run test:mutations` | Eight specific financial faults introduced one at a time in temporary source copies |
| `npm run test:performance` | Four warm query medians on a fixed 10,000-transaction in-memory ledger |

## Reproduction

The **Extended checks** workflow runs at 05:23 UTC daily. It can also be
started manually. Its 1,000 generated ledgers use the UTC date as a seed
unless a seed was supplied. To replay an entire run, substitute the seed
from the workflow summary in this example. For one failing ledger, use
the replay command emitted by that test.

```sh
SALDO_TEST_SEED=20261213 SALDO_PROPERTY_CASES=1000 npm run test:finance
```

Browser tests import the shared fixture from `e2e/browser.ts`. It reports
uncaught page errors, unexpected HTTP failures and failed requests.
Declare an intentional failure against its exact method, path and status
or network error with a bounded count. Keep an assertion that verifies
the visible recovery. The nightly workflow repeats the audit and desktop
layout suites in UTC, São Paulo and Auckland. These checks simulate
desktop windows in Chromium. Test native DPI settings on Windows separately.

## Interpreting failures

The mutation runner first requires a green baseline. A mutation must match
the source exactly once and produce a failed assertion. A surviving change
means the tests need review. When refactoring, keep the mutation operators
aligned with the intended behavior. This is a targeted sample of financial
risks, not a general coverage percentage.

Performance tests warm each query once and measure seven runs. The median
must meet the fixed budget printed in the Actions summary. These initial
budgets allow for runner variability. Compare a failing commit and its
parent on the same runner before adjusting a budget.

See [releasing](releasing.md) for signing, Windows upgrade tests and
verification after publication.
