/**
 * SDK ↔ server contract check against the QA API (TRUS-2300).
 *
 * Runs the built SDK (`dist/`, as customers get it) against the real QA server,
 * so a server change that the unit-test fixtures don't know about is caught
 * (TRUS-2231 was one: the server required `action_type`, the SDK sent `tool`).
 *
 * Synthetic data only, against a synthetic QA org. Never production: the host
 * must be under .pdxqa.com. Prints step results, never the key or org id.
 *
 *   npm run build && node contract/qa-check.mjs
 *
 * TRUSTMODEL_CONTRACT_SCOPE: "all" (default; the nightly run here) or "decide"
 * (aurora-gateway's QA deploy runs this after every deploy). "decide" skips the
 * evaluation and agentic steps, which start real QA runs and cost credits.
 *
 * Env: TRUSTMODEL_CONTRACT_BASE_URL, TRUSTMODEL_CONTRACT_API_KEY,
 *      TRUSTMODEL_CONTRACT_ORG_ID, TRUSTMODEL_CONTRACT_SCOPE, and for "all":
 *      TRUSTMODEL_CONTRACT_EVAL_MODEL, TRUSTMODEL_CONTRACT_EVAL_VENDOR,
 *      TRUSTMODEL_CONTRACT_EVAL_CATEGORY
 */
import assert from "node:assert/strict";
import { TrustModelClient } from "../dist/index.js";

// Seeded on QA by aurora-gateway `seed_sdk_contract_fixtures` (TRUS-2300).
const AGENT_ID = "sdk-contract-agent";
const POLICY_NAME = "sdk-contract-check";
const EXPECTED = [
  { tool: "contract.allow", verdict: "allow", ruleId: "contract-allow" },
  { tool: "contract.deny", verdict: "deny", ruleId: "contract-deny" },
];

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const scope = process.env.TRUSTMODEL_CONTRACT_SCOPE || "all";
if (scope !== "all" && scope !== "decide") {
  throw new Error('TRUSTMODEL_CONTRACT_SCOPE must be "all" or "decide"');
}

const baseUrl = requireEnv("TRUSTMODEL_CONTRACT_BASE_URL");
if (!new URL(baseUrl).hostname.endsWith(".pdxqa.com")) {
  throw new Error("TRUSTMODEL_CONTRACT_BASE_URL must be a QA host (*.pdxqa.com)");
}

// Record each request's method, path and status — never headers or bodies — so a
// step can tell which endpoints the SDK actually used.
const calls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const res = await realFetch(input, init);
  const url = new URL(typeof input === "string" ? input : input.url);
  calls.push({ method: init?.method ?? "GET", path: url.pathname, status: res.status });
  return res;
};

// No Edge: decide() must answer from Aurora, and failMode "closed" so an outage
// throws instead of turning into an allow.
delete process.env.TRUSTMODEL_EDGE_URL;
const tm = new TrustModelClient({
  baseUrl,
  apiKey: requireEnv("TRUSTMODEL_CONTRACT_API_KEY"),
  organizationId: requireEnv("TRUSTMODEL_CONTRACT_ORG_ID"),
  failMode: "closed",
  maxRetries: 0,
});

const results = [];
async function step(name, fn) {
  calls.length = 0;
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false });
    const status = err?.status ? ` (HTTP ${err.status})` : "";
    console.log(`FAIL  ${name}${status}: ${err?.message ?? err}`);
    if (err?.detail !== undefined) console.log(`      detail: ${JSON.stringify(err.detail).slice(0, 500)}`);
    for (const c of calls) console.log(`      ${c.method} ${c.path} -> ${c.status}`);
  }
}

for (const { tool, verdict, ruleId } of EXPECTED) {
  await step(`agp.decide(${tool}) is a policy ${verdict} from Aurora`, async () => {
    const d = await tm.agp.decide({ tool, args: { synthetic: true }, agentId: AGENT_ID, policyName: POLICY_NAME });
    assert.equal(d.source, "aurora");
    assert.equal(d.verdict, verdict);
    assert.equal(d.rule_id, ruleId, "decision did not come from the seeded rule");
    assert.notEqual(d.rule_id, "fail_open");
    assert.ok(!d.stale, "stale decision");
    assert.ok(!String(d.reason ?? "").endsWith("_org_default"), "org fail-mode reply, not a policy decision");
    assert.notEqual(d.enforcement_mode, "monitor", "policy is in monitor mode");
  });
}

// Credit-spending steps: nightly only.
if (scope === "all") {
  await step("evaluations.create() returns a run id that get() can fetch", async () => {
    const run = await tm.evaluations.create({
      modelIdentifier: requireEnv("TRUSTMODEL_CONTRACT_EVAL_MODEL"),
      vendorIdentifier: requireEnv("TRUSTMODEL_CONTRACT_EVAL_VENDOR"),
      // One category: each costs credits, and the default is all of them.
      categories: [requireEnv("TRUSTMODEL_CONTRACT_EVAL_CATEGORY")],
      triggerSource: "sdk-contract-check",
    });
    assert.ok(run.evaluation_run_id != null && run.evaluation_run_id !== "", "no evaluation_run_id");
    const fetched = await tm.evaluations.get(run.evaluation_run_id);
    assert.equal(String(fetched.id ?? fetched.evaluation_run_id), String(run.evaluation_run_id));
  });

  await step("agentic.evaluate() accepts an inline trace", async () => {
    const run = await tm.agentic.evaluate({
      governedAgent: AGENT_ID,
      agentFramework: "custom",
      agentModel: "synthetic-model",
      triggerSource: "sdk-contract-check",
      trace: {
        goal: "Synthetic contract-check run",
        name: "sdk-contract-check",
        steps: [
          { step_type: "thought", content: "Synthetic step." },
          { step_type: "final_answer", content: "Done." },
        ],
      },
    });
    // A 400 on the inline path makes the SDK fall back to upload; that fallback
    // would hide exactly the drift this check exists to catch.
    assert.ok(!calls.some((c) => c.path.endsWith("/sdk/v1/agentic/upload-url/")), "inline trace was rejected; SDK fell back to upload");
    assert.ok(run.evaluation_run_id != null && run.evaluation_run_id !== "", "no evaluation_run_id");
  });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed ? 1 : 0;
