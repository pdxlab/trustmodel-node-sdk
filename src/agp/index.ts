/** AGP / governance — guardrail decisions + bound policy + fleet TrustScore.
 *
 * `decide()` routes to the Edge sidecar first (low-latency, in-VPC) and falls back to
 * Aurora. `failMode: "open"` allows only when no transport could give a decision and
 * every failure was an availability failure: an Edge outage, and an Aurora outage, 5xx
 * or unreadable 2xx body (TRUS-2550, same rule as the Python SDK after TRUS-2159 and
 * TRUS-2170, and the MCP server's guardrails tool). An Edge that answered — HTTP error
 * or malformed reply — refused; that never becomes an allow, in either failMode. */

import type { HttpTransport } from "../http.js";
import type { ResolvedConfig } from "../config.js";
import type { Decision, GovernedAgent } from "../types.js";
import { TrustModelError } from "../errors.js";
import { isAvailabilityFailure, isNetworkOutage } from "../http.js";

/** Parity with the Python SDK's `_EDGE_TIMEOUT_SECONDS`. Edge is in-VPC; a slow Edge
 *  should hand over to Aurora quickly instead of holding the tool call for the
 *  client-wide 60 s timeout. */
const EDGE_TIMEOUT_MS = 5_000;

/** What the server's `<slug:slug>` route converter matches: ASCII letters, digits, `-`
 *  and `_`. Parity with the Python SDK's `validate_slug` (TRUS-2342). */
const SLUG = /^[-a-zA-Z0-9_]+$/;

/** The slug as a URL path segment. Anything the server route would not match throws
 *  `validation_error` before a request: `encodeURIComponent` leaves "." and "..", which
 *  `fetch` resolves to another endpoint (`boundPolicy("..")` requested
 *  `/api/v1/guardrails/policy/`). The message never repeats the value. */
function slugSegment(v: unknown, method: string): string {
  if (typeof v === "string" && SLUG.test(v)) return v;
  throw new TrustModelError(
    `${method}: \`slug\` must be non-empty and contain only letters, numbers, underscores, and hyphens`,
    { code: "validation_error" },
  );
}

export interface DecideParams {
  /** Tool/action being gated, e.g. "send_email". */
  tool: string;
  /** Tool arguments. */
  args: Record<string, unknown>;
  subject?: string;
  /** Canonical agent id (threads to the identity hub, TRUS-1694). Required by Aurora. */
  agentId?: string;
  policyName?: string;
}

export class AgpEndpoint {
  constructor(
    private readonly http: HttpTransport,
    private readonly cfg: ResolvedConfig,
  ) {}

