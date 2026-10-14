import { readFileSync } from "node:fs";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AgpEndpoint } from "./index.js";
import { HttpTransport } from "../http.js";
import { resolveConfig } from "../config.js";

/**
 * contract/aurora.json says exactly what the SDK sends and reads (TRUS-2303).
 *
 * aurora-gateway diffs that file against its OpenAPI schema on every change, so it
 * must match the SDK. These tests fail when the SDK starts sending or reading a field
 * the file doesn't list, or stops using one it does.
 */
interface Operation {
  operation: string;
  sends: { always: string[]; sometimes: string[] };
  reads: Record<string, string[]>;
}
const CONTRACT = JSON.parse(
  readFileSync(new URL("../../contract/aurora.json", import.meta.url), "utf8"),
) as { operations: Operation[] };
const GUARDRAILS = CONTRACT.operations.find((o) => o.operation === "POST /api/v1/guardrails/check")!;

const REPLY = {
  decision: "allow",
  policy_action: "allow",
  policy_id: "synthetic-policy",
  reason: "Matched rule 'synthetic-rule'",
  trust_score: 71,
  latency_ms: 3,
  evidence: { rule_id: "synthetic-rule", redactions: [], enforcement_mode: "monitor", would_be_decision: "deny" },
};

const agp = () => {
  const cfg = resolveConfig({ baseUrl: "https://aurora.test", apiKey: "tm-test", organizationId: "org-1" });
  return new AgpEndpoint(new HttpTransport(cfg), cfg);
};

let fetchMock: ReturnType<typeof vi.fn>;
const sentKeys = () => Object.keys(JSON.parse(fetchMock.mock.calls[0][1].body as string)).sort();

beforeEach(() => {
  delete process.env.TRUSTMODEL_EDGE_URL;
  fetchMock = vi.fn(async () => new Response(JSON.stringify(REPLY), { status: 200, headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Wraps a parsed reply so every field the SDK reads is recorded, `evidence.*` included. */
function recording(value: Record<string, unknown>, read: Set<string>, prefix = ""): Record<string, unknown> {
  return new Proxy(value, {
    get(target, key, receiver) {
      const v = Reflect.get(target, key, receiver);
      // `then` is the Promise machinery checking for a thenable, not the SDK reading.
      if (typeof key !== "string" || key === "then") return v;
      if (prefix === "" && key === "evidence" && v && typeof v === "object") {
        return recording(v as Record<string, unknown>, read, "evidence.");
      }
      read.add(prefix + key);
      return v;
    },
  });
}

describe("contract/aurora.json: POST /api/v1/guardrails/check", () => {
  it("lists exactly what the SDK always sends", async () => {
    await agp().decide({ tool: "email.send", args: {}, agentId: "synthetic-agent" });
    expect(sentKeys()).toEqual([...GUARDRAILS.sends.always].sort());
  });

  it("lists exactly what the SDK can send", async () => {
    await agp().decide({
      tool: "email.send",
      args: { to: "x" },
      agentId: "synthetic-agent",
      subject: "synthetic-user-1",
      policyName: "synthetic-policy",
    });
    expect(sentKeys()).toEqual([...GUARDRAILS.sends.always, ...GUARDRAILS.sends.sometimes].sort());
  });

  it("lists exactly what the SDK reads from the reply", async () => {
    const read = new Set<string>();
    const parse = JSON.parse;
    vi.spyOn(JSON, "parse").mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      const value = parse(text, reviver);
      return value && typeof value === "object" && "decision" in value ? recording(value, read) : value;
    });

    await agp().decide({ tool: "email.send", args: {}, agentId: "synthetic-agent" });

    expect([...read].sort()).toEqual([...GUARDRAILS.reads["200"]].sort());
  });
});
