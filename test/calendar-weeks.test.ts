/**
 * Week verdicts on the calendar's hard days: every week start (0-6), changing it mid-week, the turn of the year
 * (ISO week-53 years such as 2026), leap days and month ends, and a person who moves time zone mid-week.
 */
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { workouts } from "../src/db/schema/index.ts";
import { isoWeek, isoWeekKey } from "../src/lib/isoweek.ts";
import { addDays, daysBetween, pyWeekday, seasonBounds, seasonId, weekStart } from "../src/lib/time.ts";
import { monthBounds } from "../src/modules/game/engine/views.ts";
import { computeChain, effectiveEnd, pauseEndFor } from "../src/modules/game/service.ts";
import { firstWeekTarget, viewHabit } from "../src/modules/habits/engine.ts";
import { login } from "./fixtures/auth.ts";
import { useFixedClock } from "./fixtures/clock.ts";
import { testDb } from "./fixtures/db.ts";
import { person, putWorkout, setProfile } from "./fixtures/game.ts";
import { api, jsonOf } from "./fixtures/http.ts";
import { person as profilePerson, uniqueHandle, upload } from "./fixtures/profile.ts";
import type { Json } from "./fixtures/training.ts";

const HOUR = 3_600_000;

describe("calendar arithmetic at year, month and leap boundaries", () => {
  it.each([
    // [date, ISO week key]
    ["2026-12-28", "2026-W53"],
    ["2026-12-31", "2026-W53"],
    ["2027-01-01", "2026-W53"],
    ["2027-01-03", "2026-W53"],
    ["2027-01-04", "2027-W01"],
    ["2020-12-31", "2020-W53"],
    ["2021-01-03", "2020-W53"],
    ["2024-12-30", "2025-W01"],
    ["2028-02-29", "2028-W09"],
    ["2032-12-31", "2032-W53"],
  ])("isoWeekKey(%s) = %s", (date, key) => {
    expect(isoWeekKey(date)).toBe(key);
  });

  it("ISO weeks are Monday-to-Sunday runs of 7 that number on from 1, through every year end 2020-2035", () => {
    for (let d = "2020-01-06"; d < "2035-12-31"; d = addDays(d, 7)) {
      const w = isoWeek(d);
      const next = isoWeek(addDays(d, 7));
      for (let i = 1; i < 7; i++) expect(isoWeek(addDays(d, i))).toEqual(w);
      expect(
        next.year === w.year ? next.week === w.week + 1 : next.week === 1 && next.year === w.year + 1,
      ).toBe(true);
    }
  });

  it.each([
    ["2028-02-28", 1, "2028-02-29"],
    ["2028-02-29", 1, "2028-03-01"],
    ["2027-02-28", 1, "2027-03-01"],
    ["2026-01-31", 1, "2026-02-01"],
    ["2026-04-30", 1, "2026-05-01"],
    ["2026-12-31", 1, "2027-01-01"],
    ["2027-01-01", -1, "2026-12-31"],
    ["2028-03-01", -1, "2028-02-29"],
    ["2100-02-28", 1, "2100-03-01"],
    ["2000-02-28", 1, "2000-02-29"],
  ])("addDays(%s, %i) = %s", (date, n, want) => {
    expect(addDays(date, n)).toBe(want);
    expect(daysBetween(date, want)).toBe(n);
  });

  it.each([
    ["2028-02", "2028-02-01", "2028-02-29"],
    ["2027-02", "2027-02-01", "2027-02-28"],
    ["2100-02", "2100-02-01", "2100-02-28"],
    ["2026-04", "2026-04-01", "2026-04-30"],
    ["2026-12", "2026-12-01", "2026-12-31"],
  ])("monthBounds(%s) = [%s, %s]", (month, first, last) => {
    expect(monthBounds(month)).toEqual([first, last]);
  });

  it.each([
    ["2026-12-31", "2026-Q4", "2026-10-01", "2026-12-31"],
    ["2027-01-01", "2027-Q1", "2027-01-01", "2027-03-31"],
    ["2028-02-29", "2028-Q1", "2028-01-01", "2028-03-31"],
    ["2026-06-30", "2026-Q2", "2026-04-01", "2026-06-30"],
  ])("seasonId(%s) = %s", (date, id, first, last) => {
    expect(seasonId(date)).toBe(id);
    expect(seasonBounds(id)).toEqual([first, last]);
  });

  it("weekStart is the latest day on or before the date with the chosen weekday, for every week start", () => {
    for (let wso = 0; wso < 7; wso++) {
      for (let d = "2026-12-20"; d <= "2027-01-12"; d = addDays(d, 1)) {
        const ws = weekStart(d, wso);
        expect(pyWeekday(ws)).toBe(wso);
        expect(daysBetween(ws, d)).toBeGreaterThanOrEqual(0);
        expect(daysBetween(ws, d)).toBeLessThan(7);
      }
    }
  });
});