  /** Decide whether a tool call is allowed. Edge first, Aurora fallback, failMode last. */
  async decide(params: DecideParams): Promise<Decision> {
    // An unusable Edge URL is never skipped and never reaches failMode: skipping it
    // would route an Edge-only install to "no Edge", and an Edge install to Aurora,
    // without anyone noticing the configuration is broken.
    if (this.cfg.edgeUrlError) {
      throw new TrustModelError(this.cfg.edgeUrlError, { code: "config_error" });
    }
    if (typeof params.tool !== "string" || !params.tool.trim()) {
      throw new TrustModelError("agp.decide(): `tool` is required", {
        code: "validation_error",
      });
    }
    if (
      params.policyName != null &&
      (typeof params.policyName !== "string" || !params.policyName.trim())
    ) {
      throw new TrustModelError(
        "agp.decide(): `policyName` must be a non-empty string when given",
        { code: "validation_error" },
      );
    }

    let lastEdgeError: unknown;
    if (this.cfg.edgeUrl) {
      try {
        const raw = await this.http.request<Record<string, unknown>>("/v1/decide", {
          method: "POST",
          absoluteUrl: `${this.cfg.edgeUrl}/v1/decide`,
          body: edgeBody(params),
          // Edge-only installs have no API key. TRUS-2550: when there is one, it is
          // never sent to Edge, which accepts only its own JWT, and neither is the
          // organization id, which Edge takes from its own enrollment. Aurora's
          // credential and tenant id must not reach whatever edgeUrl points at.
          requireApiKey: false,
          auroraHeaders: false,
          // A 2xx that can't be read in full is an answer, so it is a refusal, never
          // an outage (as the Python SDK).
          strictJson: true,
          timeoutMs: Math.min(EDGE_TIMEOUT_MS, this.cfg.timeoutMs),
        });
        return decisionFromEdge(raw);
      } catch (err) {
        // A request that could not be built (unserializable args, bad header) is the
        // caller's bug, identical on every path: surface it, never fall back or fail open.
        if (err instanceof TrustModelError && err.code === "request_error") throw err;
        lastEdgeError = err;
      }
    }

    // TRUS-2167: Aurora is the fallback whenever there is a key to call it with — an
    // Edge failure must not skip central policy. With no Edge configured Aurora is the
    // only path, and a missing key surfaces as MissingApiKeyError, never as an allow.
    // The only Aurora credential this SDK has is the API key. If another auth method is
    // added, it must count here too, or its clients would skip Aurora and fail open.
    const auroraAvailable = Boolean(this.cfg.apiKey) || !this.cfg.edgeUrl;
    if (auroraAvailable) {
      if (typeof params.agentId !== "string" || !params.agentId.trim()) {
        throw new TrustModelError(
          "agp.decide(): `agentId` is required when calling Aurora " +
            "/api/v1/guardrails/check (Edge accepts it as optional)",
          { code: "validation_error" },
        );
      }
      // Aurora's /guardrails/check has its own request and response contract; the
      // Edge body 400s there (`action_type` is required).
      let raw: unknown;
      try {
        raw = await this.http.request<unknown>("/api/v1/guardrails/check", {
          method: "POST",
          body: auroraBody(params, params.agentId),
          strictJson: true,
        });
      } catch (err) {
        // TRUS-2550: before this, every Aurora failure threw, so failMode "open" was a
        // no-op for a client with an API key. It now applies when Aurora was
        // unavailable (outage evidence, 5xx, unreadable 2xx body) AND Edge was not
        // configured or was down too. An Edge that answered refused; an Edge failure
        // without outage evidence (ENOTFOUND, TLS) is not an outage. Every other
        // case throws Aurora's error, as before.
        if (
          this.cfg.failMode === "open" &&
          isAvailabilityFailure(err) &&
          (lastEdgeError === undefined || isNetworkOutage(lastEdgeError))
        ) {
          return failOpenDecision(
            lastEdgeError === undefined ? "Aurora" : "Edge and Aurora",
            "aurora",
          );
        }
        throw err;
      }
      return decisionFromAurora(raw);
    }

    // Edge failed and there is no Aurora fallback. An Edge that answered (an HTTP error,
    // e.g. 401 for a revoked key, or a malformed reply) is a refusal, not an outage:
    // fail-open would silently disable the guardrail, so it always blocks.
    const noAnswer = lastEdgeError instanceof TrustModelError && lastEdgeError.code === "network_error";
    if (!noAnswer) {
      // A 2xx whose body was unusable keeps no status: the status was fine, the body
      // was not (as the Python SDK). The raw status stays on `detail`.
      const status =
        lastEdgeError instanceof TrustModelError && lastEdgeError.code !== "unparseable_response"
          ? lastEdgeError.status
          : undefined;
      throw new TrustModelError(
        `Edge refused the decision${status ? ` (HTTP ${status})` : " (malformed reply)"} and ` +
          "no Aurora fallback is configured",
        { code: "edge_refused", status, detail: lastEdgeError },
      );
    }
    // No answer from Edge. failMode "open" applies only with positive evidence of an
    // outage (refused or reset connection, unreachable host, the SDK's own timeout).
    // Anything else (a port fetch refuses, a TLS verification failure, an unknown
    // error) may never have left this process, so it is not allowed to become an allow:
    // the same allow-listing decide() applies to verdicts.
    if (this.cfg.failMode === "open" && isNetworkOutage(lastEdgeError)) {
      return failOpenDecision("Edge", "edge");
    }
    throw new TrustModelError(
      this.cfg.failMode === "open"
        ? "Edge request failed without evidence of a network outage, so failMode=open " +
            `does not apply, and no Aurora fallback is configured (${(lastEdgeError as Error).message})`
        : "Edge unreachable and no Aurora fallback configured (failMode=closed)",
      { code: "edge_unreachable", detail: lastEdgeError },
    );
  }

