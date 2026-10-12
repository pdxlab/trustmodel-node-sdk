/** fetch transport: auth headers, timeout, retry, and a normalized error envelope.
 *  Uses the global `fetch` (Node >= 22.12), so there is no `node-fetch` dependency. */

import { MissingApiKeyError, TrustModelError } from "./errors.js";
import type { ResolvedConfig } from "./config.js";

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT";
  /** JSON body (object) — serialized with JSON.stringify. */
  body?: unknown;
  /** Extra headers (merged over the defaults). */
  headers?: Record<string, string>;
  /** Absolute URL override (e.g. an Edge base or a signed upload URL). */
  absoluteUrl?: string;
  /** When true, a missing API key throws before the request. Default: true. */
  requireApiKey?: boolean;
  /** Per-request timeout override in ms. Default: the client's `timeoutMs`. */
  timeoutMs?: number;
}

export class HttpTransport {
  constructor(private readonly cfg: ResolvedConfig) {}

  private authHeaders(requireApiKey: boolean): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": this.cfg.userAgent,
    };
    if (this.cfg.apiKey) h["Authorization"] = `Bearer ${this.cfg.apiKey}`;
    else if (requireApiKey) throw new MissingApiKeyError();
    if (this.cfg.organizationId) h["X-Organization-ID"] = this.cfg.organizationId;
    return h;
  }

  /** Perform a JSON request against `path` (or `absoluteUrl`) and return the parsed body. */
  async request<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
    const method = opts.method ?? "GET";
    const url = opts.absoluteUrl ?? `${this.cfg.baseUrl}${path}`;
    const requireApiKey = opts.requireApiKey ?? true;
    const headers = { ...this.authHeaders(requireApiKey), ...(opts.headers ?? {}) };
    const body = prepareRequest(url, headers, opts.body);

    const retryable = method === "GET";
    let attempt = 0;
    // Retry idempotent GETs on network error / 5xx up to maxRetries.
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? this.cfg.timeoutMs);
      try {
        const res = await fetch(url, { method, headers, body, signal: controller.signal });
        if (!res.ok) {
          if (retryable && res.status >= 500 && attempt < this.cfg.maxRetries) {
            attempt++;
            await delay(attempt);
            continue;
          }
          throw await toError(res);
        }
        return (await parseJson(res)) as T;
      } catch (err) {
        if (
          retryable &&
          attempt < this.cfg.maxRetries &&
          !(err instanceof TrustModelError)
        ) {
          attempt++;
          await delay(attempt);
          continue;
        }
        if (err instanceof TrustModelError) throw err;
        throw new TrustModelError(
          `TrustModel request failed: network error (${networkFailureSummary(err)})`,
          { code: "network_error", detail: err },
        );
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /** Raw PUT of a body to a signed URL (agentic upload fallback). */
  async putSigned(signedUrl: string, body: string, contentType: string): Promise<void> {
    const res = await fetch(signedUrl, {
      method: "PUT",
      headers: {
        "Content-Type": contentType,
        // Azure Blob SAS compatibility (prod is on Azure).
        "x-ms-blob-type": "BlockBlob",
      },
      body,
    });
    if (!res.ok) throw await toError(res);
  }
}

/** Everything that can fail before any I/O: URL, headers, body. These failures are
 *  deterministic caller or config bugs, so they get their own code (`request_error`)
 *  instead of `network_error` — a guardrail must never fail open, and retry logic must
 *  never retry, because of one. Neither the message nor `err.detail` carries the
 *  offending value: `Headers` repeats a rejected header value (an API key, an org id)
 *  in its message, and `URL` keeps the raw input (a password in userinfo) on `.input`.
 *  `detail` is `{ stage, name, code }` only. */
function prepareRequest(
  url: string,
  headers: Record<string, string>,
  rawBody: unknown,
): string | undefined {
  let stage = "invalid URL";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new TypeError(`unsupported URL scheme ${parsed.protocol}`);
    }
    // fetch() refuses a URL with userinfo before any I/O, and its error message
    // repeats the URL, password included.
    if (parsed.username || parsed.password) {
      stage = "URL must not contain credentials";
      throw new TypeError(stage);
    }
    stage = "invalid header value";
    new Headers(headers); // the same validation fetch() would apply, done before I/O
    stage = "request body is not JSON-serializable";
    return rawBody === undefined ? undefined : JSON.stringify(rawBody);
  } catch (err) {
    const e = err as { name?: unknown; code?: unknown } | null;
    throw new TrustModelError(`TrustModel request could not be built: ${stage}`, {
      code: "request_error",
      detail: { stage, name: safeToken(e?.name), code: safeToken(e?.code) },
    });
  }
}

