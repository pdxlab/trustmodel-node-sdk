import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import { autoInit, otlpTracesUrl } from "./autoInit.js";

describe("autoInit telemetry (dependency-free OTLP)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds the OTLP traces URL (full path, no double /v1/traces)", () => {
    expect(otlpTracesUrl({ environment: "production" })).toBe(
      "https://api.trustmodel.ai/sdk/v1/otel/v1/traces",
    );
  });

  it("span() records and flush() POSTs OTLP with X-API-Key + the agent_id resource attr", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));

    const tm = autoInit({
      apiKey: "tm-abc",
      agentId: "sophia-agent",
      domain: "general_ai",
      environment: "local",
      flushIntervalMs: 0, // no timer in the test
    });

    const out = await tm.span("llm.call", async () => 42, { model: "gpt-4o" });
    expect(out).toBe(42);

    await tm.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("http://localhost:8000/sdk/v1/otel/v1/traces");
    expect((init as RequestInit).method).toBe("POST");
    expect((init as RequestInit).headers).toMatchObject({ "X-API-Key": "tm-abc" });

    const body = JSON.parse((init as RequestInit).body as string);
    const attrs = body.resourceSpans[0].resource.attributes;
    const agentId = attrs.find((a: { key: string }) => a.key === "trustmodel.agent_id");
    expect(agentId.value.stringValue).toBe("sophia-agent");
    expect(body.resourceSpans[0].scopeSpans[0].spans[0].name).toBe("llm.call");
    expect(body.resourceSpans[0].scopeSpans[0].scope).toEqual({
      name: "@trustmodel/sdk",
      version: pkg.version,
    });

    await tm.shutdown();
  });

  it("flush() is a no-op when nothing is buffered", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
    const tm = autoInit({
      apiKey: "tm-abc",
      agentId: "a",
      domain: "general_ai",
      flushIntervalMs: 0,
    });
    await tm.flush();
    expect(fetchMock).not.toHaveBeenCalled();
    await tm.shutdown();
  });

  it("SECURITY: an export network error does not repeat fetch's message (it can carry the URL)", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(
      Object.assign(new TypeError("fetch failed: https://svc:secret@otel.test/v1/traces"), {
        cause: { code: "ENOTFOUND" },
      }),
    );
    const tm = autoInit({ apiKey: "tm-abc", agentId: "a", domain: "general_ai", flushIntervalMs: 0 });
    await tm.span("s", async () => 1);
    const err = await tm.flush().catch((e) => e);
    expect(err.code).toBe("otlp_network_error");
    expect(err.message).toBe("OTLP export error: network error (TypeError, ENOTFOUND)");
    expect(err.message).not.toContain("secret");
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    await tm.shutdown();
  });

  it("records the span even when fn throws, then rethrows", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    const tm = autoInit({
      apiKey: "tm-abc",
      agentId: "a",
      domain: "general_ai",
      flushIntervalMs: 0,
    });
    await expect(
      tm.span("boom", async () => {
        throw new Error("kaboom");
      }),
    ).rejects.toThrow("kaboom");
    // The errored span is still buffered and exportable.
    await tm.flush();
    await tm.shutdown();
  });

  describe("a failed export is put back once (TRUS-2299)", () => {
    // All data synthetic. fetch is stubbed; nothing leaves the process.
    const telemetry = (maxBufferedSpans = 100) =>
      autoInit({
        apiKey: "tm-test", agentId: "synthetic-agent", domain: "general_ai",
        baseUrl: "https://otel.invalid", flushIntervalMs: 0, maxBufferedSpans,
      });
    const exportedNames = (call: unknown[]) =>
      JSON.parse((call[1] as RequestInit).body as string).resourceSpans[0].scopeSpans[0].spans.map(
        (s: { name: string }) => s.name,
      );
    const status = (code: number) => new Response(null, { status: code });

    it("after an HTTP failure, the next export carries each span once", async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(status(500)).mockResolvedValue(status(200));
      const tm = telemetry();
      await tm.span("a", () => 1);
      await tm.span("b", () => 2);
      await expect(tm.flush()).rejects.toMatchObject({ code: "otlp_export_failed", status: 500 });
      await tm.flush();
      expect(exportedNames(fetchMock.mock.calls[1])).toEqual(["a", "b"]);
      await tm.shutdown();
      // Delivered once, so nothing is left for shutdown() to send.
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("puts the batch back once on every failed retry, not only the first", async () => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(status(503))
        .mockResolvedValueOnce(status(500))
        .mockResolvedValue(status(200));
      const tm = telemetry();
      await tm.span("a", () => 1);
      await tm.span("b", () => 2);
      await expect(tm.flush()).rejects.toMatchObject({ code: "otlp_export_failed", status: 503 });
      await expect(tm.flush()).rejects.toMatchObject({ code: "otlp_export_failed", status: 500 });
      await tm.flush();
      expect(exportedNames(fetchMock.mock.calls[2])).toEqual(["a", "b"]);
      await tm.shutdown();
    });

    it("after a network failure, the next export carries each span once (regression)", async () => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }))
        .mockResolvedValue(status(200));
      const tm = telemetry();
      await tm.span("a", () => 1);
      await tm.span("b", () => 2);
      await expect(tm.flush()).rejects.toMatchObject({ code: "otlp_network_error" });
      await tm.flush();
      expect(exportedNames(fetchMock.mock.calls[1])).toEqual(["a", "b"]);
      await tm.shutdown();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("keeps the cap: a failed batch goes back ahead of newer spans, and only maxBufferedSpans are kept", async () => {
      // Pins the existing policy so it can't change by accident. With one export in flight
      // (exports can overlap; TRUS-2345), the failed batch goes back ahead of spans recorded
      // meanwhile, and the newest are dropped at the cap. OTel's BatchSpanProcessor differs:
      // it drops a failed batch and never evicts a queued span; TRUS-2345 decides which to
      // follow. Spans c and d arrive while the failing export is in flight.
      let fail!: (r: Response) => void;
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementationOnce(() => new Promise<Response>((resolve) => (fail = resolve)))
        .mockResolvedValue(status(200));
      const tm = telemetry(3);
      await tm.span("a", () => 1);
      await tm.span("b", () => 2);
      const failing = tm.flush();
      await tm.span("c", () => 3);
      await tm.span("d", () => 4);
      fail(status(500));
      await expect(failing).rejects.toMatchObject({ code: "otlp_export_failed" });
      await tm.flush();
      expect(exportedNames(fetchMock.mock.calls[1])).toEqual(["a", "b", "c"]);
      await tm.shutdown();
    });
  });
});
