/**
 * Activity files to sessions (Python app/training/importers.py). Pure: bytes in, sessions out. The byte-level
 * readers live in src/heavy; this turns their tracks, records and rows into sessions with Python's rules.
 */

import { FormatError } from "../../heavy/bytes.ts";
import { parseCsv } from "../../heavy/csv.ts";
import { FIT_UNREADABLE, type FitRecord, type FitSummary, parseFit } from "../../heavy/fit.ts";
import { parseGpx } from "../../heavy/gpx.ts";
import { pyRound } from "../../lib/format.ts";
import { localParts, parseInstant, zone } from "../../lib/time.ts";

export const MAX_BYTES = 15 * 1024 * 1024;

/**
 * At most `n` UTF-16 units of `s` (what the workout schema counts), never half of a surrogate pair: a lone half
 * is stored as three U+FFFD, which makes the text longer than the limit, and the app could then never save the
 * session back.
 */
export function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  const last = s.charCodeAt(n - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
}
export const MAX_SESSIONS = 5000;
const MAX_DURATION_S = 48 * 3600;
const MAX_DISTANCE_M = 1_000_000;

/** A user-facing reason the whole file can't be read (Python `ImportFormatError`). */
export class ImportFormatError extends Error {}

export const ALIASES: Readonly<Record<string, string>> = {
  strength: "strength",
  strength_training: "strength",
  weight_training: "strength",
  weights: "strength",
  lift: "strength",
  lifting: "strength",
  gym: "strength",
  run: "run",
  running: "run",
  trail_running: "run",
  treadmill: "run",
  treadmill_running: "run",
  jog: "run",
  ride: "ride",
  cycling: "ride",
  biking: "ride",
  bike: "ride",
  mountain_biking: "ride",
  virtual_ride: "ride",
  indoor_cycling: "ride",
  e_biking: "ride",
  swim: "swim",
  swimming: "swim",
  lap_swimming: "swim",
  open_water: "swim",
  open_water_swimming: "swim",
  walk: "walk",
  walking: "walk",
  hike: "walk",
  hiking: "walk",
  climb: "climb",
  climbing: "climb",
  rock_climbing: "climb",
  bouldering: "climb",
  row: "row",
  rowing: "row",
  indoor_rowing: "row",
  hiit: "hiit",
  conditioning: "hiit",
  cardio_training: "hiit",
  crossfit: "hiit",
  yoga: "yoga",
  pilates: "yoga",
  mobility: "yoga",
  flexibility_training: "yoga",
  sport: "sport",
  tennis: "sport",
  soccer: "sport",
  football: "sport",
  basketball: "sport",
  other: "other",
  generic: "other",
  training: "other",
};

export type Sample = readonly [ms: number, bpm: number];

export interface ParsedSession {
  /** Epoch ms. */
  startedAt: number;
  /** The session's own offset in minutes (for Python's "Session on <date>" wording). */
  offsetMin: number;
  discipline: string;
  durationSec: number | null;
  distanceM: number | null;
  elevationM: number | null;
  title: string | null;
  notes: string | null;
  effort: number | null;
  feel: number | null;
  splits: { m: number; sec: number }[];
  avgHr: number | null;
  maxHr: number | null;
  hrSamples: Sample[];
}

export interface ParseResult {
  format: "gpx" | "fit" | "csv";
  sessions: ParsedSession[];
  problems: string[];
}

const session = (
  s: Partial<ParsedSession> & Pick<ParsedSession, "startedAt" | "discipline">,
): ParsedSession =>
  inWorkoutRanges({
    offsetMin: 0,
    durationSec: null,
    distanceM: null,
    elevationM: null,
    title: null,
    notes: null,
    effort: null,
    feel: null,
    splits: [],
    avgHr: null,
    maxHr: null,
    hrSamples: [],
    ...s,
  });

const MAX_SPLITS = 500;
const within = (v: number | null, lo: number, hi: number) => (v !== null && v >= lo && v <= hi ? v : null);
const splitOk = (x: { m: number; sec: number }) =>
  Number.isInteger(x.m) &&
  x.m >= 1 &&
  x.m <= 1000 &&
  Number.isInteger(x.sec) &&
  x.sec >= 0 &&
  x.sec <= 86_400;

