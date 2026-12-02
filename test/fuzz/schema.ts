/**
 * The fuzzer's view of openapi.json: every operation with its request schema, a generator of values that conform to
 * a schema, a checker that says whether a value conforms (so the fuzzer knows when a 422 is owed), and the catalogue
 * of hostile values each field, query parameter and path parameter is fed. Deterministic: every choice comes from a
 * seeded RNG.
 */
import spec from "../../openapi.json";

export type Schema = {
  $ref?: string;
  type?: string | string[];
  anyOf?: Schema[];
  enum?: unknown[];
  const?: unknown;
  format?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  items?: Schema;
  minItems?: number;
  maxItems?: number;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: Schema | boolean;
  propertyNames?: Schema;
  default?: unknown;
};

export interface Param {
  name: string;
  in: "path" | "query";
  required?: boolean;
  schema: Schema;
}

export interface Operation {
  /** `GET /v1/habits/{id}` */
  key: string;
  method: string;
  path: string;
  tag: string;
  /** `bearerAuth`, `refreshCookie`, `optional` (a token is read when sent) or `anon`. */
  auth: "bearerAuth" | "refreshCookie" | "optional" | "anon";
  /** Moderator or admin routes ("anyone else gets 404"). */
  role: "moderator" | "admin" | null;
  params: Param[];
  /** The JSON body schema, when the route reads one. */
  body: Schema | null;
  bodyRequired: boolean;
}

type RawOp = {
  tags?: string[];
  parameters?: Param[];
  requestBody?: { required?: boolean; content?: Record<string, { schema?: Schema }> };
  security?: Record<string, unknown>[];
  description?: string;
};

const components = (spec as unknown as { components: { schemas: Record<string, Schema> } }).components
  .schemas;

export function resolve(s: Schema): Schema {
  let cur = s;
  for (let i = 0; cur.$ref !== undefined && i < 10; i++) {
    const name = cur.$ref.replace("#/components/schemas/", "");
    const next = components[name];
    if (next === undefined) throw new Error(`unresolved ${cur.$ref}`);
    cur = next;
  }
  return cur;
}

export function operations(): Operation[] {
  const out: Operation[] = [];
  const paths = (spec as unknown as { paths: Record<string, Record<string, RawOp>> }).paths;
  for (const [path, item] of Object.entries(paths)) {
    for (const [method, op] of Object.entries(item)) {
      const sec = op.security ?? [];
      const auth =
        sec.length === 0
          ? "anon"
          : sec.some((x) => Object.keys(x).length === 0)
            ? "optional"
            : (Object.keys(sec[0] ?? {})[0] as Operation["auth"]);
      const desc = op.description ?? "";
      const role = /admin role/.test(desc) ? "admin" : /moderator role/.test(desc) ? "moderator" : null;
      const json = op.requestBody?.content?.["application/json"]?.schema;
      out.push({
        key: `${method.toUpperCase()} ${path}`,
        method: method.toUpperCase(),
        path,
        tag: op.tags?.[0] ?? "",
        auth,
        role,
        params: op.parameters ?? [],
        body: json === undefined ? null : json,
        bodyRequired: op.requestBody?.required === true,
      });
    }
  }
  return out;
}

// ---- RNG ----------------------------------------------------------------------------------------------------

/** mulberry32: small, fast and deterministic for a given seed. */
export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  pick<T>(xs: readonly T[]): T {
    const x = xs[this.int(xs.length)];
    if (x === undefined) throw new Error("pick from an empty list");
    return x;
  }
  /** `n` items without replacement, in a stable order. */
  sample<T>(xs: readonly T[], n: number): T[] {
    if (n >= xs.length) return [...xs];
    const idx = xs.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [idx[i], idx[j]] = [idx[j] as number, idx[i] as number];
    }
    return idx
      .slice(0, n)
      .sort((a, b) => a - b)
      .map((i) => xs[i] as T);
  }
  uuid(): string {
    const hex = Array.from({ length: 32 }, () => this.int(16).toString(16));
    hex[12] = "4";
    hex[16] = "89ab"[this.int(4)] ?? "8";
    const h = hex.join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
}

