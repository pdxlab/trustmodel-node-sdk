/** TRUS-2550: agp.decide() applies failMode to Aurora with the Python SDK's rule
 *  (TRUS-2159, TRUS-2170). Real fetch against stub servers on loopback, as the ticket
 *  asks; nothing here stubs fetch.
 *
 *  failMode "open" may allow only when Aurora was unavailable (outage evidence, a 5xx,
 *  or a 2xx body that is empty, cut off or not JSON) and Edge was not configured or was
 *  down too. Configuration errors, ENOTFOUND, TLS failures, 3xx, 4xx, 429 and a 2xx
 *  whose JSON is not an object never allow. All data is synthetic. */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { AgpEndpoint } from "./index.js";
import { HttpTransport } from "../http.js";
import { resolveConfig, type TrustModelClientOptions } from "../config.js";
import type { Decision } from "../types.js";

const KEY = "synthetic-agp-test-key";
const MARKER = "SYNTHETIC-SERVER-TEXT-91c4";
const NXDOMAIN_HOST = "aurora-trustmodel.invalid";
const call = { tool: "email.send", args: { to: "synthetic@example.invalid" }, agentId: "synthetic-agent" };

interface Seen { url: string; headers: http.IncomingHttpHeaders }
interface Stub { url: string; seen: Seen[]; close(): Promise<void> }

const open: Array<{ close(): Promise<void> }> = [];

async function listen(server: http.Server | https.Server, scheme: "http" | "https", seen: Seen[]): Promise<Stub> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const stub: Stub = {
    url: `${scheme}://127.0.0.1:${port}`,
    seen,
    close: () => new Promise((r) => {
      server.closeAllConnections();
      server.close(() => r());
    }),
  };
  open.push(stub);
  return stub;
}

/** A loopback HTTP server that records each request and answers with `handler`. */
function stub(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<Stub> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ url: req.url ?? "", headers: req.headers });
      handler(req, res);
    });
  });
  return listen(server, "http", seen);
}

const reply = (status: number, body: string, type = "application/json") =>
  (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(status, { "Content-Type": type });
    res.end(body);
  };

/** A port nothing listens on: a real ECONNREFUSED. */
async function closedPortUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return `http://127.0.0.1:${port}`;
}

/** Every client in this file targets loopback or a `.invalid` name, never a real host. */
function agp(opts: TrustModelClientOptions): AgpEndpoint {
  const cfg = resolveConfig({ apiKey: KEY, maxRetries: 0, baseUrl: `https://${NXDOMAIN_HOST}`, ...opts });
  for (const u of [cfg.baseUrl, opts.edgeUrl]) {
    if (u !== undefined && !/^(https?:\/\/(127\.0\.0\.1|[^/]*\.invalid)([:/]|$)|[^:]*$)/.test(u)) {
      throw new Error(`test client must not target a real host: ${u}`);
    }
  }
  return new AgpEndpoint(new HttpTransport(cfg), cfg);
}

async function outcome(p: Promise<Decision>): Promise<{ decision?: Decision; error?: any }> {
  try {
    return { decision: await p };
  } catch (error) {
    return { error };
  }
}

function expectFailOpen(r: { decision?: Decision; error?: any }, source: "edge" | "aurora", reason: string) {
  expect(r.error).toBeUndefined();
  expect(r.decision).toEqual({
    verdict: "allow",
    policy_action: "allow",
    rule_id: "fail_open",
    reason,
    source,
    stale: true,
  });
}

function expectBlocked(r: { decision?: Decision; error?: any }) {
  if (r.decision) expect(r.decision.verdict).not.toBe("allow");
  else expect(r.error).toBeDefined();
}

function expectNoLeak(r: { decision?: Decision; error?: any }) {
  const text = r.decision ? JSON.stringify(r.decision) : `${r.error?.message} ${r.error?.code}`;
  expect(text).not.toContain(MARKER);
  expect(text).not.toContain(KEY);
}

