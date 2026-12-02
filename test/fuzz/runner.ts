/**
 * The fuzzer: for every operation in openapi.json, a deterministic set of requests sent in-process through
 * `api()`: anonymous, with a forged token, as a non-moderator on admin routes, a valid request, every field set to
 * each hostile value (null, wrong types, empty, 100 KB strings, 10k-element lists, bounds out by one, NaN-like
 * strings, emoji, RTL, NUL, lone surrogates, impossible dates and offsets, unknown and nil ids), whole bodies at
 * every bound at once and at the calendar's ends, random bodies the schema accepts, malformed JSON, the wrong
 * Content-Type, bodies over the size limit, hostile path and query values, a method the path does not answer,
 * and forged or mismatched session cookies on the cookie routes. Every answer must pass:
 *
 * - never a 5xx (bar the designed 503s below), never an error logged, and never more D1 statements than the Free
 *   plan's per-request budget (`api()` asserts that);
 * - an error is JSON with the documented envelope: `{detail}` (a string, or pydantic's list for 422), or
 *   `{error}` for the per-IP 429;
 * - the right 4xx: 401 without a valid session, 404 to a non-moderator on an admin route, 422 for anything the
 *   operation's own schema rejects (body, query or path), 413 over the body limit, 405 for a wrong method;
 * - nobody but the owner ever sees the owner's private marker string (idor.test.ts adds the cross-user checks).
 *
 * Each shard runs in its own place (time zone, week start, server clock: `PLACES`). Deterministic: every choice
 * comes from a seeded RNG. `FUZZ_FULL=1` sends every case of every operation in every place (about 150,000
 * requests, ten minutes); the default (CI) sends a seeded sample. `FUZZ_SEED` picks another sample and `FUZZ_ONLY`
 * narrows the run to operations whose key contains the text.
 */
import { inject } from "vitest";
import { SETTINGS } from "../../src/env.ts";
import { PRESETS } from "../../src/modules/social/people.ts";
import { login } from "../fixtures/auth.ts";
import { useFixedClock } from "../fixtures/clock.ts";
import { api } from "../fixtures/http.ts";
import { JPEG } from "../fixtures/photos.ts";
import {
  conforms,
  conformsParam,
  fieldsOf,
  hostileStrings,
  hostileValues,
  monday,
  type Operation,
  operations,
  Rng,
  randomValid,
  resolve,
  type Schema,
  setFuzzClock,
  today,
  VARIANTS,
  valid,
} from "./schema.ts";
import { buildWorld, HOME, ownerParam, type Place, type World } from "./world.ts";

export const FULL = inject("fuzzFull");
export const SEED = inject("fuzzSeed");
export const ONLY = inject("fuzzOnly");
/** Hostile body, path and query cases sampled per operation outside FULL mode. */
const SAMPLE = 28;
/** Random bodies the schema accepts, per operation (they join the sample outside FULL mode). */
const RANDOM = 10;
const RANDOM_FULL = 60;

export type Who = "anon" | "garbage" | "owner" | "other" | "friend" | "admin";

export interface Case {
  label: string;
  who: Who;
  method: string;
  path: string;
  query?: [string, string][];
  /** Raw body. */
  body?: string | Uint8Array;
  /** null sends no Content-Type at all. */
  contentType?: string | null;
  /** More request headers (cookies, a CSRF token). */
  headers?: Record<string, string>;
  /** Statuses the case must answer with (429 is always inconclusive). */
  expect?: number[];
  /**
   * Cross-user: the answer must be exactly the one an id that exists nowhere gets (this status), so another
   * user's resource can be neither used nor told apart from a missing one.
   */
  denied?: number[];
}

export interface Failure {
  op: string;
  label: string;
  who: Who;
  status: number;
  problem: string;
  body: string;
}

export interface Outcome {
  failures: Failure[];
  /** Status counts per operation, for the coverage summary. */
  statuses: Map<string, Map<number, number>>;
  requests: number;
  rebuilds: number;
  /** What ended a session or account and made the world start over. */
  notes: string[];
}

