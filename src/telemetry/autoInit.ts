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

import { ENVIRONMENT_URLS, SDK_VERSION, type Environment } from "../config.js";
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
  /** Spans per export request, and the queue length that starts an automatic flush. A
   *  whole number, at least 1. Default 100. */
  maxBufferedSpans?: number;
  /** Most spans waiting to be sent. A span that finishes while the queue is full is
   *  dropped (counted in `droppedSpans`). A whole number, at least `maxBufferedSpans`.
   *  Default 2048 (OTel's `BatchSpanProcessor` default), or `maxBufferedSpans` if larger. */
  maxQueueSize?: number;
  /** Called whenever spans are dropped, with no span content. Without it, the SDK prints
   *  one `console.warn`, and prints again only after a failed export is followed by a
   *  successful one. An exception thrown here is ignored. */
  onDrop?: (dropped: DroppedSpans) => void;
}

/** Spans that were not, and will not be, sent (TRUS-2345). */
export interface DroppedSpans {
  count: number;
  /** `rejected`: the server answered a status that isn't retried (400, 401, 403, 413,
   *  501, …), including during `shutdown()`. `retry_budget_exhausted`: 5 attempts failed
   *  with a retryable error. `buffer_full`: the span finished while the queue was full.
   *  `shutdown`: in `shutdown()`, the last attempt failed with a retryable error, or was
   *  not made because an earlier batch had. */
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
   *  then the queue, `maxBufferedSpans` spans per request. One export runs at a time; a
   *  call made while one is running waits for it and then sends what is due. */
  flush(): Promise<void>;
  /** Stop the timer, wait for an export in flight, then try what is left once, back-off
   *  ignored; after a retryable failure the rest is dropped instead of sent. Also runs on
   *  `beforeExit` in Node. */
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

// OTLP/HTTP retry policy (TRUS-2345), modelled on @opentelemetry/otlp-exporter-base: retry a
// network error, a timeout or 429/502/503/504 with back-off 1 s × 1.5ⁿ and ±20% jitter, 5
// attempts per batch in total (OTel: 5 retries within a 10 s deadline). Differences: 500 is retried too, because aurora answers 500
// for any ingest exception and ingest is idempotent per span (TRUS-2350); Retry-After is read
// on 429 and 503 only, capped at 60 s; OTel's 5 s back-off cap is never reached in 5 attempts.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRY_AFTER_STATUS = new Set([429, 503]);
const MAX_EXPORT_ATTEMPTS = 5;
const INITIAL_BACKOFF_MS = 1_000;
const BACKOFF_MULTIPLIER = 1.5;
const MAX_RETRY_AFTER_MS = 60_000;
/** Per request, the OTLP/HTTP exporter's default. Without it, one request that never
 *  answers holds the only export slot until fetch gives up (about 5 minutes in Node). */
const EXPORT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_QUEUE_SIZE = 2048;

/** Back-off before attempt `failures + 1`, with ±20% jitter. */
function backoffMs(failures: number): number {
  return INITIAL_BACKOFF_MS * BACKOFF_MULTIPLIER ** (failures - 1) * (0.8 + Math.random() * 0.4);
}

/** A Retry-After header (whole seconds, or an HTTP date) as a delay in ms, capped at 60 s. */
function retryAfterMs(header: string | null, now: number): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  // Date.parse also accepts "1.5" or "-5", which are neither form.
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : /[a-z]/i.test(value) ? Date.parse(value) - now : NaN;
  return Number.isNaN(ms) ? undefined : Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

/** Whether a failed export may succeed if sent again. */
function isRetryable(err: unknown): boolean {
  return (
    err instanceof TrustModelError &&
    (err.code === "otlp_network_error" || (err.status !== undefined && RETRYABLE_STATUS.has(err.status)))
  );
}

/** A size option must be a whole number of at least `min`; checked when autoInit() runs. */
function wholeNumberOption(value: number, name: string, min: number): number {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new TrustModelError(`${name} must be a whole number of at least ${min}`, { code: "config_error" });
  }
  return value;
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
  const maxBuffered = wholeNumberOption(opts.maxBufferedSpans ?? 100, "maxBufferedSpans", 1);
  const maxQueue = wholeNumberOption(
    opts.maxQueueSize ?? Math.max(DEFAULT_MAX_QUEUE_SIZE, maxBuffered),
    "maxQueueSize",
    maxBuffered,
  );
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

