/**
 * Local-hour matching without SQL time-zone support (spec/misc.md §4 "Hour matching"). Postgres evaluated
 * `EXTRACT(hour FROM timezone(tz, now()))` per row; here each distinct zone is resolved once per call through the
 * memoised `Intl` formatters in lib/time.ts, so a 5,000-row candidate set costs one format per zone, not per row.
 * Working in whole zones (not UTC offsets) keeps DST and the +5:30/+5:45 zones exact.
 *
 * An hour a spring-forward skips (02:00 in New York, midnight in Santiago or Havana) never comes round, so it is
 * due during the first hour after the gap: everyone who chose it still hears once that day. An hour a fall-back
 * repeats matches twice; the jobs' per-local-day dedupe keys keep that to one note.
 */
import { localHour, zone } from "../lib/time.ts";

const HOUR_MS = 3_600_000;

/**
 * The local hours due in `tz` at `now`: the current one, and any a clock change skipped since an hour ago (a gap
 * of two or three hours on the clock; one is an ordinary hour, none a repeat).
 */
export function dueHours(tz: string, now: number): number[] {
  const h = localHour(now, tz);
  const gap = (h - localHour(now - HOUR_MS, tz) + 24) % 24;
  const out = [h];
  for (let back = 1; gap >= 2 && gap <= 3 && back < gap; back++) out.push((h - back + 24) % 24);
  return out;
}

/** `dueHours` for every distinct zone in `zones`; invalid zones resolve as UTC (lib/time `zone`). */
export function dueHoursByZone(
  zones: Iterable<string | null | undefined>,
  now: number,
): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const tz of zones) {
    const key = tz ?? "UTC";
    if (!out.has(key)) out.set(key, dueHours(zone(key), now));
  }
  return out;
}

/** Local hour (0-23) for every distinct zone in `zones` at `now`. Invalid zones resolve as UTC (lib/time `zone`). */
export function hoursByZone(zones: Iterable<string | null | undefined>, now: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const tz of zones) {
    const key = tz ?? "UTC";
    if (!out.has(key)) out.set(key, localHour(now, zone(key)));
  }
  return out;
}

/** Rows grouped by their zone's local hour at `now`. Hours with no rows are absent. */
export function groupByLocalHour<T>(
  rows: readonly T[],
  tzOf: (row: T) => string | null | undefined,
  now: number,
): Map<number, T[]> {
  const hours = hoursByZone(
    rows.map((r) => tzOf(r)),
    now,
  );
  const groups = new Map<number, T[]>();
  for (const row of rows) {
    const h = hours.get(tzOf(row) ?? "UTC") ?? 0;
    const list = groups.get(h);
    if (list === undefined) groups.set(h, [row]);
    else list.push(row);
  }
  return groups;
}

/**
 * Rows whose target hour (`hourOf(row)`: a per-row target such as `reminder_hour`, or a constant) is due in their
 * zone at `now` (`dueHours`). This is the JS form of `_local_hour_is(col)`, plus the hour a spring-forward skipped.
 */
export function atLocalHour<T>(
  rows: readonly T[],
  tzOf: (row: T) => string | null | undefined,
  hourOf: (row: T) => number | null | undefined,
  now: number,
): T[] {
  const hours = dueHoursByZone(
    rows.map((r) => tzOf(r)),
    now,
  );
  return rows.filter((r) => {
    const target = hourOf(r);
    return target !== null && target !== undefined && (hours.get(tzOf(r) ?? "UTC") ?? []).includes(target);
  });
}

/**
 * The zones among `zones` where `hour` is due at `now` (`dueHours`): a prefilter for `WHERE timezone IN (...)` when
 * the target hour is a constant (buddies at 17). Chunk the result for D1's 100-parameter limit.
 */
export function zonesAtHour(zones: Iterable<string>, hour: number, now: number): string[] {
  const out: string[] = [];
  for (const [tz, hs] of dueHoursByZone(zones, now)) if (hs.includes(hour)) out.push(tz);
  return out;
}
