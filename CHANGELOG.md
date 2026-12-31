# Changelog

All notable changes to `@trustmodel/sdk` are recorded here. Versions follow semver;
before 1.0, a minor bump marks a behaviour change.

## [Unreleased]

### Security
- **`appliedArgs()` no longer skips a redaction path silently (TRUS-2922).** A path that
  matched nothing in the arguments used to look like a successful redaction, and the tool
  got the value. This is a behaviour change:
  - After an **Edge** decision, or any decision whose `source` isn't `"aurora"`, a path
    that isn't in the arguments throws `TrustModelError` with code `validation_error`
    and nothing is returned. Edge names only arguments that are present, so this is
    always a mismatch, for example an argument whose own name contains a dot (`"p.ssn"`).
    Don't run the tool. Pass the decision itself: an object with only `redactions` has
    no `source` and is treated the same way.
  - After an **Aurora** decision, it calls `console.warn` once per call and returns the
    copy as before. A policy's redact path is sent even when the call has no such field,
    so a miss can be normal. This covers `$.<field>` paths, which the SDK doesn't resolve.

  The error and the warning name the paths only, never argument values. Same rule as the
  Python SDK's `Decision.applied_args()`.

## [0.7.0] - 2026-12-24

Behaviour changes below; before 1.0 a minor bump marks them.

### Added
- **`appliedArgs(decision, args)`** returns a deep copy of the tool arguments with every
  path in `decision.redactions` set to `null`, so a `redact` verdict can run the tool
  without those fields, as `Decision.applied_args()` does in the Python SDK. Paths that
  aren't in the arguments are skipped and the input is never modified. Instances of your
  own classes come back as plain objects (TRUS-2298).

### Changed
- **`decision.redactions` from Edge no longer carries the `args.` prefix**: `args.ssn` is
  now `ssn`, the same as from Aurora. If your code strips `args.` itself, that step
  becomes a no-op; if it matches on the prefixed form, update it (TRUS-2298).

### Removed
- **`zod` is no longer a dependency.** Nothing in the SDK imported it; it was listed
  when the package was scaffolded. Installing `@trustmodel/sdk` no longer pulls in
  zod 3, which has a high-severity advisory (GHSA-mrhx-c7xc-m3w5) fixed only in zod 4.
  If your code imports zod, declare it in your own `package.json` (TRUS-2391).

## [0.6.0] - 2026-11-30

Behaviour changes below; before 1.0 a minor bump marks them.