/**
 * A session's measurements limited to what PUT /v1/workouts accepts (WorkoutIn), since the app sends a stored
 * session back whole when it is edited or logged again: a value outside the range (a device's heart-rate glitch,
 * an odd CSV elevation) becomes null, and the splits keep their run of valid kilometres from the start.
 */
export function inWorkoutRanges(s: ParsedSession): ParsedSession {
  const hr = (v: number | null) => within(v === null ? null : Math.trunc(v), 30, 240);
  const bad = s.splits.findIndex((x) => !splitOk(x));
  return {
    ...s,
    elevationM: within(s.elevationM, 0, 20_000),
    avgHr: hr(s.avgHr),
    maxHr: hr(s.maxHr),
    splits: s.splits.slice(0, Math.min(MAX_SPLITS, bad === -1 ? s.splits.length : bad)),
  };
}

const goodSorted = (samples: readonly Sample[]) =>
  samples.filter(([, b]) => b >= 30 && b <= 240).sort((a, b) => a[0] - b[0] || a[1] - b[1]);

/** Time-weighted average and maximum, ignoring impossible readings. */
export function hrSummary(samples: readonly Sample[]): [number | null, number | null] {
  const good = goodSorted(samples);
  const first = good[0];
  if (first === undefined) return [null, null];
  if (good.length === 1) return [first[1], first[1]];
  let total = 0;
  let weighted = 0;
  for (let i = 0; i + 1 < good.length; i++) {
    const [t1, b1] = good[i] as Sample;
    const [t2] = good[i + 1] as Sample;
    const dt = Math.min(30, Math.max(0, (t2 - t1) / 1000));
    total += dt;
    weighted += b1 * dt;
  }
  const avg = total ? pyRound(weighted / total) : pyRound(good.reduce((n, [, b]) => n + b, 0) / good.length);
  // A loop, not `Math.max(...)`: a long FIT file has hundreds of thousands of samples, past the argument limit.
  let max = first[1];
  for (const [, b] of good) if (b > max) max = b;
  return [avg, max];
}

const ZONE_FLOORS = [0.5, 0.6, 0.7, 0.8, 0.9];

/** Seconds in each of five zones; gaps count 30 s at most. */
export function zoneSeconds(samples: readonly Sample[], maxHr: number): number[] {
  const out = [0, 0, 0, 0, 0];
  const good = goodSorted(samples);
  for (let i = 0; i + 1 < good.length; i++) {
    const [t1, b1] = good[i] as Sample;
    const [t2] = good[i + 1] as Sample;
    const dt = Math.min(30, Math.max(0, (t2 - t1) / 1000));
    const share = b1 / maxHr;
    const z = ZONE_FLOORS.filter((f) => share >= f).length - 1;
    if (z >= 0) out[z] = (out[z] ?? 0) + pyRound(dt);
  }
  return out;
}

/** Per-kilometre times from (cumulative metres, ms) points; crossings interpolated between samples. */
export function kmSplits(
  track: readonly (readonly [number | null, number | null])[],
): { m: number; sec: number }[] {
  const pts = track.filter((p): p is readonly [number, number] => p[0] !== null && p[1] !== null);
  const first = pts[0];
  const lastPt = pts[pts.length - 1];
  if (first === undefined || lastPt === undefined || pts.length < 2 || lastPt[0] - first[0] < 100) return [];
  const splits: { m: number; sec: number }[] = [];
  let mark = first[0] + 1000;
  let lastCross = first[1];
  for (let i = 0; i + 1 < pts.length; i++) {
    const [d0, t0] = pts[i] as readonly [number, number];
    const [d1, t1] = pts[i + 1] as readonly [number, number];
    while (d1 >= mark && mark > d0 && splits.length < MAX_SPLITS) {
      const frac = d1 > d0 ? (mark - d0) / (d1 - d0) : 0;
      // Python's timedelta * float rounds to microseconds.
      const cross = t0 + Math.round((t1 - t0) * frac * 1000) / 1000;
      splits.push({ m: 1000, sec: pyRound((cross - lastCross) / 1000) });
      lastCross = cross;
      mark += 1000;
    }
  }
  const remainder = lastPt[0] - (mark - 1000);
  // Past the 500th kilometre the remainder is the rest of the track, not the last part-kilometre.
  if (remainder >= 50 && splits.length < MAX_SPLITS)
    splits.push({ m: pyRound(remainder), sec: pyRound((lastPt[1] - lastCross) / 1000) });
  return splits;
}

