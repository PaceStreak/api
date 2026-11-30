/**
 * Cross-user aggregates from the hourly `game-summaries` rebuild: achievement rarity and the global and similar
 * leaderboards read a snapshot instead of scanning everyone per request, while opt-outs and blocks still apply at
 * once.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { blocks, userAchievements } from "../src/db/schema/index.ts";
import type { JobMessage } from "../src/jobs/dispatch.ts";
import { createJobRegistry, runTick } from "../src/jobs/scheduled.ts";
import { registerJobs } from "../src/jobs/tasks/index.ts";
import { uuid7 } from "../src/lib/uuid7.ts";
import { rarityOf } from "../src/modules/game/service.ts";
import { testDb } from "./fixtures/db.ts";
import { person, putWorkout, refreshGameSummaries, setProfile } from "./fixtures/game.ts";
import { api, expectRoundTrips, jsonOf } from "./fixtures/http.ts";
import { jobCtx } from "./jobs/helpers.ts";

const { db } = testDb();

interface Board {
  participants: number;
  rows: { handle: string; rank: number }[];
  me: { handle: string } | null;
}

const board = async (token: string, path = "/v1/leaderboards/streak") => {
  const res = await api(path, { token });
  expect(res.status).toBe(200);
  expectRoundTrips(res, 1);
  return jsonOf<Board>(res);
};

describe("leaderboards from the hourly ranks", () => {
  it("show the snapshot; leaving the board or blocking applies before the next rebuild", async () => {
    const [a, b, c] = [await person(), await person(), await person()];
    for (const p of [a, b, c]) {
      await setProfile(p.userId, { leaderboardOptIn: true });
      await putWorkout(p.userId, { sets: [] });
    }
    await refreshGameSummaries();
    const before = await board(a.token);
    const handles = (x: Board) => x.rows.map((r) => r.handle);
    expect(handles(before)).toEqual(expect.arrayContaining([a.handle, b.handle, c.handle]));
    expect(before.me?.handle).toBe(a.handle);
    expect(before.participants).toBeGreaterThanOrEqual(3);

    // A newcomer appears with the next rebuild, not before.
    const d = await person();
    await setProfile(d.userId, { leaderboardOptIn: true });
    await putWorkout(d.userId, { sets: [] });
    expect(handles(await board(a.token))).not.toContain(d.handle);

    // Opting out and blocking are honoured at once, with no rebuild.
    await setProfile(b.userId, { leaderboardOptIn: false });
    const now = Date.now();
    await db
      .insert(blocks)
      .values({ id: uuid7(now), blockerId: c.userId, blockedId: a.userId, createdAt: now });
    const after = await board(a.token);
    expect(handles(after)).not.toContain(b.handle);
    expect(handles(after)).not.toContain(c.handle);

    await refreshGameSummaries();
    expect(handles(await board(a.token))).toContain(d.handle);
    // The similar scope reads the same snapshot.
    const similar = await board(d.token, "/v1/leaderboards/streak?scope=similar");
    expect(similar.me?.handle).toBe(d.handle);
  });
});

describe("achievement rarity from the summary", () => {
  it("counts holders and the onboarded population as of the last rebuild", async () => {
    const p = await person();
    const now = Date.now();
    await db.insert(userAchievements).values({
      id: uuid7(now),
      userId: p.userId,
      achievementId: "summary_probe",
      tier: null,
      unlockedOn: "2026-10-14",
      createdAt: now,
      updatedAt: now,
    });
    await refreshGameSummaries();
    const rows = await env.DB.prepare("SELECT key, n FROM game_summary").all<{ key: string; n: number }>();
    const { population, counts } = rarityOf(rows.results);
    expect(population).toBeGreaterThanOrEqual(1);
    expect(counts).toContainEqual({ achievementId: "summary_probe", tier: null, n: 1 });
    expect(rarityOf([{ key: "ach:streak:gold", n: 3 }]).counts).toEqual([
      { achievementId: "streak", tier: "gold", n: 3 },
    ]);
    // Once the person's own stats are current, the page is one read: no count over everyone.
    expect((await api("/v1/me/achievements", { token: p.token })).status).toBe(200);
    const res = await api("/v1/me/achievements", { token: p.token });
    expect(res.status).toBe(200);
    expectRoundTrips(res, 1);
  });
});

describe("the hourly rebuild", () => {
  it("is queued by the stats slot as a message of its own", async () => {
    const sent: JobMessage[] = [];
    const reg = createJobRegistry();
    registerJobs(reg);
    await runTick(jobCtx(), "quarter", Date.UTC(2026, 9, 14, 12, 2), {
      registry: reg,
      queue: {
        sendBatch: async (msgs) => {
          for (const m of msgs) sent.push(m.body);
        },
      },
    });
    expect(sent.filter((m) => m.type === "game-summaries")).toHaveLength(1);
  });
});