### Changed — check these before upgrading
- **`failMode: "open"` now applies to Aurora**, with the Python SDK's rule (TRUS-2159,
  TRUS-2170). `decide()` returns `{ verdict: "allow", rule_id: "fail_open", stale: true,
  source: "aurora" }` when Aurora had a network outage (the same cause codes as Edge, or
  the SDK's own timeout), answered 5xx, or sent a 2xx body that was empty, cut off or not
  JSON, and Edge was not configured or was down too. It used to throw. A 3xx, 4xx or 429,
  `ENOTFOUND`, a TLS failure, a request that couldn't be built, and an Edge that answered
  still throw, in either mode. With `failMode: "closed"` every Aurora failure still
  throws, with the same error codes except the 2xx body cases below (TRUS-2550).
- **An Aurora 2xx body that is empty, cut off or not JSON throws
  `unparseable_response`** (with `status`) in `failMode: "closed"`. An empty or non-JSON
  body used to return a decision with an empty `verdict`; a body cut off mid-read used
  to throw `network_error`. All of them block; the error now says what happened
  (TRUS-2550).
- **The API key and organization id are no longer sent to Edge.** With `apiKey` and
  `edgeUrl` set, `decide()` sent `Authorization: Bearer <apiKey>` to whatever `edgeUrl`
  pointed at, and with `organizationId` set it sent `X-Organization-ID` too. Edge
  accepts only its own JWT (it answered the key with 401) and takes its tenant from its
  own enrollment, so no decision changes; Aurora's credential and tenant id just stop
  reaching Edge, as in the Python SDK (TRUS-2550).
- **An Edge 2xx body cut off mid-read is `edge_refused`**, as in the Python SDK. Edge
  answered, so it is not an outage. For an Edge-only client with `failMode: "open"` a
  dropped socket during the body used to return the fail-open allow (TRUS-2550).

## [0.5.0] - 2026-10-27

Behaviour changes below; before 1.0 a minor bump marks them.

### Changed — check these before upgrading
- `agp.boundPolicy(slug)` and `agp.trustScore(slug, days)` throw `validation_error`
  before any request when `slug` is not a non-empty string of ASCII letters, digits,
  `-` and `_` (what the server routes accept, and what the Python SDK's
  `bound_policy()` already checks). `encodeURIComponent` left `.` and `..`, which
  `fetch` resolves: `boundPolicy("..")` requested `/api/v1/guardrails/policy/`, another
  endpoint, with the caller's key. A slug with a space or `/` used to reach the server
  and get a 404; it now throws instead. The message never repeats the value
  (TRUS-2342).
- `agp.trustScore(slug, days)` throws `validation_error` unless `days` is an integer
  from 1 to 90, the range the server accepts. The query string is built with
  `URLSearchParams`, so a JavaScript caller's `"30&x=1"` can no longer add a parameter
  (TRUS-2342).

## [0.4.0] - 2026-10-23

Behaviour changes below; before 1.0 a minor bump marks them.

### Added
- `trustmodel eval-agent --model <name>` sets the model the agent ran on, overriding the
  one the recording or trace names. A `--model` with no usable name after it (missing,
  blank, another option, over 200 characters), or in the `--model=<name>` form, is an
  error, checked before anything is read or sent. The CLI summary has a `▶ model:` line,
  and `--dry-run` shows `agent_model` in the trace (TRUS-2274).
- `autoInit()` options `onDrop` (called with `{ count, reason, status? }` when spans are
  dropped; `reason` is `"rejected"`, `"retry_budget_exhausted"`, `"buffer_full"` or
  `"shutdown"`) and `maxQueueSize`; `tm.droppedSpans`, the total dropped so far; and the
  `DroppedSpans` type, from the package root and `@trustmodel/sdk/telemetry`
  (TRUS-2345).

### Fixed
- The `User-Agent` header and the telemetry scope `version` report the installed
  package version. Both were hard-coded to `0.2.0`, so every release since reported
  itself as 0.2.0 (TRUS-2296).
- `evaluations.create()` and `evaluations.get()` set `evaluation_run_id` from the
  server's `id`, so `evaluations.get(run.evaluation_run_id)` reaches the run. Before, the
  field the types promised was never set, and the follow-up requested
  `/sdk/v1/evaluations/undefined/` and got a 404 after the evaluation had started.
  `id` is kept, and an `evaluation_run_id` the server sends is never overwritten.
  `agentic.get()` does the same: its reply names the run id `id`, while
  `agentic.evaluate()`'s names it `evaluation_run_id` and is returned as sent
  (TRUS-2304).
- `trustmodel eval-agent` sends the model the agent ran on as `agent_model`, so an
  evaluation's **Model** shows it on the console result page (instead of "—") and in the
  PDF report (TRUS-2274). It is read from the recording: the model the API reported
  serving (the first assistant message), else the Claude Agent SDK `system`/`init`
  message, else the start line (`model`, or `opts.model`); the first of each kind wins.
  The served model comes first because the telemetry path records the same, and a
  configured alias would hide a silent model upgrade. Only a usable model name counts: a
  non-blank string of at most 200 characters with no NUL. Anything else in a recording
  is ignored, and an unusable `agent_model` in a `--trace` file is dropped, not sent.
- `agentic.evaluate()` sends the trace's `agent_model` as the top-level field when
  `agentModel` isn't passed, as it already did for `goal`, `name` and `agent_framework`.
  The server reads it from an inline trace itself, but not on the upload path. A blank
  `agentModel` counts as not given; with no model at all `agent_model` is left out. The
  trace is sent as given (TRUS-2274).
- `eval-agent` escapes control characters in what it prints from a file, the server or an
  error: the recording's file name, framework and model; the run id, status, score,
  grade, dimension names and summary (written by an LLM judge that read the trace);
  error messages and details (all as `?`); and the `--dry-run` trace (as `\uXXXX`). A
  crafted file can no longer send escape sequences to the terminal through them.
- `agp.decide()` sends Aurora's request fields (`action_type`, `action_payload`,
  `subject_id`) instead of the Edge ones, which Aurora rejected with
  `400 {"action_type": ["This field is required."]}` (TRUS-1856).