  /** The policy envelope bound to a governed agent. */
  async boundPolicy(slug: string): Promise<unknown> {
    return this.http.request(
      `/api/v1/guardrails/agents/${slugSegment(slug, "agp.boundPolicy()")}/policy/`,
    );
  }

  /** The organization's active governed agents, ordered by name then slug. TRUS-1933:
   *  `/api/v1/agp/agents/` is Aurora's internal fleet endpoint and accepts only service
   *  credentials, so it answered 401 to every customer key. */
  async fleet(): Promise<GovernedAgent[]> {
    return this.http.request<GovernedAgent[]>("/api/v1/agentic/governed-agents/");
  }

  /** TrustScore history for a governed agent by slug, over the last `days` days (1-90,
   *  the range the server accepts). */
  async trustScore(slug: string, days = 30): Promise<unknown> {
    const segment = slugSegment(slug, "agp.trustScore()");
    // A JavaScript caller can pass any value; "30&x=1" used to add a query parameter.
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 90) {
      throw new TrustModelError(
        "agp.trustScore(): `days` must be an integer from 1 to 90",
        { code: "validation_error" },
      );
    }
    const query = new URLSearchParams({ days: String(days) });
    return this.http.request(`/api/v1/agentic/governed-agents/${segment}/trust-score/?${query}`);
  }
}

/** The labelled allow failMode "open" returns. `stale: true` and `rule_id: "fail_open"`
 *  keep it distinguishable from a policy decision; `source` names the transport the SDK
 *  got furthest with. Aurora never records it. */
function failOpenDecision(unreachable: string, source: "edge" | "aurora"): Decision {
  return {
    verdict: "allow",
    policy_action: "allow",
    rule_id: "fail_open",
    reason: `${unreachable} unreachable and failMode=open`,
    source,
    stale: true,
  };
}

/** Edge `POST /v1/decide` body. */
function edgeBody(p: DecideParams): Record<string, unknown> {
  return {
    tool: p.tool,
    args: p.args ?? {},
    subject: p.subject,
    agent_id: p.agentId,
    policy_name: p.policyName,
  };
}

/** Aurora `POST /api/v1/guardrails/check` body — field names per aurora-gateway
 *  `GuardrailsCheckRequestSerializer`. `policy_name` is omitted, not defaulted, when the
 *  caller gives none: Aurora resolves an omitted name to the tenant's primary policy
 *  (TRUS-1900). */
function auroraBody(p: DecideParams, agentId: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    agent_id: agentId,
    action_type: p.tool,
    action_payload: p.args ?? {},
  };
  if (p.policyName != null) body.policy_name = p.policyName;
  if (p.subject != null) body.subject_id = p.subject;
  return body;
}

/** Only a string can be a verdict. String(["allow"]) is "allow", so coercing a
 *  malformed array (or anything else) would manufacture an allow. */
