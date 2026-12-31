# @trustmodel/sdk

Official **TypeScript / Node** SDK for [TrustModel](https://trustmodel.ai) — AI trust
evaluation, OpenTelemetry telemetry, and agent governance (AGP). Parity with the Python
SDK (`trustmodel` on PyPI) for the three core surfaces.

> **Status: scaffold under review.** Core client (eval / AGP) lands next; telemetry
> (`autoInit`) is scaffolded. See [`docs/DESIGN.md`](docs/DESIGN.md).

## Install

```bash
npm install @trustmodel/sdk
# Telemetry (OTel) is optional — install the OTel peers only if you use autoInit():
npm install @opentelemetry/api @opentelemetry/sdk-trace-node \
  @opentelemetry/exporter-trace-otlp-http @opentelemetry/resources \
  @opentelemetry/semantic-conventions
```

Requires Node **>= 22.12**.

## One-command agent eval (CLI)

```bash
npm i @trustmodel/sdk
export TRUSTMODEL_API_KEY=tm-...
npx trustmodel eval-agent           # auto-detects .codenow/runs recordings → TrustScore
# npx trustmodel eval-agent --trace trace.json --agent my-agent
# npx trustmodel eval-agent --run run.jsonl --model <model-id> --dry-run
```

The model the agent ran on is read from the recording and stored on the evaluation (it
shows as **Model** on the result page). Pass `--model <model-id>` to set it when the
recording doesn't name one, or to override it (`--model <name>`, with a space). `--dry-run`
prints what would be sent.

## Quick start

```ts
import { TrustModelClient } from "@trustmodel/sdk";

const tm = new TrustModelClient({ apiKey: process.env.TRUSTMODEL_API_KEY });

// Model eval → TrustScore
const run = await tm.evaluations.create({
  modelIdentifier: "gpt-4o",
  vendorIdentifier: "openai",
});
// Poll until status is "completed", "failed" or "cancelled" (the terminal states).
// A value that isn't a run id throws validation_error.
const result = await tm.evaluations.get(run.evaluation_run_id);

// Agent eval — one call, no upload dance (inline trace)
const agentRun = await tm.agentic.evaluate({
  trace: { goal: "Book a flight", steps: [{ step_type: "final_answer", content: "Booked" }] },
  agentFramework: "langchain",
  governedAgent: "my-agent",   // binds the score to the AGP agent
});

// Governance — gate a tool call. Allow-list the verdict: anything other than "allow"
// (including "") means do not run the tool, unless you handle "redact" as shown below.
// Aurora decisions and `agp.fleet()` also need your organization id: `organizationId` or
// TRUSTMODEL_ORGANIZATION_ID, or the call fails with `organization_required`.
// `args` are stored verbatim with the decision for audit, so send only what the policy
// needs: never credentials, PHI or other personal data it doesn't match on.
const decision = await tm.agp.decide({
  tool: "send_email",
  args: { recipient_domain: "example.com" },
  agentId: "my-agent",   // required whenever the decision comes from Aurora
});
if (decision.verdict !== "allow") {
  throw new Error(`blocked by policy: ${decision.rule_id} — ${decision.reason}`);
}
// Enforce on `verdict` only. For reporting, `policy_action` is "audit" for an audited
// permit, and `enforcement_mode: "monitor"` means the org is onboarding in monitor
// mode: the call was allowed, and `would_be_decision` is what the policy would enforce.

// A "redact" verdict blocks above. To run the tool without the redacted fields instead,
// handle it before that check: `appliedArgs` (exported by @trustmodel/sdk) returns a
// deep copy of the arguments with every redacted path set to null. Pass the decision
// itself: a path that isn't in the arguments throws after an Edge decision (don't run
// the tool) and logs a console.warn after an Aurora one; it is never skipped silently.
//   if (decision.verdict === "redact") return sendEmail(appliedArgs(decision, args));

// The organization's active governed agents: [{ id, slug, name }], ordered by name.
// `slug` is what decide({ agentId }) and trustScore(slug) take.
const agents = await tm.agp.fleet();
```

## Telemetry (OTel) — SKU2

Dependency-free, **edge-safe** OTLP export (Node, Deno, Bun, Workers) — no
`@opentelemetry/*` required. Wrap work in `span()`; traces stream to TrustModel with
the `trustmodel.agent_id` binding the backend needs.

```ts
import { autoInit } from "@trustmodel/sdk/telemetry";

const tm = autoInit({
  apiKey: process.env.TRUSTMODEL_API_KEY!,
  agentId: "my-agent",     // → trustmodel.agent_id (binds to your agent)
  domain: "general_ai",
});

const answer = await tm.span("llm.call", async () => callOpenAI(prompt), { model: "gpt-4o" });

await tm.flush();      // send buffered spans (also auto-flushes on a timer + on exit)
```

**Delivery is best-effort, and telemetry doesn't block your agent's own work.** Each
export times out after 10 s. A network error, a timeout or HTTP 429/500/502/503/504 is
retried on later flushes with back-off, up to 5 attempts; `Retry-After` is honoured on 429
and 503. Any other error status drops the batch. Spans wait in a queue of `maxQueueSize`
(default 2048) and are sent `maxBufferedSpans` (default 100) per request. A span that
finishes while the queue is full is dropped. Count drops with `onDrop`; without it, the
SDK writes one `console.warn`, and another only after exports recover from a failure:

```ts
const tm = autoInit({
  apiKey: process.env.TRUSTMODEL_API_KEY!,
  agentId: "my-agent",
  domain: "general_ai",
  onDrop: ({ count, reason, status }) => metrics.increment("tm.spans_dropped", count, { reason, status }),
});

tm.droppedSpans;       // total dropped so far
await tm.shutdown();   // waits for the export in flight, then one last try (see below)
```

Each request is limited to 10 s. With a receiver that never answers, `shutdown()` takes up
to about 20 s: the export in flight, then one last attempt. With a slow one, it takes one
request per `maxBufferedSpans` spans queued. Allow for that in a SIGTERM handler.

### Automatic instrumentation (openai / anthropic / langchain)

Opt-in, zero-code capture via OpenInference — install the OTel + instrumentor peers, then:

```bash
npm i @opentelemetry/sdk-trace-node @opentelemetry/sdk-trace-base \
  @opentelemetry/exporter-trace-otlp-http @opentelemetry/resources @opentelemetry/instrumentation \
  @arizeai/openinference-instrumentation-openai   # + -langchain / -anthropic as needed
```

```ts
import { enableAutoInstrumentation } from "@trustmodel/sdk";

const ai = await enableAutoInstrumentation({
  apiKey: process.env.TRUSTMODEL_API_KEY!,
  agentId: "my-agent",
  domain: "general_ai",
});
// Every openai/anthropic call is now traced to TrustModel automatically.
// ai.installed → the instrumentors that were wired
```

The **dependency-free** `autoInit()` above needs none of these — it's the edge-safe path.
`enableAutoInstrumentation()` is the full-OTel path for Node when you want zero-code capture.

## Configuration

| Option | Env | Default |
|---|---|---|
| `apiKey` | `TRUSTMODEL_API_KEY` | — |
| `baseUrl` | `TRUSTMODEL_BASE_URL` | per `environment` |
| `environment` | — | `production` (`qa`, `local`) |
| `organizationId` | `TRUSTMODEL_ORGANIZATION_ID` | — (→ `X-Organization-ID`) |
| `edgeUrl` | `TRUSTMODEL_EDGE_URL` | — (guardrails Edge; absolute `http(s)` URL with no credentials, query or fragment) |
| `timeoutMs` | — | `60000` (100–2147483647 ms) |
| `failMode` | — | `closed`. `open` allows a call only when no transport could give a decision because of an outage: Edge down with no Aurora fallback, or Aurora down, answering 5xx or sending an unreadable body (with Edge not configured or down too). A service-name `edgeUrl` throws `edge_unreachable` while Edge restarts instead; see [Running with `failMode: "open"`](#running-with-failmode-open) |

Auth is `Authorization: Bearer <apiKey>` plus `X-Organization-ID`, identical to the Python
SDK's API-key mode. Both headers go to Aurora only and are never sent to Edge, which
authenticates with its own JWT and takes its tenant from its own enrollment. The Node SDK does not yet support OAuth client credentials, so the
`govern:enforce` credentials issued by Add to Governance → Direct HTTP can't be used here.

### `agp.decide()` errors (`TrustModelError.code`)

| Code | Meaning | Fails open? |
|---|---|---|
| `validation_error` | Bad `tool`, `policyName` or `agentId` | Never |
| `config_error` | Unusable `edgeUrl` (thrown by `decide()`) or `timeoutMs` (thrown by the constructor) | Never |
| `request_error` | The request couldn't be built: unserializable `args`, an invalid header value, a URL with credentials | Never |
| `edge_refused` | Edge answered with an HTTP error or a malformed reply, and there's no Aurora fallback | Never |
| `edge_unreachable` | Edge gave no answer, and either `failMode` is `closed` or there's no evidence of a network outage | `failMode: "open"` returns `{ verdict: "allow", rule_id: "fail_open", stale: true }` instead, only on a network outage |
| `network_error` | Aurora couldn't be reached | `failMode: "open"` returns the fail-open allow instead, only on a network outage (see below) |
| `unparseable_response` | Aurora answered 2xx with a body that was empty, cut off, or not JSON | `failMode: "open"` returns the fail-open allow instead |
| none; `status` set | Aurora answered with an HTTP error | 5xx only: `failMode: "open"` returns the fail-open allow instead. 3xx, 4xx and 429 never |

### Running with `failMode: "open"`

`failMode` applies only when no transport could give a decision. With an API key, an Edge
failure falls back to Aurora, which makes the decision. `failMode: "open"` turns a failure
into an allow only when it is an **outage**, on every transport that was tried. This is the
Python SDK's rule (3.10.0) and the MCP server's (TRUS-2550).

Edge-only client (`edgeUrl` set, no API key):

| Edge failure | `decide()` with `failMode: "open"` |
|---|---|
| Connection refused, reset or aborted, or the socket broke or closed; a timeout, including the SDK's own Edge timeout; a temporary DNS failure (`EAI_AGAIN`); host or network unreachable | Returns `{ verdict: "allow", rule_id: "fail_open", stale: true }` |
| Anything else with no HTTP answer: a host name that doesn't exist (`ENOTFOUND`), a TLS verification failure, a port `fetch` refuses, an error with no cause code | Throws `edge_unreachable` |
| Edge answered with an HTTP error, or with a malformed reply, including a 2xx body cut off mid-read | Throws `edge_refused` |

Client with an API key (Aurora alone, or Aurora as the Edge fallback):

| Aurora failure | `decide()` with `failMode: "open"` |
|---|---|
| A network outage (same cause codes as Edge, or the SDK's own timeout); a 5xx; a 2xx body that is empty, cut off or not JSON. With Edge configured, only if Edge was down too | Returns `{ verdict: "allow", rule_id: "fail_open", stale: true, source: "aurora" }` |
| Edge answered (any HTTP error or malformed reply), or failed without outage evidence (`ENOTFOUND`, TLS) | Throws Aurora's error |
| `ENOTFOUND`, a TLS failure, an error with no cause code; 3xx, 4xx (a revoked key), 429; a request that couldn't be built; a missing API key | Throws Aurora's error |
| A 2xx whose JSON isn't an object | Returns a decision with an empty `verdict`, which blocks |

With `failMode: "closed"`, every Aurora failure throws as in 0.5.0, except a 2xx body that
is empty, cut off or not JSON, which now throws `unparseable_response`.

The outage cause codes are `ECONNREFUSED`, `ECONNRESET`, `ECONNABORTED`, `EPIPE`,
`ETIMEDOUT`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`, `UND_ERR_CONNECT_TIMEOUT`,
`UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`, `UND_ERR_SOCKET` and `UND_ERR_CLOSED`.

**Alert on fail-open allows.** An `edgeUrl` with the wrong port on a reachable host gets a
refused connection, which the SDK can't tell apart from a restarting Edge. Every call is
then allowed with no policy decision, and the SDK logs nothing. Count decisions with
`rule_id === "fail_open"`, and alert when the count stays above zero for longer than an
Edge restart takes: Edge is down, or `edgeUrl` points at the wrong port.

```ts
const decision = await tm.agp.decide({ tool: "send_email", args, agentId: "my-agent" });
if (decision.rule_id === "fail_open") {
  metrics.increment("trustmodel.decide.fail_open"); // allowed without a policy decision
}
```

Match on `rule_id`, not `stale`: Edge also sets `stale: true` when it decides from a cached
policy it couldn't refresh.

**Service-name Edge URLs throw during a restart.** With Docker Compose, or anywhere Edge's
host name stops resolving while it restarts, `http://trustmodel-edge:8787` fails with
`ENOTFOUND`. That is also what a mistyped host gives on every call, so it isn't treated as
an outage: `decide()` throws `edge_unreachable` instead of failing open. Expect these
exceptions during an Edge restart, and treat them like any refusal: block the action and
retry later.

```ts
import { TrustModelError } from "@trustmodel/sdk";

let decision;
try {
  decision = await tm.agp.decide({ tool: "send_email", args, agentId: "my-agent" });
} catch (err) {
  if (err instanceof TrustModelError && (err.code === "edge_unreachable" || err.code === "edge_refused")) {
    return retryLater(call); // no policy decision: don't run the tool
  }
  throw err;
}
```

## License

See [`LICENSE`](LICENSE). (License is a launch decision — see `docs/DESIGN.md` §2.)