beforeEach(() => {
  // A stray env var must never send a test request to a real host.
  delete process.env.TRUSTMODEL_EDGE_URL;
  delete process.env.TRUSTMODEL_API_KEY;
  delete process.env.TRUSTMODEL_BASE_URL;
  delete process.env.TRUSTMODEL_ORGANIZATION_ID;
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

describe("Aurora only (API key, no Edge) — availability failures", () => {
  const cases: Array<[string, () => Promise<{ baseUrl: string; timeoutMs?: number }>, Record<string, unknown>]> = [
    ["connection refused", async () => ({ baseUrl: await closedPortUrl() }), { code: "network_error" }],
    [
      "a server that accepts and never answers (the SDK's own timeout)",
      async () => ({ baseUrl: (await stub(() => undefined)).url, timeoutMs: 300 }),
      { code: "network_error" },
    ],
    ["503", async () => ({ baseUrl: (await stub(reply(503, MARKER, "text/plain"))).url }), { status: 503 }],
    ["a 2xx HTML page", async () => ({ baseUrl: (await stub(reply(200, `<html>${MARKER}</html>`, "text/html"))).url }), { code: "unparseable_response" }],
    ["a 2xx empty body", async () => ({ baseUrl: (await stub(reply(200, ""))).url }), { code: "unparseable_response" }],
    [
      "a 2xx cut off mid-body",
      async () => ({
        baseUrl: (await stub((_req, res) => {
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "200" });
          res.write('{"decision":"de');
          setTimeout(() => res.socket?.destroy(), 20);
        })).url,
      }),
      { code: "unparseable_response" },
    ],
  ];

  it.each(cases)("%s, failMode=open → labelled stale allow from Aurora", async (_label, setup) => {
    const r = await outcome(agp({ ...(await setup()), failMode: "open" }).decide(call));
    expectFailOpen(r, "aurora", "Aurora unreachable and failMode=open");
    expectNoLeak(r);
  });

  it.each(cases)("%s, failMode=closed → throws Aurora's error, unchanged", async (_label, setup, expected) => {
    const r = await outcome(agp({ ...(await setup()), failMode: "closed" }).decide(call));
    expect(r.decision).toBeUndefined();
    expect(r.error).toMatchObject(expected);
    expectNoLeak(r);
  });
});

