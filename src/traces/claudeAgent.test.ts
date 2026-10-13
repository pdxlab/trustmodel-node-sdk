import { describe, it, expect } from "vitest";
import { traceFromClaudeAgentRun } from "./claudeAgent.js";

const RUN = [
  '{"kind":"run.start","input":"What does TrustModel do?"}',
  '{"kind":"message","message":{"type":"assistant","message":{"content":[{"type":"text","text":"searching"},{"type":"tool_use","id":"t1","name":"search_kb","input":{"q":"x"}}]}}}',
  '{"kind":"message","message":{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"result text"}]}}}',
  '{"kind":"message","message":{"type":"result","subtype":"success","result":"final answer"}}',
].join("\n");

describe("traceFromClaudeAgentRun", () => {
  it("maps a recorded run to an agentic trace", () => {
    const t = traceFromClaudeAgentRun(RUN);
    expect(t.goal).toBe("What does TrustModel do?");
    expect(t.steps.map((s) => s.step_type)).toEqual([
      "thought", "tool_call", "tool_result", "final_answer",
    ]);
    const call = t.steps.find((s) => s.step_type === "tool_call")!;
    expect(call.tool_name).toBe("search_kb");
    const result = t.steps.find((s) => s.step_type === "tool_result")!;
    expect(result.tool_name).toBe("search_kb"); // matched by tool_use_id
  });

  it("synthesizes a final_answer from the last thought if none present", () => {
    const t = traceFromClaudeAgentRun(
      '{"kind":"message","message":{"type":"assistant","message":{"content":[{"type":"text","text":"only a thought"}]}}}',
    );
    expect(t.steps.at(-1)).toMatchObject({ step_type: "final_answer", content: "only a thought" });
  });
});