/** Training days that keep a 3-day target across the turn of 2026 into 2027 (a 53-week ISO year), for a week start. */
describe("streaks across New Year's Eve for every week start", () => {
  it.each([0, 1, 2, 3, 4, 5, 6])("week_starts_on %i", (wso) => {
    // Three sessions in each of the six weeks around the year end, whichever weekday the week starts on.
    const today = "2027-01-20";
    const first = weekStart("2026-12-01", wso);
    const days: string[] = [];
    for (let w = first; w < weekStart(today, wso); w = addDays(w, 7))
      days.push(w, addDays(w, 2), addDays(w, 4));
    const r = computeChain(days, today, wso, () => 3);
    expect(r.weeks.at(-1)?.weekStart).toBe(weekStart(today, wso));
    expect(r.weeks.slice(0, -1).every((c) => c.status === "kept")).toBe(true);
    expect(r.current).toBe(r.weeks.length - 1);
    // The open week: days left run to the week's last day, inclusive of today (nothing logged today).
    expect(r.daysLeft).toBe(daysBetween(today, addDays(weekStart(today, wso), 6)) + 1);
  });

  it.each([0, 1, 2, 3, 4, 5, 6])("a leap-day week is judged whole, week_starts_on %i", (wso) => {
    const week = weekStart("2028-02-29", wso);
    // Every day of the week, the leap day among them, against a target of seven.
    const days = Array.from({ length: 7 }, (_, i) => addDays(week, i));
    expect(days).toContain("2028-02-29");
    const r = computeChain(days, addDays(week, 7), wso, () => 7);
    expect(r.weeks.find((c) => c.weekStart === week)).toMatchObject({ days: 7, status: "kept" });
    const short = computeChain(
      days.filter((d) => d !== "2028-02-29"),
      addDays(week, 7),
      wso,
      () => 7,
    );
    expect(short.weeks.find((c) => c.weekStart === week)).toMatchObject({ days: 6, status: "missed" });
  });
});

describe("pauses at month and year ends", () => {
  it.each([
    ["2026-12-31", "2027-01-01", "2026-12-31"],
    ["2028-03-01", "2028-02-29", null],
    ["2028-02-29", "2028-03-01", "2028-02-29"],
  ])("a pause from %s ended on %s ends the day before (%s)", (startsOn, today, want) => {
    expect(pauseEndFor({ startsOn, endsOn: null }, today)).toBe(want);
  });

  it("an open pause is capped at 84 days, across February in a leap year", () => {
    expect(effectiveEnd({ startsOn: "2028-01-15", endsOn: null })).toBe("2028-04-07");
    expect(effectiveEnd({ startsOn: "2027-01-15", endsOn: null })).toBe("2027-04-08");
  });
});

describe("habits across week starts and the year end", () => {
  it.each([0, 1, 2, 3, 4, 5, 6])(
    "a quit habit's clean run crosses New Year and Feb 29, week_starts_on %i",
    (wso) => {
      const v = viewHabit({
        kind: "quit",
        dailyGoal: null,
        weeklyTarget: 7,
        startedOn: "2027-12-30",
        logs: [{ day: "2028-01-02", amount: 1 }],
        today: "2028-03-01",
        weekStartsOn: wso,
        pausedDays: new Set(),
      });
      expect(v.lastSlip).toBe("2028-01-02");
      // 2028-01-03 .. 2028-03-01 inclusive, 29 days of February.
      expect(v.cleanRun).toBe(31 - 2 + 29 + 1);
      expect(v.bestCleanRun).toBe(v.cleanRun);
    },
  );

  it.each([0, 1, 2, 3, 4, 5, 6])(
    "a habit started mid-week asks only for the days left, week_starts_on %i",
    (wso) => {
      const startedOn = "2026-12-31";
      const week = weekStart(startedOn, wso);
      const left = 7 - daysBetween(week, startedOn);
      expect(firstWeekTarget(5, startedOn, week)).toBe(Math.min(5, left));
      expect(firstWeekTarget(5, startedOn, addDays(week, 7))).toBe(5);
    },
  );
});

