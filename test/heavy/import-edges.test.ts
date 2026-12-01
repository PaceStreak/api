import { describe, expect, it } from "vitest";
import { summarise } from "./import-edges.cases.ts";
import recorded from "./import-edges.expected.json?raw";

/**
 * Characterisation: odd timestamps and zones (DST gaps and overlaps, local mean time, out-of-range fields), Python
 * float spellings, GPX/CSV/habit files with BOMs, CRLF, quoted newlines, entities, invalid UTF-8 and size limits.
 * The expected answers were recorded from the readers before their CPU rewrite; they must not drift.
 */
describe("import readers on edge inputs", () => {
  it("answer exactly as recorded", () => {
    const expected = JSON.parse(recorded) as Record<string, unknown>;
    const got = summarise();
    expect(Object.keys(got)).toEqual(Object.keys(expected));
    for (const [key, value] of Object.entries(expected)) expect(got[key], key).toEqual(value);
  });
});
