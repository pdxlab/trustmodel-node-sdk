import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AgpEndpoint } from "./index.js";
import { HttpTransport } from "../http.js";
import { resolveConfig } from "../config.js";

/**
 * SDK ↔ server contract for POST /api/v1/guardrails/check (TRUS-2231).
 *
 * Pinned to aurora-gateway `agt_adapter/serializers.py` and `agt_adapter/views.py` at
 * origin/main 68c52f71 (9 Oct 2026). This is a cross-repo contract: a change to those
 * serializers or to `_fail_mode_response` must update this fixture in the same change.
 * The test catches drift on the SDK side. Drift on the server side needs a scheduled
 * run against staging (tracked as a follow-up).
 */
const GUARDRAILS_CHECK_REQUEST = {
  // GuardrailsCheckRequestSerializer
  required: ["agent_id", "action_type"],
  optional: ["subject_id", "policy_name", "action_payload"],
} as const;

const DECISION_RESPONSE = {
  // DecisionResponseSerializer
  decisionChoices: ["allow", "deny", "redact"],
  body: {
    decision: "deny",
    policy_action: "deny",
    policy_id: "synthetic-policy",
    reason: "Matched rule 'synthetic-rule'",
    trust_score: 71,
    evidence: { rule_id: "synthetic-rule", redactions: ["recipient"] },
    latency_ms: 3,
  },
  // _fail_mode_response: the whole caller-visible body (TRUS-2157 pins it)
  failModeBody: { decision: "deny", reason: "no_policy_org_default", trust_score: null },
} as const;

const BASE = "https://aurora.test";
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const agp = () => {
  const cfg = resolveConfig({ baseUrl: BASE, apiKey: "tm-test", organizationId: "org-1" });
  return new AgpEndpoint(new HttpTransport(cfg), cfg);
};

let fetchMock: ReturnType<typeof vi.fn>;
const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1].body as string) as Record<string, unknown>;

beforeEach(() => {
  delete process.env.TRUSTMODEL_EDGE_URL;
  fetchMock = vi.fn(async () => json(DECISION_RESPONSE.body));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("contract: request body matches GuardrailsCheckRequestSerializer", () => {
  const allowed = new Set<string>([...GUARDRAILS_CHECK_REQUEST.required, ...GUARDRAILS_CHECK_REQUEST.optional]);

  it.each([
    ["every optional field given", { tool: "email.send", args: { to: "x" }, subject: "synthetic-user-1", agentId: "synthetic-agent", policyName: "synthetic-policy" }],
    ["only what is required", { tool: "email.send", args: {}, agentId: "synthetic-agent" }],
  ])("%s: only server fields are sent, and both required fields are present", async (_label, params) => {
    await agp().decide(params);
    const body = sentBody();
    for (const key of Object.keys(body)) expect(allowed.has(key), `unknown field sent: ${key}`).toBe(true);
    for (const key of GUARDRAILS_CHECK_REQUEST.required) expect(typeof body[key]).toBe("string");
    expect(typeof body.action_payload).toBe("object");
  });

  it("policy_name is omitted, not defaulted, when the caller gives none (the server has no default, TRUS-1900)", async () => {
    await agp().decide({ tool: "email.send", args: {}, agentId: "synthetic-agent" });
    expect(sentBody()).not.toHaveProperty("policy_name");
  });
});

describe("contract: response matches DecisionResponseSerializer", () => {
  it("every server field is read", async () => {
    const d = await agp().decide({ tool: "email.send", args: {}, agentId: "synthetic-agent" });
    expect(d).toMatchObject({
      verdict: "deny",
      policy_action: "deny",
      policy_id: "synthetic-policy",
      reason: "Matched rule 'synthetic-rule'",
      trust_score: 71,
      rule_id: "synthetic-rule",
      redactions: ["recipient"],
      latency_ms: 3,
      source: "aurora",
    });
  });

  it.each(DECISION_RESPONSE.decisionChoices)("decision %s becomes the same verdict", async (decision) => {
    fetchMock.mockImplementation(async () => json({ ...DECISION_RESPONSE.body, decision, policy_action: decision }));
    expect((await agp().decide({ tool: "t", args: {}, agentId: "a" })).verdict).toBe(decision);
  });

  it("the fail-mode body (no policy loaded) is read without inventing fields", async () => {
    fetchMock.mockImplementation(async () => json(DECISION_RESPONSE.failModeBody));
    const d = await agp().decide({ tool: "t", args: {}, agentId: "a" });
    expect(d).toMatchObject({ verdict: "deny", reason: "no_policy_org_default", rule_id: "", policy_id: null });
    expect(d.enforcement_mode).toBeUndefined();
  });
});