const MiB = 1024 * 1024;
const BODY_LIMITS: [string, number][] = [
  ["/v1/me/import", 25 * MiB],
  ["/v1/workouts/import", 25 * MiB],
  ["/v1/habits/import", 5 * MiB],
  ["/v1/body-photos/", 4 * MiB],
];
const limitFor = (path: string) => BODY_LIMITS.find(([p]) => path.startsWith(p))?.[1] ?? MiB;

const RAW_BODY = new Set([
  "POST /v1/me/import",
  "POST /v1/workouts/import",
  "POST /v1/habits/import",
  "PUT /v1/body-photos/{photo_id}",
]);

/**
 * 503s that are the answer by design: the status page's health checks (no queue tick or backup has run in a
 * test), and the barcode lookup, whose upstream fetch the test fetch guard refuses.
 */
const DESIGNED_503: Record<string, (status: number, text: string) => boolean> = {
  "GET /health/worker": (s) => s === 503,
  "GET /health/backup": (s) => s === 503,
  "GET /health/ready": (s) => s === 503,
  "GET /v1/nutrition/barcode/{code}": (s, t) => s === 503 && t.includes("Barcode lookup is unavailable"),
};

// ---- request building ---------------------------------------------------------------------------------------

export function concretePath(op: Operation, w: World, override: Record<string, string> = {}): string {
  return op.path.replace(/\{(\w+)\}/g, (_, name: string) =>
    encodeURIComponent(override[name] ?? ownerParam(w, op.path, name)),
  );
}

const QUERY_VALUES: Record<string, () => string> = {
  a: () => "done",
  s: () => "0".repeat(32),
  e: () => "0",
  date: () => today(),
  week: () => monday(),
  pose: () => "front",
  q: () => "fuzz",
  ids: () => "back-squat",
  key: () => "e1rm:back-squat",
};

function validQuery(op: Operation, rng: Rng): [string, string][] {
  const out: [string, string][] = [];
  for (const p of op.params) {
    if (p.in !== "query" || p.required !== true) continue;
    out.push([p.name, QUERY_VALUES[p.name]?.() ?? String(valid(resolve(p.schema), rng, p.name))]);
  }
  return out;
}

export function validBody(op: Operation, rng: Rng, w: World): unknown {
  if (op.body === null) return undefined;
  return override(op, valid(op.body, rng), w);
}

