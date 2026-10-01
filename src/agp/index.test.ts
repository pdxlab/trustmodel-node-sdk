import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AgpEndpoint } from "./index.js";
import { HttpTransport } from "../http.js";
import { resolveConfig, type TrustModelClientOptions } from "../config.js";
import { MissingApiKeyError, TrustModelError } from "../errors.js";

// All data synthetic. No network: global fetch is stubbed per test.
const BASE = "https://aurora.test";
const EDGE = "https://edge.test";
const AURORA_OK = {
  decision: "deny",
  policy_id: "pol-1",
  reason: "Matched rule 'no-external-email'",
  trust_score: 71.9,
  evidence: { rule_id: "no-external-email", redactions: ["email"] },
  latency_ms: 4,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText: status === 200 ? "OK" : status === 400 ? "Bad Request" : "Error",
    headers: { "Content-Type": "application/json" },
  });
}

function agp(opts: TrustModelClientOptions = {}): AgpEndpoint {
  const cfg = resolveConfig({ baseUrl: BASE, apiKey: "tm-test", organizationId: "org-1", maxRetries: 3, ...opts });
  return new AgpEndpoint(new HttpTransport(cfg), cfg);
}

const call = { tool: "email.send", args: { to: "synthetic@example.invalid" }, subject: "synthetic-user-1", agentId: "synthetic-agent" };

let fetchMock: ReturnType<typeof vi.fn>;
const sentBody = (i = 0) => JSON.parse(fetchMock.mock.calls[i][1].body as string);
const sentUrl = (i = 0) => fetchMock.mock.calls[i][0] as string;

beforeEach(() => {
  delete process.env.TRUSTMODEL_EDGE_URL;
  delete process.env.TRUSTMODEL_API_KEY;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("agp.decide() — Aurora request body", () => {
  it("sends Aurora field names, not the Edge ones (regression: 400 action_type required)", async () => {
    fetchMock.mockImplementation(async () => json(200, AURORA_OK));
    await agp().decide(call);
    expect(sentUrl()).toBe(`${BASE}/api/v1/guardrails/check`);
    expect(sentBody()).toEqual({
      agent_id: "synthetic-agent",
      action_type: "email.send",
      action_payload: { to: "synthetic@example.invalid" },
      subject_id: "synthetic-user-1",
    });
  });

  it("omits policy_name when not given, sends it when given (TRUS-1900)", async () => {
    fetchMock.mockImplementation(async () => json(200, AURORA_OK));
    await agp().decide(call);
    await agp().decide({ ...call, policyName: "lending-v2" });
    expect(sentBody(0)).not.toHaveProperty("policy_name");
    expect(sentBody(1).policy_name).toBe("lending-v2");
  });

  it("sends X-Organization-ID and the bearer key", async () => {
    fetchMock.mockImplementation(async () => json(200, AURORA_OK));
    await agp().decide(call);
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers["X-Organization-ID"]).toBe("org-1");
    expect(headers["Authorization"]).toBe("Bearer tm-test");
  });
});

describe("agp.decide() — Aurora response", () => {
  it("normalizes decision → verdict and lifts rule_id/redactions out of evidence", async () => {
    fetchMock.mockImplementation(async () => json(200, AURORA_OK));
    const d = await agp().decide(call);
    expect(d).toEqual({
      verdict: "deny",
      rule_id: "no-external-email",
      reason: "Matched rule 'no-external-email'",
      redactions: ["email"],
      policy_id: "pol-1",
      trust_score: 71,
      latency_ms: 4,
      stale: false,
      source: "aurora",
    });
  });

  it("a body with no decision is never read as allow", async () => {
    fetchMock.mockImplementation(async () => json(200, { reason: "x" }));
    const d = await agp().decide(call);
    expect(d.verdict).not.toBe("allow");
    expect(d.verdict).toBe("");
  });
});

describe("agp.decide() — Edge and failMode", () => {
  it("Edge success: Edge body shape, source=edge, Aurora not called", async () => {
    fetchMock.mockImplementation(async () => json(200, { verdict: "allow", rule_id: "r1" }));
    const d = await agp({ edgeUrl: EDGE }).decide(call);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentUrl()).toBe(`${EDGE}/v1/decide`);
    expect(sentBody()).toMatchObject({ tool: "email.send", args: { to: "synthetic@example.invalid" }, subject: "synthetic-user-1" });
    expect(d).toMatchObject({ verdict: "allow", rule_id: "r1", source: "edge" });
  });

  it("Edge-only client (no API key) still reaches Edge", async () => {
    fetchMock.mockImplementation(async () => json(200, { verdict: "allow" }));
    const d = await agp({ edgeUrl: EDGE, apiKey: undefined }).decide(call);
    expect(sentUrl()).toBe(`${EDGE}/v1/decide`);
    expect(d.source).toBe("edge");
  });

  it("SECURITY: Edge down + failMode=open + Aurora available → Aurora decides, not a blanket allow", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(json(200, AURORA_OK));
    const d = await agp({ edgeUrl: EDGE, failMode: "open" }).decide(call);
    expect(sentUrl(1)).toBe(`${BASE}/api/v1/guardrails/check`);
    expect(d).toMatchObject({ verdict: "deny", source: "aurora" });
  });

  it("Edge down + failMode=closed + Aurora available → Aurora decides", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(json(200, AURORA_OK));
    const d = await agp({ edgeUrl: EDGE, failMode: "closed" }).decide(call);
    expect(d.source).toBe("aurora");
  });

  it("Edge down + no Aurora + failMode=open → stale allow, labelled fail_open", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    const d = await agp({ edgeUrl: EDGE, apiKey: undefined, failMode: "open" }).decide(call);
    expect(d).toMatchObject({ verdict: "allow", rule_id: "fail_open", stale: true, source: "edge" });
  });

  it("Edge down + no Aurora + failMode=closed → throws edge_unreachable", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expect(agp({ edgeUrl: EDGE, apiKey: undefined, failMode: "closed" }).decide(call))
      .rejects.toMatchObject({ code: "edge_unreachable" });
  });

  it("SECURITY: no Edge + no API key + failMode=open → MissingApiKeyError, never an allow", async () => {
    await expect(agp({ apiKey: undefined, failMode: "open" }).decide(call)).rejects.toBeInstanceOf(MissingApiKeyError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
