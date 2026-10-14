import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AgenticEndpoint } from "./agentic.js";
import { HttpTransport } from "../http.js";
import { resolveConfig } from "../config.js";
import type { AgenticTrace } from "../types.js";
import { TrustModelError } from "../errors.js";

// All data synthetic. No network: global fetch is stubbed per test.
const BASE = "https://aurora.test";
const EVALUATE = `${BASE}/sdk/v1/agentic/evaluate/`;
const ACCEPTED = { evaluation_run_id: 1, status: "processing" };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText: status === 200 ? "OK" : status === 400 ? "Bad Request" : "Error",
    headers: { "Content-Type": "application/json" },
  });
}

const agentic = () => {
  const cfg = resolveConfig({ baseUrl: BASE, apiKey: "tm-test", organizationId: "org-1" });
  return new AgenticEndpoint(new HttpTransport(cfg));
};

const trace = (extra: Partial<AgenticTrace> = {}): AgenticTrace => ({
  goal: "synthetic goal",
  name: "synthetic run",
  agent_framework: "claude-agent-sdk",
  steps: [{ step_type: "final_answer", content: "done" }],
  ...extra,
});

let fetchMock: ReturnType<typeof vi.fn>;
const evaluateBodies = () =>
  fetchMock.mock.calls
    .filter(([url]) => url === EVALUATE)
    .map(([, init]) => JSON.parse(init.body as string) as Record<string, unknown>);