export function disciplineFor(names: readonly (string | null | undefined)[], fallback = "other"): string {
  for (const name of names) {
    if (!name) continue;
    const key = String(name).trim().toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
    const hit = ALIASES[key];
    if (hit !== undefined) return hit;
  }
  return fallback;
}

const isoDate = (ms: number, offsetMin: number) =>
  new Date(ms + offsetMin * 60_000).toISOString().slice(0, 10);

/** Why a session cannot be imported, or null (Python `check`). */
export function check(s: ParsedSession, now: number): string | null {
  if (s.startedAt > now + 10 * 60_000) return "starts in the future";
  if (Number(isoDate(s.startedAt, s.offsetMin).slice(0, 4)) < 1990) return "is dated before 1990";
  if (s.durationSec !== null && !(s.durationSec >= 0 && s.durationSec <= MAX_DURATION_S))
    return "has an implausible duration";
  if (s.distanceM !== null && !(s.distanceM >= 0 && s.distanceM <= MAX_DISTANCE_M))
    return "has an implausible distance";
  return null;
}

/** "Session on <date in its own offset> <reason>." */
export const problemFor = (s: ParsedSession, reason: string) =>
  `Session on ${isoDate(s.startedAt, s.offsetMin)} ${reason}.`;

export function sniff(filename: string, data: Uint8Array): "fit" | "gpx" | "csv" {
  const name = filename.toLowerCase();
  const fitTag = String.fromCharCode(...data.subarray(8, 12));
  if (name.endsWith(".fit") || fitTag === ".FIT") return "fit";
  if (name.endsWith(".gpx") || new TextDecoder("latin1").decode(data.subarray(0, 2048)).includes("<gpx"))
    return "gpx";
  if (name.endsWith(".csv")) return "csv";
  throw new ImportFormatError("Upload a .gpx, .fit or .csv file.");
}

export function parse(
  filename: string,
  data: Uint8Array,
  tz: string,
  discipline: string | null,
): ParseResult {
  if (data.length > MAX_BYTES) throw new ImportFormatError("That file is larger than 15 MB.");
  if (data.length === 0) throw new ImportFormatError("That file is empty.");
  const kind = sniff(filename, data);
  const result =
    kind === "fit"
      ? parseFitFile(data, discipline)
      : kind === "gpx"
        ? parseGpxFile(data, discipline)
        : parseCsvFile(data, tz, discipline);
  if (result.sessions.length > MAX_SESSIONS)
    throw new ImportFormatError(`One upload can hold at most ${MAX_SESSIONS} sessions.`);
  return result;
}

// ---- GPX ------------------------------------------------------------------------------------------------------

const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const SPECIAL_FLOAT = /^[+-]?(inf|infinity|nan)$/i;

/** True for `[+-]digits[.digits]`: the spelling of nearly every number in a file, and a decimal as is. */
function plainDecimal(s: string): boolean {
  const n = s.length;
  let i = s.charCodeAt(0) === 0x2d || s.charCodeAt(0) === 0x2b ? 1 : 0;
  const first = i;
  while (i < n && s.charCodeAt(i) >= 0x30 && s.charCodeAt(i) <= 0x39) i++;
  if (i === first) return false;
  if (i < n && s.charCodeAt(i) === 0x2e) {
    i++;
    while (i < n && s.charCodeAt(i) >= 0x30 && s.charCodeAt(i) <= 0x39) i++;
  }
  return i === n;
}

/** Python `float(text)`: surrounding whitespace allowed, otherwise strict. */
function pyFloat(s: string | null): number {
  if (s === null) throw new TypeError("None");
  if (plainDecimal(s)) return Number(s);
  const trimmed = s.trim();
  const t = trimmed.includes("_") ? trimmed.replaceAll("_", "") : trimmed;
  // A decimal holds no letter of "inf" or "nan", so it is plain `Number`.
  if (DECIMAL.test(t)) return Number(t);
  if (!SPECIAL_FLOAT.test(t)) throw new RangeError(`not a float: ${s}`);
  return /inf/i.test(t) ? (t.startsWith("-") ? -Infinity : Infinity) : Number.NaN;
}

const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d{1,9}))?)?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

