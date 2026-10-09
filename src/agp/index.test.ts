import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AgpEndpoint } from "./index.js";
import { HttpTransport } from "../http.js";
import { resolveConfig, type TrustModelClientOptions } from "../config.js";
import { MissingApiKeyError, TrustModelError } from "../errors.js";
import { TrustModelClient } from "../client.js";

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
      policy_action: "deny",
      enforcement_mode: "enforce",
      would_be_decision: null,
      evidence: { rule_id: "no-external-email", redactions: ["email"] },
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

describe("agp.decide() — input validation", () => {
  it("rejects an empty tool before any request", async () => {
    await expect(agp().decide({ ...call, tool: "" })).rejects.toMatchObject({ code: "validation_error" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires agentId on the Aurora path before any request", async () => {
    await expect(agp().decide({ ...call, agentId: undefined })).rejects.toThrow(/agentId/);
    expect(fetchMock).not.toHaveBeenCalled();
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

  it("PERF: a hung Edge hands over to Aurora after 5 s, not the 60 s client timeout", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockImplementationOnce((_u: string, init: RequestInit) => new Promise((_r, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }))
      .mockResolvedValueOnce(json(200, AURORA_OK));
    const p = agp({ edgeUrl: EDGE }).decide(call);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(p).resolves.toMatchObject({ source: "aurora" });
  });
});

describe("agp.decide() — errors", () => {
  it("a 400 names the rejected field but never echoes request values", async () => {
    // Some DRF validators repeat the submitted value; the message must not.
    const body = { action_payload: ['"000-00-0000" is not a valid value.'] };
    fetchMock.mockImplementation(async () => json(400, body));
    const err = await agp().decide({ ...call, args: { ssn: "000-00-0000" } }).catch((e) => e);
    expect(err).toBeInstanceOf(TrustModelError);
    expect(err.status).toBe(400);
    expect(err.message).toContain("action_payload");
    expect(err.message).not.toContain("000-00-0000");
    expect(err.detail).toEqual(body);
  });

  it("surfaces Aurora's error code (organization_required)", async () => {
    fetchMock.mockImplementation(async () => json(400, { error: "organization_required" }));
    await expect(agp().decide(call)).rejects.toThrow(/organization_required/);
  });

  it("does not retry a POST on 5xx — a decision is audited server-side", async () => {
    fetchMock.mockImplementation(async () => json(500, { error: "server_error" }));
    await expect(agp().decide(call)).rejects.toBeInstanceOf(TrustModelError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("agp.decide() — malformed replies never become an allow", () => {
  it("SECURITY: Edge verdict [\"allow\"] (an array) is not an allow", async () => {
    fetchMock.mockImplementation(async () => json(200, { verdict: ["allow"] }));
    const d = await agp({ edgeUrl: EDGE }).decide(call);
    expect(d.verdict).toBe("");
    expect(d.source).toBe("edge");
  });

  it("SECURITY: Aurora decision [\"allow\"] (an array) is not an allow", async () => {
    fetchMock.mockImplementation(async () => json(200, { ...AURORA_OK, decision: ["allow"] }));
    const d = await agp().decide(call);
    expect(d.verdict).toBe("");
  });

  it("normalized Edge fields win over the same keys in the Edge body", async () => {
    fetchMock.mockImplementation(async () =>
      json(200, { verdict: "deny", source: "aurora", redactions: [1, "ssn"], extra: "kept" }),
    );
    const d = await agp({ edgeUrl: EDGE }).decide(call);
    expect(d).toMatchObject({ verdict: "deny", source: "edge", redactions: ["1", "ssn"], extra: "kept" });
  });

  it("a non-object Edge 200 falls back to Aurora", async () => {
    fetchMock
      .mockImplementationOnce(async () => new Response("OK", { status: 200 }))
      .mockImplementationOnce(async () => json(200, AURORA_OK));
    const d = await agp({ edgeUrl: EDGE }).decide(call);
    expect(sentUrl(1)).toBe(`${BASE}/api/v1/guardrails/check`);
    expect(d).toMatchObject({ verdict: "deny", source: "aurora" });
  });

  it("a blank policy_id from Aurora becomes null", async () => {
    fetchMock.mockImplementation(async () => json(200, { ...AURORA_OK, policy_id: "  " }));
    const d = await agp().decide(call);
    expect(d.policy_id).toBeNull();
  });
});

describe("agp.decide() — Edge-only and timeouts", () => {
  it("Edge-only client without agentId still reaches Edge (agentId is Aurora-only)", async () => {
    fetchMock.mockImplementation(async () => json(200, { verdict: "allow" }));
    const d = await agp({ edgeUrl: EDGE, apiKey: undefined }).decide({ tool: "x", args: {} });
    expect(sentUrl()).toBe(`${EDGE}/v1/decide`);
    expect(d.source).toBe("edge");
  });

  it("PERF: an Edge answer at 4.9 s is used, not discarded", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(
      (_u: string, init: RequestInit) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve(json(200, { verdict: "deny", rule_id: "slow" })), 4_900);
          init.signal!.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const p = agp({ edgeUrl: EDGE }).decide(call);
    await vi.advanceTimersByTimeAsync(4_900);
    await expect(p).resolves.toMatchObject({ verdict: "deny", rule_id: "slow", source: "edge" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("PERF: the Edge timeout never exceeds the client's own timeoutMs", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockImplementationOnce((_u: string, init: RequestInit) => new Promise((_r, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }))
      .mockImplementationOnce(async () => json(200, AURORA_OK));
    const p = agp({ edgeUrl: EDGE, timeoutMs: 1_000 }).decide(call);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(p).resolves.toMatchObject({ source: "aurora" });
  });

  it("SECURITY: an Edge HTTP 401 under failMode=open is a refusal, never an allow", async () => {
    fetchMock.mockImplementation(async () => json(401, { detail: "Invalid token." }));
    const err = await agp({ edgeUrl: EDGE, apiKey: undefined, failMode: "open" }).decide(call).catch((e) => e);
    expect(err).toBeInstanceOf(TrustModelError);
    expect(err).toMatchObject({ code: "edge_refused", status: 401 });
  });
});

describe("agp.decide() — more input validation", () => {
  it("rejects a whitespace-only tool before any request", async () => {
    await expect(agp().decide({ ...call, tool: "   " })).rejects.toMatchObject({ code: "validation_error" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an empty policyName before any request", async () => {
    await expect(agp().decide({ ...call, policyName: "" })).rejects.toMatchObject({ code: "validation_error" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not send null policyName or subject", async () => {
    fetchMock.mockImplementation(async () => json(200, AURORA_OK));
    await agp().decide({ ...call, policyName: null as unknown as string, subject: null as unknown as string });
    expect(sentBody()).not.toHaveProperty("policy_name");
    expect(sentBody()).not.toHaveProperty("subject_id");
  });
});

describe("error messages never carry server free text", () => {
  it("PHI: a long or multi-line `error` string is not copied into the message", async () => {
    const body = { error: "Policy '000-00-0000' not found\nINJECTED level=info " + "x".repeat(5000) };
    fetchMock.mockImplementation(async () => json(400, body));
    const err = await agp().decide(call).catch((e) => e);
    expect(err.message).not.toContain("000-00-0000");
    expect(err.message).not.toContain("\n");
    expect(err.message.length).toBeLessThan(200);
    expect(err.detail).toEqual(body);
  });

  it("surfaces an identifier-shaped `code`", async () => {
    fetchMock.mockImplementation(async () => json(429, { code: "throttled" }));
    await expect(agp().decide(call)).rejects.toThrow(/\(throttled\)/);
  });

  it("a DRF {detail} body is not reported as an invalid field", async () => {
    fetchMock.mockImplementation(async () =>
      json(401, { detail: "Authentication credentials were not provided." }),
    );
    const err = await agp().decide(call).catch((e) => e);
    expect(err.status).toBe(401);
    expect(err.message).not.toContain("invalid fields");
    expect(err.message).not.toContain("Authentication credentials");
  });
});

describe("agp.decide() — only a transport failure can fail open", () => {
  const edgeOnly = (failMode: "open" | "closed") => agp({ edgeUrl: EDGE, apiKey: undefined, failMode });

  it("SECURITY: Edge 403 carrying a deny body, failMode=open → edge_refused, not allow", async () => {
    fetchMock.mockImplementation(async () => json(403, { verdict: "deny" }));
    await expect(edgeOnly("open").decide(call)).rejects.toMatchObject({ code: "edge_refused", status: 403 });
  });

  it("SECURITY: Edge 500, failMode=open → edge_refused, not allow", async () => {
    fetchMock.mockImplementation(async () => json(500, { error: "server_error" }));
    await expect(edgeOnly("open").decide(call)).rejects.toMatchObject({ code: "edge_refused", status: 500 });
  });

  it("SECURITY: malformed Edge 200, failMode=open → edge_refused, not allow", async () => {
    fetchMock.mockImplementation(async () => new Response("OK", { status: 200 }));
    const err = await edgeOnly("open").decide(call).catch((e) => e);
    expect(err).toMatchObject({ code: "edge_refused" });
    expect(err.status).toBeUndefined();
  });

  it("Edge 403, failMode=closed → edge_refused (distinct from unreachable)", async () => {
    fetchMock.mockImplementation(async () => json(403, {}));
    await expect(edgeOnly("closed").decide(call)).rejects.toMatchObject({ code: "edge_refused", status: 403 });
  });

  it("a timeout is a transport failure: failMode=open still fails open", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((_u: string, init: RequestInit) => new Promise((_r, reject) => {
      init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const p = edgeOnly("open").decide(call);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(p).resolves.toMatchObject({ verdict: "allow", rule_id: "fail_open", stale: true });
  });

  it("Edge 403 with Aurora available → Aurora decides", async () => {
    fetchMock
      .mockImplementationOnce(async () => json(403, {}))
      .mockImplementationOnce(async () => json(200, AURORA_OK));
    const d = await agp({ edgeUrl: EDGE, failMode: "open" }).decide(call);
    expect(d).toMatchObject({ verdict: "deny", source: "aurora" });
  });
});

// PR #1 review (Jayesh, 7 Oct): failures before any I/O must never become a fail-open allow.
describe("agp.decide() — a request that cannot be built never fails open", () => {
  const edgeOnlyOpen = (o: TrustModelClientOptions = {}) =>
    agp({ edgeUrl: EDGE, apiKey: undefined, failMode: "open", ...o });

  it("SECURITY: BigInt args (e.g. a pg int8), Edge-only, failMode=open → request_error, Edge not contacted", async () => {
    const err = await edgeOnlyOpen().decide({ ...call, args: { id: 9007199254740993n } }).catch((e) => e);
    expect(err).toBeInstanceOf(TrustModelError);
    expect(err.code).toBe("request_error");
    expect(err.message).toContain("not JSON-serializable");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("SECURITY: circular args, Edge-only, failMode=open → request_error, never allow", async () => {
    const args: Record<string, unknown> = { a: 1 };
    args.self = args;
    await expect(edgeOnlyOpen().decide({ ...call, args })).rejects.toMatchObject({ code: "request_error" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("SECURITY: a header value with a newline, Edge-only, failMode=open → request_error; value not echoed", async () => {
    const err = await edgeOnlyOpen({ organizationId: "org\nsynthetic-1" }).decide(call).catch((e) => e);
    expect(err.code).toBe("request_error");
    expect(err.message).not.toContain("synthetic-1");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("with Edge and an API key, an unbuildable request does not fall back to Aurora either", async () => {
    await expect(agp({ edgeUrl: EDGE, failMode: "open" }).decide({ ...call, args: { n: 1n } }))
      .rejects.toMatchObject({ code: "request_error" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a non-http(s) base URL is request_error before any I/O", async () => {
    await expect(agp({ baseUrl: "ftp://aurora.test" }).decide(call)).rejects.toMatchObject({ code: "request_error" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Aurora path: an unbuildable request is request_error, not a retryable network_error", async () => {
    const err = await agp().decide({ ...call, args: { n: 1n } }).catch((e) => e);
    expect(err.code).toBe("request_error");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("edgeUrl is validated before any decision", () => {
  // PR #1 re-review: fetch() refuses a URL with userinfo before any I/O, so a
  // credentialed edgeUrl failed open on every call under failMode "open".
  const unusable: Array<[string, string]> = [
    ["no scheme", "127.0.0.1:18555"],
    ["a non-http(s) scheme", "ftp://edge.test"],
    ["user and password", "http://svc:secret@edge.test"],
    ["a user only", "http://svc@edge.test"],
    ["a password only", "http://:secret@edge.test"],
    ["a query", "http://edge.test?x=1"],
    ["a fragment", "http://edge.test#x"],
  ];

  it.each(unusable)(
    "SECURITY: edgeUrl with %s, Edge-only, failMode=open → config_error, never an allow; nothing sent",
    async (_label, edgeUrl) => {
      const err = await agp({ edgeUrl, apiKey: undefined, failMode: "open" }).decide(call).catch((e) => e);
      expect(err).toBeInstanceOf(TrustModelError);
      expect(err.code).toBe("config_error");
      expect(err.message).not.toContain("secret");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("with an API key, an unusable edgeUrl is config_error, not a silent switch to Aurora", async () => {
    await expect(agp({ edgeUrl: "http://svc:secret@edge.test", failMode: "open" }).decide(call))
      .rejects.toMatchObject({ code: "config_error" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("validates TRUSTMODEL_EDGE_URL from the environment too", async () => {
    process.env.TRUSTMODEL_EDGE_URL = "edge.internal:8787";
    await expect(agp().decide(call)).rejects.toMatchObject({ code: "config_error" });
  });

  it("an unusable edgeUrl does not break the rest of the client", async () => {
    fetchMock.mockImplementation(async () => json(200, { credits_remaining: 5 }));
    const tm = new TrustModelClient({ baseUrl: BASE, apiKey: "tm-test", edgeUrl: "edge.internal:8787" });
    await expect(tm.credits.get()).resolves.toMatchObject({ credits_remaining: 5 });
    await expect(tm.agp.decide(call)).rejects.toMatchObject({ code: "config_error" });
  });

  it("an edgeUrl with a path is accepted", async () => {
    fetchMock.mockImplementation(async () => json(200, { verdict: "deny" }));
    await agp({ edgeUrl: "https://edge.test/agp/" }).decide(call);
    expect(sentUrl()).toBe("https://edge.test/agp/v1/decide");
  });

  it("an empty edgeUrl still means no Edge", async () => {
    fetchMock.mockImplementation(async () => json(200, AURORA_OK));
    await agp({ edgeUrl: "  " }).decide(call);
    expect(sentUrl()).toBe(`${BASE}/api/v1/guardrails/check`);
  });
});

describe("credentials never reach an error message", () => {
  it("SECURITY: a baseUrl with credentials is request_error before any I/O; the password is not in the message", async () => {
    const err = await agp({ baseUrl: "https://svc:secret@aurora.test" }).decide(call).catch((e) => e);
    expect(err.code).toBe("request_error");
    expect(err.message).toContain("must not contain credentials");
    expect(err.message).not.toContain("secret");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("SECURITY: a network_error names the failure, not fetch's message (which can repeat the URL)", async () => {
    fetchMock.mockImplementation(async () => {
      throw Object.assign(new TypeError("fetch failed: https://svc:secret@aurora.test/x"), {
        cause: { code: "ECONNREFUSED" },
      });
    });
    const err = await agp({ maxRetries: 0 }).decide(call).catch((e) => e);
    expect(err.code).toBe("network_error");
    expect(err.message).toBe("TrustModel request failed: network error (TypeError, ECONNREFUSED)");
    expect(err.detail).toBeInstanceOf(TypeError);
  });

  it("an error name that is not identifier-shaped is replaced with \"Error\"", async () => {
    fetchMock.mockImplementation(async () => {
      const e = new TypeError("x");
      e.name = "Forged\nline https://svc:secret@aurora.test";
      throw e;
    });
    const err = await agp({ maxRetries: 0 }).decide(call).catch((e) => e);
    expect(err.message).toBe("TrustModel request failed: network error (Error)");
  });

  it("a cause code that is not identifier-shaped is left out", async () => {
    fetchMock.mockImplementation(async () => {
      throw Object.assign(new TypeError("x"), { cause: { code: "secret value\nforged" } });
    });
    const err = await agp({ maxRetries: 0 }).decide(call).catch((e) => e);
    expect(err.message).toBe("TrustModel request failed: network error (TypeError)");
  });
});


describe("agp.decide() — monitor mode and audit are visible to the caller (TRUS-1903, TRUS-2158)", () => {
  it("monitor mode: verdict stays the applied allow; enforcement_mode and would_be_decision are surfaced", async () => {
    fetchMock.mockImplementation(async () => json(200, {
      ...AURORA_OK,
      decision: "allow",
      policy_action: "allow",
      evidence: { rule_id: "deny-default", enforcement_mode: "monitor", would_be_decision: "deny" },
    }));
    const d = await agp().decide(call);
    expect(d).toMatchObject({ verdict: "allow", enforcement_mode: "monitor", would_be_decision: "deny", rule_id: "deny-default" });
  });

  it("an audited permit carries policy_action=audit and verdict=allow", async () => {
    fetchMock.mockImplementation(async () => json(200, {
      ...AURORA_OK, decision: "allow", policy_action: "audit", evidence: { rule_id: "log-it", rails_action: "audit" },
    }));
    expect(await agp().decide(call)).toMatchObject({ verdict: "allow", policy_action: "audit" });
  });

  it("an older Aurora with no policy_action: it defaults to the verdict", async () => {
    fetchMock.mockImplementation(async () => json(200, AURORA_OK));
    expect(await agp().decide(call)).toMatchObject({ verdict: "deny", policy_action: "deny", enforcement_mode: "enforce" });
  });

  it("Edge: policy_action passes through, and defaults to the verdict", async () => {
    fetchMock.mockImplementationOnce(async () => json(200, { verdict: "allow", policy_action: "audit" }));
    expect(await agp({ edgeUrl: EDGE }).decide(call)).toMatchObject({ verdict: "allow", policy_action: "audit", source: "edge" });
    fetchMock.mockImplementationOnce(async () => json(200, { verdict: "deny" }));
    expect(await agp({ edgeUrl: EDGE }).decide(call)).toMatchObject({ verdict: "deny", policy_action: "deny" });
  });
});

describe("agp.decide() — review nits", () => {
  it("rejects a whitespace-only agentId on the Aurora path before any request", async () => {
    await expect(agp().decide({ ...call, agentId: "   " })).rejects.toMatchObject({ code: "validation_error" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Aurora down (key, no Edge, failMode=open) throws network_error — Node does not fail open on Aurora (documented divergence from Python 3.9.0)", async () => {
    fetchMock.mockImplementation(async () => { throw new TypeError("fetch failed"); });
    await expect(agp({ failMode: "open", maxRetries: 0 }).decide(call)).rejects.toMatchObject({ code: "network_error" });
  });
});