- `agp.decide()` normalizes Aurora's reply: `decision` → `verdict`, and `rule_id` /
  `redactions` taken out of `evidence`. They were `undefined` before (TRUS-1856).
- With `failMode: "open"`, an Edge failure no longer skips an available Aurora fallback
  (TRUS-2167).
- `agp.fleet()` lists the organization's governed agents. It called
  `/api/v1/agp/agents/`, Aurora's internal fleet endpoint, which accepts only service
  credentials, so every customer got `401 missing or invalid Host-Server header`. It now
  calls `GET /api/v1/agentic/governed-agents/` and returns `GovernedAgent[]` (was
  `unknown`): `{ id, slug, name }` for each active agent, ordered by name then slug. This
  is not the internal fleet shape with Edge health, but no caller could depend on that
  shape, because the call never succeeded (TRUS-1933).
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
- A `request_error`'s `err.detail` is `{ stage, name, code }` only. It used to hold the
  original error, whose message repeats a rejected header value (an API key, an org id)
  and whose `.input` keeps a URL with its password, so logging the whole error leaked
  them.
- An Edge `verdict: "audit"` (an audited permit, TRUS-2158) is returned as
  `verdict: "allow"`, `policy_action: "audit"`, as the Python SDK does. Before, it came
  back as `"audit"`, so callers that allow-list `"allow"` blocked every audited call.
- `autoInit()` puts a failed OTLP export back in its buffer once. Before, an HTTP error
  (a non-2xx response) put the batch back twice, so the next successful flush sent every
  span in it twice, and each further failure doubled the copies again, up to
  `maxBufferedSpans`. The copies also pushed newer spans out of the buffer, so those
  were never sent. A network error was already put back once (TRUS-2299).
- `autoInit()` no longer stops delivering spans behind a batch the server always rejects.
  Before, a failed batch went back to the front of the buffer on every error, so one
  rejected batch blocked every later span until the process exited, and each retry
  pushed newer spans out. A rejected batch is now dropped and later spans are sent
  (TRUS-2345).
- `autoInit()` no longer sends a request per `flush()` while the server is down. A
  failed batch waits out its back-off, and flushes during it send nothing (TRUS-2345).

### Changed — check these before upgrading
- **`evaluations.get()` and `agentic.get()` throw `TrustModelError` `validation_error`,
  before any request, for a value that isn't a run id.** A run id is a primitive the
  server's `<int:id>` route accepts: a non-negative safe integer or bigint, or a string
  of ASCII digits (the parameter type now includes `bigint`). Before, any value went
  into the URL through `String()`. Most then got a 404 (now `validation_error`, with no
  `status`), but `"."` and `".."` are path segments `fetch` resolves:
  `evaluations.get("..")` requested `/sdk/v1/`, and `evaluations.get(".")` the
  organization's whole evaluation list. Arrays and boxed numbers, which `String()`
  turned into digits, are refused too. The message never repeats the value.
  `trustmodel eval-agent` stops with this error on its first poll when the server's
  reply has no usable run id (before: a 404 from `/sdk/v1/agentic/evaluations/undefined/`)
  (TRUS-2304).
- **`agentic.evaluate()` throws `TrustModelError` `validation_error` for an unusable
  `agentModel`**: not a string, over 200 characters, or containing NUL. Blank and `null`
  still count as not given. Before, any value was sent as-is. The message never repeats
  the value (TRUS-2274).
- **`trustmodel eval-agent --model`** without a usable name after it, or in the
  `--model=<name>` form, now exits 1 instead of being ignored (TRUS-2274).
- **Edge-only clients with `failMode: "open"` now get real Edge decisions, including
  `deny`.** Before, every call returned allow without contacting Edge.
- **`failMode: "open"` with an API key** returns Aurora's decision during an Edge outage,
  which may be `deny`, instead of a blanket allow.
