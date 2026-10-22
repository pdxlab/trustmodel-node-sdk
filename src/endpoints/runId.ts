/** Evaluation run ids, shared by `evaluations` and `agentic` (TRUS-2304). */

import { TrustModelError } from "../errors.js";

/** What the server's `<int:id>` route converter matches. */
const DIGITS = /^[0-9]+$/;

/** The run id as a URL path segment: a primitive the server's `<int:id>` route matches,
 *  i.e. a non-negative safe integer or bigint, or a string of ASCII digits. Anything else
 *  throws `validation_error` before a request: `undefined` (what a reply with no id
 *  leaves), `""`, "." and ".." (path segments `fetch` resolves, to another endpoint), and
 *  objects, whose `String()` the caller controls. The message never repeats the value. */
export function runIdSegment(v: unknown, method: string): string {
  const ok =
    typeof v === "number" ? Number.isSafeInteger(v) && v >= 0
    : typeof v === "bigint" ? v >= 0n
    : typeof v === "string" && DIGITS.test(v);
  if (ok) return String(v);
  throw new TrustModelError(
    `${method}: \`evaluationId\` must be a run id: a non-negative integer, or a string of digits`,
    { code: "validation_error" },
  );
}

/** The reply with `evaluation_run_id` set from `id` when the server sent only `id`, as
 *  `POST /sdk/v1/evaluate/` and both detail endpoints do. The SDK's types have always
 *  promised `evaluation_run_id`. A reply that is not an object is returned as is. */
export function withRunId<T>(reply: T): T {
  if (reply === null || typeof reply !== "object") return reply;
  const r = reply as Record<string, unknown>;
  if (r.evaluation_run_id != null || r.id == null) return reply;
  return { ...r, evaluation_run_id: r.id } as T;
}