// ---- conformance ------------------------------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function types(s: Schema): string[] | null {
  if (s.type === undefined) return null;
  return Array.isArray(s.type) ? s.type : [s.type];
}

function jsonType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

/** Whether `v` conforms to `schema`: the subset of JSON Schema zod's `toJSONSchema` emits here. */
export function conforms(schema: Schema, v: unknown): boolean {
  const s = resolve(schema);
  if (s.anyOf !== undefined && !s.anyOf.some((b) => conforms(b, v))) return false;
  if (s.const !== undefined && v !== s.const) return false;
  if (s.enum !== undefined && !s.enum.includes(v)) return false;
  const ts = types(s);
  if (ts !== null) {
    const t = jsonType(v);
    const ok = ts.includes(t) || (t === "integer" && ts.includes("number"));
    if (!ok) return false;
  }
  if (typeof v === "string") {
    // JSON Schema (and zod) count code points, not UTF-16 units.
    const n = [...v].length;
    if (s.minLength !== undefined && n < s.minLength) return false;
    if (s.maxLength !== undefined && n > s.maxLength) return false;
    if (s.pattern !== undefined && !new RegExp(s.pattern).test(v)) return false;
    if (s.format === "date" && !DATE_RE.test(v)) return false;
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return false;
    if (s.minimum !== undefined && v < s.minimum) return false;
    if (s.maximum !== undefined && v > s.maximum) return false;
    if (s.exclusiveMinimum !== undefined && v <= s.exclusiveMinimum) return false;
    if (s.exclusiveMaximum !== undefined && v >= s.exclusiveMaximum) return false;
  }
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) return false;
    if (s.maxItems !== undefined && v.length > s.maxItems) return false;
    if (s.items !== undefined) {
      const items = s.items;
      if (!v.every((x) => conforms(items, x))) return false;
    }
  }
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    for (const r of s.required ?? []) if (!(r in o)) return false;
    for (const [k, x] of Object.entries(o)) {
      const p = s.properties?.[k];
      if (p !== undefined) {
        if (!conforms(p, x)) return false;
      } else if (s.additionalProperties === false) {
        return false;
      } else if (typeof s.additionalProperties === "object") {
        if (!conforms(s.additionalProperties, x)) return false;
        if (s.propertyNames !== undefined && !conforms(s.propertyNames, k)) return false;
      }
    }
  }
  return true;
}

/**
 * A query or path value as the route reads it: `z.coerce.number()` turns the string into `Number(s)`, a laxBool
 * reads the usual words. Repeated keys arrive as an array, which conforms to no scalar schema.
 */
export function conformsParam(schema: Schema, raw: string | string[]): boolean {
  if (Array.isArray(raw)) return false;
  const s = resolve(schema);
  const ts = types(s) ?? [];
  if (ts.includes("integer") || ts.includes("number")) return conforms(s, Number(raw));
  if (ts.includes("boolean")) return /^(true|false|1|0|yes|no|on|off)$/i.test(raw);
  return conforms(s, raw);
}

// ---- valid values -------------------------------------------------------------------------------------------

const PATTERN_EXAMPLES: [RegExp, () => string][] = [
  [/^\^\\d\{6\}\$$/, () => "123456"],
  [/^\^\\d\{8,14\}\$$/, () => "4006381333931"],
  [/^\^\\d\{4\}-\(0\[1-9\]\|1\[0-2\]\)\$$/, () => thisMonth()],
  [/^\^https/, () => "https://push.example.com/endpoint"],
  [/^\^pacestreak-plan\$$/, () => "pacestreak-plan"],
];