const isLeap = (y: number) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * What `Date.parse` makes of `YYYY-MM-DDTHH:MM:SS.mmmZ` when every field is in its ordinary range (and the year
 * past 99, which `Date.UTC` would move to the 1900s), without building and parsing the string. Null otherwise:
 * the caller then asks `Date.parse`, which has its own answers for 24:00, February 30 and the like.
 */
function utcOf(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
  ms: number,
): number | null {
  if (!(y >= 100 && mo >= 1 && mo <= 12 && d >= 1 && h >= 0 && h <= 23 && mi >= 0 && mi <= 59)) return null;
  if (!(s >= 0 && s <= 59 && ms >= 0 && ms <= 999)) return null;
  if (d > (mo === 2 && isLeap(y) ? 29 : (MONTH_DAYS[mo - 1] as number))) return null;
  return Date.UTC(y, mo - 1, d, h, mi, s, ms);
}

/** `utcOf` for a `YYYY-MM-DD` date string and a time of day. */
function utcOfDate(date: string, h: number, mi: number, s: number, ms: number): number | null {
  if (date.length !== 10 || date.charCodeAt(4) !== 0x2d || date.charCodeAt(7) !== 0x2d) return null;
  const y = Number(date.slice(0, 4));
  const mo = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  return Number.isInteger(y) && Number.isInteger(mo) && Number.isInteger(d)
    ? utcOf(y, mo, d, h, mi, s, ms)
    : null;
}

/** Minutes east of UTC for `Z`, `±HH`, `±HHMM` or `±HH:MM` in their ordinary range, else null. */
function offsetOf(off: string): number | null {
  if (off.length === 1) return 0;
  const h = Number(off.slice(1, 3));
  const m = off.length === 3 ? 0 : Number(off.slice(off.length - 2));
  if (!(h >= 0 && h <= 23 && m >= 0 && m <= 59)) return null;
  return (off.charCodeAt(0) === 0x2d ? -1 : 1) * (h * 60 + m);
}

const digit = (s: string, i: number) => s.charCodeAt(i) - 0x30;
const digits2 = (s: string, i: number) => digit(s, i) * 10 + digit(s, i + 1);

/**
 * `YYYY-MM-DDTHH:MM:SSZ` or `YYYY-MM-DDTHH:MM:SS.mmmZ`, as GPS devices write every point, read by position;
 * null for any other spelling (and for fields out of their ordinary range), which the general reader takes.
 */
function canonicalUtc(v: string): number | null {
  const n = v.length;
  if (n !== 20 && n !== 24) return null;
  if (v.charCodeAt(n - 1) !== 0x5a /* Z */ || v.charCodeAt(10) !== 0x54 /* T */) return null;
  if (
    v.charCodeAt(4) !== 0x2d ||
    v.charCodeAt(7) !== 0x2d ||
    v.charCodeAt(13) !== 0x3a ||
    v.charCodeAt(16) !== 0x3a
  )
    return null;
  if (n === 24 && v.charCodeAt(19) !== 0x2e) return null;
  for (const k of n === 24 ? CANONICAL_DIGITS_MS : CANONICAL_DIGITS) {
    const c = v.charCodeAt(k);
    if (c < 0x30 || c > 0x39) return null;
  }
  const ms = n === 24 ? digit(v, 20) * 100 + digits2(v, 21) : 0;
  return utcOf(
    digits2(v, 0) * 100 + digits2(v, 2),
    digits2(v, 5),
    digits2(v, 8),
    digits2(v, 11),
    digits2(v, 14),
    digits2(v, 17),
    ms,
  );
}
const CANONICAL_DIGITS = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18];
const CANONICAL_DIGITS_MS = [...CANONICAL_DIGITS, 20, 21, 22];