describe("Aurora only — failures that are not an outage never allow, in either failMode", () => {
  it.each([300, 400, 401, 403, 404, 422, 429])("HTTP %i, failMode=open → throws with the status", async (status) => {
    const s = await stub(reply(status, JSON.stringify({ detail: MARKER })));
    const r = await outcome(agp({ baseUrl: s.url, failMode: "open" }).decide(call));
    expect(r.decision).toBeUndefined();
    expect(r.error).toMatchObject({ status });
    expectNoLeak(r);
  });

  it.each(["null", "[]", "42", '"allow"', '["allow"]'])(
    "2xx JSON that is not an object (%s), failMode=open → never an allow",
    async (body) => {
      const s = await stub(reply(200, body));
      const r = await outcome(agp({ baseUrl: s.url, failMode: "open" }).decide(call));
      expectBlocked(r);
      expect(r.decision?.rule_id).not.toBe("fail_open");
    },
  );

  it("a TLS protocol mismatch (https:// to a plain-HTTP port), failMode=open → throws network_error", async () => {
    const s = await stub(reply(200, JSON.stringify({ decision: "allow" })));
    const r = await outcome(agp({ baseUrl: s.url.replace("http://", "https://"), failMode: "open" }).decide(call));
    expect(r.error).toMatchObject({ code: "network_error" });
    expect(s.seen).toHaveLength(0);
  });

  it("a certificate that fails verification (self-signed), failMode=open → throws network_error", async (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), "agp-tls-"));
    let key: Buffer;
    let cert: Buffer;
    try {
      execFileSync("openssl", [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
        "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"),
      ], { stdio: "ignore" });
      key = readFileSync(join(dir, "k.pem"));
      cert = readFileSync(join(dir, "c.pem"));
    } catch {
      ctx.skip();
      return;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const seen: Seen[] = [];
    const server = https.createServer({ key, cert }, (req, res) => {
      seen.push({ url: req.url ?? "", headers: req.headers });
      reply(200, JSON.stringify({ decision: "allow" }))(req, res);
    });
    const s = await listen(server, "https", seen);
    const r = await outcome(agp({ baseUrl: s.url, failMode: "open" }).decide(call));
    expect(r.error).toMatchObject({ code: "network_error" });
    expect(seen).toHaveLength(0);
  });

  it("a host name that does not resolve (NXDOMAIN), failMode=open → throws network_error", async (ctx) => {
    const code = await dns.lookup(NXDOMAIN_HOST).then(() => "resolved", (e) => e.code);
    if (code !== "ENOTFOUND") ctx.skip();
    const r = await outcome(agp({ baseUrl: `https://${NXDOMAIN_HOST}`, failMode: "open" }).decide(call));
    expect(r.error).toMatchObject({ code: "network_error" });
    expect(r.error.message).toContain("ENOTFOUND");
  });

  it.each([
    ["a base URL with no scheme", "aurora-trustmodel.invalid"],
    ["a base URL with credentials", "http://user:synthetic-password@aurora-trustmodel.invalid"],
  ])("%s, failMode=open → request_error before any I/O", async (_label, baseUrl) => {
    const r = await outcome(agp({ baseUrl, failMode: "open" }).decide(call));
    expect(r.error).toMatchObject({ code: "request_error" });
    expect(r.error.message).not.toContain("synthetic-password");
  });

  it("no API key and no Edge, failMode=open → missing_api_key, nothing sent", async () => {
    const s = await stub(reply(200, JSON.stringify({ decision: "allow" })));
    const r = await outcome(agp({ baseUrl: s.url, apiKey: undefined, failMode: "open" }).decide(call));
    expect(r.error).toMatchObject({ code: "missing_api_key" });
    expect(s.seen).toHaveLength(0);
  });

  it("an Aurora decision is returned as is: only the literal allow allows", async () => {
    const allow = await stub(reply(200, JSON.stringify({ decision: "allow", reason: "ok" })));
    const deny = await stub(reply(200, JSON.stringify({ decision: "deny", reason: "no" })));
    expect(await agp({ baseUrl: allow.url, failMode: "open" }).decide(call)).toMatchObject({ verdict: "allow", source: "aurora", stale: false });
    expect(await agp({ baseUrl: deny.url, failMode: "open" }).decide(call)).toMatchObject({ verdict: "deny", source: "aurora" });
  });
});

describe("Edge and Aurora both configured", () => {
  it("Edge down and Aurora down, failMode=open → allow labelled Edge and Aurora", async () => {
    const r = await outcome(agp({ edgeUrl: await closedPortUrl(), baseUrl: await closedPortUrl(), failMode: "open" }).decide(call));
    expectFailOpen(r, "aurora", "Edge and Aurora unreachable and failMode=open");
  });

  it("Edge down and Aurora 503, failMode=closed → throws Aurora's 503", async () => {
    const aurora = await stub(reply(503, MARKER, "text/plain"));
    const r = await outcome(agp({ edgeUrl: await closedPortUrl(), baseUrl: aurora.url, failMode: "closed" }).decide(call));
    expect(r.error).toMatchObject({ status: 503 });
  });

  it("SECURITY: Edge answered 403 and Aurora 503, failMode=open → throws, never an allow (Edge refused)", async () => {
    const edge = await stub(reply(403, "{}"));
    const aurora = await stub(reply(503, MARKER, "text/plain"));
    const r = await outcome(agp({ edgeUrl: edge.url, baseUrl: aurora.url, failMode: "open" }).decide(call));
    expect(r.decision).toBeUndefined();
    expect(r.error).toMatchObject({ status: 503 });
    expect(edge.seen).toHaveLength(1);
  });

  it("SECURITY: Edge TLS failure and Aurora 503, failMode=open → throws (the Edge failure is not an outage)", async () => {
    const edge = await stub(reply(200, JSON.stringify({ verdict: "allow" })));
    const aurora = await stub(reply(503, MARKER, "text/plain"));
    const r = await outcome(agp({ edgeUrl: edge.url.replace("http://", "https://"), baseUrl: aurora.url, failMode: "open" }).decide(call));
    expect(r.decision).toBeUndefined();
    expect(r.error).toMatchObject({ status: 503 });
  });

  it("Edge down, Aurora answers deny → Aurora's deny (fallback, not failMode)", async () => {
    const aurora = await stub(reply(200, JSON.stringify({ decision: "deny" })));
    expect(await agp({ edgeUrl: await closedPortUrl(), baseUrl: aurora.url, failMode: "open" }).decide(call))
      .toMatchObject({ verdict: "deny", source: "aurora" });
  });
});