function verdictOf(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stringOr(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

function nonBlankOrNull(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}

/** `args.ssn` → `ssn`. Edge names a redacted field from the root of its request;
 *  `appliedArgs` walks paths relative to the tool arguments, so with the prefix left on
 *  nothing would be redacted. Aurora strips it server-side (TRUS-2298). */
function edgeRedactionPath(path: string): string {
  return path.startsWith("args.") ? path.slice("args.".length) : path;
}

/** Thrown inside the Edge try block, so a malformed Edge reply falls back to Aurora
 *  like any other Edge failure instead of becoming an unusable decision.
 *
 *  Built field by field, never by spreading the reply, so Edge can't set a field to a
 *  type the SDK doesn't declare, and unknown fields are dropped (same as the Python SDK's
 *  `_decision_from_edge`).
 *
 *  TRUS-2158: Edge reports an audited permit as `verdict: "audit"`, where Aurora sends
 *  `decision: "allow"` plus `policy_action: "audit"`. Normalized to Aurora's shape, so
 *  `verdict` stays allow | deny | redact and an audited call runs. */
function decisionFromEdge(raw: unknown): Decision {
  if (!isPlainObject(raw)) {
    throw new TrustModelError("Edge returned a non-object decision", {
      code: "edge_malformed_response",
    });
  }
  const edgeVerdict = verdictOf(raw.verdict);
  return {
    verdict: edgeVerdict === "audit" ? "allow" : edgeVerdict,
    policy_action: edgeVerdict,
    rule_id: stringOr(raw.rule_id, ""),
    reason: stringOr(raw.reason, ""),
    redactions: stringList(raw.redactions).map(edgeRedactionPath),
    matched_framework_tags: stringList(raw.matched_framework_tags),
    policy_id: nonBlankOrNull(raw.policy_id),
    policy_version: nonBlankOrNull(raw.policy_version),
    // Edge doesn't score.
    trust_score: null,
    latency_ms: Number.isFinite(raw.latency_ms) ? (raw.latency_ms as number) : 0,
    // Edge's own flag: it decided from a cached policy it could not refresh.
    stale: raw.stale === true,
    source: "edge",
  };
}

/** The governance action the matched rule asked for (TRUS-2158): `audit` for an
 *  audited permit, otherwise the verdict. Enforce on `verdict`, never on this. Only an
 *  allow can carry `audit`, as in aurora-gateway's `policy_action_for`: a block is
 *  reported as the block it is. */
function policyActionOf(v: unknown, verdict: string): string {
  if (typeof v !== "string" || !v) return verdict;
  return v === "audit" && verdict !== "allow" ? verdict : v;
}

/** Aurora answers `{decision, policy_action, policy_id, reason, trust_score, evidence,
 *  latency_ms}`; `rule_id` and `redactions` live under `evidence`. A missing `decision`
 *  becomes "", never "allow".
 *
 *  Monitor mode (aurora-gateway #838, TRUS-1903): `decision` is the verdict actually
 *  applied (allow) and the policy's real verdict is `evidence.would_be_decision`. Both
 *  are surfaced so a monitor-mode allow is distinguishable from an enforced one. */
function decisionFromAurora(raw: unknown): Decision {
  const r = isPlainObject(raw) ? raw : {};
  const evidence = isPlainObject(r.evidence) ? r.evidence : {};
  const policyId = typeof r.policy_id === "string" && r.policy_id.trim() ? r.policy_id : null;
  const verdict = verdictOf(r.decision);
  return {
    verdict,
    policy_action: policyActionOf(r.policy_action, verdict),
    // Only when the reply says so. The org fail-mode reply (no policy loaded) carries no
    // evidence; labelling it "enforce" would present an allow no policy made as enforced.
    ...(typeof evidence.enforcement_mode === "string"
      ? { enforcement_mode: evidence.enforcement_mode }
      : {}),
    would_be_decision:
      typeof evidence.would_be_decision === "string" ? evidence.would_be_decision : null,
    evidence,
    rule_id: String(evidence.rule_id ?? ""),
    reason: String(r.reason ?? ""),
    redactions: Array.isArray(evidence.redactions) ? evidence.redactions.map(String) : [],
    policy_id: policyId,
    trust_score: typeof r.trust_score === "number" ? Math.trunc(r.trust_score) : null,
    latency_ms: Number(r.latency_ms) || 0,
    stale: false,
    source: "aurora",
  };
}