/** Python `datetime.fromisoformat` (Z accepted), naive read as UTC; ms and offset minutes. */
function isoInstant(value: string, naiveZone = "UTC"): { ms: number; offsetMin: number } | null {
  const canonical = canonicalUtc(value);
  if (canonical !== null) return { ms: canonical, offsetMin: 0 };
  const m = ISO_INSTANT.exec(value.trim());
  if (m === null) return null;
  const [, y, mo, d, h = "00", mi = "00", s = "00", frac = "", off] = m;
  const milli = `${frac}000`.slice(0, 3);
  const base = () => `${y}-${mo}-${d}T${h}:${mi}:${s}.${milli}`;
  const fast = utcOf(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s), Number(milli));
  if (off === undefined) {
    const utc = fast ?? Date.parse(`${base()}Z`);
    if (Number.isNaN(utc)) return null;
    if (naiveZone === "UTC") return { ms: utc, offsetMin: 0 };
    // Wall time in `naiveZone`: find the instant whose local parts match.
    let guess = utc;
    for (let i = 0; i < 3; i++) {
      const p = localParts(guess, naiveZone);
      const shown =
        (fast === null ? null : utcOfDate(p.date, p.hour, p.minute, Number(s), Number(milli))) ??
        Date.parse(
          `${p.date}T${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}:${s}.${milli}Z`,
        );
      const step = utc - shown;
      guess += step;
      // Settled: the same guess has the same local parts, so the remaining rounds would change nothing.
      if (step === 0) break;
    }
    return { ms: guess, offsetMin: Math.round((utc - guess) / 60_000) };
  }
  const east = fast === null ? null : offsetOf(off);
  const ms =
    fast !== null && east !== null
      ? fast - east * 60_000
      : parseInstant(`${base()}${off.toUpperCase() === "Z" ? "Z" : off.length === 3 ? `${off}:00` : off}`);
  if (ms === null) return null;
  const offsetMin =
    off.toUpperCase() === "Z"
      ? 0
      : (off.startsWith("-") ? -1 : 1) *
        (Number(off.slice(1, 3)) * 60 + Number(off.replace(":", "").slice(3, 5) || 0));
  return { ms, offsetMin };
}

