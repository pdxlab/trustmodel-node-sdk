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

## [0.3.4]

Last release before this changelog. See the git history for earlier changes.
