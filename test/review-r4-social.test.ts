/**
 * Bugs found in the fourth review round over social, groups and habits (2026-12-03). Each test failed on the code
 * before its fix.
 */
import { eq, sql } from "drizzle-orm";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { challenges, rateCounters } from "../src/db/schema/index.ts";
import { addDays } from "../src/lib/time.ts";
import { testDb } from "./fixtures/db.ts";
import { api, jsonOf } from "./fixtures/http.ts";
import { person } from "./fixtures/profile.ts";
import { get, type Json, logSession, upload } from "./fixtures/training.ts";

const { db } = testDb();
const call = (token: string, method: string, path: string, json?: unknown) =>
  api(path, { token, method, ...(json === undefined ? {} : { json }) });
const post = (token: string, path: string, json?: unknown) => call(token, "POST", path, json);
const today = () => new Date().toISOString().slice(0, 10);
const importHabits = (token: string, csv: string, dry = false) =>
  upload(
    token,
    "/v1/habits/import",
    { name: "habits.csv", data: csv, type: "text/csv" },
    { dry_run: String(dry) },
  );
const ok = async (res: Response): Promise<Json> => {
  expect(res.status, await res.clone().text()).toBeLessThan(400);
  return jsonOf<Json>(res);
};

describe("a group feed item", () => {
  it("from a followers-only member opens, takes kudos and comments for a group-mate who doesn't follow them", async () => {
    const a = await person();
    const b = await person(undefined, { visibility: "followers" });
    const outsider = await person();
    const g = await ok(await post(a.token, "/v1/groups", { name: "Crew" }));
    await ok(await post(b.token, "/v1/groups/join", { code: g.invite_code }));
    await logSession(b.token);

    const event = (await get(a.token, `/v1/groups/${g.id}/feed`)).events.find(
      (e: Json) => e.kind === "workout" && e.author.handle === b.handle,
    );
    expect(event).toBeDefined();
    const path = `/v1/events/${event.id}`;
    expect((await ok(await api(path, { token: a.token }))).id).toBe(event.id);
    expect((await ok(await post(a.token, `${path}/kudos`, { reaction: "fire" }))).kudos).toBe(1);
    await ok(await post(a.token, `${path}/comments`, { body: "Nice one" }));
    expect(await ok(await api(`${path}/comments`, { token: a.token }))).toHaveLength(1);

    // Someone in no group with b, who doesn't follow them, still can't see it.
    expect((await api(path, { token: outsider.token })).status).toBe(404);
    // Nor can a group-mate b has blocked.
    expect((await post(b.token, `/v1/people/${a.handle}/block`)).status).toBeLessThan(300);
    expect((await api(path, { token: a.token })).status).toBe(404);
  });
});