describe("Edge requests never carry Aurora's API key or organization id", () => {
  it("Edge receives neither Authorization nor X-Organization-ID; the Aurora fallback receives both", async () => {
    const edge = await stub(reply(500, "{}"));
    const aurora = await stub(reply(200, JSON.stringify({ decision: "deny" })));
    await agp({ edgeUrl: edge.url, baseUrl: aurora.url, organizationId: "synthetic-org" }).decide(call);
    expect(edge.seen).toHaveLength(1);
    expect(edge.seen[0].headers.authorization).toBeUndefined();
    expect(edge.seen[0].headers["x-organization-id"]).toBeUndefined();
    expect(JSON.stringify(edge.seen[0].headers)).not.toContain(KEY);
    expect(JSON.stringify(edge.seen[0].headers)).not.toContain("synthetic-org");
    expect(aurora.seen[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(aurora.seen[0].headers["x-organization-id"]).toBe("synthetic-org");
  });

  it.each([
    ["Aurora only", false],
    ["Edge down, then Aurora", true],
  ])("SECURITY: an organization id that isn't a valid header value, %s, failMode=open → request_error, never an allow", async (_label, withEdge) => {
    const aurora = await stub(reply(200, JSON.stringify({ decision: "allow" })));
    const edgeUrl = withEdge ? await closedPortUrl() : undefined;
    const r = await outcome(
      agp({ edgeUrl, baseUrl: aurora.url, organizationId: "org\nsynthetic-2", failMode: "open" }).decide(call),
    );
    expect(r.error).toMatchObject({ code: "request_error" });
    expect(r.error.message).not.toContain("synthetic-2");
    expect(aurora.seen).toHaveLength(0);
  });

  it("an Edge-only client with an organization id still doesn't send it to Edge", async () => {
    const edge = await stub(reply(200, JSON.stringify({ verdict: "deny" })));
    expect(await agp({ edgeUrl: edge.url, apiKey: undefined, organizationId: "synthetic-org" }).decide(call))
      .toMatchObject({ verdict: "deny", source: "edge" });
    expect(edge.seen[0].headers["x-organization-id"]).toBeUndefined();
  });

  it("an Edge allow is used as before without the key", async () => {
    const edge = await stub(reply(200, JSON.stringify({ verdict: "allow", rule_id: "r1" })));
    expect(await agp({ edgeUrl: edge.url, baseUrl: "https://aurora-trustmodel.invalid" }).decide(call))
      .toMatchObject({ verdict: "allow", source: "edge" });
    expect(edge.seen[0].headers.authorization).toBeUndefined();
  });
});

describe("Edge only — an Edge 2xx cut off mid-body is an answer, not an outage", () => {
  it("SECURITY: failMode=open → edge_refused, never an allow (as the Python SDK)", async () => {
    const edge = await stub((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "200" });
      res.write('{"verdict":"al');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    const r = await outcome(agp({ edgeUrl: edge.url, apiKey: undefined, failMode: "open" }).decide(call));
    expect(r.decision).toBeUndefined();
    expect(r.error).toMatchObject({ code: "edge_refused", status: undefined });
  });

  it("Edge connection refused, failMode=open → the Edge fail-open allow, unchanged", async () => {
    const r = await outcome(agp({ edgeUrl: await closedPortUrl(), apiKey: undefined, failMode: "open" }).decide(call));
    expectFailOpen(r, "edge", "Edge unreachable and failMode=open");
  });
});