describe("a wager survives a change of week start", () => {
  it("made on Monday weeks, kept in the Sunday week that holds it: won, and its freeze is paid", async () => {
    // Wednesday 2026-10-28: a wager on this (Monday) week, before its first session.
    useFixedClock(Date.UTC(2026, 9, 28, 9));
    const me = await person();
    const made = await api("/v1/me/wager", { token: me.token, json: { week: "this" } });
    expect(made.status, await made.clone().text()).toBe(201);
    expect((await jsonOf<Json>(made)).current).toMatchObject({ week_start: "2026-10-26", days: 4 });
    // Weeks now start on Sunday: the wagered days (Wednesday to Saturday) all sit in the week of 2026-10-25.
    await setProfile(me.userId, { weekStartsOn: 6 });
    for (const d of ["2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31"])
      await putWorkout(me.userId, { startedAt: Date.parse(`${d}T08:00:00Z`) });

    useFixedClock(Date.UTC(2026, 9, 31, 20));
    let token = (await login(me.email)).token;
    const sat = await jsonOf<Json>(await api("/v1/me/stats", { token }));
    expect(sat.wager.current).toMatchObject({ status: "won", days: 4 });

    // The next week: the wager is the last one, won, and its freeze was paid out.
    useFixedClock(Date.UTC(2026, 10, 2, 12));
    token = (await login(me.email)).token;
    const next = await jsonOf<Json>(await api("/v1/me/stats", { token }));
    expect(next.wager.last).toMatchObject({ status: "won" });
    expect(next.wager.freezes_available).toBe(1);
  });
});

describe("a traveller's week", () => {
  it.each([
    ["Pacific/Kiritimati", "Pacific/Pago_Pago"],
    ["Pacific/Pago_Pago", "Pacific/Kiritimati"],
    ["Asia/Kathmandu", "America/St_Johns"],
    ["Europe/London", "Australia/Lord_Howe"],
  ])("sessions logged in %s stay on their days after moving to %s", async (from, to) => {
    // Monday to Wednesday at local noon in the first zone, then the move on Thursday.
    useFixedClock(Date.UTC(2026, 9, 29, 12));
    const me = await person({ timezone: from });
    for (const [d, utcHour] of [
      ["2026-10-26", 12],
      ["2026-10-27", 12],
      ["2026-10-28", 12],
    ] as const) {
      const local = Date.parse(`${d}T${String(utcHour).padStart(2, "0")}:00:00Z`);
      // Noon local: shift by the zone's offset at that instant.
      const off =
        Date.parse(`${new Date(local).toLocaleString("sv-SE", { timeZone: from }).replace(" ", "T")}Z`) -
        local;
      const res = await api(`/v1/workouts/${crypto.randomUUID()}`, {
        method: "PUT",
        token: me.token,
        json: {
          discipline: "run",
          started_at: new Date(local - off).toISOString(),
          client_updated_at: new Date(Date.UTC(2026, 9, 29, 12)).toISOString(),
          duration_sec: 1800,
        },
      });
      expect(res.status, await res.clone().text()).toBe(200);
      expect((await jsonOf<Json>(res)).workout.local_date).toBe(d);
    }
    const res = await api("/v1/me/profile", { method: "PATCH", json: { timezone: to }, token: me.token });
    expect(res.status, await res.clone().text()).toBe(200);
    useFixedClock(Date.UTC(2026, 10, 2, 12) + 0 * HOUR);
    const token = (await login(me.email)).token;
    const chains = await jsonOf<Json>(await api("/v1/chains", { token }));
    const cell = chains.chains[0].weeks.find((c: Json) => c.week_start === "2026-10-26");
    expect(cell).toMatchObject({ days: 3, status: "kept" });
  });
});

