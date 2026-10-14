import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EvaluationsEndpoint } from "./evaluations.js";
import { HttpTransport } from "../http.js";
import { resolveConfig } from "../config.js";

/**
 * SDK ↔ server contract for the model-evaluation replies (TRUS-2304).
 *
 * Pinned to aurora-gateway `sdk/serializers.py` at origin/main 87a4d93f (14 Oct 2026),
 * unchanged since c2fb32de (12 Oct):
 * - `POST /sdk/v1/evaluate/` replies 201 with `SDKEvaluationResponseSerializer` on all
 *   three create paths (template, custom endpoint, public model; `sdk/views.py`).
 * - `GET /sdk/v1/evaluations/<int:id>/` replies with `SDKEvaluationDetailSerializer`,
 *   which is the same fields plus `scores`.
 * Neither has `evaluation_run_id`: the run id is `id`, and the SDK copies it. A change
 * to either serializer must update this fixture in the same change.
 */
const CREATE_REPLY_FIELDS = [
  "id", "model_config_name", "model_name", "model_identifier", "vendor_name",
  "vendor_identifier", "evaluation_type", "status", "overall_score",
  "completion_percentage", "credits_consumed", "application_type", "user_personas",
  "application_description", "domain_expert_description", "template_id", "created_at",
  "updated_at",
] as const;
const DETAIL_REPLY_FIELDS = [...CREATE_REPLY_FIELDS, "scores"] as const;

/** A synthetic reply with exactly the pinned fields. */
const reply = (fields: readonly string[], id: number) =>
  Object.fromEntries(fields.map((f) => [f, f === "id" ? id : f === "status" ? "pending" : null]));

const BASE = "https://aurora.test";
const evaluations = () => {
  const cfg = resolveConfig({ baseUrl: BASE, apiKey: "tm-test", organizationId: "org-1" });
  return new EvaluationsEndpoint(new HttpTransport(cfg));
};

let fetchMock: ReturnType<typeof vi.fn>;
const respond = (body: unknown) =>
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }),
  );

beforeEach(() => {
  delete process.env.TRUSTMODEL_BASE_URL;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("model-evaluation replies match the pinned serializers (TRUS-2304)", () => {
  it("names the run id `id`, never `evaluation_run_id`", () => {
    expect(CREATE_REPLY_FIELDS).toContain("id");
    expect(DETAIL_REPLY_FIELDS).not.toContain("evaluation_run_id");
  });

  it("create() turns the pinned reply into a run with evaluation_run_id", async () => {
    respond(reply(CREATE_REPLY_FIELDS, 314));
    const run = await evaluations().create({ modelIdentifier: "synthetic-model", vendorIdentifier: "synthetic-vendor" });
    expect(run.evaluation_run_id).toBe(314);
    expect(Object.keys(run).sort()).toEqual([...CREATE_REPLY_FIELDS, "evaluation_run_id"].sort());
  });

  it("get() turns the pinned detail reply into a run with evaluation_run_id", async () => {
    respond(reply(DETAIL_REPLY_FIELDS, 314));
    const run = await evaluations().get(314);
    expect(run.evaluation_run_id).toBe(314);
    expect(Object.keys(run).sort()).toEqual([...DETAIL_REPLY_FIELDS, "evaluation_run_id"].sort());
  });
});
