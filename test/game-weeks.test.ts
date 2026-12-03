/**
 * Week verdicts that must survive the settings that move the week: the week start and the time zone.
 */
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { userStats } from "../src/db/schema/index.ts";
import { useFixedClock } from "./fixtures/clock.ts";
import { testDb } from "./fixtures/db.ts";
import { person } from "./fixtures/game.ts";
import { api } from "./fixtures/http.ts";
import { get, type Json, put } from "./fixtures/training.ts";

const NOW = Date.UTC(2026, 9, 28, 12); // Wednesday 2026-10-28, 12:00 UTC
const iso = (ms: number) => new Date(ms).toISOString();
const noon = (date: string) => Date.parse(`${date}T12:00:00Z`);

async function trainOn(token: string, dates: readonly string[]) {
  for (const d of dates) {
    const res = await put(token, crypto.randomUUID(), {
      discipline: "run",
      started_at: iso(noon(d)),
      client_updated_at: iso(NOW),
      duration_sec: 1800,
    });
    expect(res.status, await res.clone().text()).toBe(200);
  }
}

describe("week verdicts across settings that move the week", () => {
  it("a repaired week stays repaired when the week start changes", async () => {
    useFixedClock(NOW);
    const me = await person();
    // Monday weeks: 10-05 kept, 10-12 missed, 10-19 kept, 10-26 open.
    await trainOn(me.token, [
      "2026-10-06",
      "2026-10-07",
      "2026-10-08",
      "2026-10-20",
      "2026-10-21",
      "2026-10-22",
    ]);
    const main = (await get(me.token, "/v1/chains")).chains[0];
    expect(main.current).toBe(1);
    expect(main.repairable_week).toBe("2026-10-12");
    const repaired = await api(`/v1/chains/${main.id}/repair`, {
      json: { week_start: "2026-10-12" },
      token: me.token,
    });
    expect(repaired.status, await repaired.clone().text()).toBe(200);
    expect((await get(me.token, "/v1/chains")).chains[0].current).toBe(3);

    // Sunday weeks hold the same sessions in the same weeks: 10-04, 10-11 (the repaired one), 10-18.
    const res = await api("/v1/me/profile", {
      method: "PATCH",
      json: { week_starts_on: 6 },
      token: me.token,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const after: Json = (await get(me.token, "/v1/chains")).chains[0];
    const cells = Object.fromEntries(after.weeks.map((c: Json) => [c.week_start, c.status]));
    expect(cells).toMatchObject({ "2026-10-04": "kept", "2026-10-11": "repaired", "2026-10-18": "kept" });
    expect(after.current).toBe(3);
    // The repair was spent this month: changing the setting must not hand out another one.
    expect(after.repairable_week).toBeNull();

    // And back to Monday weeks from Sunday ones: the week sharing most days with the repaired one stays covered.
    const back = await api("/v1/me/profile", {
      method: "PATCH",
      json: { week_starts_on: 0 },
      token: me.token,
    });
    expect(back.status).toBe(200);
    expect((await get(me.token, "/v1/chains")).chains[0].current).toBe(3);
  });

  it("archiving the main chain moves the streak everyone else sees to the new main chain at once", async () => {
    useFixedClock(NOW);
    const me = await person();
    await trainOn(me.token, [
      "2026-10-13",
      "2026-10-14",
      "2026-10-15",
      "2026-10-20",
      "2026-10-21",
      "2026-10-22",
    ]);
    const main = (await get(me.token, "/v1/chains")).chains[0];
    const created = await api("/v1/chains", {
      json: { name: "Lifting", disciplines: ["strength"], target: 2 },
      token: me.token,
    });
    expect(created.status).toBe(201);
    const stored = async () =>
      (await testDb().db.select().from(userStats).where(eq(userStats.userId, me.userId)))[0]?.currentStreak;
    expect(await stored()).toBe(2);
    expect((await api(`/v1/chains/${main.id}`, { method: "DELETE", token: me.token })).status).toBe(204);
    const chains = (await get(me.token, "/v1/chains")).chains;
    expect(chains.map((c: Json) => [c.name, c.current])).toEqual([["Lifting", 0]]);
    // Leaderboards, buddies and groups read the stored projection: it follows the new main chain now, not tomorrow.
    expect(await stored()).toBe(0);
  });

  it("moving another chain to the front moves the stored streak to it at once", async () => {
    useFixedClock(NOW);
    const me = await person();
    await trainOn(me.token, [
      "2026-10-13",
      "2026-10-14",
      "2026-10-15",
      "2026-10-20",
      "2026-10-21",
      "2026-10-22",
    ]);
    const created = await api("/v1/chains", {
      json: { name: "Lifting", disciplines: ["strength"], target: 2 },
      token: me.token,
    });
    expect(created.status).toBe(201);
    const lifting = ((await created.json()) as Json).id;
    const stored = async () =>
      (await testDb().db.select().from(userStats).where(eq(userStats.userId, me.userId)))[0]?.currentStreak;
    expect(await stored()).toBe(2);
    const moved = await api(`/v1/chains/${lifting}`, {
      method: "PATCH",
      json: { position: -1 },
      token: me.token,
    });
    expect(moved.status, await moved.clone().text()).toBe(200);
    const chains = (await get(me.token, "/v1/chains")).chains;
    expect(chains.map((c: Json) => [c.name, c.current])).toEqual([
      ["Lifting", 0],
      ["Everything", 2],
    ]);
    // The main chain is the first by position; the stored projection follows it in the same write.
    expect(await stored()).toBe(0);
  });
});
