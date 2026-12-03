/**
 * Rate limiting (DESIGN.md §7, spec/core.md §2.3).
 *
 * - Per-IP minute limits (slowapi in Python): the Workers Rate Limiting binding, keyed `${route}:${ip}`, so the
 *   limit is per endpoint per IP like slowapi's. No storage writes.
 * - Per-user buckets (`enforce()` in Python): a `rate_counters` row UPSERTed as the first statement of the guarded
 *   write batch. Every guarded write is predicated on `underLimit(...)`, so a rejected call commits only the counter
 *   (Python also counts rejected calls); the handler then turns `count > limit` into the 429.
 */
import { eq, type SQL, sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import type { Db } from "../db/client.ts";
import { rateCounters } from "../db/schema/index.ts";
import { loadConfig } from "../env.ts";
import { ipRateLimited, slowDown } from "./errors.ts";
import { clientIp } from "./http.ts";

/** Rate Limiting binding names declared in wrangler.jsonc, with the limit each enforces (for the 429 text). */
export const IP_LIMITS = {
  RL_SIGNUP: 5,
  RL_LOGIN: 10,
  RL_MFA: 10,
  RL_PWMAIL: 3,
  RL_30: 30,
} as const satisfies Partial<Record<keyof Env, number>>;
export type IpLimitBinding = keyof typeof IP_LIMITS;

const HEXTET = /^[0-9a-f]{1,4}$/i;

/**
 * The subject a per-IP limit counts. An IPv6 host is normally given a whole /64, so it can rotate through 2^64
 * addresses and never meet a limit keyed on the full address: IPv6 is counted per /64 (`2001:db8:a:b::/64`).
 * IPv4 and IPv4-mapped IPv6 count the IPv4 address; anything that does not parse is counted as given.
 */
export function ipSubject(ip: string): string {
  if (!ip.includes(":")) return ip;
  const addr = ip.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  if (mapped?.[1] !== undefined) return mapped[1];
  const halves = addr.split("::");
  if (halves.length > 2) return ip;
  const groups = (part: string | undefined): string[] | null => {
    if (part === undefined || part === "") return [];
    const out: string[] = [];
    for (const g of part.split(":")) {
      // An embedded IPv4 tail (`::ffff:1.2.3.4`, `64:ff9b::1.2.3.4`) fills the last two groups.
      if (g.includes(".")) out.push("0", "0");
      else if (HEXTET.test(g)) out.push(g);
      else return null;
    }
    return out;
  };
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  if (head === null || tail === null) return ip;
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return ip;
  const full = [...head, ...Array<string>(halves.length === 1 ? 0 : fill).fill("0"), ...tail];
  return `${full
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16))
    .join(":")}::/64`;
}

/**
 * Per-IP per-minute limit for one route. `route` names the endpoint (slowapi keys per route function), so two
 * routes sharing a binding still get separate counters. IPv6 callers are counted per /64 (`ipSubject`). A request
 * with no client IP shares the `unknown` key.
 * Skipped when development sets `IP_LIMITS_OFF=1`, so the app's end-to-end suite can make an account per test;
 * the config gate refuses that flag in every other environment.
 */
export function ipRateLimit(binding: IpLimitBinding, route: string): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const cfg = loadConfig(c.env);
    if (cfg.ok && cfg.config.ipLimitsOff) return next();
    const ip = clientIp(c.req);
    const { success } = await c.env[binding].limit({
      key: `${route}:${ip === null ? "unknown" : ipSubject(ip)}`,
    });
    if (!success) throw ipRateLimited(IP_LIMITS[binding]);
    await next();
  };
}

/** Per-user rate counter key, `limit:{bucket}:{subject}` as in Python. */
export const bucketKey = (bucket: string, subject: string) => `limit:${bucket}:${subject}`;

/** Start of the fixed window containing `now` (aligned to multiples of the window, like slowapi's limiter). */
export const windowStart = (now: number, windowSec: number) => now - (now % (windowSec * 1000));

/**
 * Statement 0 of a guarded batch: bumps the counter for the current window by `by` (resetting it when the window
 * moved on) and returns `[{ count }]`. Pass its result to `assertUnderLimit`.
 */
