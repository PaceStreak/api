import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { tryDecodeUtf8 } from "../../src/heavy/bytes.ts";

const fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const reference = (b: Uint8Array) => {
  try {
    return fatal.decode(b);
  } catch {
    return null;
  }
};

/** Mostly ASCII with UTF-8 sequences (valid or not) sprinkled in, at any alignment. */
const mixed = fc
  .array(
    fc.oneof(
      {
        weight: 6,
        arbitrary: fc
          .string({ unit: "binary-ascii", maxLength: 300 })
          .map((t) => new TextEncoder().encode(t)),
      },
      {
        weight: 2,
        arbitrary: fc.string({ unit: "binary", maxLength: 8 }).map((t) => new TextEncoder().encode(t)),
      },
      { weight: 1, arbitrary: fc.uint8Array({ minLength: 1, maxLength: 4 }) },
      {
        weight: 1,
        arbitrary: fc.constantFrom(Uint8Array.of(0xef, 0xbb, 0xbf), Uint8Array.of(0xc3), Uint8Array.of(0x80)),
      },
    ),
    { maxLength: 40 },
  )
  .map((parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0) + 3);
    let at = 3;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  });

describe("tryDecodeUtf8", () => {
  it("decodes exactly as a fatal TextDecoder, or refuses exactly when it throws (property)", () => {
    fc.assert(
      fc.property(mixed, fc.integer({ min: 0, max: 3 }), (bytes, skew) => {
        const view = bytes.subarray(skew);
        expect(tryDecodeUtf8(view)).toBe(reference(view));
      }),
      { numRuns: 3000 },
    );
  });

  it("handles long ASCII runs, dense non-ASCII text and a leading BOM", () => {
    const enc = new TextEncoder();
    for (const text of [
      "a".repeat(100_000),
      `${"a,b\n".repeat(20_000)}é${"c".repeat(7)}☕`,
      "дата,привычка\n".repeat(5_000),
      `﻿﻿date,habit\n${"🏃".repeat(3)}`,
      "",
    ]) {
      expect(tryDecodeUtf8(enc.encode(text))).toBe(text);
    }
    expect(tryDecodeUtf8(Uint8Array.of(0x61, 0xc3, 0x28, 0x62))).toBeNull();
    expect(tryDecodeUtf8(Uint8Array.of(0xed, 0xa0, 0x80))).toBeNull(); // an encoded surrogate
  });
});
