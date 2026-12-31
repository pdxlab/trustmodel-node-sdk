/** Redaction helper — parity with the Python SDK's `Decision.applied_args` (TRUS-2298). */

import type { Decision } from "../types.js";
import { TrustModelError } from "../errors.js";

/** A deep copy of `args` with every path in `decision.redactions` set to `null`. Use it
 *  after a `verdict: "redact"` decision to get the arguments the tool may run with.
 *
 *  Paths are dotted (`"recipient.email"`) and walk nested objects, not arrays. `args` is
 *  never modified. Arguments that can't be copied (a function, for example) throw
 *  `validation_error`; do not run the tool.
 *
 *  A path that isn't in `args` is never skipped silently (TRUS-2922):
 *  - From Edge, or any decision whose `source` isn't "aurora" (pass the decision itself,
 *    not just its `redactions`), it throws `validation_error` and returns nothing. Edge
 *    names only arguments that are present, so the field could not be redacted. Do not
 *    run the tool.
 *  - From Aurora it calls `console.warn` once per call and returns the copy. A policy's
 *    redact path is sent even when the call has no such field, so a miss can be normal.
 *  The error and the warning name the paths, never argument values. */
export function appliedArgs(
  decision: Pick<Decision, "redactions" | "source">,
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
  const paths = (decision.redactions ?? []).filter((p) => p);
  // Checked before anything is nulled, so ["a", "a.b"] is not a miss.
  const missed = paths.filter((p) => !hasPath(out, p.split(".")));
  if (missed.length > 0) {
    // JSON-quoted, so a newline in a path can't forge a log line.
    const names = missed.map((p) => JSON.stringify(p)).join(", ");
    if (decision.source !== "aurora") {
      throw new TrustModelError(
        `appliedArgs(): ${missed.length} redaction path(s) are not in the tool arguments, ` +
          `so they could not be redacted: ${names}. Do not run the tool.`,
        { code: "validation_error" },
      );
    }
    console.warn(
      `[trustmodel] appliedArgs(): ${missed.length} redaction path(s) from Aurora matched ` +
        `nothing in the tool arguments, so nothing was redacted for them: ${names}. ` +
        `Check the policy's redact paths.`,
    );
  }
  for (const path of paths) redactPath(out, path.split("."));
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Whether `segments` walks own properties of objects to a key that is present. */
function hasPath(root: Record<string, unknown>, segments: string[]): boolean {
  let node: unknown = root;
  for (const key of segments) {
    if (!isObject(node) || !Object.hasOwn(node, key)) return false;
    node = node[key];
  }
  return true;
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
