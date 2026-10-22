# Conventions in trustmodel-node-sdk

## This is published to npm

Consequences a reviewer should hold onto:

- **No rollback.** A bad release is one customers have already installed.
  `npm deprecate` is the only lever and it does not un-install anything.
- **The public surface is a contract.** Anything exported from `src/index.ts`
  or reachable through `src/endpoints/**` is in customers' builds. A changed
  signature, a narrowed type, or a renamed field is a breaking change even
  when the tests still pass — that is `api-compat`, not style.
- **Errors are read by someone who cannot see our source.** Message text is
  part of the product.

## decide() fails open, on purpose

When the gateway is unreachable or errors, `decide()` allows. A governance
outage must not take down the customer's application. Two things follow:

- Do **not** report the fail-open default as a bug. It was reviewed in depth
  and approved at `4c15f23`.
- **Do** report any change that widens what counts as "unreachable", or that
  makes a *deny* decision fail open. Those are different claims, and the
  second is a security finding.

Fail-open changes need outage evidence behind them, not reasoning.

## Contract tests

`*.contract.test.ts` and `contract/aurora.json` pin the shape the gateway
actually returns. They exist because the SDK and the gateway drift
independently (TRUS-2300). A PR that edits the fixture to make a test pass is
the bug, not the fix.
