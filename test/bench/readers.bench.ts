/**
 * Import readers: parse time of realistic files at 64 KiB, 256 KiB and 1 MiB (test/bench/import-files.ts), the
 * whole importer from bytes to sessions or habits, as the request or the `file-import` queue message runs it.
 *
 *   BENCH=1 pnpm vitest run test/bench/readers.bench.ts --silent=false
 *
 * Wall time on local workerd, median of several runs: an upper bound on the CPU the same work costs on Cloudflare.
 * The Workers Free plan gives a request or a queue message 10 ms (`--silent=false` prints the table). Each format
 * fails when its 256 KiB median exceeds HEADROOM x its budget: the budgets sit just above the 2026-12 rewrite's
 * figures, so they catch a regression rather than promise a limit.
 *
 * Strava's CSV is read twice: in UTC, and in a profile zone, where every naive time costs two Intl calls
 * (about 2 us each) to place it, and that is most of the difference.
 */
import { describe, expect, it } from "vitest";
import { parse as parseHabits } from "../../src/modules/habits/importer.ts";
import { parseCsvFile, parseFitFile, parseGpxFile } from "../../src/modules/training/importers.ts";
import { HEADROOM, measure } from "./harness.ts";
import { fitFile, gpxFile, longHabitCsv, loopCsv, stravaCsv } from "./import-files.ts";

const KiB = 1024;
const SIZES = [64 * KiB, 256 * KiB, 1024 * KiB] as const;

interface Format {
  name: string;
  make: (bytes: number) => Uint8Array;
  parse: (data: Uint8Array) => unknown;
  /** Budget in ms for the 256 KiB file (the inline threshold for workout files), before HEADROOM. */
  budget256: number;
}

const FORMATS: Format[] = [
  { name: "GPX (Garmin)", make: gpxFile, parse: (d) => parseGpxFile(d), budget256: 12 },
  { name: "FIT (Garmin)", make: fitFile, parse: (d) => parseFitFile(d), budget256: 10 },
  {
    name: "CSV (Strava, UTC)",
    make: stravaCsv,
    parse: (d) => parseCsvFile(d, "UTC"),
    budget256: 12,
  },
  {
    name: "CSV (Strava, Asia/Kolkata)",
    make: stravaCsv,
    parse: (d) => parseCsvFile(d, "Asia/Kolkata"),
    budget256: 25,
  },
  {
    name: "habit CSV (Loop, wide)",
    make: loopCsv,
    parse: (d) => parseHabits("Checkmarks.csv", d),
    budget256: 25,
  },
  {
    name: "habit CSV (long)",
    make: longHabitCsv,
    parse: (d) => parseHabits("habits.csv", d),
    budget256: 20,
  },
];

describe("import readers", () => {
  for (const f of FORMATS) {
    it(f.name, { timeout: 120_000 }, async () => {
      const row: string[] = [];
      let at256 = Number.POSITIVE_INFINITY;
      for (const size of SIZES) {
        const data = f.make(size);
        // Throws here, not inside the timing, if a generated file is unreadable. workerd's clock moves in whole
        // milliseconds, so each sample repeats the parse until it spans about 30 ms.
        const t0 = performance.now();
        f.parse(data);
        const ops = Math.max(1, Math.ceil(30 / Math.max(1, performance.now() - t0)));
        const times = await measure(() => f.parse(data), ops, size > 256 * KiB ? 7 : 11);
        const median = times[Math.floor(times.length / 2)] ?? Number.POSITIVE_INFINITY;
        if (size === 256 * KiB) at256 = median;
        row.push(
          `${size / KiB} KiB ${median.toFixed(2)} ms (${((median * 1024 * KiB) / data.length).toFixed(0)} ms/MiB)`,
        );
      }
      console.log(`bench ${f.name}: ${row.join(", ")}`);
      expect(at256, `${f.name} at 256 KiB, median ms`).toBeLessThanOrEqual(f.budget256 * HEADROOM);
    });
  }
});
