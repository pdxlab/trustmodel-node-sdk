import { describe, it, expect } from "vitest";
import { MAX_MODEL_NAME_LENGTH, modelName, nonBlank, printable, terminalJson } from "./text.js";

describe("nonBlank", () => {
  it("returns a string trimmed", () => {
    expect(nonBlank("  synthetic-model-a\t\n")).toBe("synthetic-model-a");
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a number", 42],
    ["a boolean", true],
    ["an object", { model: "x" }],
    ["an array", ["x"]],
    ["an empty string", ""],
    ["whitespace only", " \t\n "],
  ])("returns undefined for %s", (_label, v) => {
    expect(nonBlank(v)).toBeUndefined();
  });
});

describe("modelName", () => {
  it("accepts a trimmed name up to the limit, including paired surrogates (emoji)", () => {
    expect(modelName("  synthetic-model-a ")).toBe("synthetic-model-a");
    expect(modelName("m".repeat(MAX_MODEL_NAME_LENGTH))).toHaveLength(MAX_MODEL_NAME_LENGTH);
    expect(modelName("synthetic-😀-model")).toBe("synthetic-😀-model");
  });

  it.each([
    ["blank", "   "],
    ["a number", 42],
    ["over the length limit", "m".repeat(MAX_MODEL_NAME_LENGTH + 1)],
    ["a NUL character", "synthetic\u0000model"],
    ["an unpaired high surrogate", "synthetic\uD800model"],
    ["an unpaired low surrogate", "synthetic\uDC00model"],
  ])("rejects %s", (_label, v) => {
    expect(modelName(v)).toBeUndefined();
  });
});

describe("printable", () => {
  it("leaves ordinary text, including non-ASCII, unchanged", () => {
    expect(printable("synthetic-model-a — 模型 ✓")).toBe("synthetic-model-a — 模型 ✓");
  });

  it("replaces every C0 control, DEL and C1 control with ?", () => {
    const controls = [0x00, 0x07, 0x08, 0x09, 0x0a, 0x0d, 0x1b, 0x1f, 0x7f, 0x80, 0x9b, 0x9f]
      .map((c) => String.fromCharCode(c))
      .join("");
    expect(printable(`a${controls}b`)).toBe(`a${"?".repeat(12)}b`);
  });

  it("keeps the characters just outside the control ranges", () => {
    expect(printable(" ~ ")).toBe(" ~ ");
  });
});

describe("terminalJson", () => {
  const value = { model: "a\u007fb\u0080c\u009bd\u009fe f~\u001bg", n: 1 };

  it("escapes DEL and every C1 control, and JSON.stringify escapes C0", () => {
    const out = terminalJson(value);
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/); // only the indentation's \n remains
    for (const esc of ["\\u007f", "\\u0080", "\\u009b", "\\u009f", "\\u001b"]) expect(out).toContain(esc);
    expect(out).toContain(" f~");
  });

  it("is still the same JSON value", () => {
    expect(JSON.parse(terminalJson(value))).toEqual(value);
    expect(terminalJson({ a: 1 })).toBe(JSON.stringify({ a: 1 }, null, 2));
  });
});
