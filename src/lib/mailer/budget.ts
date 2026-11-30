/**
 * The daily send budget. Brevo's free plan sends 300 messages a day for everything: sign-in codes, resets,
 * reminders, digests, backup notes and error alerts. Every send first claims a slot on one `rate_counters` row
 * (`mail:day`, a UTC day window, which is when Brevo's daily quota resets). Essential mail (codes and security
 * notices) may use the whole limit; everything else stops `reserve` short of it, so a busy reminder hour can never
 * leave someone unable to get a sign-in or reset code.
 *
 * The claim is one atomic statement: the counter moves only when the slot is granted, so concurrent invocations
 * can never overshoot the limit between them. `MAIL_DAILY_LIMIT` and `MAIL_DAILY_RESERVE` set the two numbers.
 */
import { sql } from "drizzle-orm";
import { runBatch } from "../../db/batch.ts";
import type { Db } from "../../db/client.ts";
import { windowStart } from "../ratelimit.ts";

/** `essential`: sign-in, verification, reset and email-change codes and security notices. `bulk`: the rest. */
export type MailClass = "essential" | "bulk";

export const MAIL_DAY_KEY = "mail:day";
const DAY_SECONDS = 86_400;

export interface MailBudget {
  readonly db: Db;
  readonly now: () => number;
  /** Messages a UTC day may send in all (`MAIL_DAILY_LIMIT`). */
  readonly limit: number;
  /** Slots kept back for essential mail (`MAIL_DAILY_RESERVE`); bulk mail stops at `limit - reserve`. */
  readonly reserve: number;
}

/** The highest count a message of `kind` may bring the day's counter to. */
export const capFor = (b: Pick<MailBudget, "limit" | "reserve">, kind: MailClass) =>
  kind === "essential" ? b.limit : b.limit - b.reserve;

/**
 * Bumps the day's counter only while it is under `cap` (a new day starts again at 1). An empty RETURNING means the
 * slot was refused. `INSERT ... VALUES` always succeeds for a new day, which is why the config gate keeps
 * `limit - reserve` at 1 or more.
 */
export const claimSlot = (db: Db, day: number, cap: number) =>
  db.run(sql`INSERT INTO rate_counters (key, window_start, count) VALUES (${MAIL_DAY_KEY}, ${day}, 1)
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN window_start = excluded.window_start THEN count + 1 ELSE 1 END,
      window_start = excluded.window_start
    WHERE window_start <> excluded.window_start OR count < ${cap}
    RETURNING count`);

/** Claims one slot for a message of `kind`. True when it may be sent. */
export async function claimMailSlot(b: MailBudget, kind: MailClass): Promise<boolean> {
  const [res] = await runBatch(b.db, [claimSlot(b.db, windowStart(b.now(), DAY_SECONDS), capFor(b, kind))]);
  return (res?.results ?? []).length > 0;
}
