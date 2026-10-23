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

  describe("export failures (TRUS-2299, TRUS-2345)", () => {
    // All data synthetic. fetch is stubbed; nothing leaves the process. The clock is fake
    // (Date only), so back-off and Retry-After are deterministic.
    type Drop = { count: number; reason: string; status?: number };
    let drops: Drop[];
    let warn: ReturnType<typeof vi.spyOn>;
    const telemetry = (maxBufferedSpans = 100, withOnDrop = true, maxQueueSize?: number) =>
      autoInit({
        apiKey: "tm-test", agentId: "synthetic-agent", domain: "general_ai",
        baseUrl: "https://otel.invalid", flushIntervalMs: 0, maxBufferedSpans,
        ...(maxQueueSize === undefined ? {} : { maxQueueSize }),
        ...(withOnDrop ? { onDrop: (d: Drop) => void drops.push(d) } : {}),
      });
    const exportedNames = (call: unknown[]) =>
      JSON.parse((call[1] as RequestInit).body as string).resourceSpans[0].scopeSpans[0].spans.map(
        (s: { name: string }) => s.name,
      );
    const status = (code: number, headers: Record<string, string> = {}) =>
      new Response(null, { status: code, headers });
    const later = (ms = 10_000) => vi.setSystemTime(Date.now() + ms);
    const held = () => {
      let settle!: (r: Response) => void;
      const promise = new Promise<Response>((resolve) => (settle = resolve));
      return { promise, settle };
    };

    beforeEach(() => {
      drops = [];
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    });
    afterEach(() => vi.useRealTimers());

    describe("a retryable failure is retried once per attempt (TRUS-2299)", () => {
      it("after an HTTP 503, a later flush carries each span once", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(status(503)).mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.span("b", () => 2);
        await expect(tm.flush()).rejects.toMatchObject({ code: "otlp_export_failed", status: 503 });
        later();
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
          .mockResolvedValueOnce(status(502))
          .mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.span("b", () => 2);
        await expect(tm.flush()).rejects.toMatchObject({ code: "otlp_export_failed", status: 503 });
        later();
        await expect(tm.flush()).rejects.toMatchObject({ code: "otlp_export_failed", status: 502 });
        later();
        await tm.flush();
        expect(exportedNames(fetchMock.mock.calls[2])).toEqual(["a", "b"]);
        await tm.shutdown();
      });

      it("after a network failure, a later flush carries each span once (regression)", async () => {
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }))
          .mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.span("b", () => 2);
        await expect(tm.flush()).rejects.toMatchObject({ code: "otlp_network_error" });
        later();
        await tm.flush();
        expect(exportedNames(fetchMock.mock.calls[1])).toEqual(["a", "b"]);
        await tm.shutdown();
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });

      it("spans recorded during a failed export queue behind it; nothing queued is evicted", async () => {
        const first = held();
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockImplementationOnce(() => first.promise)
          .mockResolvedValue(status(200));
        const tm = telemetry(3);
        await tm.span("a", () => 1);
        await tm.span("b", () => 2);
        const failing = tm.flush();
        await tm.span("c", () => 3);
        await tm.span("d", () => 4);
        first.settle(status(503));
        await expect(failing).rejects.toMatchObject({ code: "otlp_export_failed" });
        later();
        await tm.flush();
        expect(fetchMock.mock.calls.slice(1).map(exportedNames)).toEqual([["a", "b"], ["c", "d"]]);
        expect(tm.droppedSpans).toBe(0);
        await tm.shutdown();
      });
    });

    describe("retry policy (TRUS-2345)", () => {
      it.each([429, 500, 502, 503, 504])("retries HTTP %i on a later flush", async (code) => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(status(code)).mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await expect(tm.flush()).rejects.toMatchObject({ code: "otlp_export_failed", status: code });
        later();
        await tm.flush();
        expect(exportedNames(fetchMock.mock.calls[1])).toEqual(["a"]);
        expect(drops).toEqual([]);
        await tm.shutdown();
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });

      it.each([400, 401, 403, 413, 501])("drops the batch at once on HTTP %i and never retries it", async (code) => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(status(code)).mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.span("b", () => 2);
        await expect(tm.flush()).rejects.toMatchObject({ code: "otlp_export_failed", status: code });
        await tm.span("c", () => 3);
        await tm.flush();
        expect(exportedNames(fetchMock.mock.calls[1])).toEqual(["c"]);
        expect(drops).toEqual([{ count: 2, reason: "rejected", status: code }]);
        expect(tm.droppedSpans).toBe(2);
        await tm.shutdown();
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });

      it("a batch the server always rejects no longer blocks later spans", async () => {
        const delivered: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
          const names = exportedNames([_url, init]);
          if (names.includes("poison")) return status(400);
          delivered.push(...names);
          return status(200);
        });
        const tm = telemetry(5);
        await tm.span("poison", () => 0);
        await tm.flush().catch(() => {});
        for (let i = 0; i < 50; i++) {
          await tm.span(`s${i}`, () => i);
          await tm.flush().catch(() => {});
        }
        expect(delivered).toEqual(Array.from({ length: 50 }, (_, i) => `s${i}`));
        await tm.shutdown();
      });

      it("drops a batch after 5 failed attempts, then carries on", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(status(503));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.span("b", () => 2);
        for (let i = 0; i < 7; i++) {
          await tm.flush().catch(() => {});
          later();
        }
        expect(fetchMock).toHaveBeenCalledTimes(5);
        expect(drops).toEqual([{ count: 2, reason: "retry_budget_exhausted", status: 503 }]);
        fetchMock.mockResolvedValue(status(200));
        await tm.span("c", () => 3);
        await tm.flush();
        expect(exportedNames(fetchMock.mock.calls[5])).toEqual(["c"]);
        await tm.shutdown();
      });

      it("backs off: a flush before the retry is due sends nothing", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(status(503)).mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.flush().catch(() => {});
        await tm.span("b", () => 2);
        later(500); // the first back-off is at least 800 ms (1 s, -20% jitter)
        await tm.flush();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        later();
        await tm.flush();
        expect(fetchMock.mock.calls.slice(1).map(exportedNames)).toEqual([["a"], ["b"]]);
        await tm.shutdown();
      });

      it("when a retry fails again, newer spans keep waiting behind it", async () => {
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(status(503))
          .mockResolvedValueOnce(status(503))
          .mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.flush().catch(() => {});
        await tm.span("b", () => 2);
        later();
        await expect(tm.flush()).rejects.toMatchObject({ status: 503 });
        expect(fetchMock).toHaveBeenCalledTimes(2); // only the retry of a; b waits
        later();
        await tm.flush();
        expect(fetchMock.mock.calls.slice(2).map(exportedNames)).toEqual([["a"], ["b"]]);
        await tm.shutdown();
      });

      it("makes no requests while backing off at the cap, and drops new spans instead", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(status(503));
        const tm = telemetry(2, true, 2);
        await tm.span("a", () => 1);
        await tm.span("b", () => 2); // fills the queue: auto-flush, which fails
        await tm.flush().catch(() => {});
        for (let i = 0; i < 20; i++) await tm.span(`n${i}`, () => i);
        await tm.flush().catch(() => {});
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(tm.droppedSpans).toBe(18);
        expect(drops.every((d) => d.reason === "buffer_full" && d.count === 1)).toBe(true);
        await tm.shutdown().catch(() => {});
      });

      it.each([
        ["429, Retry-After in seconds", 429, { "Retry-After": "2" }, 1_000, 1_100],
        ["503, Retry-After as an HTTP date", 503, { "Retry-After": new Date(Date.UTC(2026, 0, 1, 0, 0, 3)).toUTCString() }, 2_000, 1_100],
        ["429, Retry-After capped at 60 s", 429, { "Retry-After": "3600" }, 59_000, 1_100],
      ])("honours %s", async (_label, code, headers, notYet, then) => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(status(code, headers)).mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.flush().catch(() => {});
        later(notYet);
        await tm.flush();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        later(then);
        await tm.flush();
        expect(exportedNames(fetchMock.mock.calls[1])).toEqual(["a"]);
        await tm.shutdown();
      });

      it("ignores a Retry-After that is neither whole seconds nor a date", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(status(429, { "Retry-After": "1.5" })).mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.flush().catch(() => {});
        later(500); // Date.parse("1.5") is a date in 2001, which would mean "retry now"
        await tm.flush();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await tm.shutdown();
      });

      it("backs off 1 s × 1.5ⁿ between attempts", async () => {
        vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter factor exactly 1
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(status(503));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.flush().catch(() => {});
        for (const [i, wait] of [1_000, 1_500, 2_250, 3_375].entries()) {
          later(wait - 1);
          await tm.flush().catch(() => {});
          expect(fetchMock).toHaveBeenCalledTimes(i + 1);
          later(1);
          await tm.flush().catch(() => {});
          expect(fetchMock).toHaveBeenCalledTimes(i + 2);
        }
        await tm.shutdown();
      });

      it("ignores Retry-After on 502 and uses the normal back-off", async () => {
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(status(502, { "Retry-After": "3600" }))
          .mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.flush().catch(() => {});
        later();
        await tm.flush();
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await tm.shutdown();
      });

      it("admission: a span that arrives while the buffer is full is dropped; queued spans stay", async () => {
        const first = held();
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockImplementationOnce(() => first.promise)
          .mockResolvedValue(status(200));
        const tm = telemetry(3, true, 3);
        for (const n of ["a", "b", "c"]) await tm.span(n, () => 0); // c fills the queue: export starts
        for (const n of ["d", "e", "f", "g"]) await tm.span(n, () => 0); // g finds the queue full
        expect(drops).toEqual([{ count: 1, reason: "buffer_full" }]);
        first.settle(status(200));
        await tm.flush();
        expect(fetchMock.mock.calls.map(exportedNames)).toEqual([["a", "b", "c"], ["d", "e", "f"]]);
        await tm.shutdown();
      });

      it("keeps a burst on a healthy server: the queue holds more than one batch", async () => {
        const first = held();
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockImplementationOnce(() => first.promise)
          .mockResolvedValue(status(200));
        const tm = telemetry(2); // batches of 2, default queue of 2048
        for (const n of ["a", "b", "c", "d", "e", "f", "g", "h"]) await tm.span(n, () => 0);
        first.settle(status(200));
        await tm.flush();
        expect(fetchMock.mock.calls.map(exportedNames)).toEqual([["a", "b"], ["c", "d"], ["e", "f"], ["g", "h"]]);
        expect(tm.droppedSpans).toBe(0);
        expect(warn).not.toHaveBeenCalled();
        await tm.shutdown();
      });

      it("a flush sends what was queued when its drain began, not spans recorded during it", async () => {
        const first = held();
        const second = held();
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockImplementationOnce(() => first.promise)
          .mockImplementationOnce(() => second.promise)
          .mockResolvedValue(status(200));
        const tm = telemetry(4);
        for (const n of ["a", "b", "c", "d"]) await tm.span(n, () => 0); // export starts
        for (const n of ["e", "f", "g"]) await tm.span(n, () => 0); // below the batch: no auto-flush
        const flushing = tm.flush(); // waits for a–d, then drains e–g
        first.settle(status(200));
        await new Promise((r) => setImmediate(r));
        expect(fetchMock).toHaveBeenCalledTimes(2); // e–g in flight
        for (const n of ["h", "i"]) await tm.span(n, () => 0);
        second.settle(status(200));
        await flushing;
        expect(fetchMock.mock.calls.map(exportedNames)).toEqual([["a", "b", "c", "d"], ["e", "f", "g"]]);
        await tm.flush();
        expect(exportedNames(fetchMock.mock.calls[2])).toEqual(["h", "i"]);
        await tm.shutdown();
      });

      it("delivers every span with maxBufferedSpans: 1", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(status(200));
        const tm = telemetry(1);
        for (const n of ["a", "b", "c", "d", "e"]) await tm.span(n, () => 0);
        await tm.flush();
        const batches = fetchMock.mock.calls.map(exportedNames);
        expect(batches.flat()).toEqual(["a", "b", "c", "d", "e"]);
        expect(batches.every((b) => b.length === 1)).toBe(true);
        await tm.shutdown();
      });

      it.each([
        [{ maxBufferedSpans: 0 }],
        [{ maxBufferedSpans: -1 }],
        [{ maxBufferedSpans: 1.5 }],
        [{ maxBufferedSpans: Number.NaN }],
        [{ maxQueueSize: 50 }], // below the default batch of 100
        [{ maxBufferedSpans: 10, maxQueueSize: 5 }],
      ])("rejects the size option %o with config_error", (sizes) => {
        expect(() =>
          autoInit({ apiKey: "tm-test", agentId: "synthetic-agent", domain: "general_ai", flushIntervalMs: 0, ...sizes }),
        ).toThrow(expect.objectContaining({ code: "config_error" }));
      });

      it("a hung request times out after 10 s, counts as a network error, and frees the export", async () => {
        vi.useRealTimers();
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockImplementationOnce(
            (_url, init) =>
              new Promise((_resolve, reject) =>
                init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
              ),
          )
          .mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        const hung = tm.flush();
        const outcome = hung.catch((e) => e);
        await vi.advanceTimersByTimeAsync(9_999);
        await tm.span("b", () => 2);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(await outcome).toMatchObject({
          code: "otlp_network_error",
          message: "OTLP export error: timed out after 10000 ms",
        });
        later();
        await tm.flush();
        expect(fetchMock.mock.calls.slice(1).map(exportedNames)).toEqual([["a"], ["b"]]);
        expect(vi.getTimerCount()).toBe(0); // each request's timer is cleared once it settles
        await tm.shutdown();
      });

      it("the flush timer sends a backing-off batch once it is due", async () => {
        vi.useRealTimers();
        vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
        vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(status(503)).mockResolvedValue(status(200));
        const tm = autoInit({
          apiKey: "tm-test", agentId: "synthetic-agent", domain: "general_ai",
          baseUrl: "https://otel.invalid", flushIntervalMs: 1_000,
        });
        await tm.span("a", () => 1);
        await vi.advanceTimersByTimeAsync(1_000); // first export: 503
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(2_000); // the back-off (at most 1.2 s) has passed
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(exportedNames(fetchMock.mock.calls[1])).toEqual(["a"]);
        await tm.shutdown();
      });

      it("runs one export at a time", async () => {
        const first = held();
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockImplementationOnce(() => first.promise)
          .mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        const one = tm.flush();
        await tm.span("b", () => 2);
        const two = tm.flush();
        expect(tm.flush()).toBe(two); // concurrent callers share one follow-up
        await new Promise((r) => setImmediate(r));
        expect(fetchMock).toHaveBeenCalledTimes(1); // b waits while a is in flight
        first.settle(status(200));
        await one;
        await two; // the follow-up sends what arrived meanwhile
        expect(fetchMock.mock.calls.map(exportedNames)).toEqual([["a"], ["b"]]);
        await tm.shutdown();
      });

      it("shutdown() waits for the export in flight, then sends the rest", async () => {
        const first = held();
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockImplementationOnce(() => first.promise)
          .mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        const inFlight = tm.flush();
        await tm.span("b", () => 2);
        let done = false;
        const closing = tm.shutdown().then(() => (done = true));
        await new Promise((r) => setImmediate(r)); // let everything that isn't waiting run
        expect(done).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(1); // b isn't sent while a is in flight
        first.settle(status(200));
        await inFlight;
        await closing;
        expect(fetchMock.mock.calls.map(exportedNames)).toEqual([["a"], ["b"]]);
      });

      it("a flush made from a failed flush's handler doesn't run beside the follow-up", async () => {
        // The follow-up and the handler both start a drain as the first export settles; only
        // one may send.
        const first = held();
        const second = held();
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockImplementationOnce(() => first.promise)
          .mockImplementationOnce(() => second.promise)
          .mockResolvedValue(status(200));
        const tm = telemetry();
        await tm.span("a", () => 1);
        const reflushed = tm.flush().catch(() => tm.flush());
        await tm.span("b", () => 2);
        const followUp = tm.flush();
        first.settle(status(503, { "Retry-After": "0" })); // the retry of a is due at once
        await new Promise((r) => setImmediate(r));
        expect(fetchMock).toHaveBeenCalledTimes(2); // the retry of a; b waits for it
        second.settle(status(200));
        await reflushed;
        await followUp;
        await tm.flush();
        expect(fetchMock.mock.calls.map(exportedNames)).toEqual([["a"], ["a"], ["b"]]);
        await tm.shutdown();
      });

      it("beforeExit runs shutdown(), so a backing-off batch is sent at once", async () => {
        const once = vi.spyOn(process, "once");
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(status(503)).mockResolvedValue(status(200));
        const tm = telemetry();
        const onExit = once.mock.calls.find(([event]) => event === "beforeExit")?.[1] as () => void;
        await tm.span("a", () => 1);
        await tm.flush().catch(() => {});
        onExit();
        await new Promise((r) => setImmediate(r));
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(exportedNames(fetchMock.mock.calls[1])).toEqual(["a"]);
      });

      it("shutdown() goes on past a rejected batch and rejects with the first error", async () => {
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(status(503))
          .mockResolvedValueOnce(status(400))
          .mockResolvedValueOnce(status(502));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.flush().catch(() => {});
        await tm.span("b", () => 2);
        await expect(tm.shutdown()).rejects.toMatchObject({ status: 400 });
        expect(fetchMock.mock.calls.slice(1).map(exportedNames)).toEqual([["a"], ["b"]]);
        expect(drops).toEqual([
          { count: 1, reason: "rejected", status: 400 },
          { count: 1, reason: "shutdown", status: 502 },
        ]);
      });

      it("shutdown() drops the rest unsent after a retryable failure", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(status(503));
        const tm = telemetry(2);
        await tm.span("a", () => 1);
        await tm.flush().catch(() => {});
        for (const n of ["b", "c", "d", "e"]) await tm.span(n, () => 0);
        await expect(tm.shutdown()).rejects.toMatchObject({ status: 503 });
        expect(fetchMock).toHaveBeenCalledTimes(2); // a, then a again; b–e are not tried
        expect(drops).toEqual([
          { count: 1, reason: "shutdown", status: 503 },
          { count: 4, reason: "shutdown" },
        ]);
      });

      it("shutdown() retries a backing-off batch at once, and drops it if that fails", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(status(503));
        const tm = telemetry();
        await tm.span("a", () => 1);
        await tm.flush().catch(() => {});
        await expect(tm.shutdown()).rejects.toMatchObject({ status: 503 });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(drops).toEqual([{ count: 1, reason: "shutdown", status: 503 }]);
      });

      it("without onDrop, warns once per episode, with no span content", async () => {
        vi.spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(status(400))
          .mockResolvedValueOnce(status(400))
          .mockResolvedValueOnce(status(200))
          .mockResolvedValueOnce(status(400));
        const tm = telemetry(100, false);
        for (const n of ["synthetic-secret-name-1", "synthetic-secret-name-2"]) {
          await tm.span(n, () => 0);
          await tm.flush().catch(() => {});
        }
        expect(warn).toHaveBeenCalledTimes(1);
        const message = String(warn.mock.calls[0][0]);
        expect(message).toBe(
          "TrustModel telemetry: dropped 1 span(s) (rejected, HTTP 400). Further drops are counted in droppedSpans and not logged until exports recover.",
        );
        expect(message).not.toContain("synthetic-secret");
        await tm.span("ok", () => 0);
        await tm.flush(); // a success after a failure: the next drop warns again
        await tm.span("x", () => 0);
        await tm.flush().catch(() => {});
        expect(warn).toHaveBeenCalledTimes(2);
        expect(tm.droppedSpans).toBe(3);
        await tm.shutdown();
      });

      it("drops on a healthy server warn once, not on every successful export", async () => {
        const first = held();
        const third = held();
        vi.spyOn(globalThis, "fetch")
          .mockImplementationOnce(() => first.promise)
          .mockResolvedValueOnce(status(200))
          .mockImplementationOnce(() => third.promise)
          .mockResolvedValue(status(200));
        const tm = telemetry(1, false, 1);
        await tm.span("a", () => 0); // export starts
        await tm.span("b", () => 0); // queued
        await tm.span("c", () => 0); // queue full: dropped, warns
        first.settle(status(200));
        await tm.flush(); // b sent
        await tm.span("d", () => 0); // export starts
        await tm.span("e", () => 0); // queued
        await tm.span("f", () => 0); // dropped again, after two successful exports
        third.settle(status(200));
        await tm.flush();
        expect(tm.droppedSpans).toBe(2);
        expect(warn).toHaveBeenCalledTimes(1);
        await tm.shutdown();
      });

      it("with onDrop, never warns, and a throwing onDrop doesn't break telemetry", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(status(400)).mockResolvedValue(status(200));
        const tm = autoInit({
          apiKey: "tm-test", agentId: "synthetic-agent", domain: "general_ai",
          baseUrl: "https://otel.invalid", flushIntervalMs: 0,
          onDrop: () => {
            throw new Error("synthetic callback failure");
          },
        });
        await tm.span("a", () => 1);
        await expect(tm.flush()).rejects.toMatchObject({ code: "otlp_export_failed", status: 400 });
        expect(tm.droppedSpans).toBe(1);
        expect(warn).not.toHaveBeenCalled();
        await tm.shutdown();
      });
    });
  });
});