describe("a habit import", () => {
  // Loop's Checkmarks.csv: 2 is a day the habit was done.
  const loop = (name: string, days: number) =>
    `Date,${name}\n${Array.from({ length: days }, (_, i) => `${addDays(today(), -i - 1)},2`).join("\n")}\n`;

  it("never merges days marked done into a quit habit of the same name, where they would read as slips", async () => {
    const { token } = await person();
    const quit = await ok(await post(token, "/v1/habits", { name: "No alcohol", kind: "quit" }));
    const preview = await ok(await importHabits(token, loop("No alcohol", 5), true));
    expect(preview.habits).toMatchObject([{ name: "No alcohol", days: 5, merge: false }]);
    expect((await ok(await importHabits(token, loop("No alcohol", 5)))).imported_days).toBe(5);

    const after = await ok(await api(`/v1/habits/${quit.id}`, { token }));
    expect([after.last_slip, after.started_on]).toEqual([null, quit.started_on]);
    const list = (await ok(await api("/v1/habits", { token }))) as Json[];
    const added = list.find((h) => h.id !== quit.id && h.name === "No alcohol");
    expect(added).toMatchObject({ kind: "check", total: 5 });
  });

  it("counts a day marked done as done on a count habit with a daily goal", async () => {
    const { token } = await person();
    const water = await ok(
      await post(token, "/v1/habits", { name: "Water", kind: "count", daily_goal: 8, weekly_target: 7 }),
    );
    expect((await ok(await importHabits(token, loop("Water", 3)))).imported_days).toBe(3);
    const after = await ok(await api(`/v1/habits/${water.id}`, { token }));
    expect(after.days.map((d: Json) => d.amount)).toEqual([8, 8, 8]);
    expect(after.weeks.reduce((n: number, w: Json) => n + w.days, 0)).toBe(3);
  });

  // PaceStreak's own habit_days.csv: real amounts, and a quit habit's rows are its slips.
  it("reads PaceStreak's own habit export back as it was written", async () => {
    const day = (n: number) => addDays(today(), -n);
    // By name: the export lists its habits in its own order.
    const sorted = (xs: Json[]) => [...xs].sort((x, y) => (x.name < y.name ? -1 : 1));
    const habits = async (token: string) => sorted((await ok(await api("/v1/habits", { token }))) as Json[]);
    const a = await person();
    const water = await ok(
      await post(a.token, "/v1/habits", { name: "Water", kind: "count", daily_goal: 8, weekly_target: 7 }),
    );
    const quit = await ok(await post(a.token, "/v1/habits", { name: "No alcohol", kind: "quit" }));
    const read = await ok(await post(a.token, "/v1/habits", { name: "Read" }));
    for (const n of [1, 2, 3])
      await ok(await call(a.token, "PUT", `/v1/habits/${water.id}/days/${day(n)}`, { amount: 1 }));
    for (const n of [2, 4])
      await ok(await call(a.token, "PUT", `/v1/habits/${quit.id}/days/${day(n)}`, { amount: 1 }));
    await ok(await call(a.token, "PUT", `/v1/habits/${read.id}/days/${day(1)}`, { amount: 1 }));
    const res = await api("/v1/me/export?format=csv", { token: a.token });
    expect(res.status).toBe(200);
    const csv = new TextDecoder().decode(
      unzipSync(new Uint8Array(await res.arrayBuffer()))["habit_days.csv"],
    );
    expect(csv.split(/\r?\n/)[0]).toBe("habit,kind,unit,date,amount,note");
    const before = await ok(await api(`/v1/habits/${quit.id}`, { token: a.token }));

    // Into an account that already has the habits: each merges into its own kind, amounts as they were.
    const b = await person();
    const bWater = await ok(
      await post(b.token, "/v1/habits", { name: "Water", kind: "count", daily_goal: 8, weekly_target: 7 }),
    );
    const bQuit = await ok(await post(b.token, "/v1/habits", { name: "No alcohol", kind: "quit" }));
    const preview = await ok(await importHabits(b.token, csv, true));
    expect(sorted(preview.habits)).toMatchObject([
      { name: "No alcohol", days: 2, merge: true },
      { name: "Read", days: 1, merge: false },
      { name: "Water", days: 3, merge: true },
    ]);
    expect((await ok(await importHabits(b.token, csv))).imported_days).toBe(6);
    const merged = await ok(await api(`/v1/habits/${bWater.id}`, { token: b.token }));
    expect(merged.days.map((d: Json) => d.amount)).toEqual([1, 1, 1]);
    const slips = await ok(await api(`/v1/habits/${bQuit.id}`, { token: b.token }));
    expect([slips.last_slip, slips.started_on]).toEqual([before.last_slip, before.started_on]);
    expect((await habits(b.token)).map((h) => [h.name, h.kind])).toEqual([
      ["No alcohol", "quit"],
      ["Read", "check"],
      ["Water", "count"],
    ]);

    // Into an empty account: each habit is made with its kind.
    const c = await person();
    expect((await ok(await importHabits(c.token, csv))).imported_days).toBe(6);
    const made = await habits(c.token);
    expect(made.map((h) => [h.name, h.kind])).toEqual([
      ["No alcohol", "quit"],
      ["Read", "check"],
      ["Water", "count"],
    ]);
    expect([made[1]?.total, made[2]?.total]).toEqual([1, 3]);
    const cQuit = await ok(await api(`/v1/habits/${made[0]?.id}`, { token: c.token }));
    expect(cQuit.last_slip).toBe(before.last_slip);
  });
});

describe("unarchiving a habit", () => {
  it("is refused while 30 habits are live, as creating one is", async () => {
    const { token } = await person();
    const first = await ok(await post(token, "/v1/habits", { name: "Habit 0" }));
    for (let i = 1; i < 30; i++) await ok(await post(token, "/v1/habits", { name: `Habit ${i}` }));
    await ok(await post(token, `/v1/habits/${first.id}/archive`));
    await ok(await post(token, "/v1/habits", { name: "Habit 30" }));

    const res = await post(token, `/v1/habits/${first.id}/unarchive`);
    expect(res.status).toBe(409);
    expect(await jsonOf(res)).toEqual({ detail: "30 habits at once is the limit. Archive one first." });
    const live = (await ok(await api("/v1/habits", { token }))) as Json[];
    expect(live).toHaveLength(30);
    // Unarchiving a habit that is already live changes nothing, so it isn't refused.
    await ok(await post(token, `/v1/habits/${live[0]?.id}/unarchive`));
  });
});

