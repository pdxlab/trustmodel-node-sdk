/** Client configuration + per-environment base URLs (parity with the Python SDK). */

import pkg from "../package.json" with { type: "json" };
import { TrustModelError } from "./errors.js";

export type Environment = "production" | "qa" | "local";

export type FailMode = "closed" | "open";

/** Base URLs by environment — identical to the Python SDK's ENVIRONMENT_URLS. */
export const ENVIRONMENT_URLS: Record<Environment, string> = {
  production: "https://api.trustmodel.ai",
  qa: "https://api-trustmodel.pdxqa.com",
  local: "http://localhost:8000",
};

export interface TrustModelClientOptions {
  /** API key. Falls back to `TRUSTMODEL_API_KEY`. */
  apiKey?: string;
  /** Environment preset for the base URL. Default: "production". */
  environment?: Environment;
  /** Explicit base URL override. Falls back to `TRUSTMODEL_BASE_URL`, then the environment. */
  baseUrl?: string;
  /** Org context → `X-Organization-ID`. Falls back to `TRUSTMODEL_ORGANIZATION_ID`. */
  organizationId?: string;
  /** Edge sidecar URL for guardrails. Falls back to `TRUSTMODEL_EDGE_URL`. */
  edgeUrl?: string;
  /** Request timeout in ms, from 100 to 2147483647. Default: 60000. */
  timeoutMs?: number;
  /** Retry attempts for idempotent GETs / 5xx. Default: 3. */
  maxRetries?: number;
  /** Guardrail behavior when the Edge is unreachable. Default: "closed". */
  failMode?: FailMode;
  /** Custom User-Agent suffix. */
  userAgent?: string;
}

export interface ResolvedConfig {
  apiKey?: string;
  baseUrl: string;
  organizationId?: string;
  edgeUrl?: string;
  /** Set when the configured Edge URL is unusable. `agp.decide()` throws it as
   *  `config_error` before any request; nothing else reads the Edge URL, so the rest
   *  of the client keeps working. `edgeUrl` is then undefined. */
  edgeUrlError?: string;
  timeoutMs: number;
  maxRetries: number;
  failMode: FailMode;
  userAgent: string;
}

/** Read from package.json so the User-Agent and telemetry scope can't drift from the
 *  published version. The `with { type: "json" }` attribute is required: Node 22+
 *  refuses to load a JSON import without it. */
export const SDK_VERSION: string = pkg.version;

/** Merge options with env vars and defaults into a resolved config. */
export function resolveConfig(opts: TrustModelClientOptions = {}): ResolvedConfig {
  const env = opts.environment ?? "production";
  const baseUrl = (
    opts.baseUrl ??
    process.env.TRUSTMODEL_BASE_URL ??
    ENVIRONMENT_URLS[env]
  ).replace(/\/+$/, "");

  return {
    apiKey: opts.apiKey ?? process.env.TRUSTMODEL_API_KEY,
    baseUrl,
    organizationId: opts.organizationId ?? process.env.TRUSTMODEL_ORGANIZATION_ID,
    ...resolveEdgeUrl(opts.edgeUrl ?? process.env.TRUSTMODEL_EDGE_URL),
    timeoutMs: resolveTimeoutMs(opts.timeoutMs),
    maxRetries: opts.maxRetries ?? 3,
    failMode: opts.failMode ?? "closed",
    userAgent:
      opts.userAgent ?? `trustmodel-node-sdk/${SDK_VERSION} (+https://trustmodel.ai)`,
  };
}

/** An Edge URL that cannot be requested as-is (no scheme, a typo, userinfo) used to
 *  fail every call before any I/O, and under failMode "open" each failure became an
 *  allow: one config value disabled the guardrail for a whole deployment. A query or
 *  fragment would make `${edgeUrl}/v1/decide` hit the wrong path. Such a URL is
 *  recorded as an error that `agp.decide()` throws, rather than thrown here, so an
 *  Edge setting cannot break evaluation, credits or the CLI. An empty string means
 *  "no Edge", as before. The message never includes the value: it can carry
 *  credentials. */
function resolveEdgeUrl(raw: string | undefined): { edgeUrl?: string; edgeUrlError?: string } {
  const trimmed = raw?.trim().replace(/\/+$/, "");
  if (!trimmed) return {};
  let usable = false;
  try {
    const u = new URL(trimmed);
    usable =
      (u.protocol === "https:" || u.protocol === "http:") &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash;
  } catch {
    /* unparseable: not usable */
  }
  if (usable) return { edgeUrl: trimmed };
  return {
    edgeUrlError:
      "edgeUrl (or TRUSTMODEL_EDGE_URL) must be an absolute http(s) URL with no " +
      "credentials, query or fragment, e.g. http://trustmodel-edge:8787",
  };
}

/** Below this no real round trip completes, so every request would time out on its own.
 *  Under failMode "open" each of those self-inflicted timeouts became an allow on every
 *  decide() call. */
const MIN_TIMEOUT_MS = 100;
/** setTimeout treats anything above 2^31 - 1 ms as 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Unlike the Edge URL, the timeout governs every endpoint, so an unusable value is
 *  rejected when the client is built. 0 is rejected rather than read as "no timeout". */
function resolveTimeoutMs(raw: number | undefined): number {
  const t = raw ?? 60_000;
  if (typeof t !== "number" || !Number.isFinite(t) || t < MIN_TIMEOUT_MS || t > MAX_TIMEOUT_MS) {
    throw new TrustModelError(
      `timeoutMs must be a number of milliseconds from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}`,
      { code: "config_error" },
    );
  }
  return t;
}