/** Metres between two points given in degrees. */
const haversine = (lat1d: number, lon1d: number, lat2d: number, lon2d: number) => {
  const r = Math.PI / 180;
  const lat1 = lat1d * r;
  const lon1 = lon1d * r;
  const lat2 = lat2d * r;
  const lon2 = lon2d * r;
  const h =
    Math.sin((lat2 - lat1) / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
};

function guessFromSpeed(distanceM: number, durationS: number): string {
  if (!distanceM || !durationS) return "other";
  const kmh = (distanceM / durationS) * 3.6;
  return kmh < 6.5 ? "walk" : kmh < 17 ? "run" : "ride";
}

export function parseGpxFile(data: Uint8Array, discipline: string | null = null): ParseResult {
  let tracks: ReturnType<typeof parseGpx>;
  try {
    tracks = parseGpx(data);
  } catch (err) {
    if (err instanceof FormatError) throw new ImportFormatError(err.message);
    throw err;
  }
  const sessions: ParsedSession[] = [];
  const problems: string[] = [];
  tracks.forEach((track, i) => {
    const points: {
      lat: number;
      lon: number;
      ele: number | null;
      t: { ms: number; offsetMin: number } | null;
    }[] = [];
    const hr: Sample[] = [];
    for (const p of track.points) {
      try {
        const lat = pyFloat(p.lat);
        const lon = pyFloat(p.lon);
        const ele = p.ele ? pyFloat(p.ele) : null;
        let t: { ms: number; offsetMin: number } | null = null;
        if (p.time) {
          t = isoInstant(p.time);
          if (t === null) throw new RangeError("bad time");
        }
        points.push({ lat, lon, ele, t });
        if (p.hr && t !== null) hr.push([t.ms, Math.trunc(pyFloat(p.hr))]);
      } catch {
        // Python skipped a point on TypeError/ValueError.
      }
    }
    const timed = points.filter((p) => p.t !== null);
    const start = timed[0]?.t;
    const end = timed[timed.length - 1]?.t;
    if (start == null || end == null) {
      problems.push(`Track ${i + 1} has no timestamps, so it can't be dated.`);
      return;
    }
    let distance = 0;
    const trackPts: [number, number][] = [];
    const elevations: number[] = [];
    for (let k = 0; k < points.length; k++) {
      const p = points[k] as (typeof points)[number];
      const prev = points[k - 1];
      if (prev !== undefined) distance += haversine(prev.lat, prev.lon, p.lat, p.lon);
      if (p.t !== null) trackPts.push([distance, p.t.ms]);
      if (p.ele !== null) elevations.push(p.ele);
    }
    let climb = 0;
    let pending = 0;
    for (let k = 0; k + 1 < elevations.length; k++) {
      pending = Math.max(0, pending + ((elevations[k + 1] as number) - (elevations[k] as number)));
      if (pending >= 3) {
        climb += pending;
        pending = 0;
      }
    }
    const duration = Math.max(0, Math.trunc((end.ms - start.ms) / 1000));
    const [avg, max] = hrSummary(hr);
    sessions.push(
      session({
        startedAt: start.ms,
        offsetMin: start.offsetMin,
        discipline: discipline || disciplineFor([track.type], guessFromSpeed(distance, duration)),
        durationSec: duration || null,
        distanceM: distance ? pyRound(distance, 1) : null,
        elevationM: elevations.length > 0 ? pyRound(climb, 1) : null,
        title: clip(track.name ?? "", 80) || null,
        splits: kmSplits(trackPts),
        avgHr: avg,
        maxHr: max,
        hrSamples: hr,
      }),
    );
  });
  if (sessions.length === 0 && problems.length === 0) problems.push("The file has no tracks.");
  return { format: "gpx", sessions, problems };
}

// ---- FIT ------------------------------------------------------------------------------------------------------

export function parseFitFile(data: Uint8Array, discipline: string | null = null): ParseResult {
  const { messages, error } = parseFit(data);
  const sessions: ParsedSession[] = [];
  const problems: string[] = [];
  const records: [number, number][] = [];
  const beats: Sample[] = [];
  for (const m of messages) {
    if (m.kind === "record") {
      const r = m as FitRecord;
      if (r.timestamp !== null && r.heartRate !== null) beats.push([r.timestamp, Math.trunc(r.heartRate)]);
      if (r.timestamp !== null && r.distance !== null) records.push([r.distance, r.timestamp]);
      continue;
    }
    if (m.kind !== "session") continue;
    const s = m as FitSummary;
    if (s.startTime === null) {
      problems.push("A session in the file has no start time.");
      continue;
    }
    const elapsed = s.totalTimerTime || s.totalElapsedTime || null;
    const windowEnd = s.startTime + ((elapsed ?? 0) + 60) * 1000;
    const mine = beats.filter(([t]) => s.startTime !== null && t >= s.startTime && t <= windowEnd);
    let [avg, peak] = hrSummary(mine);
    avg = s.avgHeartRate || avg;
    peak = s.maxHeartRate || peak;
    sessions.push(
      session({
        startedAt: s.startTime,
        discipline: discipline || disciplineFor([s.subSport, s.sport]),
        durationSec: elapsed ? Math.trunc(elapsed) : null,
        distanceM: s.totalDistance || null,
        elevationM: s.totalAscent || null,
        avgHr: avg ? Math.trunc(avg) : null,
        maxHr: peak ? Math.trunc(peak) : null,
        hrSamples: mine,
        splits: kmSplits(
          records.filter(([, t]) => s.startTime !== null && t >= s.startTime && t <= windowEnd),
        ),
      }),
    );
  }
  if (error !== null) {
    if (sessions.length === 0) throw new ImportFormatError(FIT_UNREADABLE);
    problems.push("The file ended early; sessions before that point were read.");
  }
  if (sessions.length === 0 && problems.length === 0) problems.push("The file has no sessions in it.");
  return { format: "fit", sessions, problems };
}

// ---- CSV ------------------------------------------------------------------------------------------------------

const CSV_COLUMNS = {
  date: ["date", "started_at", "start", "start_time", "activity_date", "datetime"],
  discipline: ["discipline", "type", "activity_type", "sport", "activity"],
  duration: ["duration", "elapsed_time", "moving_time", "time"],
  duration_min: ["duration_min", "duration_minutes", "minutes"],
  distance_km: ["distance_km", "km", "distance"],
  distance_mi: ["distance_mi", "miles"],
  distance_m: ["distance_m", "metres", "meters"],
  elevation_m: ["elevation_m", "elevation", "elevation_gain", "ascent"],
  title: ["title", "name", "activity_name"],
  notes: ["notes", "description", "comment"],
  effort: ["effort", "rpe"],
  feel: ["feel"],
} as const satisfies Record<string, readonly string[]>;

type CsvField = keyof typeof CSV_COLUMNS;

/**
 * For each field, the columns its aliases name, in alias order: the first column of each name, as a dict built
 * row by row would keep. A row shorter than the header has no cell there, and none in any later column either.
 */
function columnsFor(names: readonly string[]): Record<CsvField, number[]> {
  const out: Record<string, number[]> = {};
  for (const [field, aliases] of Object.entries(CSV_COLUMNS)) {
    out[field] = aliases.map((a) => names.indexOf(a)).filter((k) => k !== -1);
  }
  return out as Record<CsvField, number[]>;
}

/** The first non-blank cell under one of the field's aliases, trimmed. */
function pick(cells: readonly string[], cols: readonly number[]): string | null {
  for (const k of cols) {
    const v = cells[k];
    if (v !== undefined && v.trim() !== "") return v.trim();
  }
  return null;
}

const num = (v: string | null) => (v === null ? null : pyFloat(v.replaceAll(",", "")));

function duration(v: string | null): number | null {
  if (v === null) return null;
  if (v.includes(":")) {
    const parts = v.split(":").map(pyFloat);
    while (parts.length < 3) parts.unshift(0);
    const [h, m, s] = parts.slice(-3) as [number, number, number];
    return Math.trunc(h * 3600 + m * 60 + s);
  }
  return Math.trunc(pyFloat(v));
}

/** Python `_when`: ISO with or without offset (naive = local), or a bare date at local midday. */
export function when(value: string, tz: string): { ms: number; offsetMin: number } {
  const z = zone(tz);
  if (value.length > 10) {
    const out = isoInstant(value, z);
    if (out !== null) return out;
  }
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) throw new RangeError("bad date");
  const out = isoInstant(`${day}T12:00:00`, z);
  if (out === null) throw new RangeError("bad date");
  return out;
}

