/** `autoInit()` — automatic OTel trace capture → TrustModel (SKU2), the Node analogue of
 *  the Python SDK's `auto_init()`.
 *
 *  v0.1 uses a **dependency-free OTLP/HTTP-JSON exporter**: it POSTs spans directly to
 *  `{base}/sdk/v1/otel/v1/traces` with header `X-API-Key`, using only global `fetch` +
 *  Web Crypto — so it works on Node **and** edge runtimes (Deno/Bun/Workers) where the
 *  OTel Node SDK's `async_hooks` context propagation is fragile (see docs/DESIGN.md §3.2).
 *  Resource attributes (`trustmodel.agent_id` / `trustmodel.session_id` /
 *  `trustmodel.domain` / `trustmodel.frameworks`) are what the backend's OtelAgent /
 *  identity resolution reads — omitting `trustmodel.agent_id` = accepted-but-unregistered.
 *
 *  Manual capture: wrap any unit of work in `tm.span(name, fn)`. For zero-code automatic
 *  capture of openai/anthropic/langchain, use `enableAutoInstrumentation()` (instrumentors.ts)
 *  — the opt-in full-OTel/OpenInference tier. */

import { ENVIRONMENT_URLS, type Environment } from "../config.js";
import { MissingApiKeyError, TrustModelError } from "../errors.js";
import { networkFailureSummary } from "../http.js";

export interface AutoInitOptions {
  apiKey: string;
  /** Canonical agent id → `trustmodel.agent_id` (threads to the identity hub, TRUS-1694). */
  agentId: string;
  /** Domain classification (fair_lending | hr_bias | healthcare | general_ai). */
  domain: string;
  /** ComplianceFramework slugs. */
  frameworks?: string[];
  serviceName?: string;
  environment?: Environment;
  baseUrl?: string;
  /** Auto-flush the buffer every N ms (0 disables the timer). Default 5000. */
  flushIntervalMs?: number;
  /** Flush automatically once the buffer reaches this many spans. Default 100. A span
   *  that finishes while the buffer is full is dropped (counted in `droppedSpans`). */
  maxBufferedSpans?: number;
  /** Called whenever spans are dropped, with no span content. Without it, the SDK prints
   *  one `console.warn` per episode (until the next successful export). An exception
   *  thrown here is ignored. */
  onDrop?: (dropped: DroppedSpans) => void;
}

/** Spans that were not, and will not be, sent (TRUS-2345). */
export interface DroppedSpans {
  count: number;
  /** `rejected`: the server answered a status that isn't retried (400, 401, 403, 413,
   *  500, …). `retry_budget_exhausted`: 5 attempts failed with a retryable error.
   *  `buffer_full`: the span finished while the buffer was full. `shutdown`: the final
   *  attempt in `shutdown()` failed. */
  reason: "rejected" | "retry_budget_exhausted" | "buffer_full" | "shutdown";
  /** The HTTP status of the failed export, when there was one. */
  status?: number;
}

export type SpanAttributeValue = string | number | boolean;

export interface Telemetry {
  mode: "embedded";
  /** Time `fn`, record a span named `name`, and return `fn`'s result. Records the span
   *  even if `fn` throws (marking it errored), then rethrows. */
  span<T>(name: string, fn: () => Promise<T> | T, attributes?: Record<string, SpanAttributeValue>): Promise<T>;
  /** Send what is due now: a batch waiting to be retried (once its back-off has passed),
   *  then the buffer. One export runs at a time; a call made while one is running waits
   *  for it and then sends what is due. */
  flush(): Promise<void>;
  /** Stop the timer, wait for an export in flight, then try everything left once, back-off
   *  ignored. Also runs on process exit when available. */
  shutdown(): Promise<void>;
  /** Spans dropped since `autoInit()`, for any reason. */
  readonly droppedSpans: number;
}

/** OTLP traces endpoint (full path — the exporter must not append `/v1/traces`). */
export function otlpTracesUrl(opts: Pick<AutoInitOptions, "environment" | "baseUrl">): string {
  const base = (opts.baseUrl ?? ENVIRONMENT_URLS[opts.environment ?? "production"]).replace(
    /\/+$/,
    "",
  );
  return `${base}/sdk/v1/otel/v1/traces`;
}

interface FinishedSpan {
  traceId: string;
  spanId: string;
  name: string;
  startNano: bigint;
  endNano: bigint;
  attributes: Record<string, SpanAttributeValue>;
  error?: string;
}