export function counterUpsert(db: Db, key: string, windowSec: number, now: number, by = 1) {
  return db
    .insert(rateCounters)
    .values({ key, windowStart: windowStart(now, windowSec), count: by })
    .onConflictDoUpdate({
      target: rateCounters.key,
      set: {
        count: sql`CASE WHEN ${rateCounters.windowStart} = excluded.window_start THEN ${rateCounters.count} + ${by} ELSE ${by} END`,
        windowStart: sql`excluded.window_start`,
      },
    })
    .returning({ count: rateCounters.count });
}

/** A counter's row, to read how much of a bucket that counts amounts (not calls) its window has used. */
export const counterRow = (db: Db, key: string) =>
  db
    .select({ count: rateCounters.count, windowStart: rateCounters.windowStart })
    .from(rateCounters)
    .where(eq(rateCounters.key, key));

/** How much of `b` the counter `row` has used in the window containing `now`: 0 once the window moved on. */
export const counterUsed = (
  row: { count: number; windowStart: number } | undefined,
  b: Bucket,
  now: number,
) => (row !== undefined && row.windowStart === windowStart(now, b.windowSec) ? row.count : 0);

/** Predicate for every guarded write in the same batch: true while the counter is within the limit. */
export function underLimit(key: string, limit: number): SQL {
  return sql`(SELECT count FROM rate_counters WHERE key = ${key}) <= ${limit}`;
}

/** Throws the per-user 429 (`Slow down - try again in a little while.`) when the counter went over the limit. */
export function assertUnderLimit(rows: readonly { count: number }[], limit: number): void {
  const count = rows[0]?.count ?? 0;
  if (count > limit) throw slowDown();
}

/** A per-user bucket: name, limit and window, as in the spec/core.md §2.3 B table. */
export interface Bucket {
  readonly bucket: string;
  readonly limit: number;
  readonly windowSec: number;
}

/** The `enforce()` buckets (spec/core.md §2.3 B). `search` uses the RL_SEARCH binding instead. */
export const BUCKETS = {
  bodyPhoto: { bucket: "body-photo", limit: 60, windowSec: 3600 },
  workoutWrite: { bucket: "workout-write", limit: 240, windowSec: 3600 },
  importFile: { bucket: "import_file", limit: 30, windowSec: 3600 },
  pause: { bucket: "pause", limit: 20, windowSec: 86400 },
  buddyInvite: { bucket: "buddy-invite", limit: 10, windowSec: 86400 },
  encourage: { bucket: "encourage", limit: 20, windowSec: 86400 },
  groupCreate: { bucket: "group-create", limit: 5, windowSec: 3600 },
  groupJoin: { bucket: "group-join", limit: 20, windowSec: 3600 },
  challengeCreate: { bucket: "challenge-create", limit: 10, windowSec: 3600 },
  assignPlan: { bucket: "assign-plan", limit: 20, windowSec: 86400 },
  announce: { bucket: "announce", limit: 5, windowSec: 86400 },
  pushTest: { bucket: "push-test", limit: 5, windowSec: 600 },
  follow: { bucket: "follow", limit: 60, windowSec: 3600 },
  kudos: { bucket: "kudos", limit: 300, windowSec: 3600 },
  comment: { bucket: "comment", limit: 30, windowSec: 3600 },
  report: { bucket: "report", limit: 20, windowSec: 3600 },
  calendarRotate: { bucket: "calendar_rotate", limit: 10, windowSec: 3600 },
  export: { bucket: "export", limit: 20, windowSec: 3600 },
  import: { bucket: "import", limit: 5, windowSec: 3600 },
  importHabits: { bucket: "import_habits", limit: 20, windowSec: 3600 },
  // Days habit imports write per account a day: a count of days, not of calls. Each day is about three rows
  // written against the 100,000 a day the whole account shares on Free (src/lib/plan.ts), so importing again and
  // again can't spend it for everyone.
  importHabitDays: { bucket: "import_habit_days", limit: 5000, windowSec: 86400 },
  // Email codes at sign-in, per account, whether a sign-in or a resend mailed them: on top of the one-minute
  // cooldown on each pending sign-in, five an hour and ten a day. Over either, both answer the per-user 429. The
  // daily one is the sign-in's own, not `codeMailAccount`: anyone who knows an address can spend that one through
  // forgot-password, and sharing it let them block the owner's sign-in until midnight UTC.
  loginCodeResend: { bucket: "login-code-resend", limit: 5, windowSec: 3600 },
  loginCodeDaily: { bucket: "login-code-day", limit: 10, windowSec: 86400 },
  // Mailed codes (resend-verification, forgot-password, change-email), on top of the per-IP minute limit and
  // shared by the three routes: per recipient address (keyed by its HMAC, whether or not it has an account) and
  // per account. Over either, the route answers exactly as usual and sends nothing (src/modules/auth/service.ts).
  codeMailRecipient: { bucket: "code-mail-to", limit: 5, windowSec: 3600 },
  codeMailAccount: { bucket: "code-mail-account", limit: 10, windowSec: 86400 },
  // Every password change mails a security notice from the codes' share of the daily budget, and a change hands
  // back fresh tokens, so without a cap one account could loop it and leave no mail for anyone's sign-in code.
  // Wrong current passwords count too, which also bounds guessing with a stolen access token.
  passwordChange: { bucket: "password-change", limit: 10, windowSec: 86400 },
  // Security notices mailed per account a day (notifications `deliver`): they share the codes' reserve, so past
  // this they stay in the app and on push only. Codes are not counted here.
  securityNotice: { bucket: "security-notice", limit: 5, windowSec: 86400 },
} as const satisfies Record<string, Bucket>;