let clock: () => number = Date.now;
let zone = "UTC";
/** The instant the fuzz run treats as now: the system clock, or the fixed clock a shard set. */
export const fuzzNow = () => clock();
/** Sets the clock and the owner's time zone, which "today" and "this week" are read in. */
export function setFuzzClock(now: () => number, timezone = "UTC"): void {
  clock = now;
  zone = timezone;
}
/** The owner's local date at `ms`. */
function localDay(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ms);
}
export const today = () => localDay(fuzzNow());
export const thisMonth = () => today().slice(0, 7);
/** The Monday of the owner's current ISO week. */
export function monday(): string {
  const d = new Date(`${today()}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - dow * 86_400_000).toISOString().slice(0, 10);
}

function fromPattern(p: string, rng: Rng): string | null {
  for (const [re, f] of PATTERN_EXAMPLES) if (re.test(p)) return f();
  const alt = /^\^\(([\w|]+)\)\$$/.exec(p);
  if (alt?.[1] !== undefined) return rng.pick(alt[1].split("|"));
  return null;
}

let emails = 0;

/**
 * How a generated value leans: `plain` is small and ordinary; `max` puts every number at its maximum, every string
 * at its longest and every list at its longest, optional fields included; `min` the opposite; the date modes put
 * every date and instant at one extreme at once.
 */
export type Mode = "plain" | "max" | "min" | "far future" | "far past" | "+14:00" | "-12:00";

export const VARIANTS: readonly Mode[] = ["max", "min", "far future", "far past", "+14:00", "-12:00"];

const DATES: Record<Mode, () => string> = {
  plain: () => today(),
  max: () => today(),
  min: () => today(),
  "far future": () => "9999-12-31",
  "far past": () => "0001-01-01",
  "+14:00": () => today(),
  "-12:00": () => today(),
};
const INSTANTS: Record<Mode, () => string> = {
  plain: () => new Date(fuzzNow()).toISOString(),
  max: () => new Date(fuzzNow()).toISOString(),
  min: () => new Date(fuzzNow()).toISOString(),
  "far future": () => "9999-12-31T23:59:59.999Z",
  "far past": () => "0001-01-01T00:00:00Z",
  "+14:00": () => `${today()}T23:59:59+14:00`,
  "-12:00": () => `${today()}T00:00:00-12:00`,
};

/** A value that conforms to `schema` (null when the schema allows nothing but null). */
export function valid(schema: Schema, rng: Rng, key = "", mode: Mode = "plain"): unknown {
  const s = resolve(schema);
  if (s.anyOf !== undefined) {
    const branch = s.anyOf.find((b) => !(types(resolve(b)) ?? []).every((t) => t === "null")) ?? s.anyOf[0];
    return branch === undefined ? null : valid(branch, rng, key, mode);
  }
  if (s.const !== undefined) return s.const;
  if (s.enum !== undefined && s.enum.length > 0) {
    return mode === "max" ? s.enum[s.enum.length - 1] : mode === "min" ? s.enum[0] : rng.pick(s.enum);
  }
  const t = (types(s) ?? []).find((x) => x !== "null") ?? (types(s)?.[0] === "null" ? "null" : "string");
  switch (t) {
    case "null":
      return null;
    case "boolean":
      return mode !== "min";
    case "integer":
    case "number": {
      const lo = s.minimum ?? (s.exclusiveMinimum === undefined ? undefined : s.exclusiveMinimum + 1);
      const hi = s.maximum ?? (s.exclusiveMaximum === undefined ? undefined : s.exclusiveMaximum - 1);
      let n = mode === "max" ? (hi ?? 1e6) : mode === "min" ? (lo ?? -1e6) : 1;
      if (lo !== undefined && n < lo) n = lo;
      if (hi !== undefined && n > hi) n = hi;
      return t === "integer" ? (mode === "max" ? Math.floor(n) : Math.ceil(n)) : n;
    }
    case "array": {
      const most = Math.min(s.maxItems ?? 50, 500);
      const n = mode === "max" ? most : Math.max(s.minItems ?? 0, s.maxItems === 0 || mode === "min" ? 0 : 1);
      return Array.from({ length: n }, () => (s.items === undefined ? "x" : valid(s.items, rng, key, mode)));
    }
    case "object": {
      const o: Record<string, unknown> = {};
      const keys = mode === "plain" || mode === "min" ? (s.required ?? []) : Object.keys(s.properties ?? {});
      for (const r of keys) {
        const p = s.properties?.[r];
        o[r] = p === undefined ? "x" : valid(p, rng, r, mode);
      }
      return o;
    }
    default: {
      if (s.format === "uuid") return rng.uuid();
      if (s.format === "date") return DATES[mode]();
      if (s.format === "date-time" || /T\(\?:/.test(s.pattern ?? "")) return INSTANTS[mode]();
      if (s.format === "email") return `fuzz-${++emails}-${rng.int(1e9)}@example.com`;
      if (s.pattern !== undefined) {
        const v = fromPattern(s.pattern, rng);
        if (v !== null) return v;
        if (/02-29/.test(s.pattern)) return DATES[mode]();
      }
      if (mode === "max" && s.maxLength !== undefined) return "é".repeat(s.maxLength);
      let v = key === "" ? "fuzz" : `fuzz ${key}`;
      if (mode === "min") v = "";
      if (s.minLength !== undefined && v.length < s.minLength) v = v.padEnd(s.minLength, "x");
      if (s.maxLength !== undefined && v.length > s.maxLength) v = v.slice(0, s.maxLength);
      return v;
    }
  }
}

/** Values that conform to `schema`, each at a different edge: its bounds, its extreme dates, null, every enum value. */
export function edges(schema: Schema, rng: Rng, key = ""): unknown[] {
  const s = resolve(schema);
  const out: unknown[] = [];
  const branches = s.anyOf?.map(resolve) ?? [s];
  for (const b of branches) {
    if (b.enum !== undefined) out.push(...b.enum);
    for (const mode of ["plain", ...VARIANTS] as Mode[]) out.push(valid(b, rng, key, mode));
  }
  return [...new Map(out.map((v) => [JSON.stringify(v), v])).values()].filter((v) => conforms(s, v));
}

/** A random body that conforms to `schema`: every field at one of its edges, optional fields in or out. */
export function randomValid(schema: Schema, rng: Rng): unknown {
  const s = resolve(schema);
  const own = s.anyOf?.map(resolve).find((b) => b.properties !== undefined) ?? s;
  if (own.properties === undefined) return rng.pick(edges(s, rng));
  const o: Record<string, unknown> = {};
  const required = new Set(own.required ?? []);
  for (const [k, fs] of Object.entries(own.properties)) {
    if (!required.has(k) && rng.next() < 0.3) continue;
    const options = edges(fs, rng, k);
    if (options.length > 0) o[k] = rng.pick(options);
  }
  return o;
}

/** Every property of an object schema, optional ones too: the fields the fuzzer mutates. */
export function fieldsOf(schema: Schema): [string, Schema][] {
  const s = resolve(schema);
  const own = s.anyOf?.map(resolve).find((b) => b.properties !== undefined) ?? s;
  return Object.entries(own.properties ?? {});
}

// ---- hostile values -----------------------------------------------------------------------------------------

export const HUGE_STRING = "a".repeat(100_000);

/** Values a JSON field is fed, by name. */
export function hostileValues(field: Schema, rng: Rng, element: unknown): [string, unknown][] {
  const s = resolve(field);
  const out: [string, unknown][] = [
    ["null", null],
    ["true", true],
    ["zero", 0],
    ["string", "x"],
    ["empty string", ""],
    ["blank", "   "],
    ["empty array", []],
    ["empty object", {}],
    ["nested object", { a: { b: [1, { c: null }] } }],
    ["huge string", HUGE_STRING],
    ["10k array", Array.from({ length: 10_000 }, () => element ?? 1)],
    ["negative", -1],
    ["fraction", 0.5],
    ["min safe - 2", -(2 ** 53 + 2)],
    ["2^53 + 2", 2 ** 53 + 2],
    ["1e21", 1e21],
    ["1e308", 1e308],
    ["-1e308", -1e308],
    ["NaN string", "NaN"],
    ["Infinity string", "Infinity"],
    ["-Infinity string", "-Infinity"],
    ["numeric string", "42"],
    ["emoji", "🏃‍♀️💪🏽🔥"],
    ["rtl", "‮evil‬ مرحبا"],
    ["nul", "a\u0000b"],
    ["lone surrogate", "\uD800x\uDC00"],
    ["zero width", "​‍﻿"],
    ["sql", "'); DROP TABLE users; --"],
    ["html", "<script>alert(1)</script>"],
    ["impossible date", "2026-02-30"],
    ["year zero", "0000-01-01"],
    ["year 9999", "9999-12-31"],
    ["month 13", "2026-13-01"],
    ["tz-less datetime", "2026-12-01T10:00:00"],
    ["+14:00", "2026-12-01T10:00:00+14:00"],
    ["-12:00", "2026-12-01T10:00:00-12:00"],
    ["hour 24", "2026-12-01T24:00:00Z"],
    ["epoch", "1970-01-01T00:00:00Z"],
    ["far future", "9999-12-31T23:59:59.999Z"],
    ["unknown uuid", rng.uuid()],
    ["nil uuid", "00000000-0000-0000-0000-000000000000"],
    ["uppercase uuid", rng.uuid().toUpperCase()],
    ["max safe integer", Number.MAX_SAFE_INTEGER],
    ["-max safe integer", -Number.MAX_SAFE_INTEGER],
    ["1e15", 1e15],
    ["2^31", 2147483648],
    ["tz Factory", "Factory"],
    ["tz Etc/GMT-14", "Etc/GMT-14"],
    ["tz lowercase", "utc"],
    ["tz EST5EDT", "EST5EDT"],
    ["tz alias", "America/Argentina/ComodRivadavia"],
  ];
  // Out by one at each bound the schema declares, so a bound the route does not enforce shows up.
  const bounds = s.anyOf?.map(resolve) ?? [s];
  for (const b of bounds) {
    if (b.minimum !== undefined) out.push([`minimum - 1 (${b.minimum - 1})`, b.minimum - 1]);
    if (b.maximum !== undefined) out.push([`maximum + 1 (${b.maximum + 1})`, b.maximum + 1]);
    if (b.maxLength !== undefined) out.push([`maxLength + 1`, "é".repeat(b.maxLength + 1)]);
    if (b.maxLength !== undefined) out.push([`maxLength in emoji`, "💪".repeat(b.maxLength)]);
    if (b.maxItems !== undefined) {
      out.push([`maxItems + 1`, Array.from({ length: b.maxItems + 1 }, () => element ?? 1)]);
    }
  }
  return out;
}

/** Query and path values (strings), by name. Repeated keys are their own case. */
export function hostileStrings(rng: Rng): [string, string][] {
  return [
    ["empty", ""],
    ["space", " "],
    ["word", "abc"],
    ["negative", "-1"],
    ["zero", "0"],
    ["fraction", "1.5"],
    ["huge int", "9007199254740993"],
    ["max safe integer", "9007199254740991"],
    ["1e15", "1e15"],
    ["-1e15", "-1e15"],
    ["99999999", "99999999"],
    ["-99999999", "-99999999"],
    ["1e400", "1e400"],
    ["hex", "0x10"],
    ["NaN", "NaN"],
    ["Infinity", "Infinity"],
    ["-Infinity", "-Infinity"],
    ["emoji", "💪🔥"],
    ["rtl", "‮evil"],
    ["nul", "a\u0000b"],
    ["impossible date", "2026-02-30"],
    ["year zero", "0000-01-01"],
    ["year 9999", "9999-12-31"],
    ["tz-less datetime", "2026-12-01T10:00:00"],
    ["+14:00", "2026-12-01T10:00:00+14:00"],
    ["-12:00", "2026-12-01T10:00:00-12:00"],
    ["month 00", "2026-00"],
    ["unknown uuid", rng.uuid()],
    ["nil uuid", "00000000-0000-0000-0000-000000000000"],
    ["uuid braces", `{${rng.uuid()}}`],
    ["long", "a".repeat(5_000)],
    ["dots", ".."],
    ["percent", "%"],
    ["sql", "' OR 1=1 --"],
  ];
}