// OTLP/HTTP retry policy (TRUS-2345), with the defaults of @opentelemetry/otlp-exporter-base:
// retry only on a network error or 429/502/503/504, at most 5 attempts per batch,
// exponential back-off with jitter, and Retry-After honoured on 429 and 503.
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const RETRY_AFTER_STATUS = new Set([429, 503]);
const MAX_EXPORT_ATTEMPTS = 5;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 5_000;
const BACKOFF_MULTIPLIER = 1.5;
const MAX_RETRY_AFTER_MS = 60_000;

/** Back-off before attempt `failures + 1`, with ±20% jitter. */
function backoffMs(failures: number): number {
  const base = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * BACKOFF_MULTIPLIER ** (failures - 1));
  return base * (0.8 + Math.random() * 0.4);
}

/** A Retry-After header (seconds, or an HTTP date) as a delay in ms, capped at 60 s. */
function retryAfterMs(header: string | null, now: number): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isNaN(ms) ? undefined : Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(arr);
  let s = "";
  for (const b of arr) s += b.toString(16).padStart(2, "0");
  return s;
}

function nowNano(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

function toOtlpAttrs(attrs: Record<string, SpanAttributeValue>) {
  return Object.entries(attrs)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([key, v]) => {
      const value =
        typeof v === "number"
          ? Number.isInteger(v)
            ? { intValue: String(v) }
            : { doubleValue: v }
          : typeof v === "boolean"
            ? { boolValue: v }
            : { stringValue: String(v) };
      return { key, value };
    });
}

/**
 * Initialize automatic OTel capture. Returns a handle with `span()` / `flush()` /
 * `shutdown()`. Dependency-free + edge-safe.
 */