beforeEach(() => {
  for (const k of ["TRUSTMODEL_API_KEY", "TRUSTMODEL_BASE_URL", "TRUSTMODEL_EDGE_URL"]) delete process.env[k];
  fetchMock = vi.fn(async () => json(200, ACCEPTED));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("agentic.evaluate() — agent_model (TRUS-2274)", () => {
  it("sends the trace's agent_model when agentModel isn't passed", async () => {
    await agentic().evaluate({ trace: trace({ agent_model: "synthetic-model-a" }) });
    const [body] = evaluateBodies();
    expect(body.agent_model).toBe("synthetic-model-a");
    expect((body.trace as AgenticTrace).agent_model).toBe("synthetic-model-a");
  });

  it("lets an explicit agentModel override the trace's", async () => {
    await agentic().evaluate({ trace: trace({ agent_model: "synthetic-model-a" }), agentModel: "synthetic-model-b" });
    expect(evaluateBodies()[0].agent_model).toBe("synthetic-model-b");
  });

  it("reads agent_model from the first trace of an array, like goal and framework", async () => {
    await agentic().evaluate({ trace: [trace({ agent_model: "synthetic-model-a" }), trace({ agent_model: "other" })] });
    expect(evaluateBodies()[0].agent_model).toBe("synthetic-model-a");
  });

  it.each([
    ["empty", ""],
    ["whitespace", "   "],
    ["null", null],
  ])("treats a %s agentModel as not given and falls back to the trace", async (_label, blank) => {
    await agentic().evaluate({ trace: trace({ agent_model: "synthetic-model-a" }), agentModel: blank as never });
    expect(evaluateBodies()[0].agent_model).toBe("synthetic-model-a");
  });

  it("sends the trace as the caller gave it; only the top-level copy is filtered", async () => {
    const given = trace({ agent_model: "  synthetic-model-a  " });
    const snapshot = structuredClone(given);
    await agentic().evaluate({ trace: given });
    const [body] = evaluateBodies();
    expect(given).toEqual(snapshot); // not mutated
    expect((body.trace as AgenticTrace).agent_model).toBe("  synthetic-model-a  ");
    expect(body.agent_model).toBe("synthetic-model-a");
  });

  it.each([
    ["over 200 characters", "m".repeat(201)],
    ["a string with NUL", "synthetic\u0000model"],
    ["a string with an unpaired surrogate", "synthetic\uD800model"],
    ["a number", 42],
    ["an object", { name: "synthetic-model-b" }],
  ])("rejects an explicit agentModel that is %s with validation_error, before any request", async (_label, bad) => {
    const err = await agentic()
      .evaluate({ trace: trace({ agent_model: "synthetic-model-a" }), agentModel: bad as never })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrustModelError);
    expect(err).toMatchObject({ code: "validation_error" });
    expect((err as Error).message).not.toContain("synthetic");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("trims the model it sends", async () => {
    await agentic().evaluate({ trace: trace(), agentModel: "  synthetic-model-b  " });
    expect(evaluateBodies()[0].agent_model).toBe("synthetic-model-b");
  });

  it("omits agent_model when neither the caller nor the trace names a model", async () => {
    await agentic().evaluate({ trace: trace() });
    expect("agent_model" in evaluateBodies()[0]).toBe(false);
  });

  it.each([
    ["a number", 42],
    ["an object", { name: "synthetic-model-a" }],
    ["an array", ["synthetic-model-a"]],
    ["a string with NUL (the server would 400)", "synthetic\u0000model"],
    ["over 200 characters", "m".repeat(201)],
  ])("never sends a trace agent_model that is %s as the top-level field", async (_label, bad) => {
    await agentic().evaluate({ trace: trace({ agent_model: bad as never }) });
    expect("agent_model" in evaluateBodies()[0]).toBe(false);
  });

  it("keeps agent_model on the upload fallback when the gateway rejects the inline trace", async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url === EVALUATE && JSON.parse(init.body as string).trace) return json(400, { trace: ["unsupported"] });
      if (url.endsWith("/sdk/v1/agentic/upload-url/")) {
        return json(200, { signed_url: "https://storage.test/upload", file_path: "traces/synthetic.json" });
      }
      if (url === "https://storage.test/upload") return new Response(null, { status: 200 });
      return json(200, ACCEPTED);
    });
    await agentic().evaluate({ trace: trace({ agent_model: "synthetic-model-a" }) });
    const bodies = evaluateBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ file_path: "traces/synthetic.json", agent_model: "synthetic-model-a" });
  });

  it("sends agentModel with a pre-uploaded filePath, and omits it when not given", async () => {
    await agentic().evaluate({ filePath: "traces/synthetic.json", goal: "synthetic goal", agentModel: "synthetic-model-b" });
    await agentic().evaluate({ filePath: "traces/synthetic.json", goal: "synthetic goal" });
    const [withModel, without] = evaluateBodies();
    expect(withModel.agent_model).toBe("synthetic-model-b");
    expect("agent_model" in without).toBe(false);
  });

  it("still derives goal, name and agent_framework as before (regression)", async () => {
    await agentic().evaluate({ trace: trace({ agent_model: "synthetic-model-a" }) });
    await agentic().evaluate({ trace: { goal: "synthetic goal", steps: [] } });
    const [fromTrace, defaults] = evaluateBodies();
    expect(fromTrace).toMatchObject({ goal: "synthetic goal", name: "synthetic run", agent_framework: "claude-agent-sdk" });
    expect(defaults).toMatchObject({ name: "Agent run", agent_framework: "custom" });
  });
});

describe("agentic.get(): the run id (TRUS-2304)", () => {
  const DETAIL = `${BASE}/sdk/v1/agentic/evaluations/9/`;

  it("sets evaluation_run_id from the detail reply's id, as evaluate() names it", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { id: 9, status: "completed", overall_score: 71, grade: "C" }));
    const run = await agentic().get(9);
    expect(run).toMatchObject({ id: 9, evaluation_run_id: 9, status: "completed", grade: "C" });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([DETAIL]);
  });

  it("returns evaluate()'s reply as the server sent it", async () => {
    await expect(agentic().evaluate({ trace: trace() })).resolves.toEqual(ACCEPTED);
  });

  it.each([
    ["undefined", undefined],
    ["an empty string", ""],
    ["..", ".."],
    ["a crafted id", "9\u001b[2J"],
  ])("throws validation_error for %s, before any request", async (_label, id) => {
    const err = (await agentic().get(id as never).catch((e: unknown) => e)) as TrustModelError;
    expect(err).toBeInstanceOf(TrustModelError);
    expect(err.code).toBe("validation_error");
    expect(err.message).toBe(
      "agentic.get(): `evaluationId` must be a run id: a non-negative integer, or a string of digits",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
