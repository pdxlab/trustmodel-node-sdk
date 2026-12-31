import { describe, it, expect, vi, afterEach } from "vitest";
import { inspect } from "node:util";
import { appliedArgs, TrustModelError } from "../index.js";

// All data synthetic. Cases marked "as Python" mirror tests/test_guardrails.py there.
const redact = (...redactions: string[]) => ({ redactions });
const edge = (...redactions: string[]) => ({ redactions, source: "edge" as const });
const aurora = (...redactions: string[]) => ({ redactions, source: "aurora" as const });
const SECRET = "000-00-0000";

/** console.warn calls made by `fn`, silenced. */
function warningsFrom(fn: () => unknown): string[] {
  const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    fn();
    return spy.mock.calls.map((c) => c.map(String).join(" "));
  } finally {
    spy.mockRestore();
  }
}

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

describe("appliedArgs() — parity with Python's Decision.applied_args (TRUS-2298)", () => {
  it("nulls the redacted paths and keeps the rest (as Python)", () => {
    const args = { recipient: { email: "synthetic@example.invalid", name: "Z" }, body: "synthetic" };
    expect(appliedArgs(redact("recipient.email", "body"), args)).toEqual({
      recipient: { email: null, name: "Z" },
      body: null,
    });
  });

  it("never modifies the input, and the copy shares nothing with it", () => {
    const args = { recipient: { email: "synthetic@example.invalid" }, tags: ["a"] };
    const before = structuredClone(args);
    const out = appliedArgs(redact("recipient.email"), args) as typeof args;
    out.tags.push("b");
    expect(args).toEqual(before);
  });

  it("Aurora: paths that are not in the args add no keys and warn once (as Python)", () => {
    const args = { body: "keep", recipient: "not an object", none: null };
    let out: unknown;
    const warned = warningsFrom(() => {
      out = appliedArgs(aurora("nonexistent", "deep.missing.key", "recipient.email", "none.x", ""), args);
    });
    expect(out).toEqual(args);
    expect(warned).toHaveLength(1);
  });

  it("walks objects, not arrays: a path through an array is a miss (as Python)", () => {
    const args = { to: [{ email: "synthetic@example.invalid" }] };
    expect(thrownBy(() => appliedArgs(redact("to.0.email"), args))).toMatchObject({
      code: "validation_error",
    });
    let out: unknown;
    expect(warningsFrom(() => (out = appliedArgs(aurora("to.0", "to.0.email", "to.length"), args)))).toHaveLength(1);
    expect(out).toEqual(args);
  });

  it("nulls a whole subtree, and tolerates a later path inside it", () => {
    expect(appliedArgs(redact("a", "a.b"), { a: { b: 1 } })).toEqual({ a: null });
  });

  it("nulls a value that is present but undefined or falsy", () => {
    expect(appliedArgs(redact("a", "b", "c"), { a: undefined, b: 0, c: "" })).toEqual({
      a: null,
      b: null,
      c: null,
    });
  });

  it("no redactions, or none on the decision (fail_open): a plain copy", () => {
    const args = { body: "x" };
    for (const d of [redact(), {}]) {
      const out = appliedArgs(d, args);
      expect(out).toEqual(args);
      expect(out).not.toBe(args);
    }
  });

  it("SECURITY: a path through __proto__ or constructor never touches a shared prototype", () => {
    const original = Object.prototype.toString;
    const paths = ["__proto__.toString", "constructor.prototype.toString"];
    try {
      // Not own properties, so a miss: Edge throws, Aurora warns and redacts nothing.
      expect(thrownBy(() => appliedArgs(edge(...paths), { a: 1 }))).toBeInstanceOf(TrustModelError);
      expect(warningsFrom(() => appliedArgs(aurora(...paths), { a: 1 }))).toHaveLength(1);
      expect(Object.prototype.toString).toBe(original);
    } finally {
      Object.prototype.toString = original;
    }
  });

  it("SECURITY: an own key named __proto__ (from JSON.parse) is still redacted", () => {
    const args = JSON.parse('{"__proto__":{"ssn":"000-00-0000"}}') as Record<string, unknown>;
    expect(JSON.stringify(appliedArgs(redact("__proto__.ssn"), args))).toBe('{"__proto__":{"ssn":null}}');
  });

  it("PHI: args that cannot be copied throw, and the error does not repeat the value", () => {
    const err = thrownBy(() =>
      appliedArgs(redact("body"), { body: "x", cb: () => "SYNTHETIC-SECRET" }),
    );
    expect(err).toBeInstanceOf(TrustModelError);
    expect(err).toMatchObject({ code: "validation_error" });
    expect(inspect(err, { depth: 5 }).split("\n    at ")[0]).not.toContain("SYNTHETIC-SECRET");
    expect((err as TrustModelError).detail).toBeUndefined();
  });

  it("args that are not an object throw validation_error", () => {
    for (const bad of [null, undefined, ["a"], "a"]) {
      expect(thrownBy(() => appliedArgs(redact("a"), bad as never))).toMatchObject({
        code: "validation_error",
      });
    }
  });
});