- **`failMode: "open"` fails open only on evidence of a network outage**: a refused,
  reset or timed-out connection, an unreachable host or network, a temporary DNS failure
  (`EAI_AGAIN`), or the SDK's own Edge timeout. Everything else throws, in either
  failMode, when there is no Aurora fallback:
  - Edge *answered* with an HTTP error (for example 401 for a revoked key, or 5xx) or a
    malformed reply → `code: "edge_refused"` with the HTTP `status`.
  - Edge gave no answer for another reason → `code: "edge_unreachable"`. That covers a
    TLS verification failure (which can mean interception), a host name that does not
    resolve (`ENOTFOUND`, what a typo produces on every call), and a port `fetch`
    refuses. It also covers a service-name `edgeUrl` such as
    `http://trustmodel-edge:8787` while Edge restarts under Docker Compose, because the
    name stops resolving: `failMode: "open"` callers see `edge_unreachable` in that window
    instead of an allow. Treat it like any refusal: block the action and retry later
    (TRUS-2297).

  Before, any Edge error under `"open"` returned allow, so a revoked Edge credential or a
  single typo silently disabled the guardrail.

  A wrong port on a reachable host still fails open, because a refused connection looks
  like a restarting Edge. Alert on decisions with `rule_id: "fail_open"`; the README
  section on running with `failMode: "open"` has an example (TRUS-2297).
- A fail-open decision is `{ verdict: "allow", rule_id: "fail_open", stale: true }`; the
  `reason: "edge_unreachable_fail_open"` string is gone. Match on `rule_id`.
- `decide()` throws `TrustModelError` with `code: "validation_error"` (and no `status`)
  for an empty `tool`, an empty `policyName`, or a missing `agentId` when Aurora will be
  called.
- `Decision.verdict` is always a string, `""` when there is no usable verdict.
  `Decision` declares `allow | deny | redact` (was `allow | block | challenge`) and always
  carries `source`.
- The Edge timeout is min(5 s, `timeoutMs`); it was `timeoutMs` (default 60 s).
- **`timeoutMs` must be from 100 to 2147483647 ms**, or the client constructor throws
  `code: "config_error"`. A smaller value (including `0`, often meant as "no timeout"),
  `NaN` or `Infinity` made every request time out on its own (`setTimeout` treats values
  above 2^31 - 1 as 1 ms), and under `failMode: "open"` every `decide()` returned allow.
