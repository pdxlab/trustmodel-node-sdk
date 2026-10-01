/** AGP / governance — guardrail decisions + bound policy + fleet TrustScore.
 *
 * `decide()` routes to the Edge sidecar first (low-latency, in-VPC) and falls back to
 * Aurora. `failMode` applies only when Edge failed AND there is no Aurora fallback —
 * parity with the Python `guardrails.decide()`. */

import type { HttpTransport } from "../http.js";
import type { ResolvedConfig } from "../config.js";
import type { Decision } from "../types.js";
import { TrustModelError } from "../errors.js";

/** Parity with the Python SDK's `_EDGE_TIMEOUT_SECONDS`. Edge is in-VPC; a slow Edge
 *  should hand over to Aurora quickly instead of holding the tool call for the
 *  client-wide 60 s timeout. */
const EDGE_TIMEOUT_MS = 5_000;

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
    if (!params.tool) {
      throw new TrustModelError("agp.decide(): `tool` is required", {
        code: "validation_error",
      });
    }

    let lastEdgeError: unknown;
    if (this.cfg.edgeUrl) {
      try {
        const raw = await this.http.request<Record<string, unknown>>("/v1/decide", {
          method: "POST",
          absoluteUrl: `${this.cfg.edgeUrl}/v1/decide`,
          body: edgeBody(params),
          // Edge-only installs have no API key; the key is sent when present.
          requireApiKey: false,
          timeoutMs: EDGE_TIMEOUT_MS,
        });
        return decisionFromEdge(raw);
      } catch (err) {
        lastEdgeError = err;
      }
    }

    // TRUS-2167: Aurora is the fallback whenever there is a key to call it with — an
    // Edge failure must not skip central policy. With no Edge configured Aurora is the
    // only path, and a missing key surfaces as MissingApiKeyError, never as an allow.
    if (this.cfg.apiKey || !this.cfg.edgeUrl) {
      if (!params.agentId) {
        throw new TrustModelError(
          "agp.decide(): `agentId` is required when calling Aurora " +
            "/api/v1/guardrails/check (Edge accepts it as optional)",
          { code: "validation_error" },
        );
      }
      // Aurora's /guardrails/check has its own request and response contract; the
      // Edge body 400s there (`action_type` is required).
      const raw = await this.http.request<Record<string, unknown>>(
        "/api/v1/guardrails/check",
        { method: "POST", body: auroraBody(params, params.agentId) },
      );
      return decisionFromAurora(raw);
    }

    // Edge failed and there is no Aurora fallback: only now does failMode decide.
    if (this.cfg.failMode === "open") {
      return {
        verdict: "allow",
        rule_id: "fail_open",
        reason: "Edge unreachable and failMode=open",
        source: "edge",
        stale: true,
      };
    }
    throw new TrustModelError(
      "Edge unreachable and no Aurora fallback configured (failMode=closed)",
      { code: "edge_unreachable", detail: lastEdgeError },
    );
  }

  /** The policy envelope bound to a governed agent. */
  async boundPolicy(slug: string): Promise<unknown> {
    return this.http.request(
      `/api/v1/guardrails/agents/${encodeURIComponent(slug)}/policy/`,
    );
  }

  /** Governed-agent fleet (reads the identity hub once TRUS-1694 lands). */
  async fleet(): Promise<unknown> {
    return this.http.request("/api/v1/agp/agents/");
  }

  /** TrustScore history for a governed agent by slug. */
  async trustScore(slug: string, days = 30): Promise<unknown> {
    return this.http.request(
      `/api/v1/agentic/governed-agents/${encodeURIComponent(slug)}/trust-score/?days=${days}`,
    );
  }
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
  if (p.policyName !== undefined) body.policy_name = p.policyName;
  if (p.subject !== undefined) body.subject_id = p.subject;
  return body;
}

function decisionFromEdge(raw: Record<string, unknown> | null): Decision {
  const r = raw ?? {};
  return { ...r, verdict: String(r.verdict ?? ""), source: "edge" };
}

/** Aurora answers `{decision, policy_id, reason, trust_score, evidence, latency_ms}`;
 *  `rule_id` and `redactions` live under `evidence`. A missing `decision` becomes "",
 *  never "allow". */
function decisionFromAurora(raw: Record<string, unknown> | null): Decision {
  const r = raw ?? {};
  const evidence =
    r.evidence && typeof r.evidence === "object" && !Array.isArray(r.evidence)
      ? (r.evidence as Record<string, unknown>)
      : {};
  const policyId = typeof r.policy_id === "string" && r.policy_id.trim() ? r.policy_id : null;
  return {
    verdict: String(r.decision ?? ""),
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