describe("a challenge", () => {
  it("can't be joined once its last day has passed, though it isn't resolved yet", async () => {
    const a = await person();
    const b = await person();
    const c = await person();
    const day = today();
    const ch = await ok(
      await post(a.token, "/v1/challenges", { title: "Week", starts_on: day, ends_on: addDays(day, 6) }),
    );
    await ok(await post(b.token, "/v1/challenges/join", { code: ch.invite_code }));
    expect((await post(b.token, `/v1/challenges/${ch.id}/leave`)).status).toBe(204);
    // It ran last week; the hourly job resolves it a day or two after its last day.
    await db
      .update(challenges)
      .set({ startsOn: addDays(day, -9), endsOn: addDays(day, -3) })
      .where(eq(challenges.id, ch.id));
    expect((await ok(await api(`/v1/challenges/${ch.id}`, { token: a.token }))).status).toBe("finished");

    for (const res of [
      await post(c.token, "/v1/challenges/join", { code: ch.invite_code }),
      await post(b.token, `/v1/challenges/${ch.id}/join`),
    ]) {
      expect(res.status).toBe(409);
      expect(await jsonOf(res)).toEqual({ detail: "That challenge has finished" });
    }
    expect((await ok(await api(`/v1/challenges/${ch.id}`, { token: a.token }))).participants).toBe(1);
  });
});

describe("an imported amount", () => {
  it("is held to the 100,000 every other write keeps, so adding to the day never lowers it", async () => {
    const { token } = await person();
    const [d1, d2, d3] = [addDays(today(), -1), addDays(today(), -2), addDays(today(), -3)];
    const csv = [
      "date,habit,value",
      `${d1},Steps,250000`,
      `${d2},Steps,1e308`,
      `${d2},Steps,1e308`,
      `${d3},Steps,4000`,
      "",
    ].join("\n");
    expect((await ok(await importHabits(token, csv))).imported_days).toBe(3);
    const habit = ((await ok(await api("/v1/habits", { token }))) as Json[]).find((h) => h.name === "Steps");
    const amounts = async () =>
      Object.fromEntries(
        (await ok(await api(`/v1/habits/${habit?.id}`, { token }))).days.map((d: Json) => [d.date, d.amount]),
      );
    expect(await amounts()).toEqual({ [d1]: 100_000, [d2]: 100_000, [d3]: 4000 });
    await ok(await post(token, `/v1/habits/${habit?.id}/days/${d1}/add`, { amount: 1 }));
    expect((await amounts())[d1]).toBe(100_000);
  });
});

describe("habit imports", () => {
  // 2 habits x 3,000 days, every day done.
  const years = (from: number) =>
    `Date,Read,Walk\n${Array.from({ length: 3000 }, (_, i) => `${addDays(today(), -from - i)},1,1`).join("\n")}\n`;

  it("write at most 5,000 days an account a day, however often it imports", async () => {
    const { token, userId } = await person();
    // A small import first: it counts toward the day's 5,000.
    expect(
      (await ok(await importHabits(token, `Date,Stretch\n${addDays(today(), -1)},1\n`))).imported_days,
    ).toBe(1);
    const first = await ok(await importHabits(token, years(1)));
    expect(first).toMatchObject({ imported_days: 4999, remaining_days: 1001 });

    const detail = {
      detail: "5,000 days a day is the most an import takes. Import the file again tomorrow for the rest.",
    };
    for (const dry of [true, false]) {
      const again = await importHabits(token, years(1), dry);
      expect(again.status).toBe(429);
      expect(await jsonOf(again)).toEqual(detail);
    }
    // A file with nothing new still answers as before.
    expect(await ok(await importHabits(token, `Date,Stretch\n${addDays(today(), -1)},1\n`))).toMatchObject({
      imported_days: 0,
      remaining_days: 0,
    });

    // The next day the rest comes in.
    await db
      .update(rateCounters)
      .set({ windowStart: sql`${rateCounters.windowStart} - 86400000` })
      .where(eq(rateCounters.key, `limit:import_habit_days:${userId}`));
    expect(await ok(await importHabits(token, years(1)))).toMatchObject({
      imported_days: 1001,
      remaining_days: 0,
    });
  }, 120_000);
});