- **The Edge decision is built field by field.** Unknown fields in Edge's reply are no
  longer copied onto the `Decision`; fields of the wrong type fall back to their empty
  value; `trust_score` is `null` from Edge (Edge doesn't score); `stale` is `true` only
  when Edge sends the boolean `true`.
- `TrustModelError.message` may end with a short summary, e.g.
  `(invalid fields: action_type)`. The full body remains on `err.detail`.
- **An unusable `edgeUrl` / `TRUSTMODEL_EDGE_URL` makes `agp.decide()` throw**
  `code: "config_error"` before any request, in either failMode. It must be an absolute
  `http(s)` URL with no credentials, query or fragment; empty still means no Edge. Before,
  a value such as `127.0.0.1:8787` or `http://svc:token@edge:8787` made every
  `decide()` under `failMode: "open"` return allow. The rest of the client (evaluations,
  agentic, credits, the CLI) is unaffected by the Edge setting.
- `Decision` gains `policy_action` (`"audit"` for an audited permit, otherwise the
  verdict; TRUS-2158; an `audit` label never accompanies a block). From Aurora it also
  gains `would_be_decision`, the raw `evidence`, and `enforcement_mode`
  (`"monitor"` | `"enforce"`) when the reply carries it. It is absent for the org
  fail-mode reply that answers when no policy is loaded, which carries no evidence. In
  monitor mode (TRUS-1903) `verdict` is the applied `allow` and `would_be_decision` holds
  the policy's verdict. From Edge it gains `matched_framework_tags` and
  `policy_version`. Enforce on `verdict`.
- `agentId` must be a non-blank string when Aurora will be called (whitespace-only was
  sent and rejected by Aurora with a 400).
- **`autoInit()` retries only what can succeed later** (TRUS-2345). The policy is
  modelled on OpenTelemetry's OTLP/HTTP exporter:
  - A network error, a timeout, or HTTP 429, 500, 502, 503 or 504 is retried on a later
    flush, after a back-off of 1 s × 1.5ⁿ (±20%). On 429 and 503 a `Retry-After` header
    (whole seconds or an HTTP date) sets the wait instead, capped at 60 s.
  - After 5 attempts in total the batch is dropped.
  - **Any other status (400, 401, 403, 413, 501…) drops the batch at once.** Before,
    every failure was retried, without limit.
  - Differences from OpenTelemetry: 500 is retried, because the TrustModel API answers
    500 for a transient ingest failure and ingest is idempotent per span; OTel reads
    `Retry-After` on all four of its retryable statuses, with no cap.
- **Each export times out after 10 s** (OTel's default) and counts as a network error,
  so it is retried. Before, there was no timeout.
- **A full queue drops the incoming span**, not a queued one, as OpenTelemetry's
  `BatchSpanProcessor` does. The new `maxQueueSize` option sets how many spans can wait
  (default 2048, or `maxBufferedSpans` if larger). `maxBufferedSpans` keeps its default
  of 100 and now also sets how many spans go in one request, so a large queue is sent in
  several requests.
- **`maxBufferedSpans` must be a whole number of at least 1, and `maxQueueSize` at least
  `maxBufferedSpans`**, or `autoInit()` throws `TrustModelError` with
  `code: "config_error"`. Before, `0` sent every span on its own, and `NaN` turned
  automatic flushing off.
- **Dropped spans are reported**, through the new `onDrop` option or a `console.warn`.
  Without `onDrop`, the SDK prints one warning naming the count, the reason and the HTTP
  status, never span content. It prints again only after a failed export is followed by
  a successful one.
- **One export at a time.** `flush()` during an export waits for it, then sends what was
  recorded meanwhile; concurrent callers share that second export.
- **`flush()` while a batch is backing off resolves without sending.** It still rejects
  (`otlp_export_failed` with `status`, or `otlp_network_error`) when the export it makes
  fails, as before.
- **`shutdown()` waits for the export in flight**, then tries what is left once, without
  waiting out the back-off. Before, it could return while an export was still running.
  - A batch the server rejects is dropped as `rejected`, and the rest is still tried.
  - After a retryable failure, the rest is dropped as `"shutdown"` without being sent, so
    shutdown takes at most one more timeout.
  - `shutdown()` rejects with the first error.
- **On `beforeExit` (Node), `autoInit()` now runs `shutdown()` instead of `flush()`**.
  So a batch that is backing off is tried once more at exit and then dropped, and the
  flush timer stops.

### Known divergence from the Python SDK
- **Aurora unavailable.** Python 3.9.0 (TRUS-2159) applies `fail_mode` to Aurora
  availability failures: allow under `"open"`, `EdgeUnreachableError` under `"closed"`.
  This SDK applies `failMode` only when Edge is unreachable and there is no Aurora
  fallback; an Aurora failure always throws (`network_error`, or the HTTP status), in
  either mode. This is the more conservative behaviour and is kept until a product
  decision aligns the two (tracked on TRUS-2170).
- **What counts as an Edge outage.** Python treats any `requests` connection error as
  an outage, including a host name that does not resolve and a URL with no scheme. This
  SDK fails open only on the outage evidence listed above. Python's handling of Edge HTTP
  errors and configuration errors is TRUS-2170.
- **`policy_name` left out.** When the caller gives no `policyName`, this SDK leaves
  `policy_name` out of the Aurora request, so a tenant on the shared evaluator gets its
  primary policy (TRUS-1900). Python 3.9.0 sends `policy_name: "default"`. This SDK
  matches the server's contract.
- **`agent_model` from a trace.** Python 3.9.0's `agentic.evaluate()` sends
  `agent_model` only when the caller passes it; it doesn't read it from the trace file.
  This SDK falls back to the trace's `agent_model` (TRUS-2274).
- **Run ids.** Python 3.9.0's `Evaluation` and `AgenticEvaluationDetail` name the run
  id `id` only, and its `get()` methods put the value into the URL unchecked. This SDK
  sets `evaluation_run_id` as well and checks the value first (TRUS-2304).

## [0.3.4]

Last release before this changelog. See the git history for earlier changes.