export interface CounterPlan<S> {
  readonly key: string;
  /** Put first in the batch (after the session guard, which `AuthedBatch.write` adds). */
  readonly counter: S;
  /** AND this into the WHERE of every guarded write in the batch. */
  readonly allowed: SQL;
  /** Call with the counter's result after the batch; throws the per-user 429. */
  check(rows: readonly { count: number }[]): void;
}

function plan(db: Db, key: string, limit: number, windowSec: number, now: number) {
  return {
    key,
    counter: counterUpsert(db, key, windowSec, now),
    allowed: underLimit(key, limit),
    check: (rows: readonly { count: number }[]) => assertUnderLimit(rows, limit),
  } satisfies CounterPlan<ReturnType<typeof counterUpsert>>;
}

/** Everything a handler needs for one bucket and subject (usually the user id; `announce` uses the group id). */
export const perUser = (db: Db, b: Bucket, subject: string, now: number) =>
  plan(db, bucketKey(b.bucket, subject), b.limit, b.windowSec, now);

/** Calendar feed: 120 fetches per hour per token, keyed `cal:<token_hash>` (DESIGN.md §7). */
export const CALENDAR_FEED = { limit: 120, windowSec: 3600 } as const;

/**
 * `counterUpsert` that only counts while `when` holds: no row is written, and no `{ count }` returned, otherwise.
 * The INSERT ... SELECT needs its WHERE for SQLite to read the ON CONFLICT clause as the upsert's.
 */
export const counterUpsertWhenSql = (key: string, windowSec: number, now: number, when: SQL) =>
  sql`INSERT INTO rate_counters (key, window_start, count) SELECT ${key}, ${windowStart(now, windowSec)}, 1 WHERE ${when}
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN rate_counters.window_start = excluded.window_start THEN rate_counters.count + 1 ELSE 1 END,
      window_start = excluded.window_start
    RETURNING count`;

/**
 * The feed's counter, written only `when` the token opens a feed: the route is anonymous, so counting every
 * made-up token wrote a fresh row (three with its indexes) per request against D1's daily rows-written quota.
 */
export const calendarFeedCounter = (db: Db, tokenHash: string, now: number, when: SQL = sql`1`) => {
  const key = `cal:${tokenHash}`;
  return {
    key,
    counter: db.all<{ count: number }>(counterUpsertWhenSql(key, CALENDAR_FEED.windowSec, now, when)),
    allowed: underLimit(key, CALENDAR_FEED.limit),
    check: (rows: readonly { count: number }[]) => assertUnderLimit(rows, CALENDAR_FEED.limit),
  };
};
