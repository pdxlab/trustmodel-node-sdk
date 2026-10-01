/** AGP / governance — guardrail decisions + bound policy + fleet TrustScore.
 *
 * `decide()` routes to the Edge sidecar first (low-latency, in-VPC) and falls back to
 * Aurora; honors `failMode` when the Edge is unreachable — parity with the Python
 * `guardrails` endpoint. */

import type { HttpTransport } from "../http.js";
import type { ResolvedConfig } from "../config.js";
import type { Decision } from "../types.js";
import { TrustModelError } from "../errors.js";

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

  /** Decide whether a tool call is allowed. Edge first, Aurora fallback, failMode on error. */
  async decide(params: DecideParams): Promise<Decision> {
    if (this.cfg.edgeUrl) {
      try {
        const raw = await this.http.request<Record<string, unknown>>("/v1/decide", {
          method: "POST",
          absoluteUrl: `${this.cfg.edgeUrl}/v1/decide`,
          body: edgeBody(params),
        });
        return decisionFromEdge(raw);
      } catch (err) {
        // Edge unreachable → honor failMode rather than hard-failing the caller.
        if (this.cfg.failMode === "open") {
          return { verdict: "allow", reason: "edge_unreachable_fail_open" };
        }
        // fail closed → fall through to Aurora; if that also fails, surface it.
        void (err as TrustModelError);
      }
    }

    // Aurora's /guardrails/check has its own request and response contract; the
    // Edge body 400s there (`action_type` is required).
    const raw = await this.http.request<Record<string, unknown>>(
      "/api/v1/guardrails/check",
      { method: "POST", body: auroraBody(params) },
    );
    return decisionFromAurora(raw);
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
function auroraBody(p: DecideParams): Record<string, unknown> {
  const body: Record<string, unknown> = {
    agent_id: p.agentId,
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
