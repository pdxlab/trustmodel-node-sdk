import { describe, it, expect } from "vitest";
import { inspect } from "node:util";
import { appliedArgs, TrustModelError } from "../index.js";

// All data synthetic. Cases marked "as Python" mirror tests/test_guardrails.py there.
const redact = (...redactions: string[]) => ({ redactions });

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

  it("skips paths that are not in the args, without adding keys (as Python)", () => {
    const args = { body: "keep", recipient: "not an object", none: null };
    expect(
      appliedArgs(redact("nonexistent", "deep.missing.key", "recipient.email", "none.x", ""), args),
    ).toEqual(args);
  });

  it("walks objects, not arrays (as Python)", () => {
    const args = { to: [{ email: "synthetic@example.invalid" }] };
    expect(appliedArgs(redact("to.0", "to.0.email", "to.length"), args)).toEqual(args);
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
    try {
      appliedArgs(redact("__proto__.toString", "constructor.prototype.toString"), { a: 1 });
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