export function parseCsvFile(data: Uint8Array, tz: string, discipline: string | null = null): ParseResult {
  let rows: string[][];
  try {
    rows = parseCsv(data);
  } catch (err) {
    if (err instanceof FormatError) throw new ImportFormatError(err.message);
    throw err;
  }
  const header = rows[0];
  if (header === undefined || header.length === 0)
    throw new ImportFormatError("That CSV file has no header row.");
  const names = header.map((h) => h.trim().toLowerCase().replaceAll(" ", "_").replaceAll("-", "_"));
  if (!CSV_COLUMNS.date.some((a) => names.includes(a)))
    throw new ImportFormatError("The CSV needs a 'date' column.");
  const cols = columnsFor(names);
  // A file repeats a handful of activity types: name each once.
  const disciplines = new Map<string | null, string>();
  const sessions: ParsedSession[] = [];
  const problems: string[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r] as string[];
    const line = r + 1;
    if (line - 1 > MAX_SESSIONS)
      throw new ImportFormatError(`One upload can hold at most ${MAX_SESSIONS} sessions.`);
    try {
      const date = pick(cells, cols.date);
      if (date === null) throw new RangeError("no date");
      let dur = duration(pick(cells, cols.duration));
      const minutes = dur === null ? num(pick(cells, cols.duration_min)) : null;
      if (minutes !== null) dur = Math.trunc(minutes * 60);
      let distance = num(pick(cells, cols.distance_m));
      const km = num(pick(cells, cols.distance_km));
      if (km !== null) distance = km * 1000;
      const mi = num(pick(cells, cols.distance_mi));
      if (mi !== null) distance = mi * 1609.344;
      const effort = num(pick(cells, cols.effort));
      const feel = num(pick(cells, cols.feel));
      const at = when(date, tz);
      let kind = discipline || null;
      if (!kind) {
        const named = pick(cells, cols.discipline);
        kind = disciplines.get(named) ?? null;
        if (kind === null) {
          kind = disciplineFor([named]);
          disciplines.set(named, kind);
        }
      }
      sessions.push(
        session({
          startedAt: at.ms,
          offsetMin: at.offsetMin,
          discipline: kind,
          durationSec: dur,
          distanceM: distance,
          elevationM: num(pick(cells, cols.elevation_m)),
          title: clip(pick(cells, cols.title) ?? "", 80) || null,
          notes: clip(pick(cells, cols.notes) ?? "", 1000) || null,
          effort: effort !== null && effort >= 1 && effort <= 10 ? Math.trunc(effort) : null,
          feel: feel !== null && feel >= 1 && feel <= 5 ? Math.trunc(feel) : null,
        }),
      );
    } catch (err) {
      if (err instanceof ImportFormatError) throw err;
      problems.push(`Row ${line} could not be read.`);
    }
  }
  return { format: "csv", sessions, problems };
}

export { isoInstant, pyFloat };
