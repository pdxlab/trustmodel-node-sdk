import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EvaluationsEndpoint } from "./evaluations.js";
import { HttpTransport } from "../http.js";
import { resolveConfig } from "../config.js";
import { TrustModelError } from "../errors.js";

// All data synthetic. No network: global fetch is stubbed per test.
const BASE = "https://aurora.test";
const CREATE = `${BASE}/sdk/v1/evaluate/`;
const detail = (id: string) => `${BASE}/sdk/v1/evaluations/${id}/`;

function json(status: number, body: unknown): Response {
  return new Response(body === undefined ? "" : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const evaluations = () => {
  const cfg = resolveConfig({ baseUrl: BASE, apiKey: "tm-test", organizationId: "org-1" });
  return new EvaluationsEndpoint(new HttpTransport(cfg));
};
const params = { modelIdentifier: "synthetic-model", vendorIdentifier: "synthetic-vendor" };

let fetchMock: ReturnType<typeof vi.fn>;
const urls = () => fetchMock.mock.calls.map(([url]) => url as string);

beforeEach(() => {
  for (const k of ["TRUSTMODEL_API_KEY", "TRUSTMODEL_BASE_URL", "TRUSTMODEL_EDGE_URL"]) delete process.env[k];
  fetchMock = vi.fn(async () => json(201, { id: 42, status: "pending" }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("evaluations.create(): the request (TRUS-2304)", () => {
  const sent = () => {
    const [url, init] = fetchMock.mock.calls[0];
    return { url, method: init.method, body: JSON.parse(init.body as string) as Record<string, unknown> };
  };

  it("POSTs the required fields, with trigger_source \"sdk\" by default", async () => {
    await evaluations().create(params);
    expect(sent()).toStrictEqual({
      url: CREATE,
      method: "POST",
      body: { model_identifier: "synthetic-model", vendor_identifier: "synthetic-vendor", trigger_source: "sdk" },
    });
  });

  it("sends each option under its server field name", async () => {
    await evaluations().create({
      ...params,
      apiKey: "synthetic-model-key",
      categories: ["synthetic-category"],
      modelConfigName: "synthetic config",
      systemPrompt: "synthetic system prompt",
      triggerSource: "ci",
    });
    expect(sent().body).toStrictEqual({
      model_identifier: "synthetic-model",
      vendor_identifier: "synthetic-vendor",
      api_key: "synthetic-model-key",
      categories: ["synthetic-category"],
      model_config_name: "synthetic config",
      system_prompt: "synthetic system prompt",
      trigger_source: "ci",
    });
  });
});

describe("evaluations.create(): the run id (TRUS-2304)", () => {
  it("sets evaluation_run_id from the server's id, and keeps id", async () => {
    const run = await evaluations().create(params);
    expect(run.id).toBe(42);
    expect(run.evaluation_run_id).toBe(42);
    expect(run.status).toBe("pending");
    expect(urls()).toEqual([CREATE]);
  });

  it("gives get() an id that reaches the run", async () => {
    const tm = evaluations();
    const run = await tm.create(params);
    fetchMock.mockResolvedValueOnce(json(200, { id: 42, status: "completed", overall_score: 88 }));
    await tm.get(run.evaluation_run_id);
    expect(urls()).toEqual([CREATE, detail("42")]);
  });

  it("keeps an evaluation_run_id the server sends, even when it differs from id", async () => {
    fetchMock.mockResolvedValueOnce(json(201, { id: 7, evaluation_run_id: 8, status: "pending" }));
    const run = await evaluations().create(params);
    expect(run.id).toBe(7);
    expect(run.evaluation_run_id).toBe(8);
  });

  it("treats a null evaluation_run_id as not sent, and a null id as no id", async () => {
    fetchMock.mockResolvedValueOnce(json(201, { id: 7, evaluation_run_id: null, status: "pending" }));
    fetchMock.mockResolvedValueOnce(json(201, { id: null, status: "pending" }));
    const tm = evaluations();
    expect((await tm.create(params)).evaluation_run_id).toBe(7);
    expect(await tm.create(params)).toStrictEqual({ id: null, status: "pending" });
  });

  it("leaves a reply with no id without one, and get() then refuses it without a request", async () => {
    fetchMock.mockResolvedValueOnce(json(201, { status: "pending" }));
    const tm = evaluations();
    const run = await tm.create(params);
    expect(run).toStrictEqual({ status: "pending" });
    await expect(tm.get(run.evaluation_run_id)).rejects.toMatchObject({ code: "validation_error" });
    expect(urls()).toEqual([CREATE]);
  });

  it("passes an empty reply through as before", async () => {
    fetchMock.mockResolvedValueOnce(json(201, undefined));
    await expect(evaluations().create(params)).resolves.toBeNull();
  });
});

describe("evaluations.get() (TRUS-2304)", () => {
  const shifty = { n: 0, toString(): string { return this.n++ ? ".." : "42"; } };
  it("sets evaluation_run_id from the detail reply's id", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { id: 42, status: "completed", overall_score: 88, scores: [] }));
    const run = await evaluations().get(42);
    expect(run).toMatchObject({ id: 42, evaluation_run_id: 42, overall_score: 88 });
  });

  it.each([
    ["a number", 42, "42"],
    ["a digit string", "42", "42"],
    ["zero, which the route accepts", 0, "0"],
    ["the largest safe integer", Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER)],
    ["a bigint, as BIGINT database columns return it", 42n, "42"],
  ])("requests the run for %s", async (_label, id, segment) => {
    await evaluations().get(id);
    expect(urls()).toEqual([detail(segment)]);
  });

  // The server routes `evaluations/<int:id>/`, which matches ASCII digits only. Anything
  // else is a caller bug: `undefined` is what a reply with no id leaves, and "." / ".."
  // are path segments fetch resolves, to the list endpoint and to /sdk/v1/.
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty string", ""],
    ["whitespace", " "],
    ["a padded number", " 42"],
    ["a word", "undefined"],
    [".", "."],
    ["..", ".."],
    ["a path", "../42"],
    ["a trailing slash", "42/"],
    ["a negative string", "-1"],
    ["an exponent", "1e3"],
    ["non-ASCII digits", "٤٢"],
    ["a negative number", -1],
    ["a fraction", 1.5],
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["an unsafe integer", 2 ** 53],
    ["a negative bigint", -1n],
    ["a boolean", true],
    ["an object", { id: 42 }],
    // Objects are refused even when String() gives digits: the caller controls String(),
    // and could return "42" to the check and ".." to the URL.
    ["an array", [42]],
    ["a boxed number", new Number(42)],
    ["an object whose String() changes", shifty],
  ])("throws validation_error for %s, before any request", async (_label, id) => {
    const err = await evaluations().get(id as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrustModelError);
    expect(err).toMatchObject({ code: "validation_error", status: undefined });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never repeats the value in the message", async () => {
    const err = (await evaluations().get("synthetic\u001b[2J-id").catch((e: unknown) => e)) as Error;
    expect(err.message).toBe(
      "evaluations.get(): `evaluationId` must be a run id: a non-negative integer, or a string of digits",
    );
  });
});