const inDays = (n: number) =>
  new Date(Date.parse(`${today()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Bodies the generator cannot guess: ids that must exist, codes and names the route looks up. */
const OVERRIDES: Record<string, (w: World) => Record<string, unknown>> = {
  "POST /v1/auth/login": (w) => ({ email: w.owner.email }),
  "POST /v1/me/terms": () => ({ version: SETTINGS.termsVersion }),
  // The same password again, so the account can still sign in when its access token runs out.
  "POST /v1/auth/change-password": (w) => ({ new_password: w.owner.password }),
  "POST /v1/habit-routines": (w) => ({ habit_ids: [w.ids.habit] }),
  "PUT /v1/habit-routines/{id}": (w) => ({ habit_ids: [w.ids.habit] }),
  "PUT /v1/habits/order": (w) => ({ ids: [w.ids.habit] }),
  "PUT /v1/workouts/{workout_id}": () => ({ discipline: "run" }),
  "POST /v1/exercises/custom": () => ({ pattern: "squat", equipment: "barbell" }),
  "PUT /v1/exercises/custom/{exercise_id}": () => ({ pattern: "squat", equipment: "barbell" }),
  "POST /v1/pauses": () => ({ starts_on: inDays(20), ends_on: inDays(21) }),
  "POST /v1/plans": () => ({
    plan: { name: "Plan", weeks: [[{ day: 0, discipline: "run", title: "Easy run", minutes: 30 }]] },
  }),
  "POST /v1/plans/race": () => ({ race: "10k", race_date: inDays(70) }),
  "PUT /v1/nutrition/entries/{entry_id}": (w) => ({ food_id: w.ids.food }),
  "POST /v1/nutrition/recipes": (w) => ({ items: [{ food_id: w.ids.food }] }),
  "PUT /v1/nutrition/recipes/{recipe_id}": (w) => ({ items: [{ food_id: w.ids.food }] }),
  "POST /v1/buddies": (w) => ({ handle: w.friend.handle }),
  "POST /v1/people/{handle}/encourage": () => ({ preset: [...PRESETS.keys()][0] }),
  "POST /v1/reports": (w) => ({ target_type: "user", target_id: w.victim.handle }),
  "POST /v1/groups/join": (w) => ({ code: w.ids.groupCode }),
  "POST /v1/challenges/join": (w) => ({ code: w.ids.challengeCode }),
  "POST /v1/groups/{group_id}/members/{member_id}/plan": (w) => ({ plan_id: w.ids.plan }),
  "POST /v1/notifications/push/subscribe": () => ({
    endpoint: "https://fcm.googleapis.com/fcm/send/fuzz",
    keys: {
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg", // gitleaks:allow (a sample push-subscription key, not a secret)
    },
  }),
  "POST /v1/admin/users/{user_id}/merge": (w) => ({ into: w.other.userId, confirm_email: w.victim.email }),
};

function override(op: Operation, body: unknown, w: World): unknown {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return body;
  const b = body as Record<string, unknown>;
  if ("password" in b) b.password = w.owner.password;
  if ("current_password" in b) b.current_password = w.owner.password;
  return Object.assign(b, OVERRIDES[op.key]?.(w) ?? {});
}

/** Every route as a method and a path pattern, for the 405 case. */
const ROUTES: [string, RegExp][] = operations().map((op) => [
  op.method,
  new RegExp(`^${op.path.replace(/\{\w+\}/g, "[^/]+")}$`),
]);

/** Over the body limit, 413 comes before any validation. */
function sized(text: string, path: string, expect: number[] | undefined): number[] | undefined {
  return new TextEncoder().encode(text).length > limitFor(path) ? [413] : expect;
}

const GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="fuzz" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Run</name><type>running</type><trkseg>
<trkpt lat="51.5000" lon="-0.1000"><time>2026-09-01T07:00:00Z</time></trkpt>
<trkpt lat="51.5100" lon="-0.1000"><time>2026-09-01T07:05:00Z</time></trkpt>
</trkseg></trk></gpx>`;

/** The valid upload of a raw-body route: a multipart file, or the photo's bytes. */
async function rawUpload(key: string): Promise<{ body: Uint8Array; contentType: string } | null> {
  const file = (name: string, data: string, type: string, fields: Record<string, string> = {}) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    form.append("file", new Blob([data], { type }), name);
    return form;
  };
  let form: FormData;
  switch (key) {
    case "POST /v1/habits/import":
      form = file("habits.csv", `Date,Read\n${today()},1\n`, "text/csv", { dry_run: "false" });
      break;
    case "POST /v1/workouts/import":
      form = file("run.gpx", GPX, "application/gpx+xml");
      break;
    case "POST /v1/me/import":
      form = file(
        "export.json",
        '{"format":"pacestreak-export","version":3,"workouts":[]}',
        "application/json",
      );
      break;
    case "PUT /v1/body-photos/{photo_id}":
      return { body: JPEG, contentType: "image/jpeg" };
    default:
      return null;
  }
  const res = new Response(form);
  return {
    body: new Uint8Array(await res.arrayBuffer()),
    contentType: res.headers.get("Content-Type") ?? "",
  };
}

// ---- running --------------------------------------------------------------------------------------------------

const decoder = new TextDecoder();

export class Fuzzer {
  world!: World;
  readonly rng: Rng;
  readonly out: Outcome = { failures: [], statuses: new Map(), requests: 0, rebuilds: 0, notes: [] };
  private errors: string[] = [];

  readonly place: Place;

  private tick: (() => void) | null = null;
  private lastCase = "";
  private thisCase = "";

  constructor(seed = SEED, place: Place = HOME) {
    this.rng = new Rng(seed);
    this.place = place;
  }

  async setup(): Promise<void> {
    if (this.place.clock === null) setFuzzClock(Date.now, this.place.timezone);
    else {
      const clock = useFixedClock(this.place.clock);
      setFuzzClock(() => clock.now(), this.place.timezone);
      this.tick = () => clock.advance(100);
    }
    this.world = await buildWorld(this.place);
    const original = console.error.bind(console);
    console.error = (...args: unknown[]) => {
      const line = typeof args[0] === "string" ? args[0] : "";
      if (line.includes('"level":"error"')) this.errors.push(line);
      original(...args);
    };
  }

  private token(who: Who): string | undefined {
    switch (who) {
      case "anon":
        return undefined;
      case "garbage":
        return "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl";
      case "owner":
        return this.world.owner.token;
      case "other":
        return this.world.other.token;
      case "friend":
        return this.world.friend.token;
      case "admin":
        return this.world.admin.token;
    }
  }

  async send(op: string, c: Case): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = { ...c.headers };
    if (c.contentType !== undefined && c.contentType !== null) headers["Content-Type"] = c.contentType;
    const qs = c.query === undefined || c.query.length === 0 ? "" : `?${new URLSearchParams(c.query)}`;
    const token = this.token(c.who);
    let res: Response;
    this.out.requests++;
    this.tick?.();
    const before = this.errors.length;
    try {
      res = await api(`${c.path}${qs}`, {
        method: c.method,
        headers,
        ...(token === undefined ? {} : { token }),
        ...(c.body === undefined ? {} : { body: c.body }),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.fail(op, c, 0, `request threw: ${msg}`, "");
      return { status: 0, text: "" };
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const text = decoder.decode(buf);
    const counts = this.out.statuses.get(op) ?? new Map<number, number>();
    counts.set(res.status, (counts.get(res.status) ?? 0) + 1);
    this.out.statuses.set(op, counts);
    this.check(op, c, res, text);
    this.adopt(c.who, res.status, text);
    for (const line of this.errors.slice(before))
      this.fail(op, c, res.status, `logged an error: ${line}`, "");
    return { status: res.status, text };
  }

  /** A password change or a fresh sign-in hands back new tokens (and ends the old session): carry on with them. */
  private adopt(who: Who, status: number, text: string) {
    if (status !== 200 || !text.includes('"access_token"')) return;
    const actor =
      who === "owner"
        ? this.world.owner
        : who === "admin"
          ? this.world.admin
          : who === "other"
            ? this.world.other
            : null;
    const token = (JSON.parse(text) as { access_token?: unknown }).access_token;
    if (actor !== null && typeof token === "string") actor.token = token;
  }

  private fail(op: string, c: Case, status: number, problem: string, body: string) {
    this.out.failures.push({ op, label: c.label, who: c.who, status, problem, body: body.slice(0, 300) });
  }

  private check(op: string, c: Case, res: Response, text: string) {
    const s = res.status;
    if (s >= 500 && DESIGNED_503[op]?.(s, text) === true) return;
    if (s >= 500) this.fail(op, c, s, "server error", text);
    if (c.who !== "owner" && text.includes(this.world.marker)) {
      this.fail(op, c, s, "another user's private data in the answer", text);
    }
    if (s >= 400 && s !== 405) {
      const type = res.headers.get("Content-Type") ?? "";
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      if (!type.startsWith("application/json") || body === null || typeof body !== "object") {
        this.fail(op, c, s, `error is not a JSON object (${type})`, text);
      } else if (s === 429 && "error" in body) {
        // The per-IP limiter's slowapi shape.
      } else if (!("detail" in body)) {
        this.fail(op, c, s, "error without `detail`", text);
      } else if (s === 422 && Array.isArray(body.detail)) {
        for (const d of body.detail as unknown[]) {
          const e = d as Record<string, unknown>;
          if (typeof e?.msg !== "string" || typeof e.type !== "string" || !Array.isArray(e.loc)) {
            this.fail(op, c, s, "422 detail item without type/loc/msg", text);
            break;
          }
        }
      } else if (typeof body.detail !== "string" && s !== 422) {
        this.fail(op, c, s, "`detail` is not a string", text);
      }
    }
    if (s === 429) return;
    if (c.expect !== undefined && !c.expect.includes(s)) {
      this.fail(op, c, s, `expected ${c.expect.join(" or ")}`, text);
    }
    if (c.denied !== undefined && !c.denied.includes(s)) {
      this.fail(
        op,
        c,
        s,
        `another user's resource answered unlike a missing one (${c.denied.join(" or ")})`,
        text,
      );
    }
  }

  /**
   * Every session still works. An expired access token is renewed by signing in again; when an account can no
   * longer sign in (its password changed, it was merged away) the world starts over. True when anything changed.
   */
  async ensureWorld(): Promise<"same" | "renewed" | "rebuilt"> {
    const w = this.world;
    const actors = [w.owner, w.other, w.admin];
    const probes = await Promise.all(actors.map((a) => api("/v1/auth/me", { token: a.token })));
    if (probes.every((r) => r.status === 200)) return "same";
    try {
      for (const [i, a] of actors.entries()) {
        if (probes[i]?.status === 200) continue;
        a.token = (await login(a.email, a.password)).token;
      }
      const again = await Promise.all(actors.map((a) => api("/v1/auth/me", { token: a.token })));
      if (again.every((r) => r.status === 200)) return "renewed";
    } catch {
      // Fall through: the account cannot sign in any more.
    }
    this.out.rebuilds++;
    this.world = await buildWorld(this.place);
    return "rebuilt";
  }

  // ---- cases -----------------------------------------------------------------------------------------------

  async cases(op: Operation): Promise<Case[]> {
    const w = this.world;
    const rng = this.rng;
    const path = concretePath(op, w);
    const query = validQuery(op, rng);
    const bodyValue = validBody(op, rng, w);
    const json = bodyValue === undefined ? undefined : JSON.stringify(bodyValue);
    const self: Who = op.role === null ? "owner" : "admin";
    const upload = await rawUpload(op.key);
    const base = {
      method: op.method,
      path,
      query,
      ...(json === undefined ? {} : { body: json, contentType: "application/json" }),
      ...(upload ?? {}),
    };
    const fixed: Case[] = [];
    const sampled: Case[] = [];

    // Who may call it.
    if (op.auth === "bearerAuth") {
      fixed.push({ ...base, label: "no token", who: "anon", expect: [401] });
      fixed.push({ ...base, label: "forged token", who: "garbage", expect: [401] });
    } else {
      fixed.push({ ...base, label: "anonymous", who: "anon" });
    }
    if (op.role !== null) fixed.push({ ...base, label: "not a moderator", who: "owner", expect: [404] });
    if (op.auth === "refreshCookie") {
      // The session cookie and its CSRF double-submit: forged, missing, mismatched, oversized, then the real one.
      const jar = w.owner.client.cookies;
      const real = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
      const csrf = jar.get("csrf_token") ?? "";
      const cookie = (label: string, headers: Record<string, string>, expect?: number[]) =>
        fixed.push({ ...base, label, who: "anon", headers, ...(expect === undefined ? {} : { expect }) });
      // Signing out with a session that is already gone still clears the cookies: 204.
      const dead = op.path.endsWith("/logout") ? [204] : [401];
      cookie(
        "forged session cookie",
        { Cookie: "refresh_token=abc.def; csrf_token=x", "X-CSRF-Token": "x" },
        dead,
      );
      cookie("no CSRF header", { Cookie: real }, [403]);
      cookie("wrong CSRF header", { Cookie: real, "X-CSRF-Token": `${csrf}x` }, [403]);
      cookie(
        "unicode cookie",
        { Cookie: "refresh_token=%F0%9F%92%AA%00; csrf_token=%00", "X-CSRF-Token": "%00" },
        [...dead, 403],
      );
      cookie(
        "huge cookie",
        { Cookie: `refresh_token=${"a".repeat(8000)}; csrf_token=y`, "X-CSRF-Token": "y" },
        dead,
      );
      cookie("the real cookie", { Cookie: real, "X-CSRF-Token": csrf });
    }
    // A method no route answers at this path (GET /v1/habits/order would be the habit "order", a 422).
    const wrong = ["GET", "POST", "PUT", "PATCH", "DELETE"].find(
      (m) => !ROUTES.some(([method, re]) => method === m && re.test(path)),
    );
    if (wrong !== undefined) {
      const head = { method: wrong, path, query, label: `${wrong} instead`, who: self, expect: [405] };
      fixed.push(wrong === "GET" ? head : { ...base, ...head });
    }

    // The JSON body.
    if (op.body !== null) {
      const schema = op.body;
      const raw = (label: string, body: string, contentType: string | null, want?: number[]): Case => {
        const expect = sized(body, path, want);
        return { ...base, label, who: self, body, contentType, ...(expect === undefined ? {} : { expect }) };
      };
      fixed.push(raw("malformed JSON", '{"a":', "application/json", [422]));
      // A UTF-8 BOM is dropped when the body is decoded, so it is accepted like the plain body.
      fixed.push(raw("JSON with a BOM", `\uFEFF${json ?? "{}"}`, "application/json"));
      fixed.push(raw("trailing garbage", `${json ?? "{}"}xyz`, "application/json", [422]));
      fixed.push(raw("text/plain", json ?? "{}", "text/plain", [422]));
      fixed.push(raw("form encoded", "a=1&b=2", "application/x-www-form-urlencoded", [422]));
      fixed.push(raw("no Content-Type", json ?? "{}", null));
      if (op.bodyRequired) fixed.push(raw("empty body", "", "application/json", [422]));
      fixed.push(raw("over the body limit", " ".repeat(limitFor(path) + 1), "application/json", [413]));
      for (const v of [null, [], "x", 1, true]) {
        const expect = conforms(schema, v) ? undefined : [422];
        fixed.push(raw(`body ${JSON.stringify(v)}`, JSON.stringify(v), "application/json", expect));
      }
      // Every bound at once, and every date at one extreme at once.
      for (const mode of VARIANTS) {
        const v = override(op, valid(schema, rng, "", mode), w);
        fixed.push(
          raw(
            `all fields ${mode}`,
            JSON.stringify(v),
            "application/json",
            conforms(schema, v) ? undefined : [422],
          ),
        );
      }
      // Bodies the schema accepts, every field at a random edge at once (start after end, min above max, ...).
      for (let i = 0; i < (FULL ? RANDOM_FULL : RANDOM); i++) {
        const v = override(op, randomValid(schema, rng), w);
        sampled.push(
          raw(
            `random valid #${i}`,
            JSON.stringify(v),
            "application/json",
            conforms(schema, v) ? undefined : [422],
          ),
        );
      }
      const extra = `{"__proto__":{"role":"admin","is_admin":true},"constructor":{"prototype":{"x":1}},"zz_unknown":1,${(json ?? "{}").slice(1)}`;
      fixed.push(raw("unknown fields and __proto__", extra, "application/json"));
      fixed.push(
        raw("deep nesting", `${"[".repeat(20_000)}${"]".repeat(20_000)}`, "application/json", [422]),
      );

      const valid0 = (bodyValue ?? {}) as Record<string, unknown>;
      for (const [field, fs] of fieldsOf(schema)) {
        const element = fieldElement(fs, rng);
        for (const [name, v] of hostileValues(fs, rng, element)) {
          const body = { ...valid0, [field]: v };
          const expect = conforms(schema, body) ? undefined : [422];
          const text = JSON.stringify(body);
          sampled.push(raw(`${field} = ${name}`, text, "application/json", expect));
        }
        for (const [name, lit] of [
          ["1e999", "1e999"],
          ["-1e999", "-1e999"],
        ] as const) {
          const body = JSON.stringify({ ...valid0, [field]: 7.123456789 }).replace("7.123456789", lit);
          sampled.push(raw(`${field} = ${name}`, body, "application/json"));
        }
        if ((resolve(schema).required ?? []).includes(field)) {
          const { [field]: _, ...rest } = valid0;
          sampled.push(raw(`${field} missing`, JSON.stringify(rest), "application/json", [422]));
        }
        // One level down: the first element of an array of objects, or a nested object.
        const inner = nestedObject(fs);
        if (inner !== null) {
          const child = valid(inner, rng, field) as Record<string, unknown>;
          const isArray =
            (resolve(fs).type ?? "") === "array" || resolve(fs).anyOf?.some((b) => b.type === "array");
          for (const [sub, ss] of fieldsOf(inner)) {
            for (const [name, v] of hostileValues(ss, rng, fieldElement(ss, rng))) {
              if (name === "10k array" || name === "huge string") continue;
              const nested = { ...child, [sub]: v };
              const body = { ...valid0, [field]: isArray ? [nested] : nested };
              const expect = conforms(schema, body) ? undefined : [422];
              sampled.push(
                raw(`${field}.${sub} = ${name}`, JSON.stringify(body), "application/json", expect),
              );
            }
          }
        }
      }
    } else if (RAW_BODY.has(op.key)) {
      const raw = (label: string, body: string | Uint8Array, contentType: string | null, expect?: number[]) =>
        fixed.push({
          ...base,
          label,
          who: "owner",
          body,
          contentType,
          ...(expect === undefined ? {} : { expect }),
        });
      raw("empty", "", null);
      raw("JSON", "{}", "application/json");
      raw(
        "garbage multipart",
        '--x\r\nContent-Disposition: form-data; name="file"\r\n\r\nabc',
        "multipart/form-data; boundary=x",
      );
      raw("multipart without boundary", "abc", "multipart/form-data");
      raw(
        "multipart, unterminated",
        '--x\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\n\r\na,b\n1,2',
        "multipart/form-data; boundary=x",
      );
      raw("binary", new Uint8Array([0, 1, 2, 255, 254, 0, 0]), "application/octet-stream");
      raw("image/jpeg header only", new Uint8Array([0xff, 0xd8, 0xff]), "image/jpeg");
      raw("over the body limit", new Uint8Array(limitFor(path) + 1), "application/octet-stream", [413]);
    } else if (op.method !== "GET") {
      fixed.push({
        ...base,
        label: "unexpected body",
        who: self,
        body: '{"x":1}',
        contentType: "application/json",
      });
    }

    // Query parameters.
    for (const p of op.params) {
      if (p.in !== "query") continue;
      const rest = query.filter(([k]) => k !== p.name);
      for (const [name, v] of hostileStrings(rng)) {
        const expect = conformsParam(p.schema, v) ? undefined : [422];
        sampled.push({
          ...base,
          label: `?${p.name}=${name}`,
          who: self,
          query: [...rest, [p.name, v]],
          ...(expect ? { expect } : {}),
        });
      }
      const one = query.find(([k]) => k === p.name)?.[1] ?? "1";
      sampled.push({
        ...base,
        label: `?${p.name} twice`,
        who: self,
        query: [...rest, [p.name, one], [p.name, one]],
        expect: [422],
      });
      if (!p.required) sampled.push({ ...base, label: `?${p.name} absent`, who: self, query: rest });
      else sampled.push({ ...base, label: `?${p.name} missing`, who: self, query: rest, expect: [422] });
    }
    sampled.push({
      ...base,
      label: "unknown query parameter",
      who: self,
      query: [...query, ["zz_unknown", "1"]],
    });

    // Path parameters.
    for (const p of op.params) {
      if (p.in !== "path") continue;
      for (const [name, v] of hostileStrings(rng)) {
        if (v === "" || v === "..") continue;
        const expect = conformsParam(p.schema, v) ? undefined : [404, 422];
        sampled.push({
          ...base,
          label: `{${p.name}} = ${name}`,
          who: self,
          path: concretePath(op, w, { [p.name]: v }),
          ...(expect ? { expect } : {}),
        });
      }
    }

    const picked = FULL ? sampled : rng.sample(sampled, SAMPLE);
    // The valid request last: it may delete what the others aim at.
    return [...fixed, ...picked, { ...base, label: "valid", who: self }];
  }

  async run(op: Operation): Promise<void> {
    for (const c of await this.cases(op)) {
      this.lastCase = this.thisCase;
      this.thisCase = `${op.key} ${c.label}`;
      const pending = this.out.failures.length;
      const { status } = await this.send(op.key, c);
      // A case that ended a session (or the account), or an access token that expired on the moving clock.
      if (status === 401 && c.who !== "anon" && c.who !== "garbage") {
        const state = await this.ensureWorld();
        if (state === "rebuilt") this.out.notes.push(`${op.key}: ${c.label} [${this.lastCase}]`);
        // Renewed: ask again with the new token. Rebuilt: the case's ids belong to a world that is gone.
        if (state !== "same") this.out.failures.length = pending;
        if (state === "renewed") await this.send(op.key, c);
      }
    }
    await this.ensureWorld();
  }
}

function fieldElement(s: Schema, rng: Rng): unknown {
  const r = resolve(s);
  const arr = r.type === "array" ? r : r.anyOf?.map(resolve).find((b) => b.type === "array");
  return arr?.items === undefined ? undefined : valid(arr.items, rng);
}

function nestedObject(s: Schema): Schema | null {
  const r = resolve(s);
  const branches = r.anyOf?.map(resolve) ?? [r];
  for (const b of branches) {
    if (b.type === "object" && b.properties !== undefined) return b;
    if (b.type === "array" && b.items !== undefined) {
      const it = resolve(b.items);
      if (it.type === "object" && it.properties !== undefined) return it;
    }
  }
  return null;
}

export function summary(out: Outcome): string {
  const lines: string[] = [];
  const byKey = new Map<string, Failure[]>();
  for (const f of out.failures) {
    const k = `${f.op} | ${f.problem.split(":")[0]} | ${f.status}`;
    const list = byKey.get(k) ?? [];
    list.push(f);
    byKey.set(k, list);
  }
  for (const [k, fs] of byKey) {
    const first = fs[0];
    lines.push(
      `${k} x${fs.length}: [${first?.who}] ${first?.label} -> ${first?.problem.slice(0, 200)} ${first?.body ?? ""}`,
    );
  }
  return lines.join("\n");
}

export { decoder };

/**
 * Where and when each shard runs: the owner's time zone and week start, and the server clock. One shard per
 * place, so CI covers the date line (+14:00 on New Year's Day, -12:00 on a leap day) and a DST night as well as
 * the real time in UTC.
 */
export const PLACES: readonly Place[] = [
  HOME,
  { timezone: "Pacific/Kiritimati", weekStartsOn: 6, clock: Date.UTC(2026, 11, 31, 10, 30) },
  { timezone: "Etc/GMT+12", weekStartsOn: 0, clock: Date.UTC(2028, 1, 29, 23, 0) },
  { timezone: "Europe/London", weekStartsOn: 3, clock: Date.UTC(2026, 2, 29, 0, 30) },
];

/** Runs shard `index` of `PLACES.length`: every operation in FULL mode, otherwise its share of them. */
export async function runShard(index: number): Promise<Outcome> {
  const place = PLACES[index] ?? HOME;
  const f = new Fuzzer(SEED + index, place);
  await f.setup();
  const ops = operations()
    .filter((op) => ONLY === "" || op.key.includes(ONLY))
    .filter((_, i) => FULL || i % PLACES.length === index)
    // Deletes last, so they do not take away what the other operations aim at.
    .sort((a, b) => Number(a.method === "DELETE") - Number(b.method === "DELETE"));
  for (const [i, op] of ops.entries()) {
    // A fresh world now and then, so state the earlier operations left (archived, paused, deleted, private) does
    // not keep the later ones from their success paths.
    if (i > 0 && i % 20 === 0) f.world = await buildWorld(place);
    await f.run(op);
  }
  return f.out;
}

/** Operations no request reached a success on: where the fuzzer only ever saw the validation layer. */
export function unreached(out: Outcome): string[] {
  return [...out.statuses]
    .filter(([, counts]) => ![...counts.keys()].some((s) => s >= 200 && s < 400))
    .map(([op, counts]) => `${op} (${[...counts].map(([s, n]) => `${s}x${n}`).join(" ")})`);
}

/** What a shard did, for the log: its size, why it started over, where it never got past validation. */
export function report(index: number, out: Outcome): string {
  const notes = out.notes.length === 0 ? "" : ` (${out.notes.join("; ")})`;
  return [
    `fuzz shard ${index}: ${out.requests} requests, ${out.rebuilds} rebuilds${notes}`,
    `never a success:\n${unreached(out).join("\n")}`,
    summary(out),
  ].join("\n");
}
