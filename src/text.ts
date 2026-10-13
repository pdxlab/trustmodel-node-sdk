/** Text helpers for values the SDK reads from untrusted input: recorded runs, trace
 *  files and CLI flags. */

/** `v` without surrounding whitespace, if it is a string with visible content;
 *  otherwise undefined. A number, object or blank value counts as absent. */
export function nonBlank(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s === "" ? undefined : s;
}

/** Longest value accepted as a model name. Model ids are short; a longer value is not
 *  one, and dropping it is better than sending it. */
export const MAX_MODEL_NAME_LENGTH = 200;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** `v` as a model name, or undefined (TRUS-2274): a non-blank string, trimmed, of at most
 *  MAX_MODEL_NAME_LENGTH characters, with no NUL and no unpaired surrogate. The server
 *  rejects NUL with a 400, so letting one through from a corrupt recording would fail the
 *  whole evaluation instead of only losing the model. */
export function modelName(v: unknown): string | undefined {
  const s = nonBlank(v);
  if (s === undefined || s.length > MAX_MODEL_NAME_LENGTH) return undefined;
  if (s.includes("\u0000") || LONE_SURROGATE.test(s)) return undefined;
  return s;
}

/** `s` safe to print to a terminal: every C0 and C1 control character (escape
 *  sequences, bell, backspace, carriage return) becomes "?", so a value read from a
 *  file can't rewrite the screen or the window title. */
export function printable(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}

/** `value` as indented JSON that is safe to print to a terminal. JSON.stringify already
 *  escapes U+0000–U+001F; this also escapes DEL and the C1 controls (U+007F–U+009F) as
 *  `\uXXXX`, which is still valid JSON. */
export function terminalJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    /[\u007f-\u009f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
