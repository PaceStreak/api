/**
 * Round-trip budgets (DESIGN.md §17) on the seeded heavy user, through the real Worker: every golden read the
 * heavy account can answer, plus the writes the app makes most. The `X-D1-Round-Trips` header is the counting D1
 * wrapper's total for the request, so an N+1 on a large account fails here by construction.
 */
import { and, desc, eq, isNull } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { workouts } from "../../src/db/schema/index.ts";
import { T0, useFixedClock } from "../fixtures/clock.ts";
import { testDb } from "../fixtures/db.ts";
import { api, jsonOf } from "../fixtures/http.ts";
import { upload } from "../fixtures/profile.ts";
import { type HeavyUser, heavyUser } from "./heavy.ts";

/**
 * The clock is pinned to midday on the day the heavy account's history ends (`heavyUserData`'s `until`,
 * 2026-10-14), so every read sees an account active up to "today" whatever the real date: unpinned, the default
 * month of `/me/recap/month` drifted past the data and the route answered 404 instead of being measured.
 */
const NOW = T0;
const today = () => new Date(NOW).toISOString().slice(0, 10);
const iso = (ms: number) => new Date(ms).toISOString();

/** Reads and their budgets: 1 for an auth-gated read, 0 for static data, 2 where the change log says so. */
const READS: [string, number][] = [
  ["/v1/me", 1],
  ["/v1/me/stats", 1],
  ["/v1/library", 0],
  ["/v1/habits/catalog", 0],
  ["/v1/plans/templates", 0],
  ["/v1/exercises/custom", 1],
  ["/v1/workouts/changes?since=0", 1],
  ["/v1/chains", 1],
  ["/v1/pauses", 1],
  ["/v1/me/achievements", 1],
  ["/v1/me/records", 1],
  ["/v1/me/xp", 1],
  ["/v1/me/progress", 1],
  ["/v1/me/review", 1],
  // Without `month` the default needs the local date first (CHANGES-FROM-PYTHON: Game).
  ["/v1/me/recap/month", 2],
  ["/v1/habits", 1],
  ["/v1/habits/:habit", 1],
  ["/v1/habits/:habit/stats", 1],
  ["/v1/habit-routines", 1],
  ["/v1/gyms", 1],
  ["/v1/gear", 1],
  ["/v1/routines", 1],
  ["/v1/plans", 1],
  ["/v1/weigh-ins", 1],
  ["/v1/body-metrics", 1],
  ["/v1/weight-goal", 1],
  ["/v1/readiness", 1],
  ["/v1/reflections", 1],
  ["/v1/nutrition/days/:today", 1],
  ["/v1/nutrition/foods", 1],
  ["/v1/nutrition/recipes", 1],
  ["/v1/nutrition/recent", 1],
  ["/v1/nutrition/history?days=30", 1],
  ["/v1/nutrition/expenditure", 1],
  ["/v1/coach/today", 1],
  ["/v1/journal", 1],
  ["/v1/insights", 1],
  ["/v1/search?q=run", 1],
  ["/v1/day/:today", 1],
  ["/v1/notifications", 1],
  ["/v1/notifications/unread-count", 1],
  ["/v1/feed", 1],
  ["/v1/groups", 1],
  ["/v1/challenges", 1],
  ["/v1/trash", 1],
  ["/v1/me/rest-days", 1],
  ["/v1/exercises/back-squat/history", 1],
];