export function autoInit(opts: AutoInitOptions): Telemetry {
  if (!opts.apiKey) throw new MissingApiKeyError();

  const url = otlpTracesUrl(opts);
  const sessionId = randomHex(8);
  const maxBuffered = opts.maxBufferedSpans ?? 100;
  const flushIntervalMs = opts.flushIntervalMs ?? 5000;

  const resourceAttrs: Record<string, SpanAttributeValue> = {
    "service.name": opts.serviceName ?? "default",
    "trustmodel.agent_id": opts.agentId,
    "trustmodel.session_id": sessionId,
    "trustmodel.domain": opts.domain,
  };
  if (opts.frameworks?.length) {
    resourceAttrs["trustmodel.frameworks"] = opts.frameworks.join(",");
  }

  // New spans, capped at maxBuffered: a span that finishes while it's full is dropped, so a
  // queued span is never evicted. A batch whose export failed with a retryable error waits
  // in `retry` (one at a time) until its back-off has passed; newer spans queue behind it.
  let buffer: FinishedSpan[] = [];
  let retry: { batch: FinishedSpan[]; failures: number; notBefore: number } | undefined;
  let inFlight: Promise<void> | undefined;
  let followUp: Promise<void> | undefined;
  let droppedSpans = 0;
  let warnedThisEpisode = false;

  const drop = (dropped: DroppedSpans): void => {
    droppedSpans += dropped.count;
    if (opts.onDrop) {
      try {
        opts.onDrop(dropped);
      } catch {
        // The caller's callback must never break telemetry or the caller's own code.
      }
      return;
    }
    if (warnedThisEpisode) return;
    warnedThisEpisode = true;
    console.warn(
      `TrustModel telemetry: dropped ${dropped.count} span(s) (${dropped.reason}` +
        `${dropped.status ? `, HTTP ${dropped.status}` : ""}). ` +
        "Further drops are counted in droppedSpans until an export succeeds.",
    );
  };

  /** After a failed export: keep the batch for a later attempt, or drop it. */
  const afterFailure = (
    batch: FinishedSpan[],
    failures: number,
    final: boolean,
    status?: number,
    retryAfter: string | null = null,
  ): void => {
    const withStatus = status === undefined ? {} : { status };
    if (status !== undefined && !RETRYABLE_STATUS.has(status)) {
      drop({ count: batch.length, reason: "rejected", status });
    } else if (final) {
      drop({ count: batch.length, reason: "shutdown", ...withStatus });
    } else if (failures >= MAX_EXPORT_ATTEMPTS) {
      drop({ count: batch.length, reason: "retry_budget_exhausted", ...withStatus });
    } else {
      const now = Date.now();
      const hinted =
        status !== undefined && RETRY_AFTER_STATUS.has(status) ? retryAfterMs(retryAfter, now) : undefined;
      retry = { batch, failures, notBefore: now + (hinted ?? backoffMs(failures)) };
    }
  };

  const exportBatch = async (batch: FinishedSpan[], failures: number, final: boolean): Promise<void> => {
    const payload = {
      resourceSpans: [
        {
          resource: { attributes: toOtlpAttrs(resourceAttrs) },
          scopeSpans: [
            {
              scope: { name: "@trustmodel/sdk", version: "0.2.0" },
              spans: batch.map((s) => ({
                traceId: s.traceId,
                spanId: s.spanId,
                name: s.name,
                kind: 1, // INTERNAL
                startTimeUnixNano: s.startNano.toString(),
                endTimeUnixNano: s.endNano.toString(),
                attributes: toOtlpAttrs(s.attributes),
                status: s.error ? { code: 2, message: s.error } : { code: 1 },
              })),
            },
          ],
        },
      ],
    };
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": opts.apiKey,
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      afterFailure(batch, failures + 1, final);
      throw new TrustModelError(`OTLP export error: network error (${networkFailureSummary(err)})`, {
        code: "otlp_network_error",
        detail: err,
      });
    }
    if (!res.ok) {
      afterFailure(batch, failures + 1, final, res.status, res.headers.get("retry-after"));
      throw new TrustModelError(`OTLP export failed: ${res.status} ${res.statusText}`, {
        status: res.status,
        code: "otlp_export_failed",
      });
    }
    warnedThisEpisode = false;
  };

  /** Send the retry batch (if due, or always when `final`), then the buffer. Outside
   *  `final`, a failure stops here and the buffer waits; in `final`, both are tried and
   *  the first error is rethrown. */
  const drain = async (final: boolean): Promise<void> => {
    let firstError: unknown;
    if (retry) {
      if (!final && Date.now() < retry.notBefore) return; // backing off; newer spans wait
      const { batch, failures } = retry;
      retry = undefined;
      try {
        await exportBatch(batch, failures, final);
      } catch (err) {
        if (!final) throw err;
        firstError = err;
      }
    }
    if (buffer.length > 0) {
      const batch = buffer;
      buffer = [];
      try {
        await exportBatch(batch, 0, final);
      } catch (err) {
        if (!final) throw err;
        firstError ??= err;
      }
    }
    if (firstError !== undefined) throw firstError;
  };

  /** One export at a time. */
  const run = (final: boolean): Promise<void> => {
    inFlight ??= drain(final).finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  /** A flush made while an export runs waits for it, then drains once more, so the
   *  caller's newer spans go too; concurrent callers share that one follow-up. */
  const flush = (): Promise<void> => {
    if (!inFlight) return run(false);
    followUp ??= inFlight
      .catch(() => {})
      .then(() => {
        followUp = undefined;
        return run(false);
      });
    return followUp;
  };

  const span = async <T>(
    name: string,
    fn: () => Promise<T> | T,
    attributes: Record<string, SpanAttributeValue> = {},
  ): Promise<T> => {
    const record: FinishedSpan = {
      traceId: randomHex(16),
      spanId: randomHex(8),
      name,
      startNano: nowNano(),
      endNano: 0n,
      attributes,
    };
    try {
      const out = await fn();
      return out;
    } catch (err) {
      record.error = (err as Error)?.message ?? String(err);
      throw err;
    } finally {
      record.endNano = nowNano();
      if (buffer.length >= maxBuffered) drop({ count: 1, reason: "buffer_full" });
      else buffer.push(record);
      // Best-effort auto-flush when the buffer fills; never throw from here.
      if (buffer.length >= maxBuffered) void flush().catch(() => {});
    }
  };

  // Periodic flush + a final attempt on process exit (Node only).
  const timer =
    flushIntervalMs > 0
      ? setInterval(() => void flush().catch(() => {}), flushIntervalMs)
      : undefined;
  if (typeof timer?.unref === "function") timer.unref();

  const proc = (globalThis as { process?: NodeJS.Process }).process;
  const shutdown = async (): Promise<void> => {
    if (timer) clearInterval(timer);
    proc?.removeListener?.("beforeExit", onExit);
    while (inFlight || followUp) await (followUp ?? inFlight)?.catch(() => {});
    await run(true);
  };
  const onExit = () => void shutdown().catch(() => {});
  proc?.once?.("beforeExit", onExit);

  return {
    mode: "embedded",
    span,
    flush,
    shutdown,
    get droppedSpans() {
      return droppedSpans;
    },
  };
}
