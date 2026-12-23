import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { inspect } from "node:util";
import { AgpEndpoint } from "./index.js";
import { appliedArgs } from "./appliedArgs.js";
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

/** What real fetch throws when nothing listens on the port: a TypeError whose `cause`
 *  carries the system error code. A bare TypeError is not evidence of an outage. */
const connRefused = () =>
  new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });

let fetchMock: ReturnType<typeof vi.fn>;
const sentBody = (i = 0) => JSON.parse(fetchMock.mock.calls[i][1].body as string);
const sentUrl = (i = 0) => fetchMock.mock.calls[i][0] as string;

beforeEach(() => {
  delete process.env.TRUSTMODEL_EDGE_URL;
  delete process.env.TRUSTMODEL_API_KEY;
  delete process.env.TRUSTMODEL_ORGANIZATION_ID;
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

  it("Edge: policy_name is omitted when not given, sent as given otherwise, \"default\" included (TRUS-2298)", async () => {
    fetchMock.mockImplementation(async () => json(200, { verdict: "allow" }));
    await agp({ edgeUrl: EDGE }).decide(call);
    await agp({ edgeUrl: EDGE }).decide({ ...call, policyName: "default" });
    expect(sentBody(0)).not.toHaveProperty("policy_name");
    expect(sentBody(1).policy_name).toBe("default");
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
    fetchMock.mockRejectedValue(connRefused());
    const d = await agp({ edgeUrl: EDGE, apiKey: undefined, failMode: "open" }).decide(call);
    expect(d).toMatchObject({ verdict: "allow", rule_id: "fail_open", stale: true, source: "edge" });
  });

  it("Edge down + no Aurora + failMode=closed → throws edge_unreachable", async () => {
    fetchMock.mockRejectedValue(connRefused());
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

  it("the Edge decision is built field by field: types enforced, unknown fields dropped", async () => {
    fetchMock.mockImplementation(async () =>
      json(200, {
        verdict: "deny", source: "aurora", redactions: [1, "ssn"], extra: "dropped",
        trust_score: "99", stale: "yes", rule_id: 7, latency_ms: "3", policy_id: "  ",
      }),
    );
    const d = await agp({ edgeUrl: EDGE }).decide(call);
    expect(d).toMatchObject({
      verdict: "deny", source: "edge", redactions: ["1", "ssn"], trust_score: null,
      stale: false, rule_id: "", latency_ms: 0, policy_id: null,
    });
    expect(d).not.toHaveProperty("extra");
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
    // TRUS-2550: the organization id no longer goes to Edge, so the header that can't be
    // built is the User-Agent, which every request carries.
    const err = await edgeOnlyOpen({ userAgent: "agent\nsynthetic-1" }).decide(call).catch((e) => e);
    expect(err.code).toBe("request_error");
    expect(err.message).not.toContain("synthetic-1");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("with Edge and an API key, an unbuildable request does not fall back to Aurora either", async () => {
    // fetch is never reached on either path, so count transport attempts instead: one
    // (Edge), never a second (Aurora).
    const spy = vi.spyOn(HttpTransport.prototype, "request");
    await expect(agp({ edgeUrl: EDGE, failMode: "open" }).decide({ ...call, args: { n: 1n } }))
      .rejects.toMatchObject({ code: "request_error" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe("/v1/decide");
    spy.mockRestore();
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
    const d = await agp().decide(call);
    expect(d).toMatchObject({ verdict: "deny", policy_action: "deny" });
    expect(d.enforcement_mode).toBeUndefined();
  });

  it("Edge verdict \"audit\" is a permitted call: verdict allow, policy_action audit (TRUS-2158, as Python)", async () => {
    fetchMock.mockImplementationOnce(async () => json(200, { verdict: "audit", rule_id: "log-sends" }));
    const d = await agp({ edgeUrl: EDGE, apiKey: undefined }).decide(call);
    expect(d).toMatchObject({ verdict: "allow", policy_action: "audit", rule_id: "log-sends", source: "edge" });
  });

  it("Edge: policy_action is Edge's own verdict; a policy_action field in the body is ignored", async () => {
    fetchMock.mockImplementationOnce(async () => json(200, { verdict: "deny", policy_action: "audit" }));
    expect(await agp({ edgeUrl: EDGE }).decide(call)).toMatchObject({ verdict: "deny", policy_action: "deny" });
    fetchMock.mockImplementationOnce(async () => json(200, { verdict: "allow", policy_action: "deny" }));
    expect(await agp({ edgeUrl: EDGE }).decide(call)).toMatchObject({ verdict: "allow", policy_action: "allow" });
  });

  it("Aurora: an audit label never sits on a block (as aurora-gateway's policy_action_for)", async () => {
    fetchMock.mockImplementation(async () => json(200, { ...AURORA_OK, decision: "deny", policy_action: "audit" }));
    expect(await agp().decide(call)).toMatchObject({ verdict: "deny", policy_action: "deny" });
  });
});

describe("agp.decide() — review nits", () => {
  it("rejects a whitespace-only agentId on the Aurora path before any request", async () => {
    await expect(agp().decide({ ...call, agentId: "   " })).rejects.toMatchObject({ code: "validation_error" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("SECURITY: Aurora failure with no cause code (key, no Edge, failMode=open) throws network_error — not an outage, so never fails open (TRUS-2550)", async () => {
    fetchMock.mockImplementation(async () => { throw new TypeError("fetch failed"); });
    await expect(agp({ failMode: "open", maxRetries: 0 }).decide(call)).rejects.toMatchObject({ code: "network_error" });
  });

  it("Aurora connection refused (key, no Edge, failMode=open) → fail-open allow from Aurora (TRUS-2550, as Python 3.10.0)", async () => {
    fetchMock.mockImplementation(async () => { throw connRefused(); });
    await expect(agp({ failMode: "open", maxRetries: 0 }).decide(call)).resolves.toMatchObject({
      verdict: "allow", rule_id: "fail_open", stale: true, source: "aurora",
    });
  });
});

// PR #1 final review (12 Oct): failMode "open" needs positive evidence of an outage.
describe("agp.decide() — fail-open only on evidence of a network outage", () => {
  const edgeOnlyOpen = () => agp({ edgeUrl: EDGE, apiKey: undefined, failMode: "open" });
  const withCause = (cause: unknown) => new TypeError("fetch failed", { cause });

  it.each(["ECONNREFUSED", "ECONNRESET", "EAI_AGAIN", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"])(
    "outage cause %s → fail-open allow, labelled and stale",
    async (code) => {
      fetchMock.mockRejectedValue(withCause(Object.assign(new Error(code), { code })));
      expect(await edgeOnlyOpen().decide(call)).toMatchObject({ verdict: "allow", rule_id: "fail_open", stale: true });
    },
  );

  const notOutages: Array<[string, unknown]> = [
    ["fetch's bad-port refusal (no code)", withCause(new Error("bad port"))],
    ["a TLS verification failure", withCause(Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }))],
    ["a host name that does not resolve (ENOTFOUND)", withCause(Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }))],
    ["a TypeError with no cause", new TypeError("fetch failed")],
    ["a non-Error throw", "boom"],
  ];
  it.each(notOutages)("SECURITY: %s, Edge-only, failMode=open → edge_unreachable, never an allow", async (_label, thrown) => {
    fetchMock.mockRejectedValue(thrown);
    const err = await edgeOnlyOpen().decide(call).catch((e) => e);
    expect(err).toBeInstanceOf(TrustModelError);
    expect(err.code).toBe("edge_unreachable");
    expect(err.message).toContain("without evidence of a network outage");
  });

  it("the SDK's own Edge timeout is an outage (an AbortError can only come from its timer)", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((_u: string, init: RequestInit) => new Promise((_r, reject) => {
      init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const p = edgeOnlyOpen().decide(call);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(p).resolves.toMatchObject({ verdict: "allow", rule_id: "fail_open" });
  });
});

describe("timeoutMs is validated when the client is built", () => {
  it.each([0, -1, 1, 99, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31])(
    "SECURITY: timeoutMs %s → config_error (it would make every Edge call a self-inflicted timeout)",
    (timeoutMs) => {
      expect(() => agp({ edgeUrl: EDGE, apiKey: undefined, failMode: "open", timeoutMs }))
        .toThrowError(expect.objectContaining({ code: "config_error" }));
    },
  );

  it("100 ms and the 60 s default are accepted", () => {
    expect(() => agp({ timeoutMs: 100 })).not.toThrow();
    expect(new TrustModelClient({ apiKey: "tm-test" }).config.timeoutMs).toBe(60_000);
  });
});

describe("request_error never carries the offending value", () => {
  it("SECURITY: an API key with a newline is not in the message, err.detail, or inspect(err)", async () => {
    const err = await agp({ edgeUrl: EDGE, apiKey: "tm-synthetic\nKEYVALUE" }).decide(call).catch((e) => e);
    expect(err.code).toBe("request_error");
    expect(err.detail).toEqual({ stage: "invalid header value", name: "TypeError", code: undefined });
    expect(inspect(err, { depth: 10 })).not.toContain("KEYVALUE");
  });

  it("SECURITY: an unparseable baseUrl with a password does not keep it on err.detail (URL's .input)", async () => {
    const err = await agp({ baseUrl: "https://svc:SECRETPW@aurora.test:99999" }).decide(call).catch((e) => e);
    expect(err.code).toBe("request_error");
    expect(err.detail).toMatchObject({ stage: "invalid URL", code: "ERR_INVALID_URL" });
    expect(inspect(err, { depth: 10 })).not.toContain("SECRETPW");
  });
});

describe("agp.decide() — Aurora's org fail-mode reply (no policy loaded)", () => {
  // aurora-gateway agt_adapter/views.py _fail_mode_response: {decision, reason, trust_score}
  // and nothing else. TRUS-2157 pins that body.
  it.each(["deny", "allow"])("decision %s: verdict passes through, no enforcement_mode or rule claimed", async (decision) => {
    fetchMock.mockImplementation(async () =>
      json(200, { decision, reason: "no_policy_org_default", trust_score: null }),
    );
    const d = await agp().decide(call);
    expect(d).toMatchObject({ verdict: decision, policy_action: decision, reason: "no_policy_org_default", rule_id: "", policy_id: null, stale: false, source: "aurora" });
    expect(d.enforcement_mode).toBeUndefined();
  });
});

describe("agp.fleet() — customer endpoint (TRUS-1933)", () => {
  const AGENTS = [
    { id: "00000000-0000-4000-8000-000000000001", slug: "synthetic-agent-a", name: "Alpha" },
    { id: "00000000-0000-4000-8000-000000000002", slug: "synthetic-agent-b", name: "Beta" },
  ];

  it("GETs /api/v1/agentic/governed-agents/, not the internal /api/v1/agp/agents/", async () => {
    fetchMock.mockImplementation(async () => json(200, AGENTS));
    await agp().fleet();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentUrl()).toBe(`${BASE}/api/v1/agentic/governed-agents/`);
    expect(fetchMock.mock.calls[0][1].method).toBe("GET");
  });

  it("sends the customer credentials and X-Organization-ID, never Host-Server", async () => {
    fetchMock.mockImplementation(async () => json(200, AGENTS));
    await agp().fleet();
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer tm-test");
    expect(headers["X-Organization-ID"]).toBe("org-1");
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain("host-server");
  });

  it("returns the agents as the server lists them", async () => {
    fetchMock.mockImplementation(async () => json(200, AGENTS));
    await expect(agp().fleet()).resolves.toEqual(AGENTS);
  });

  it("without an organization id, sends no X-Organization-ID and surfaces organization_required", async () => {
    fetchMock.mockImplementation(async () =>
      json(400, { error: "organization_required", message: "X-Organization-ID header is required for this endpoint" }),
    );
    const err = await agp({ organizationId: undefined }).fleet().catch((e) => e);
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers["X-Organization-ID"]).toBeUndefined();
    expect(err).toBeInstanceOf(TrustModelError);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/organization_required/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("regression: trustScore() still reads the per-slug trust-score endpoint", async () => {
    fetchMock.mockImplementation(async () => json(200, { scores: [] }));
    // A slug the server route can't match is now rejected before the request (TRUS-2342).
    await agp().trustScore("synthetic-agent-a", 7);
    expect(sentUrl()).toBe(`${BASE}/api/v1/agentic/governed-agents/synthetic-agent-a/trust-score/?days=7`);
  });
});

describe("agp slug and days never redirect the request (TRUS-2342)", () => {
  // Every input below is synthetic. `fetch` resolves "." and ".." segments, so before
  // this fix boundPolicy("..") requested /api/v1/guardrails/policy/.
  const BAD_SLUGS: unknown[] = ["..", ".", "a/b", "x?y=1", "x#y", " a", "a ", "", "a\n", "café", "%2e%2e", undefined, null, 1, {}];
  const expectRejected = async (p: Promise<unknown>, method: string) => {
    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(TrustModelError);
    expect(err.code).toBe("validation_error");
    expect(err.message).toContain(method);
    return err as TrustModelError;
  };

  it("boundPolicy() sends a valid slug unchanged", async () => {
    fetchMock.mockImplementation(async () => json(200, {}));
    await agp().boundPolicy("synthetic-agent_1");
    expect(sentUrl()).toBe(`${BASE}/api/v1/guardrails/agents/synthetic-agent_1/policy/`);
  });

  it("trustScore() sends a valid slug and the default 30 days", async () => {
    fetchMock.mockImplementation(async () => json(200, {}));
    await agp().trustScore("synthetic-agent_1");
    expect(sentUrl()).toBe(`${BASE}/api/v1/agentic/governed-agents/synthetic-agent_1/trust-score/?days=30`);
  });

  it.each([1, 30, 90])("trustScore() sends days=%i", async (days) => {
    fetchMock.mockImplementation(async () => json(200, {}));
    await agp().trustScore("a", days);
    expect(sentUrl()).toBe(`${BASE}/api/v1/agentic/governed-agents/a/trust-score/?days=${days}`);
  });

  it.each(BAD_SLUGS)("boundPolicy(%j) is a validation_error with no request", async (slug) => {
    await expectRejected(agp().boundPolicy(slug as string), "agp.boundPolicy()");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(BAD_SLUGS)("trustScore(%j) is a validation_error with no request", async (slug) => {
    await expectRejected(agp().trustScore(slug as string), "agp.trustScore()");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([0, -1, 91, 1.5, NaN, Infinity, "30", "30&x=1", null])(
    "trustScore(\"a\", %j) is a validation_error with no request",
    async (days) => {
      await expectRejected(agp().trustScore("a", days as number), "agp.trustScore()");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("the error never repeats the rejected value", async () => {
    const slug = "../synthetic-secret-path";
    const slugErr = await expectRejected(agp().boundPolicy(slug), "agp.boundPolicy()");
    expect(slugErr.message).not.toContain(slug);
    expect(inspect(slugErr)).not.toContain("synthetic-secret-path");
    const daysErr = await expectRejected(agp().trustScore("a", "30&x=1" as unknown as number), "agp.trustScore()");
    expect(daysErr.message).not.toContain("x=1");
  });
});

describe("redact: decide() then appliedArgs() (TRUS-2298)", () => {
  const SSN = "000-00-0000";
  const edgeSays = async (redactions: unknown, args: Record<string, unknown>) => {
    fetchMock.mockResolvedValueOnce(json(200, { verdict: "redact", rule_id: "r", redactions }));
    const d = await agp({ edgeUrl: EDGE }).decide({ ...call, args });
    expect(d).toMatchObject({ source: "edge", verdict: "redact" });
    return appliedArgs(d, args);
  };

  it("PHI: Edge names fields as args.<field>; the value is redacted, not passed through", async () => {
    expect(await edgeSays(["args.ssn"], { ssn: SSN, to: "x" })).toEqual({ ssn: null, to: "x" });
    expect(await edgeSays(["args.p.ssn"], { p: { ssn: SSN } })).toEqual({ p: { ssn: null } });
  });

  it("strips only Edge's own prefix, once", async () => {
    expect(await edgeSays(["args.args.ssn"], { args: { ssn: SSN } })).toEqual({ args: { ssn: null } });
    expect(await edgeSays(["ssn"], { ssn: SSN })).toEqual({ ssn: null });
    expect(await edgeSays(["argsum"], { argsum: SSN })).toEqual({ argsum: null });
  });

  it("Aurora paths are already relative, so a remaining args. is a real field", async () => {
    const args = { args: { ssn: SSN }, ssn: "keep" };
    fetchMock.mockResolvedValueOnce(
      json(200, { ...AURORA_OK, decision: "redact", evidence: { rule_id: "r", redactions: ["args.ssn"] } }),
    );
    const d = await agp().decide({ ...call, args });
    expect(d.source).toBe("aurora");
    expect(appliedArgs(d, args)).toEqual({ args: { ssn: null }, ssn: "keep" });
  });
});