describe("round-trip budgets on the heavy user", () => {
  let h: HeavyUser;
  beforeAll(async () => {
    useFixedClock(NOW);
    h = await heavyUser();
  }, 120_000);
  // test/setup.ts restores the system clock after every test.
  beforeEach(() => {
    useFixedClock(NOW);
  });

  it.each(READS)("GET %s stays within %i round trip(s)", async (raw, budget) => {
    const path = raw.replace(":habit", h.habitId).replace(":today", today());
    const res = await api(path, { token: h.token });
    expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
    expect(Number(res.headers.get("X-D1-Round-Trips")), path).toBeLessThanOrEqual(budget);
  });

  it("the writes the app makes most stay within their budgets", async () => {
    const trips = async (path: string, method: string, json: unknown, want = 200) => {
      const res = await api(path, { method, json, token: h.token });
      expect(res.status, `${method} ${path}: ${await res.clone().text()}`).toBe(want);
      return Number(res.headers.get("X-D1-Round-Trips"));
    };
    const workout = {
      discipline: "run",
      started_at: iso(NOW - 3_600_000),
      client_updated_at: iso(NOW),
      duration_sec: 1800,
      distance_m: 5000,
    };
    // Workout write + outcome: read; write + aggregates + the recompute's reads; the recompute's write.
    expect(await trips(`/v1/workouts/${crypto.randomUUID()}`, "PUT", workout)).toBeLessThanOrEqual(3);
    const ops = Array.from({ length: 50 }, () => ({
      op: "put",
      id: crypto.randomUUID(),
      client_updated_at: iso(NOW),
      workout,
    }));
    expect(await trips("/v1/workouts/batch", "POST", { ops })).toBeLessThanOrEqual(3);
    // Habit day: the recompute's read, then one write.
    expect(await trips(`/v1/habits/${h.habitId}/days/${today()}`, "PUT", { amount: 1 })).toBeLessThanOrEqual(
      2,
    );
    expect(await trips(`/v1/journal/${today()}`, "PUT", { mood: 3, note: "ok" })).toBeLessThanOrEqual(2);
    expect(
      await trips(`/v1/nutrition/entries/${crypto.randomUUID()}`, "PUT", {
        date: today(),
        meal: "lunch",
        name: "Soup",
        kcal: 300,
      }),
    ).toBeLessThanOrEqual(2);
  }, 60_000);

  // `api()` and `upload()` fail any request over the plan's D1 statement budget (test/fixtures/http.ts): the Workers
  // Free plan allows 50 queries per invocation, every statement of a batch counted (src/lib/plan.ts).
  it("export, trash restore and import stay within the D1 statement budget on the heavy account", async () => {
    for (const format of ["json", "csv", "ics"]) {
      const res = await api(`/v1/me/export?format=${format}`, { token: h.token });
      expect(res.status, format).toBe(200);
    }
    // A workout to the trash and back: the restore recomputes the projection in the same request.
    const [w] = await testDb()
      .db.select({ id: workouts.id })
      .from(workouts)
      .where(and(eq(workouts.userId, h.userId), isNull(workouts.deletedAt)))
      .orderBy(desc(workouts.startedAt))
      .limit(1);
    expect(w).toBeDefined();
    expect((await api(`/v1/workouts/${w?.id}`, { method: "DELETE", token: h.token })).status).toBe(200);
    // A habit with its logs to the trash and back.
    expect((await api(`/v1/habits/${h.habitId}`, { method: "DELETE", token: h.token })).status).toBeLessThan(
      300,
    );
    const trash = await jsonOf<{ id: string; kind: string }[]>(await api("/v1/trash", { token: h.token }));
    for (const kind of ["workout", "habit"]) {
      const item = trash.find((t) => t.kind === kind);
      expect(item, kind).toBeDefined();
      const res = await api(`/v1/trash/${item?.id}/restore`, { method: "POST", token: h.token });
      expect(res.status, `${kind}: ${await res.clone().text()}`).toBe(200);
    }
    // An inline import into the heavy account: its context reads, the bulk insert and the rebuild.
    const doc = {
      format: "pacestreak-export",
      version: 3,
      workouts: [
        {
          id: crypto.randomUUID(),
          discipline: "run",
          started_at: iso(NOW - 86_400_000),
          duration_sec: 1200,
          distance_m: 3000,
        },
      ],
    };
    const imported = await upload("/v1/me/import", h.token, JSON.stringify(doc));
    expect(imported.status, await imported.clone().text()).toBe(200);
    // The largest sync batch the API accepts: 200 sessions with ten sets each, one recompute.
    const ops = Array.from({ length: 200 }, (_, i) => ({
      op: "put",
      id: crypto.randomUUID(),
      client_updated_at: iso(NOW),
      workout: {
        discipline: "strength",
        started_at: iso(NOW - (i + 2) * 86_400_000),
        client_updated_at: iso(NOW),
        duration_sec: 3600,
        sets: Array.from({ length: 10 }, (_, k) => ({
          exercise_id: k % 2 === 0 ? "back-squat" : "bench-press",
          position: k,
          set_index: k,
          weight_kg: 60 + k,
          reps: 5,
        })),
      },
    }));
    const res = await api("/v1/workouts/batch", { json: { ops }, token: h.token });
    expect(res.status, await res.clone().text()).toBe(200);
  }, 60_000);
});
