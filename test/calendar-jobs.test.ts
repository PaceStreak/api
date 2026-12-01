/**
 * Hour-matched jobs on the calendar's hard days: every person hears from a reminder, a nudge or the evening summary
 * exactly once per local day, in any zone, on the days a clock springs forward (the chosen hour never happens) or
 * falls back (it happens twice). The cron's quarter-hour ticks (minutes 2, 17, 32 and 47 UTC) are replayed across
 * each transition with the fixed clock.
 */
import { inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { notificationPreferences, notifications } from "../src/db/schema/index.ts";
import { localParts } from "../src/lib/time.ts";
import { useFixedClock } from "./fixtures/clock.ts";
import { testDb } from "./fixtures/db.ts";
import { person, setProfile } from "./fixtures/game.ts";
import { api, jsonOf } from "./fixtures/http.ts";
import { runFor } from "./jobs/helpers.ts";

const HOUR = 3_600_000;

/** Every quarter tick (minutes 2, 17, 32, 47 UTC) from `from` up to `to`. */
function ticks(from: number, to: number): number[] {
  const out: number[] = [];
  const start = Math.floor(from / HOUR) * HOUR;
  for (let h = start; h < to; h += HOUR)
    for (const m of [2, 17, 32, 47])
      if (h + m * 60_000 >= from && h + m * 60_000 < to) out.push(h + m * 60_000);
  return out;
}

async function dedupeKeys(ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await testDb()
    .db.select({ key: notifications.dedupeKey })
    .from(notifications)
    .where(inArray(notifications.id, [...ids]));
  return rows.map((r) => r.key ?? "");
}

/** Runs `job` at every tick of the window and returns the dedupe keys of the notes `userId` got, in order. */
async function replay(job: "habits" | "habit_summary" | "nudges", userId: string, from: number, to: number) {
  const clock = useFixedClock(from);
  const keys: string[] = [];
  for (const t of ticks(from, to)) {
    clock.set(t);
    keys.push(...(await dedupeKeys(await runFor(job, userId))));
  }
  return keys;
}

interface Case {
  name: string;
  tz: string;
  /** The local date under test. */
  day: string;
  hour: number;
}

/**
 * The UTC window replayed: from an hour before the local day reaches `hour - 1` (or before the day starts, for
 * midnight) to six hours later, which covers the chosen hour however often it happens that day. Nothing else in the
 * day can match the hour, so a wider window would only be slower.
 */
function windowOf(c: Case): [number, number] {
  const scan = Date.parse(`${c.day}T00:00:00Z`) - 16 * HOUR;
  for (let t = scan; t < scan + 56 * HOUR; t += 15 * 60_000) {
    const p = localParts(t, c.tz);
    if (p.date === c.day && (c.hour === 0 || p.hour >= c.hour - 1)) return [t - HOUR, t + 5 * HOUR];
  }
  throw new Error(`no window for ${c.name}`);
}

const CASES: Case[] = [
  // Spring forward: the hour does not exist that day.
  { name: "New York spring forward, 02:00 skipped", tz: "America/New_York", day: "2026-03-08", hour: 2 },
  { name: "London spring forward, 01:00 skipped", tz: "Europe/London", day: "2026-03-29", hour: 1 },
  { name: "St John's spring forward, 02:00 skipped", tz: "America/St_Johns", day: "2026-03-08", hour: 2 },
  { name: "Sydney spring forward, 02:00 skipped", tz: "Australia/Sydney", day: "2026-10-04", hour: 2 },
  { name: "Auckland spring forward, 02:00 skipped", tz: "Pacific/Auckland", day: "2026-09-27", hour: 2 },
  { name: "Santiago spring forward, midnight skipped", tz: "America/Santiago", day: "2026-09-06", hour: 0 },
  { name: "Havana spring forward, midnight skipped", tz: "America/Havana", day: "2026-03-08", hour: 0 },
  {
    name: "Lord Howe half-hour spring forward, 02:00",
    tz: "Australia/Lord_Howe",
    day: "2026-10-04",
    hour: 2,
  },
  // Fall back: the hour happens twice.
  { name: "New York fall back, 01:00 twice", tz: "America/New_York", day: "2026-11-01", hour: 1 },
  { name: "London fall back, 01:00 twice", tz: "Europe/London", day: "2026-10-25", hour: 1 },
  { name: "Sydney fall back, 02:00 twice", tz: "Australia/Sydney", day: "2026-04-05", hour: 2 },
  { name: "Lord Howe half-hour fall back, 01:00", tz: "Australia/Lord_Howe", day: "2026-04-05", hour: 1 },
  { name: "Santiago fall back, 23:00 twice", tz: "America/Santiago", day: "2026-04-04", hour: 23 },
  { name: "St John's fall back, 01:00 twice", tz: "America/St_Johns", day: "2026-11-01", hour: 1 },
  // Ordinary days at the edges of the offset range, and the odd offsets.
  { name: "Kiritimati (+14) at midnight", tz: "Pacific/Kiritimati", day: "2026-12-31", hour: 0 },
  { name: "Pago Pago (-11) at 23:00", tz: "Pacific/Pago_Pago", day: "2026-12-31", hour: 23 },
  { name: "Kolkata (+5:30) at 07:00", tz: "Asia/Kolkata", day: "2027-01-01", hour: 7 },
  { name: "Kathmandu (+5:45) at 21:00", tz: "Asia/Kathmandu", day: "2028-02-29", hour: 21 },
  { name: "Sao Paulo (no DST) at 06:00", tz: "America/Sao_Paulo", day: "2026-11-01", hour: 6 },
];

describe("habit reminders fire once per local day, whatever the clock does", () => {
  it.each(CASES)("$name", async (c) => {
    const [from, to] = windowOf(c);
    useFixedClock(from - 24 * HOUR);
    const me = await person({ timezone: c.tz });
    const res = await api("/v1/habits", {
      token: me.token,
      json: { name: "Read", kind: "check", remind_hour: c.hour },
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const habit = await jsonOf<{ id: string }>(res);
    const keys = await replay("habits", me.userId, from, to);
    expect(keys.filter((k) => k === `habit:${habit.id}:${c.day}`)).toHaveLength(1);
    // Never a second note for any one day.
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("the evening habit summary fires once per local day", () => {
  it.each(CASES)("$name", async (c) => {
    const [from, to] = windowOf(c);
    useFixedClock(from - 24 * HOUR);
    const me = await person({ timezone: c.tz });
    const res = await api("/v1/habits", { token: me.token, json: { name: "Stretch", kind: "check" } });
    expect(res.status, await res.clone().text()).toBe(201);
    await testDb()
      .db.insert(notificationPreferences)
      .values({
        id: crypto.randomUUID(),
        userId: me.userId,
        habitSummaryHour: c.hour,
        createdAt: from,
        updatedAt: from,
      })
      .onConflictDoUpdate({ target: notificationPreferences.userId, set: { habitSummaryHour: c.hour } });
    const keys = await replay("habit_summary", me.userId, from, to);
    expect(keys.filter((k) => k === `habit-summary:${c.day}`)).toHaveLength(1);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("the training reminder fires once per local day", () => {
  it.each(CASES)("$name", async (c) => {
    const [from, to] = windowOf(c);
    useFixedClock(from - 24 * HOUR);
    const me = await person({ timezone: c.tz });
    // Every day planned, nothing logged and no streak at risk: the plain reminder is the one note.
    await setProfile(me.userId, { reminderHour: c.hour, reminderMode: "fixed", trainingDays: 127 });
    const keys = await replay("nudges", me.userId, from, to);
    expect(keys.filter((k) => k === `reminder:${c.day}`)).toHaveLength(1);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