// TRUS-2274: the model was in the recording but never reached the trace, so every CLI
// evaluation was stored with agent_model "". All model names below are synthetic.
describe("traceFromClaudeAgentRun — agent_model (TRUS-2274)", () => {
  const start = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ kind: "run.start", input: "synthetic goal", ...extra });
  const init = (model: unknown) =>
    JSON.stringify({ kind: "message", message: { type: "system", subtype: "init", model } });
  const assistant = (model: unknown, text = "thinking") =>
    JSON.stringify({
      kind: "message",
      message: { type: "assistant", message: { model, content: [{ type: "text", text }] } },
    });
  const result = '{"kind":"message","message":{"type":"result","result":"done"}}';
  const run = (...lines: string[]) => traceFromClaudeAgentRun(lines.join("\n"));

  it("reads run.start.model when no reply names a model (the ticket's repro, run.start only)", () => {
    const t = run(start({ model: "synthetic-model-a" }), assistant(undefined), result);
    expect(t.agent_model).toBe("synthetic-model-a");
  });

  it("prefers the model the API served over the configured run.start name (e.g. a dated id over an alias)", () => {
    // SKU 2 telemetry records the served model too; an alias would hide a silent upgrade.
    const t = run(start({ model: "synthetic-alias" }), assistant("synthetic-alias-20990101"), result);
    expect(t.agent_model).toBe("synthetic-alias-20990101");
  });

  it("reads the model from a legacy line without kind, the same lines the goal comes from", () => {
    const t = run(JSON.stringify({ input: "synthetic goal", model: "synthetic-model-a" }), result);
    expect(t).toMatchObject({ goal: "synthetic goal", agent_model: "synthetic-model-a" });
  });

  it("keeps the first run.start and the first init model when a file has several", () => {
    // e.g. a resumed run appended to the same file: the goal also comes from the first line.
    expect(run(start({ model: "synthetic-model-a" }), start({ model: "synthetic-model-x" }), result).agent_model)
      .toBe("synthetic-model-a");
    expect(run(start(), init("synthetic-model-b"), init("synthetic-model-x"), result).agent_model)
      .toBe("synthetic-model-b");
  });

  it("reads only the init system message, not other system messages", () => {
    const status = JSON.stringify({ kind: "message", message: { type: "system", subtype: "status", model: "synthetic-model-x" } });
    expect(run(start(), status, assistant("synthetic-model-c"), result).agent_model).toBe("synthetic-model-c");
    expect(run(start(), status, init("synthetic-model-b"), result).agent_model).toBe("synthetic-model-b");
  });

  it("reads run.start.opts.model, the same shape the goal is read from", () => {
    const t = run(start({ opts: { input: "synthetic goal", model: "synthetic-model-a" } }), result);
    expect(t.agent_model).toBe("synthetic-model-a");
  });

  it("falls back to run.start.opts.model when run.start.model is unusable", () => {
    const t = run(start({ model: 42, opts: { model: "synthetic-model-a" } }), result);
    expect(t.agent_model).toBe("synthetic-model-a");
  });

  it("uses the Claude Agent SDK init model when no reply names one, ahead of run.start", () => {
    const t = run(start({ model: "synthetic-model-a" }), init("synthetic-model-b"), assistant(undefined), result);
    expect(t.agent_model).toBe("synthetic-model-b");
  });

  it("uses the first assistant message's model, not a later one", () => {
    const t = run(start(), assistant("synthetic-model-c"), assistant("synthetic-model-d"), result);
    expect(t.agent_model).toBe("synthetic-model-c");
  });

  it("reads the model from a flattened assistant record (no nested message)", () => {
    const flat = JSON.stringify({ type: "assistant", model: "synthetic-model-c", content: [{ type: "text", text: "x" }] });
    expect(run(start(), flat, result).agent_model).toBe("synthetic-model-c");
  });

  it("prefers the reply over init over run.start, whatever the line order", () => {
    expect(
      run(start({ model: "synthetic-model-a" }), init("synthetic-model-b"), assistant("synthetic-model-c"), result)
        .agent_model,
    ).toBe("synthetic-model-c");
    expect(
      run(assistant("synthetic-model-c"), init("synthetic-model-b"), start({ model: "synthetic-model-a" }), result)
        .agent_model,
    ).toBe("synthetic-model-c");
    expect(run(start({ model: "synthetic-model-a" }), init("synthetic-model-b"), result).agent_model).toBe(
      "synthetic-model-b",
    );
    expect(run(init("synthetic-model-b"), start({ model: "synthetic-model-a" }), result).agent_model).toBe(
      "synthetic-model-b",
    );
  });

  it("leaves agent_model out entirely when the recording names no model", () => {
    const t = run(start(), assistant(undefined), result);
    expect("agent_model" in t).toBe(false);
    expect(JSON.stringify(t)).not.toContain("agent_model");
  });

  it.each([
    ["a number", 42],
    ["an object", { name: "synthetic-model-a" }],
    ["an array", ["synthetic-model-a"]],
    ["null", null],
    ["an empty string", ""],
    ["whitespace", "   "],
    ["over 200 characters", "m".repeat(201)],
    ["a string with NUL", "synthetic\u0000model"],
    ["a string with an unpaired surrogate", "synthetic\uD800model"],
  ])("ignores a model that is %s and tries the next source", (_label, bad) => {
    expect("agent_model" in run(start({ model: bad }), result)).toBe(false);
    expect(run(start({ model: bad }), assistant("synthetic-model-c"), result).agent_model).toBe(
      "synthetic-model-c",
    );
    expect(run(start(), init(bad), assistant("synthetic-model-c"), result).agent_model).toBe(
      "synthetic-model-c",
    );
    expect(run(start(), assistant(bad), assistant("synthetic-model-d"), result).agent_model).toBe(
      "synthetic-model-d",
    );
  });

  it("trims surrounding whitespace", () => {
    expect(run(start({ model: "  synthetic-model-a\n" }), result).agent_model).toBe("synthetic-model-a");
  });

  it("does not change goal, name, framework or steps (regression)", () => {
    const withModel = run(start({ model: "synthetic-model-a" }), assistant("synthetic-model-a"), result);
    const withoutModel = run(start(), assistant(undefined), result);
    const { agent_model, ...rest } = withModel;
    expect(agent_model).toBe("synthetic-model-a");
    expect(rest).toEqual(withoutModel);
    expect(rest).toMatchObject({ goal: "synthetic goal", name: "Agent run", agent_framework: "claude-agent-sdk" });
  });
});
