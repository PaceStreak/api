import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type LocalParts, localParts } from "../../src/lib/time.ts";

const WEEKDAYS: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

/** localParts as it was: every field from `formatToParts`. */
function reference(ms: number, tz: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
  }).formatToParts(ms);
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    weekday: WEEKDAYS[get("weekday")] ?? 0,
  };
}

const ZONES = [
  "UTC",
  "Asia/Kolkata",
  "Europe/London",
  "America/St_Johns",
  "Australia/Lord_Howe",
  "Pacific/Chatham",
  "Pacific/Kiritimati",
  "America/Los_Angeles",
];

describe("localParts", () => {
  it("reads the same fields as formatToParts, whatever the instant (property)", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -62_200_000_000_000, max: 253_402_300_799_999 }), // years 0000-9999
          fc.integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 }),
          fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
        ),
        fc.constantFrom(...ZONES),
        (ms, tz) => {
          expect(localParts(ms, tz)).toEqual(reference(ms, tz));
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("still refuses an invalid instant", () => {
    expect(() => localParts(Number.NaN, "UTC")).toThrow(RangeError);
    expect(() => localParts(8.64e15 + 1, "UTC")).toThrow(RangeError);
  });
});