/** Names a fetch failure without its message. Some fetch errors repeat the request URL
 *  (for example undici's "Request cannot be constructed from a URL that includes
 *  credentials: <url>"), and error messages end up in caller logs. The error name plus
 *  an identifier-shaped cause code (ECONNREFUSED, UND_ERR_CONNECT_TIMEOUT) is enough to
 *  act on; the original error stays on `err.detail`. */
export function networkFailureSummary(err: unknown): string {
  const name = err instanceof Error && SAFE_TOKEN.test(err.name) ? err.name : "Error";
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof cause === "string" && SAFE_TOKEN.test(cause) ? `${name}, ${cause}` : name;
}

/** Cause codes that mean the peer or the network was unavailable. A refused connection
 *  covers a restarting sidecar; a timeout or reset covers an overloaded or dropped one.
 *
 *  Deliberately absent:
 *  - ENOTFOUND: NXDOMAIN is what a mistyped host name produces on every call.
 *  - TLS verification failures: they may mean interception.
 *  - fetch's "bad port" refusal and any error without a code: nothing was sent.
 *  None of those is evidence of an outage. */
const OUTAGE_CAUSE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

/** Positive evidence that a `network_error` was an outage rather than a request that
 *  never left this process. Used to decide whether failMode "open" may apply. An
 *  `AbortError` can only come from the transport's own timeout timer, because
 *  `request()` passes no other signal. */
export function isNetworkOutage(err: unknown): boolean {
  if (!(err instanceof TrustModelError) || err.code !== "network_error") return false;
  const d = err.detail as { name?: unknown; cause?: { code?: unknown } } | null | undefined;
  if (d?.name === "AbortError") return true;
  const code = d?.cause?.code;
  return typeof code === "string" && OUTAGE_CAUSE_CODES.has(code);
}

function safeToken(v: unknown): string | undefined {
  return typeof v === "string" && SAFE_TOKEN.test(v) ? v : undefined;
}

async function parseJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function toError(res: Response): Promise<TrustModelError> {
  const raw = await res.text().catch(() => "");
  let detail: unknown = raw;
  try {
    detail = JSON.parse(raw);
  } catch {
    /* leave as raw text — likely an HTML error page */
  }
  const summary = summarizeDetail(detail);
  return new TrustModelError(
    `TrustModel API returned ${res.status} ${res.statusText}${summary ? ` (${summary})` : ""}`,
    { status: res.status, detail },
  );
}

/** An identifier-shaped token: an error code or a field name. Anything else (free
 *  text, long strings, newlines) may carry a request value or forge a log line. */
const SAFE_TOKEN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

/** DRF's generic keys — "detail" on 401/403/404/429, "non_field_errors" on
 *  cross-field validation — are not field names. */
const NOT_FIELDS = new Set(["detail", "non_field_errors"]);

/** Names what went wrong without echoing request values: an error code, or the
 *  names of the rejected fields. Some server validation messages repeat the
 *  submitted value, and error messages end up in caller logs — the full body
 *  stays on `err.detail` for callers who choose to log it. */
function summarizeDetail(detail: unknown): string {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return "";
  const d = detail as Record<string, unknown>;
  for (const key of ["error", "code"]) {
    const v = d[key];
    if (typeof v === "string" && SAFE_TOKEN.test(v)) return v;
  }
  const fields = Object.keys(d)
    .filter((k) => !NOT_FIELDS.has(k) && k !== "error" && k !== "code" && SAFE_TOKEN.test(k))
    .slice(0, 10);
  return fields.length ? `invalid fields: ${fields.join(", ")}` : "";
}

function delay(attempt: number): Promise<void> {
  // Exponential backoff: 200ms, 400ms, 800ms, ...
  return new Promise((r) => setTimeout(r, 200 * 2 ** (attempt - 1)));
}
