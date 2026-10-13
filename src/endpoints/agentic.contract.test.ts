import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AgenticEndpoint } from "./agentic.js";
import { HttpTransport } from "../http.js";
import { resolveConfig } from "../config.js";

/**
 * SDK ↔ server contract for POST /sdk/v1/agentic/evaluate/ (TRUS-2274).
 *
 * Pinned to aurora-gateway `agentic_traces_evaluation/serializers.py`
 * (`AgentTraceUploadSerializer`) at origin/main c2fb32de (12 Oct 2026). `sdk/views.py`
 * validates the request with that serializer and stores `agent_model` in the run's
 * `evaluation_config`, which the console shows as "Model" on the result page. A change
 * to that serializer must update this fixture in the same change.
 */
const AGENTIC_EVALUATE_REQUEST = {
  // Every field AgentTraceUploadSerializer declares. agent_model is a CharField
  // (required=False, allow_blank=True): a string, or absent.
  fields: [
    "file_path", "trace", "goal", "name", "agent_framework", "agent_model",
    "expected_outcome", "actual_outcome", "goal_achieved", "trigger_source", "domain",
    "frameworks", "control_ids", "governed_agent",
  ],
  // Not pinned by a test, for the reader: validate() fills a blank top-level goal, name,
  // agent_framework, agent_model, expected_outcome or actual_outcome from an inline
  // trace root, but never on the file_path path, which is why the SDK sends
  // agent_model top-level as well (agentic.test.ts covers both paths).
} as const;

const BASE = "https://aurora.test";
const agentic = () => {
  const cfg = resolveConfig({ baseUrl: BASE, apiKey: "tm-test", organizationId: "org-1" });
  return new AgenticEndpoint(new HttpTransport(cfg));
};

let fetchMock: ReturnType<typeof vi.fn>;
const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1].body as string) as Record<string, unknown>;

beforeEach(() => {
  delete process.env.TRUSTMODEL_BASE_URL;
  fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ evaluation_run_id: 1, status: "processing" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("contract: agentic evaluate body matches AgentTraceUploadSerializer", () => {
  const allowed = new Set<string>(AGENTIC_EVALUATE_REQUEST.fields);
  const synthetic = {
    goal: "synthetic goal",
    agent_model: "synthetic-model-a",
    steps: [{ step_type: "final_answer" as const, content: "done" }],
  };

  it.each([
    ["inline trace", { trace: synthetic }],
    ["inline trace, every option", {
      trace: synthetic, name: "synthetic run", agentFramework: "custom", agentModel: "synthetic-model-b",
      frameworks: ["synthetic-framework"], controlIds: ["SYN-1"], governedAgent: "synthetic-agent", triggerSource: "sdk",
    }],
    ["pre-uploaded file", { filePath: "traces/synthetic.json", goal: "synthetic goal", agentModel: "synthetic-model-b" }],
  ])("%s: sends only fields the serializer declares", async (_label, params) => {
    await agentic().evaluate(params);
    const body = sentBody();
    expect(Object.keys(body).filter((k) => !allowed.has(k))).toEqual([]);
    expect(typeof body.agent_model).toBe("string");
  });
});