  // New spans, capped at maxQueue: a span that finishes while it's full is dropped, so a
  // queued span is never evicted. A batch whose export failed with a retryable error waits
  // in `retry` (one at a time) until its back-off has passed; newer spans queue behind it.
  let buffer: FinishedSpan[] = [];
  let retry: { batch: FinishedSpan[]; failures: number; notBefore: number } | undefined;
  let inFlight: Promise<void> | undefined;
  let followUp: Promise<void> | undefined;
  let droppedSpans = 0;
  // One warning, then another only after a failed export is followed by a successful one,
  // so drops that keep happening under load don't print on every round trip.
  let warned = false;
  let failedSinceSuccess = false;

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
    if (warned) return;
    warned = true;
    console.warn(
      `TrustModel telemetry: dropped ${dropped.count} span(s) (${dropped.reason}` +
        `${dropped.status ? `, HTTP ${dropped.status}` : ""}). ` +
        "Further drops are counted in droppedSpans and not logged until exports recover.",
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
    failedSinceSuccess = true;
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
              scope: { name: "@trustmodel/sdk", version: SDK_VERSION },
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
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), EXPORT_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": opts.apiKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      afterFailure(batch, failures + 1, final);
      const why = controller.signal.aborted
        ? `timed out after ${EXPORT_TIMEOUT_MS} ms`
        : `network error (${networkFailureSummary(err)})`;
      throw new TrustModelError(`OTLP export error: ${why}`, { code: "otlp_network_error", detail: err });
    } finally {
      clearTimeout(timeout);
    }
    if (!res.ok) {
      afterFailure(batch, failures + 1, final, res.status, res.headers.get("retry-after"));
      throw new TrustModelError(`OTLP export failed: ${res.status} ${res.statusText}`, {
        status: res.status,
        code: "otlp_export_failed",
      });
    }
    if (failedSinceSuccess) {
      failedSinceSuccess = false;
      warned = false;
    }
  };

  /** Send the retry batch (if due, or always when `final`), then what is queued now, in
   *  batches of maxBuffered; spans recorded meanwhile wait for the next flush. Outside
   *  `final`, the first failure stops the drain and the rest waits. In `final`, a batch the
   *  server rejected doesn't stop the others, but after a retryable failure (the receiver is
   *  down or slow) the rest is dropped unsent, so shutdown() can't take one timeout per
   *  batch. The first error is rethrown. */
  const drain = async (final: boolean): Promise<void> => {
    let firstError: unknown;
    const send = async (batch: FinishedSpan[], failures: number): Promise<boolean> => {
      try {
        await exportBatch(batch, failures, final);
        return true;
      } catch (err) {
        if (!final) throw err;
        firstError ??= err;
        return !isRetryable(err);
      }
    };
    let carryOn = true;
    if (retry) {
      if (!final && Date.now() < retry.notBefore) return; // backing off; newer spans wait
      const { batch, failures } = retry;
      retry = undefined;
      carryOn = await send(batch, failures);
    }
    let pending = buffer.length;
    while (carryOn && pending > 0) {
      const batch = buffer.splice(0, Math.min(pending, maxBuffered));
      pending -= batch.length;
      carryOn = await send(batch, 0);
    }
    if (!carryOn && buffer.length > 0) drop({ count: buffer.splice(0).length, reason: "shutdown" });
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
      if (buffer.length >= maxQueue) drop({ count: 1, reason: "buffer_full" });
      else buffer.push(record);
      // Best-effort auto-flush once a batch is ready; never throw from here.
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
