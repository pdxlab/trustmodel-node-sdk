import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EvaluationsEndpoint } from "./evaluations.js";
import { HttpTransport } from "../http.js";
import { resolveConfig } from "../config.js";

/**
 * SDK ↔ server contract for model evaluation: the create request and the replies
 * (TRUS-2304).
 *
 * Pinned to aurora-gateway `sdk/serializers.py` at origin/main 87a4d93f (14 Oct 2026),
 * unchanged since c2fb32de (12 Oct) and still at 5a7c60a4:
 * - `POST /sdk/v1/evaluate/` replies 201 with `SDKEvaluationResponseSerializer` on all
 *   three create paths (template, custom endpoint, public model; `sdk/views.py`).
 * - `GET /sdk/v1/evaluations/<int:id>/` replies with `SDKEvaluationDetailSerializer`,
 *   which is the same fields plus `scores`.
 * Neither has `evaluation_run_id`: the run id is `id`, and the SDK copies it. A change
 * to any of these serializers must update this fixture in the same change.
 */
const CREATE_REPLY_FIELDS = [
  "id", "model_config_name", "model_name", "model_identifier", "vendor_name",
  "vendor_identifier", "evaluation_type", "status", "overall_score",
  "completion_percentage", "credits_consumed", "application_type", "user_personas",
  "application_description", "domain_expert_description", "template_id", "created_at",
  "updated_at",
] as const;
const DETAIL_REPLY_FIELDS = [...CREATE_REPLY_FIELDS, "scores"] as const;

/** The request: `_create_public_model_evaluation` validates the body with
 *  `SDKPublicModelEvaluationSerializer` (`sdk/serializers.py`, same commit). These are all
 *  the fields it declares; the SDK may send only these. */
const CREATE_REQUEST_FIELDS = [
  "model_identifier", "vendor_identifier", "api_key", "categories", "model_config_name",
  "application_type", "user_personas", "application_description", "system_prompt",
  "domain_expert_description", "evaluation_type", "template_id", "template_name",
  "trigger_source",
] as const;

/** A synthetic reply with exactly the pinned fields. */
const reply = (fields: readonly string[], id: number) =>
  Object.fromEntries(fields.map((f) => [f, f === "id" ? id : f === "status" ? "pending" : null]));

const BASE = "https://aurora.test";
const evaluations = () => {
  const cfg = resolveConfig({ baseUrl: BASE, apiKey: "tm-test", organizationId: "org-1" });
  return new EvaluationsEndpoint(new HttpTransport(cfg));
};

let fetchMock: ReturnType<typeof vi.fn>;
const respond = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
  );

beforeEach(() => {
  delete process.env.TRUSTMODEL_BASE_URL;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("the create request matches the pinned serializer (TRUS-2304)", () => {
  it("create() with every option sends only fields the serializer declares", async () => {
    respond(201, reply(CREATE_REPLY_FIELDS, 314));
    await evaluations().create({
      modelIdentifier: "synthetic-model", vendorIdentifier: "synthetic-vendor", apiKey: "synthetic-model-key",
      categories: ["synthetic-category"], modelConfigName: "synthetic config",
      systemPrompt: "synthetic system prompt", triggerSource: "ci",
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as Record<string, unknown>;
    const declared = new Set<string>(CREATE_REQUEST_FIELDS);
    expect(Object.keys(body).filter((k) => !declared.has(k))).toEqual([]);
    expect(Object.keys(body)).toHaveLength(7);
  });
});

describe("model-evaluation replies match the pinned serializers (TRUS-2304)", () => {
  it("create() turns the pinned reply into a run with evaluation_run_id", async () => {
    respond(201, reply(CREATE_REPLY_FIELDS, 314));
    const run = await evaluations().create({ modelIdentifier: "synthetic-model", vendorIdentifier: "synthetic-vendor" });
    expect(run.evaluation_run_id).toBe(314);
    expect(Object.keys(run).sort()).toEqual([...CREATE_REPLY_FIELDS, "evaluation_run_id"].sort());
  });

  it("get() turns the pinned detail reply into a run with evaluation_run_id", async () => {
    respond(200, reply(DETAIL_REPLY_FIELDS, 314));
    const run = await evaluations().get(314);
    expect(run.evaluation_run_id).toBe(314);
    expect(Object.keys(run).sort()).toEqual([...DETAIL_REPLY_FIELDS, "evaluation_run_id"].sort());
  });
});
