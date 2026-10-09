# Changelog

All notable changes to `@trustmodel/sdk` are recorded here. Versions follow semver;
before 1.0, a minor bump marks a behaviour change.

## [Unreleased]

Intended release: **0.4.0** (behaviour changes below).

### Fixed
- `agp.decide()` sends Aurora's request fields (`action_type`, `action_payload`,
  `subject_id`) instead of the Edge ones, which Aurora rejected with
  `400 {"action_type": ["This field is required."]}` (TRUS-1856).
- `agp.decide()` normalizes Aurora's reply: `decision` → `verdict`, and `rule_id` /
  `redactions` taken out of `evidence`. They were `undefined` before (TRUS-1856).
- With `failMode: "open"`, an Edge failure no longer skips an available Aurora fallback
  (TRUS-2167).
- Edge-only clients (no API key) now reach Edge; before, every call failed before
  sending (TRUS-1856).
- A malformed `verdict` / `decision` (for example `["allow"]`) is never read as an
  allow, and a non-object Edge reply falls back to Aurora.
- API error messages name the error code or rejected field instead of only the HTTP
  status, and never copy server free text (which can contain request values).
- A request that cannot be built (arguments `JSON.stringify` rejects, such as a BigInt
  or a circular object; a header value with a newline; a non-http(s) URL; a URL with
  credentials, which `fetch` refuses) now throws
  `TrustModelError` with `code: "request_error"` before any I/O. It was reported as
  `network_error`, so under `failMode: "open"` with Edge only it returned a fail-open
  allow without contacting Edge, and GET retries treated it as transient. It never falls
  back to Aurora or reaches `failMode`.
- A network error's message no longer repeats `fetch`'s own text, which can include the
  request URL and any password in it. It names the error and its cause code, e.g.
  `TrustModel request failed: network error (TypeError, ECONNREFUSED)`; the original
  error is on `err.detail`. The same applies to telemetry's `otlp_network_error`.

### Changed — check these before upgrading
- **Edge-only clients with `failMode: "open"` now get real Edge decisions, including
  `deny`.** Before, every call returned allow without contacting Edge.
- **`failMode: "open"` with an API key** returns Aurora's decision during an Edge outage,
  which may be `deny`, instead of a blanket allow.
- **`failMode: "open"` fails open only on a transport failure** (network error,
  timeout). When Edge *answers* with an HTTP error (for example 401 for a revoked key, or
  5xx) or a malformed reply, and there is no Aurora fallback, `decide()` throws
  `TrustModelError` with `code: "edge_refused"` and the HTTP `status`, in either failMode.
  Before, any Edge error under `"open"` returned allow, so a revoked Edge credential
  silently disabled the guardrail.
- A fail-open decision is `{ verdict: "allow", rule_id: "fail_open", stale: true }`; the
  `reason: "edge_unreachable_fail_open"` string is gone. Match on `rule_id`.
- `decide()` throws `TrustModelError` with `code: "validation_error"` (and no `status`)
  for an empty `tool`, an empty `policyName`, or a missing `agentId` when Aurora will be
  called.
- `Decision.verdict` is always a string, `""` when there is no usable verdict.
  `Decision` declares `allow | deny | redact` (was `allow | block | challenge`) and always
  carries `source`.
- The Edge timeout is min(5 s, `timeoutMs`); it was `timeoutMs` (default 60 s).
- `TrustModelError.message` may end with a short summary, e.g.
  `(invalid fields: action_type)`. The full body remains on `err.detail`.
- **An unusable `edgeUrl` / `TRUSTMODEL_EDGE_URL` makes `agp.decide()` throw**
  `code: "config_error"` before any request, in either failMode. It must be an absolute
  `http(s)` URL with no credentials, query or fragment; empty still means no Edge. Before,
  a value such as `127.0.0.1:8787` or `http://svc:token@edge:8787` made every
  `decide()` under `failMode: "open"` return allow. The rest of the client (evaluations,
  agentic, credits, the CLI) is unaffected by the Edge setting.
- `Decision` gains `policy_action` (`"audit"` for an audited permit, otherwise the
  verdict; TRUS-2158) and, from Aurora, `enforcement_mode` (`"monitor"` | `"enforce"`),
  `would_be_decision` and the raw `evidence`. In monitor mode (TRUS-1903) `verdict` is the
  applied `allow` and `would_be_decision` holds the policy's verdict. Enforce on
  `verdict`.
- `agentId` must be a non-blank string when Aurora will be called (whitespace-only was
  sent and rejected by Aurora with a 400).

### Known divergence from the Python SDK
- **Aurora unavailable.** Python 3.9.0 (TRUS-2159) applies `fail_mode` to Aurora
  availability failures: allow under `"open"`, `EdgeUnreachableError` under `"closed"`.
  This SDK applies `failMode` only when Edge is unreachable and there is no Aurora
  fallback; an Aurora failure always throws (`network_error`, or the HTTP status), in
  either mode. This is the more conservative behaviour and is kept until a product
  decision aligns the two (tracked on TRUS-2170).

## [0.3.4]

Last release before this changelog. See the git history for earlier changes.
