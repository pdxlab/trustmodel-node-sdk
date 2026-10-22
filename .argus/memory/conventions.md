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

## decide() fails CLOSED by default

Verified against `main`, not from memory — an earlier draft of this file had
it backwards, which would have suppressed the worst regression this repo can
have.

- `failMode` defaults to **`"closed"`** (`src/config.ts:70`).
- An Edge that *answered* — an HTTP error such as 401 for a revoked key, or a
  malformed reply — is a **refusal, not an outage**. It throws
  `edge_refused` and always blocks (`src/agp/index.ts:103-111`).
- `decide()` returns an allow only when **`failMode === "open"` AND
  `isNetworkOutage(lastEdgeError)`** — positive evidence that the request
  never reached anything (`src/agp/index.ts:119`). The result is marked
  `rule_id: "fail_open"`, `stale: true`.
- Anything else — a TLS failure, an unknown error — throws
  `edge_unreachable`. It may never have left the process, so it must not
  become an allow.

TRUS-1856 / `4c15f23` made it this way. Report a change to that rule, not its
existence. In particular, ALWAYS report:

- the default `failMode` changing from `closed`;
- fail-open triggered by anything other than `isNetworkOutage` — an HTTP
  status, a malformed reply, a 401;
- `isNetworkOutage` widening what it accepts;
- any path where a **deny** becomes an allow.

## Contract tests

`*.contract.test.ts` and `contract/aurora.json` pin the shape the gateway
actually returns. They exist because the SDK and the gateway drift
independently (TRUS-2300). A PR that edits the fixture to make a test pass is
the bug, not the fix.