// Rows follow the acceptance table on TRUS-2922. Same cases as Python's
// tests/test_trus2922_redact_miss.py.
describe("appliedArgs() never skips a redaction path silently (TRUS-2922)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("path found (Edge and Aurora): redacted, no error or warning", () => {
    for (const d of [edge("ssn"), aurora("ssn")]) {
      let out: unknown;
      expect(warningsFrom(() => (out = appliedArgs(d, { ssn: SECRET, to: "x" })))).toEqual([]);
      expect(out).toEqual({ ssn: null, to: "x" });
    }
  });

  it("Edge miss: throws validation_error and returns nothing", () => {
    const err = thrownBy(() => appliedArgs(edge("ssn"), { to: "x", body: SECRET }));
    expect(err).toBeInstanceOf(TrustModelError);
    expect(err).toMatchObject({ code: "validation_error" });
    expect((err as Error).message).toContain('"ssn"');
  });

  it("Aurora, one path matches and one doesn't: the match is null, one warning", () => {
    let out: unknown;
    const warned = warningsFrom(() => (out = appliedArgs(aurora("ssn", "dob"), { ssn: SECRET, to: "x" })));
    expect(out).toEqual({ ssn: null, to: "x" });
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('"dob"');
    expect(warned[0]).not.toContain('"ssn"');
  });

  it("Aurora, no path matches: the copy is returned, one warning, no error", () => {
    const args = { to: "x", body: SECRET };
    let out: unknown;
    expect(warningsFrom(() => (out = appliedArgs(aurora("ssn"), args)))).toHaveLength(1);
    expect(out).toEqual(args);
    expect(out).not.toBe(args);
  });

  it("the warning is logged on every call, through console.warn", () => {
    const warned = warningsFrom(() => {
      appliedArgs(aurora("ssn"), { body: SECRET });
      appliedArgs(aurora("ssn"), { body: SECRET });
    });
    expect(warned).toHaveLength(2);
  });

  it("an Aurora `$.ssn` path is never silent: redacted, or a warning", () => {
    let out: Record<string, unknown> = {};
    const warned = warningsFrom(() => (out = appliedArgs(aurora("$.ssn"), { ssn: SECRET })));
    expect(out.ssn === null || warned.some((w) => w.includes('"$.ssn"'))).toBe(true);
  });

  it("Edge, an argument whose name contains a dot: throws, never returned as is", () => {
    // Edge sends args.p.ssn; decide() strips `args.`, leaving p.ssn.
    expect(thrownBy(() => appliedArgs(edge("p.ssn"), { "p.ssn": SECRET }))).toMatchObject({
      code: "validation_error",
    });
  });

  it("PHI: neither the error nor the warning contains an argument value", () => {
    const args = { "p.ssn": SECRET, nested: { value: SECRET } };
    const err = thrownBy(() => appliedArgs(edge("p.ssn", "nested.missing"), args));
    expect(inspect(err, { depth: 5 }).split("\n    at ")[0]).not.toContain(SECRET);
    for (const w of warningsFrom(() => appliedArgs(aurora("p.ssn", "nested.missing"), args))) {
      expect(w).not.toContain(SECRET);
    }
  });

  it("allow decision with no redactions: a plain copy, no error or warning", () => {
    const args = { body: SECRET };
    for (const d of [{ verdict: "allow", source: "edge" as const }, { verdict: "allow", source: "aurora" as const }]) {
      let out: unknown;
      expect(warningsFrom(() => (out = appliedArgs(d, args)))).toEqual([]);
      expect(out).toEqual(args);
      expect(out).not.toBe(args);
    }
  });

  it("no source (only `redactions` passed) is strict: a miss throws", () => {
    expect(thrownBy(() => appliedArgs(redact("ssn"), { body: SECRET }))).toBeInstanceOf(TrustModelError);
  });

  it("a newline in a path is escaped, so it can't forge a log line", () => {
    const [w] = warningsFrom(() => appliedArgs(aurora("x\nFAKE LINE"), {}));
    expect(w).not.toContain("\n");
  });
});
