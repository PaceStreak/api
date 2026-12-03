/**
 * Cross-user aggregates from the hourly `game-summaries` rebuild: achievement rarity and the global and similar
 * leaderboards read a snapshot instead of scanning everyone per request, while opt-outs and blocks still apply at
 * once.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runBatch } from "../src/db/batch.ts";
import { blocks, userAchievements } from "../src/db/schema/index.ts";
import type { JobMessage } from "../src/jobs/dispatch.ts";
import { createJobRegistry, runTick } from "../src/jobs/scheduled.ts";
import { registerJobs } from "../src/jobs/tasks/index.ts";
import { seasonId } from "../src/lib/time.ts";
import { uuid7 } from "../src/lib/uuid7.ts";
import { summaryRefreshStatements } from "../src/modules/game/repo.ts";
import { rarityOf } from "../src/modules/game/service.ts";
import { testDb } from "./fixtures/db.ts";
import { type Person, person, putWorkout, refreshGameSummaries, setProfile } from "./fixtures/game.ts";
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

describe("the hourly rebuild's writes", () => {
  /** D1 rows written by one rebuild: each index entry counts against the account's 100,000 a day on Free. */
  async function rebuild(): Promise<number> {
    const ctx = jobCtx();
    const now = ctx.clock.now();
    const d = new Date(now);
    const res = (await runBatch(
      ctx.db,
      summaryRefreshStatements(ctx.db, now, {
        year: d.getUTCFullYear(),
        season: seasonId(d.toISOString().slice(0, 10)),
      }),
    )) as unknown as { meta: { rows_written: number } }[];
    return res.reduce((n, r) => n + r.meta.rows_written, 0);
  }
  const ranks = async (userId: string) =>
    (
      await env.DB.prepare("SELECT board, value, rank, pos FROM board_ranks WHERE user_id = ? ORDER BY board")
        .bind(userId)
        .all()
    ).results;
  const summary = async (key: string) =>
    (await env.DB.prepare("SELECT n FROM game_summary WHERE key = ?").bind(key).first<{ n: number }>())?.n ??
    null;

  it("write nothing for ranks and counts that did not change, and keep up with the ones that did", async () => {
    const people = [await person(), await person(), await person(), await person()];
    for (const p of people) {
      await setProfile(p.userId, { leaderboardOptIn: true });
      await putWorkout(p.userId, { sets: [] });
    }
    await rebuild();
    const [a, b] = people as [Person, Person];
    const boards = (await ranks(a.userId)).length;
    expect(boards).toBeGreaterThan(0);
    const counted = await summary("board:streak");
    // Nothing changed: only the `refreshed` stamp moves.
    expect(await rebuild()).toBeLessThanOrEqual(2);

    // One person leaves the board, another trains again: their rows follow, and the counts.
    await setProfile(b.userId, { leaderboardOptIn: false });
    await putWorkout(a.userId, { sets: [], startedAt: Date.now() - 86_400_000 });
    const written = await rebuild();
    expect(written).toBeGreaterThan(0);
    expect(await ranks(b.userId)).toEqual([]);
    expect(await summary("board:streak")).toBe((counted ?? 0) - 1);
    expect(await rebuild()).toBeLessThanOrEqual(2);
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
