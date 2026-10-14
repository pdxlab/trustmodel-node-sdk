import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// End-to-end tests of `trustmodel eval-agent` (TRUS-2274). cli.ts runs main() when it is
// imported, so each test imports a fresh copy with process.argv, process.exit and the
// console stubbed. All data synthetic; fetch is stubbed, so nothing leaves the process.

const EVALUATE = "/sdk/v1/agentic/evaluate/";
let dir: string;
const file = (name: string, lines: unknown[] | string) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, typeof lines === "string" ? lines : lines.map((l) => JSON.stringify(l)).join("\n"));
  return p;
};
const recording = (startExtra: Record<string, unknown> = {}) => [
  { kind: "run.start", input: "synthetic goal", ...startExtra },
  { kind: "message", message: { type: "assistant", message: { content: [{ type: "text", text: "thinking" }] } } },
  { kind: "message", message: { type: "result", result: "done" } },
];

let RUN_WITH_MODEL: string;
let RUN_WITHOUT_MODEL: string;
let MISSING: string; // never created: a test that reads it fails with ENOENT
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tm-cli-test-"));
  RUN_WITH_MODEL = file("with-model.jsonl", recording({ model: "synthetic-model-a" }));
  RUN_WITHOUT_MODEL = file("without-model.jsonl", recording());
  MISSING = path.join(dir, "does-not-exist.jsonl");
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  for (const k of [
    "TRUSTMODEL_API_KEY", "TRUSTMODEL_BASE_URL", "TRUSTMODEL_EDGE_URL",
    "TRUSTMODEL_ORGANIZATION_ID", "TRUSTMODEL_GOVERNED_AGENT", "TRUSTMODEL_ENVIRONMENT",
  ]) delete process.env[k];
  fetchMock = vi.fn(async (url: string) =>
    new Response(JSON.stringify(url.endsWith(EVALUATE) ? { evaluation_run_id: 7, status: "processing" } : { status: "failed" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Configure a submit that could really go out: a key, an unroutable base URL (so a
 *  broken fetch stub fails closed), and fake timers for the 5 s poll. */
function canSubmit() {
  process.env.TRUSTMODEL_API_KEY = "tm-test";
  process.env.TRUSTMODEL_BASE_URL = "https://aurora.invalid";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
}

/** Run the CLI once and wait for it to call process.exit. */
async function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  vi.resetModules();
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  let code: number | undefined;
  vi.spyOn(process, "exit").mockImplementation(((c?: number) => {
    code ??= c ?? 0;
  }) as never);
  const argv = process.argv;
  process.argv = ["node", "trustmodel", "eval-agent", ...args];
  try {
    await import("./cli.js");
    // The submit path polls every 5 s; with fake timers, step through the waits.
    for (let i = 0; i < 50 && code === undefined; i++) {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(5_000);
      else await new Promise((r) => setImmediate(r));
    }
  } finally {
    process.argv = argv;
  }
  if (code === undefined) throw new Error("CLI did not exit");
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const line = (out: string, label: string) => out.split("\n").find((l) => l.startsWith(`▶ ${label}:`));
const evaluateBody = () => {
  const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith(EVALUATE));
  return JSON.parse(call![1].body as string) as Record<string, any>;
};

describe("trustmodel eval-agent --dry-run (TRUS-2274)", () => {
  it("shows the recorded model in the summary and in the trace it would send", async () => {
    const { code, out } = await cli("--run", RUN_WITH_MODEL, "--dry-run");
    expect(code).toBe(0);
    expect(line(out, "model")).toBe("▶ model:          synthetic-model-a");
    expect(out).toContain('"agent_model": "synthetic-model-a"');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("--model overrides the recorded model", async () => {
    const { code, out } = await cli("--run", RUN_WITH_MODEL, "--model", "synthetic-model-b", "--dry-run");
    expect(code).toBe(0);
    expect(line(out, "model")).toBe("▶ model:          synthetic-model-b");
    expect(out).toContain('"agent_model": "synthetic-model-b"');
    expect(out).not.toContain("synthetic-model-a");
  });

  it("--model supplies a model the recording doesn't have", async () => {
    const { out } = await cli("--run", RUN_WITHOUT_MODEL, "--model", "synthetic-model-b", "--dry-run");
    expect(line(out, "model")).toBe("▶ model:          synthetic-model-b");
    expect(out).toContain('"agent_model": "synthetic-model-b"');
  });

  it("says when no model is recorded, and sends none", async () => {
    const { code, out } = await cli("--run", RUN_WITHOUT_MODEL, "--dry-run");
    expect(code).toBe(0);
    expect(line(out, "model")).toBe("▶ model:          (not recorded — pass --model <name>)");
    expect(out).not.toContain("agent_model");
  });

  it("reads agent_model from a --trace file", async () => {
    const t = file("trace.json", JSON.stringify({ goal: "synthetic goal", agent_model: "synthetic-model-c", steps: [] }));
    const { out } = await cli("--trace", t, "--dry-run");
    expect(line(out, "model")).toBe("▶ model:          synthetic-model-c");
  });

  it.each([
    ["a number", 42],
    ["blank", "   "],
    ["over 200 characters", "m".repeat(201)],
  ])("drops a --trace agent_model that is %s, so the summary and the trace agree", async (_label, bad) => {
    const t = file("bad-trace.json", JSON.stringify({ goal: "synthetic goal", agent_model: bad, steps: [] }));
    const { out } = await cli("--trace", t, "--dry-run");
    expect(line(out, "model")).toBe("▶ model:          (not recorded — pass --model <name>)");
    expect(out).not.toContain("agent_model");
  });
});

describe("trustmodel eval-agent never prints control characters from a file (TRUS-2274)", () => {
  const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/; // everything but \t and \n

  it("escapes them in the summary lines", async () => {
    const evil = file("evil.jsonl", recording({ model: "synthetic\u001b[2J-model\u0007" }));
    const t = file("evil-trace.json", JSON.stringify({ goal: "g", agent_framework: "x\u001b]0;title\u0007", steps: [] }));
    const run = await cli("--run", evil, "--dry-run");
    expect(line(run.out, "model")).toBe("▶ model:          synthetic?[2J-model?");
    const tr = await cli("--trace", t, "--dry-run");
    expect(line(tr.out, "framework")).toBe("▶ framework:      x?]0;title?");
  });

  it("escapes C1 controls and DEL in the --dry-run trace as \\uXXXX", async () => {
    const c1 = file("c1.jsonl", recording({ model: "syn\u009b2Jthetic\u007f" }));
    const { out } = await cli("--run", c1, "--dry-run");
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain('"agent_model": "syn\\u009b2Jthetic\\u007f"');
  });

  it("escapes them in an error that quotes the file (a --trace file that isn't JSON)", async () => {
    const bad = file("not-json.json", "x\u001b]0;pwned\u0007 rest of a broken file");
    const { code, err } = await cli("--trace", bad, "--dry-run");
    expect(code).toBe(1);
    expect(err).toContain("✗");
    expect(err).not.toMatch(CONTROL);
  });

  it("escapes them in an error's detail (a server reply the CLI prints)", async () => {
    canSubmit();
    // JSON.stringify(detail) escapes C0 but not C1, so \u009b would reach the terminal raw.
    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify({ error: "synthetic\u009b2J failure" }), { status: 500, headers: { "Content-Type": "application/json" } }),
    );
    const { code, err } = await cli("--run", RUN_WITH_MODEL);
    expect(code).toBe(1);
    expect(err).toContain("detail:");
    expect(err).not.toMatch(CONTROL);
  });

  it("escapes the scoring reply it prints: grade, dimension names and the LLM-written summary", async () => {
    canSubmit();
    fetchMock.mockImplementation(async (url: string) =>
      new Response(
        JSON.stringify(
          url.endsWith(EVALUATE)
            ? { evaluation_run_id: 7, status: "processing\u001b[2J" }
            : {
                status: "completed",
                overall_score: "71\u001b[2J",
                grade: "C\u001b[2J",
                dimension_scores: { "tool\u001b]0;pwned\u0007use": 70 },
                summary: "ok \u001b[31mRED\u001b[0m \u009b2J",
              },
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const { code, out } = await cli("--run", RUN_WITH_MODEL, "--verbose");
    expect(code).toBe(0);
    expect(out).toContain("evaluation_run_id: 7 (processing?[2J)");
    expect(out).toContain("Agent TrustScore: 71?[2J");
    expect(out).toContain("Grade: C?[2J");
    expect(out).toContain("tool?]0;pwned?use: 70");
    expect(out).toContain("Summary: ok ?[31mRED?[0m ?2J");
    expect(out).not.toMatch(CONTROL);
  });

  it("escapes a crafted run id where it prints it, then stops instead of polling with it (TRUS-2304)", async () => {
    canSubmit();
    fetchMock.mockImplementation(async (url: string) =>
      new Response(JSON.stringify(url.endsWith(EVALUATE) ? { evaluation_run_id: "7\u001b[2J", status: "processing" } : { status: "failed" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const { code, out, err } = await cli("--run", RUN_WITH_MODEL);
    expect(code).toBe(1);
    expect(out).toContain("evaluation_run_id: 7?[2J (processing)");
    expect(err).toContain("✗ agentic.get(): `evaluationId` must be a run id");
    expect(fetchMock.mock.calls.filter(([url]) => !String(url).endsWith(EVALUATE))).toEqual([]);
    expect(out + err).not.toMatch(CONTROL);
  });

  it("escapes them in the recording's file name", async () => {
    const named = file("run\u001b]0;pwned\u0007.jsonl", recording({ model: "synthetic-model-a" }));
    const { out } = await cli("--run", named, "--dry-run");
    expect(line(out, "trace")).toContain("run?]0;pwned?.jsonl");
    expect(out).not.toMatch(CONTROL);
  });
});

describe("trustmodel eval-agent --model validation (TRUS-2274)", () => {
  // Each case could submit (key set, no --dry-run where it matters), so "nothing sent" is
  // a real check. MISSING makes the case fail with ENOENT if validation ran after the read.
  beforeEach(canSubmit);

  it.each([
    ["missing at the end", ["--run", "MISSING", "--model"]],
    ["followed by another option", ["--run", "RUN", "--model", "--verbose"]],
    ["followed by a short option", ["--run", "RUN", "--model", "-h"]],
    ["blank", ["--run", "MISSING", "--model", "   "]],
    ["over 200 characters", ["--run", "RUN", "--model", "m".repeat(201)]],
  ])("rejects --model %s, before reading or sending anything", async (_label, args) => {
    const resolved = args.map((a) => (a === "RUN" ? RUN_WITH_MODEL : a === "MISSING" ? MISSING : a));
    const { code, err, out } = await cli(...resolved);
    expect(code).toBe(1);
    expect(err).toContain("--model needs a model name (at most 200 characters)");
    expect(out).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects the --model=<name> form instead of silently ignoring it", async () => {
    const { code, err, out } = await cli("--run", MISSING, "--model=synthetic-model-b");
    expect(code).toBe(1);
    expect(err).toContain("Use --model <name> with a space");
    expect(out).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("trustmodel eval-agent submit (TRUS-2274)", () => {
  beforeEach(canSubmit);

  it("sends the recorded model as agent_model (the ticket's bug)", async () => {
    const { code } = await cli("--run", RUN_WITH_MODEL);
    expect(code).toBe(1); // the stub reports the run as failed; this test is about the request
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://aurora.invalid${EVALUATE}`);
    const body = evaluateBody();
    expect(body.agent_model).toBe("synthetic-model-a");
    expect(body.trace.agent_model).toBe("synthetic-model-a");
  });

  it("sends the --model override, top level and on the trace", async () => {
    await cli("--run", RUN_WITH_MODEL, "--model", "synthetic-model-b");
    const body = evaluateBody();
    expect(body.agent_model).toBe("synthetic-model-b");
    expect(body.trace.agent_model).toBe("synthetic-model-b");
  });

  it("sends no agent_model when none is recorded or given", async () => {
    await cli("--run", RUN_WITHOUT_MODEL);
    const body = evaluateBody();
    expect("agent_model" in body).toBe(false);
    expect("agent_model" in body.trace).toBe(false);
  });

  it("does not send an unusable agent_model from a --trace file, even on the trace", async () => {
    const t = file("bad-submit.json", JSON.stringify({ goal: "synthetic goal", agent_model: 42, steps: [{ step_type: "final_answer", content: "done" }] }));
    await cli("--trace", t);
    const body = evaluateBody();
    expect("agent_model" in body).toBe(false);
    expect("agent_model" in body.trace).toBe(false);
  });
});
