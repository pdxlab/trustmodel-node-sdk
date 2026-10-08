/** Shared request/response types. Kept intentionally light for v0.1 — the backend
 *  is the source of truth; these describe the fields the SDK reads/writes. */

export interface Evaluation {
  evaluation_run_id: number | string;
  status: string;
  overall_score?: number;
  [k: string]: unknown;
}

export interface AgenticEvaluation {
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
  /** Aurora returns "allow" | "deny" | "redact". Treat anything other than "allow"
   *  — including "" — as not allowed. */
  verdict: "allow" | "deny" | "redact" | string;
  rule_id?: string;
  reason?: string;
  redactions?: string[];
  policy_id?: string | null;
  trust_score?: number | null;
  latency_ms?: number;
  /** True only on a synthesized fail-open decision (`rule_id: "fail_open"`). */
  stale?: boolean;
  /** Which transport produced the decision. */
  source?: "edge" | "aurora";
  /** The action the matched rule asked for: "allow" | "deny" | "redact" | "audit"
   *  (TRUS-2158). "audit" means permitted and recorded. Enforce on `verdict`; read
   *  this to tell an audited call from a plain allow. Defaults to `verdict`. */
  policy_action?: string;
  /** Aurora only. "monitor" when the org is onboarding in monitor mode (TRUS-1903):
   *  `verdict` is then always the applied "allow" and `would_be_decision` holds what
   *  the policy would have enforced. "enforce" otherwise. */
  enforcement_mode?: "monitor" | "enforce" | string;
  /** Aurora only, monitor mode: the verdict the policy would have enforced. */
  would_be_decision?: string | null;
  /** Aurora only: the raw `evidence` object (rule_id, redactions, engine, ...). */
  evidence?: Record<string, unknown>;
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
  steps: TraceStep[];
  [k: string]: unknown;
}
