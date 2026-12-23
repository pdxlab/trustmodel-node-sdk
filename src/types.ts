/** Shared request/response types. Kept intentionally light for v0.1 — the backend
 *  is the source of truth; these describe the fields the SDK reads/writes. */

export interface Evaluation {
  /** The run id, as the server names it. */
  id?: number | string;
  /** The same run id: the SDK copies it from `id` (TRUS-2304). Pass it to `get()`. */
  evaluation_run_id: number | string;
  status: string;
  overall_score?: number;
  [k: string]: unknown;
}

export interface AgenticEvaluation {
  /** The run id as `get()`'s reply names it; `evaluate()`'s reply has only `evaluation_run_id`. */
  id?: number | string;
  /** The run id. `evaluate()`'s reply sends it; `get()` copies it from `id` (TRUS-2304). */
  evaluation_run_id: number | string;
  status: string;
  message?: string;
  [k: string]: unknown;
}

export interface Credits {
  credits_remaining?: number;
  [k: string]: unknown;
}

/** Normalized guardrail decision (Edge or Aurora). Field names follow the Python
 *  SDK's `Decision` so the two SDKs read the same way. */
export interface Decision {
  /** "allow" | "deny" | "redact". Enforce on this field: treat anything other than
   *  "allow", including "", as not allowed. An Edge `verdict: "audit"` arrives here
   *  as "allow" (it is a permitted, recorded call). */
  verdict: "allow" | "deny" | "redact" | string;
  /** The action the matched rule asked for: "allow" | "deny" | "redact" | "audit"
   *  (TRUS-2158). "audit" means permitted and recorded, and only ever accompanies
   *  `verdict: "allow"`. Read it for reporting; never enforce on it. */
  policy_action?: string;
  rule_id?: string;
  reason?: string;
  /** Dotted paths into the tool arguments to redact when `verdict` is "redact". Pass the
   *  decision to `appliedArgs()` to apply them. */
  redactions?: string[];
  policy_id?: string | null;
  /** Edge only. */
  policy_version?: string | null;
  /** Edge only. */
  matched_framework_tags?: string[];
  /** Aurora only; always null from Edge. */
  trust_score?: number | null;
  latency_ms?: number;
  /** Edge: the decision came from a cached policy Edge could not refresh. SDK: a
   *  synthesized fail-open allow (`rule_id: "fail_open"`). Never true from Aurora. */
  stale?: boolean;
  /** Which transport produced the decision. */
  source?: "edge" | "aurora";
  /** Aurora only, and only when the reply says so (absent for the org fail-mode reply
   *  that answers when no policy is loaded). "monitor" when the org is onboarding in
   *  monitor mode (TRUS-1903): `verdict` is then the applied "allow" and
   *  `would_be_decision` holds what the policy would have enforced. */
  enforcement_mode?: "monitor" | "enforce" | string;
  /** Aurora only, monitor mode: the verdict the policy would have enforced. */
  would_be_decision?: string | null;
  /** Aurora only: the raw `evidence` object (rule_id, redactions, engine, ...). */
  evidence?: Record<string, unknown>;
  [k: string]: unknown;
}

/** One row of `agp.fleet()`: a governed agent in the caller's organization. */
export interface GovernedAgent {
  /** UUID. */
  id: string;
  /** The durable per-organization identifier: `decide({ agentId })`, `trustScore(slug)`. */
  slug: string;
  name: string;
  [k: string]: unknown;
}

/** One trace step (subset of the agentic-trace schema). */
export interface TraceStep {
  step_type:
    | "thought"
    | "tool_call"
    | "tool_result"
    | "observation"
    | "decision"
    | "error"
    | "human_input"
    | "final_answer";
  content: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_output?: unknown;
  [k: string]: unknown;
}

/** An inline agentic trace (object form). */
export interface AgenticTrace {
  goal?: string;
  name?: string;
  agent_framework?: string;
  /** The model the agent ran on, e.g. its model id. Stored on the evaluation run and
   *  shown as "Model" on the console's result page. Absent when unknown; never "". */
  agent_model?: string;
  steps: TraceStep[];
  [k: string]: unknown;
}