describe("a traveller's history survives export and import", () => {
  it.each([
    ["Pacific/Kiritimati", "Pacific/Pago_Pago", "2026-10-26T08:00:00+14:00", "2026-10-26", 8],
    ["Pacific/Pago_Pago", "Pacific/Kiritimati", "2026-10-31T22:30:00-11:00", "2026-10-31", 22],
    ["Asia/Kathmandu", "America/St_Johns", "2026-12-31T23:50:00+05:45", "2026-12-31", 23],
    ["America/New_York", "Australia/Lord_Howe", "2026-11-01T01:30:00-05:00", "2026-11-01", 1],
  ])("logged in %s, imported in %s: the session keeps its day", async (from, to, startedAt, day, hour) => {
    useFixedClock(Date.parse(startedAt) + 24 * HOUR);
    const me = await person({ timezone: from });
    const res = await api(`/v1/workouts/${crypto.randomUUID()}`, {
      method: "PUT",
      token: me.token,
      json: { discipline: "run", started_at: startedAt, client_updated_at: startedAt, duration_sec: 1800 },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await jsonOf<Json>(res)).workout.local_date).toBe(day);
    const data = await jsonOf<Json>(await api("/v1/me/export?format=json", { token: me.token }));

    // A new account, or the same person after the move: the export is restored where they live now.
    const other = await profilePerson(uniqueHandle(), { timezone: to });
    const imported = await upload("/v1/me/import", other.token, JSON.stringify(data));
    expect(await imported.json()).toEqual({ imported: 1, skipped: 0 });
    const [row] = await testDb().db.select().from(workouts).where(eq(workouts.userId, other.userId));
    expect(row).toMatchObject({ localDate: day, localHour: hour });
  });

  it.each([
    ["2026-10-30", "a date no zone shows for the instant"],
    ["2026-02-30", "not a date"],
    ["yesterday", "not a date at all"],
  ])("an exported local_date of %s (%s) is ignored: the importer's zone decides", async (bad) => {
    useFixedClock(Date.UTC(2026, 11, 20, 12));
    const other = await profilePerson(uniqueHandle(), { timezone: "Asia/Kolkata" });
    const data = {
      format: "pacestreak-export",
      version: 2,
      workouts: [
        {
          id: crypto.randomUUID(),
          discipline: "run",
          started_at: "2026-10-26T20:00:00Z",
          local_date: bad,
          local_hour: 3,
          duration_sec: 1800,
        },
      ],
    };
    const imported = await upload("/v1/me/import", other.token, JSON.stringify(data));
    expect(await imported.json()).toEqual({ imported: 1, skipped: 0 });
    const [row] = await testDb().db.select().from(workouts).where(eq(workouts.userId, other.userId));
    expect(row).toMatchObject({ localDate: "2026-10-27", localHour: 1 });
  });
});

describe("a training plan keeps its weeks when the week start changes", () => {
  it.each([1, 2, 3, 4, 5, 6])("started on Monday weeks, then week_starts_on %i mid-week", async (wso) => {
    // Monday 2026-12-28 (ISO week 53): a plan with a session every day starts this week.
    useFixedClock(Date.UTC(2026, 11, 28, 9));
    const me = await person();
    const day = (d: number) => ({ day: d, discipline: "run", title: `Day ${d}` });
    const created = await api("/v1/plans", {
      json: {
        plan: { name: "Daily", weeks: [[0, 1, 2, 3, 4, 5, 6].map(day), [0, 1, 2, 3, 4, 5, 6].map(day)] },
      },
      token: me.token,
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const plan = await jsonOf<Json>(created);
    const started = await api(`/v1/plans/${plan.id}/start`, { json: { when: "this" }, token: me.token });
    expect(started.status, await started.clone().text()).toBe(200);
    expect((await jsonOf<Json>(started)).started_on).toBe("2026-12-28");
    await setProfile(me.userId, { weekStartsOn: wso });
    // Every day of the plan's first week, New Year's Day included, shows that day's session as today's.
    for (let i = 0; i < 7; i++) {
      const today = addDays("2026-12-28", i);
      useFixedClock(Date.parse(`${today}T09:00:00Z`));
      const token = (await login(me.email)).token;
      const view = await jsonOf<Json>(await api(`/v1/plans/${plan.id}`, { token }));
      expect([today, view.current_week]).toEqual([today, 0]);
      expect(view.today.map((s: Json) => s.title)).toEqual([`Day ${i}`]);
    }
  });
});
