/** Redaction helper — parity with the Python SDK's `Decision.applied_args` (TRUS-2298). */

import type { Decision } from "../types.js";
import { TrustModelError } from "../errors.js";

/** A deep copy of `args` with every path in `decision.redactions` set to `null`. Use it
 *  after a `verdict: "redact"` decision to get the arguments the tool may run with.
 *
 *  Paths are dotted (`"recipient.email"`) and walk nested objects, not arrays. A path
 *  that isn't in `args` is skipped. `args` is never modified. Arguments that can't be
 *  copied (a function, for example) throw `validation_error`; do not run the tool. */
export function appliedArgs(
  decision: Pick<Decision, "redactions">,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (!isObject(args)) {
    throw new TrustModelError("appliedArgs(): `args` must be an object", {
      code: "validation_error",
    });
  }
  let out: Record<string, unknown>;
  try {
    out = structuredClone(args);
  } catch {
    // structuredClone's message quotes the offending value, so it is not repeated.
    throw new TrustModelError("appliedArgs(): `args` contains a value that cannot be copied", {
      code: "validation_error",
    });
  }
  for (const path of decision.redactions ?? []) {
    if (path) redactPath(out, path.split("."));
  }
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Own properties only: a path like `__proto__.x` must not reach a shared prototype. */
function redactPath(root: Record<string, unknown>, segments: string[]): void {
  const leaf = segments[segments.length - 1];
  let node: unknown = root;
  for (const key of segments.slice(0, -1)) {
    if (!isObject(node) || !Object.hasOwn(node, key)) return;
    node = node[key];
  }
  if (isObject(node) && Object.hasOwn(node, leaf)) node[leaf] = null;
}
