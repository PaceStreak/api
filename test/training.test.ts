/**
 * The training module beyond the ported pytest cases: round-trip budgets on the heavy user (5 years, 3,000
 * workouts), the batch's optimistic concurrency, and the import helpers' exact Python formats.
 */
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { EXERCISES } from "../src/catalog/exercises.ts";
import type { Ctx } from "../src/ctx.ts";
import { isCondAbort } from "../src/db/batch.ts";
import { personalRecords, routines, sessions, workouts } from "../src/db/schema/index.ts";
import { d1Budget } from "../src/lib/plan.ts";
import { uuid7 } from "../src/lib/uuid7.ts";
import * as game from "../src/modules/game/service.ts";
import { MAX_ROUTINES } from "../src/modules/training/exercises.ts";
import {
  hrSummary,
  inWorkoutRanges,
  kmSplits,
  type ParsedSession,
  parseCsvFile,
} from "../src/modules/training/importers.ts";
import { pyIsoUtc, uuid5 } from "../src/modules/training/imports.ts";
import { matchExercise } from "../src/modules/training/lifting.ts";
import { MAX_PER_WEEK, MAX_WEEKS, WorkoutIn } from "../src/modules/training/schemas.ts";
import * as w from "../src/modules/training/workouts.ts";
import { authed } from "./fixtures/auth.ts";
import { authedBatch, testDb } from "./fixtures/db.ts";
import { person } from "./fixtures/game.ts";
import { seedHeavyUser } from "./fixtures/heavy-user.ts";
import { api } from "./fixtures/http.ts";
import { jobCtx } from "./jobs/helpers.ts";

async function heavy() {
  const data = await seedHeavyUser();
  const userId = data.users[0]?.id as string;
  await game.rebuild(jobCtx(), userId);
  const sessionId = uuid7();
  const now = Date.now();
  await testDb()
    .db.insert(sessions)
    .values({ id: sessionId, userId, createdAt: now, expiresAt: now + 86_400_000 });
  return { userId, sessionId, tokenVersion: 0 };
}

const body = (startedAt: number, cua: number) => ({
  discipline: "strength",
  title: null,
  notes: null,
  started_at: startedAt,
  duration_sec: 3600,
  distance_m: null,
  elevation_m: null,
  effort: null,
  feel: null,
  routine_id: null,
  tags: [],
  gear_id: null,
  gym_id: null,
  soreness: null,
  pump: null,
  avg_hr: null,
  max_hr: null,
  hr_zones: [],
  splits: [],
  client_updated_at: cua,
  sets: [
    {
      exercise_id: "bench-press",
      position: 0,
      set_index: 0,
      superset: null,
      kind: "work" as const,
      weight_kg: 60,
      reps: 5,
      rpe: null,
      duration_sec: null,
      distance_m: null,
      completed: true,
    },
  ],
});

describe("training budgets on the heavy user", () => {
  it("reads in one round trip and writes a workout in three", async () => {
    const p = await heavy();
    const read = jobCtx();
    const a = authedBatch(read.db, p);
    const page = await w.changes(read, a, 0, 200);
    expect(read.stats.roundTrips).toBe(1);
    expect(page.body().workouts).toHaveLength(200);
    expect(page.body().more).toBe(true);
    const list = jobCtx();
    expect(await w.list(list, authedBatch(list.db, p), { limit: 100 })).toHaveLength(100);
    expect(list.stats.roundTrips).toBe(1);
    const last = jobCtx();
    await w.last(last, authedBatch(last.db, p), "bench_press,squat");
    expect(last.stats.roundTrips).toBe(1);

    const put = jobCtx();
    const now = put.clock.now();
    const r = await w.putWorkout(
      put,
      authedBatch(put.db, p),
      crypto.randomUUID(),
      body(now - 3_600_000, now),
    );
    expect(r.applied).toBe(true);
    expect(put.stats.roundTrips).toBe(3);

    const batch = jobCtx();
    const ops = Array.from({ length: 50 }, (_, i) => ({
      op: "put" as const,
      id: crypto.randomUUID(),
      workout: body(now - (i + 2) * 3_600_000, now),
      client_updated_at: now,
    }));
    const res = await w.batch(batch, authedBatch(batch.db, p), { ops });
    expect(res.results.every((x) => x.ok && "applied" in x && x.applied)).toBe(true);
    expect(batch.stats.roundTrips).toBe(3);
    // One JSON upsert for all 50 rows, not 50 statements.
    expect(batch.stats.statements).toBeLessThan(80);
  }, 120_000);
});

describe("workout writes", () => {
  it("a write that lost a race re-reads and applies on top of the newer row", async () => {
    const { user: p } = await authed();
    const ctx = jobCtx();
    const id = crypto.randomUUID();
    const now = ctx.clock.now();
    await w.putWorkout(ctx, authedBatch(ctx.db, p), id, body(now - 3_600_000, now - 1000));
    // Another device bumps the row between this request's read and its write: simulate by editing seq. A second
    // attempt costs as much as the first (about 30 statements), so it only fits Paid's budget; on Free the request
    // gives up instead (next test).
    const racing: Ctx = { ...jobCtx(), cfg: { ...ctx.cfg, d1Budget: d1Budget("paid") } };
    const read = authedBatch(racing.db, p);
    const origRead = read.read.bind(read);
    let once = true;
    read.read = (async (...stmts: Parameters<typeof origRead>) => {
      const out = await origRead(...stmts);
      if (once) {
        once = false;
        await testDb().db.update(workouts).set({ seq: 999_999_999 }).where(eq(workouts.id, id));
      }
      return out;
    }) as typeof read.read;
    const r = await w.putWorkout(racing, read, id, { ...body(now - 3_600_000, now), title: "Second" });
    expect(r.applied).toBe(true);
    expect(r.workout.title).toBe("Second");
  });

  it("a lost race is not retried past the invocation's statement budget", async () => {
    const { user: p } = await authed();
    const ctx = jobCtx();
    const id = crypto.randomUUID();
    const now = ctx.clock.now();
    await w.putWorkout(ctx, authedBatch(ctx.db, p), id, body(now - 3_600_000, now - 1000));
    // Every read loses the race, and one attempt already spends the whole budget.
    const racing: Ctx = { ...jobCtx(), cfg: { ...ctx.cfg, d1Budget: 1 } };
    const read = authedBatch(racing.db, p);
    const origRead = read.read.bind(read);
    let reads = 0;
    read.read = (async (...stmts: Parameters<typeof origRead>) => {
      const out = await origRead(...stmts);
      reads++;
      await testDb()
        .db.update(workouts)
        .set({ seq: 999_000_000 + reads })
        .where(eq(workouts.id, id));
      return out;
    }) as typeof read.read;
    const err = await w
      .putWorkout(racing, read, id, { ...body(now - 3_600_000, now), title: "Second" })
      .catch((e) => e);
    // The abort itself, which the error boundary answers with 409 "saved twice at once"; no second attempt.
    expect(isCondAbort(err)).toBe(true);
    expect(reads).toBe(1);
  });
});

describe("an outbox retry after a write whose recompute failed", () => {
  async function failingRecompute(p: Awaited<ReturnType<typeof authed>>["user"]) {
    const ctx = jobCtx();
    const a = authedBatch(ctx.db, p);
    const origWrite = a.write.bind(a);
    let writes = 0;
    // The second write is the recompute's own batch (records, badges, user_stats); the first, which carries the
    // workout, has committed. The request dies between them (a lost race on Free, a CPU kill, a D1 error).
    a.write = (async (...stmts: Parameters<typeof origWrite>) => {
      if (++writes === 2) throw new Error("the invocation died");
      return origWrite(...stmts);
    }) as typeof a.write;
    return { ctx, a };
  }
  const records = async (userId: string) =>
    (await testDb().db.select().from(personalRecords).where(eq(personalRecords.userId, userId))).map(
      (r) => r.key,
    );

  it("recomputes, so the session's records and badges land", async () => {
    const { user: p } = await authed();
    const { ctx, a } = await failingRecompute(p);
    const id = crypto.randomUUID();
    const now = ctx.clock.now();
    const put = body(now - 3_600_000, now);
    await expect(w.putWorkout(ctx, a, id, put)).rejects.toThrow("the invocation died");
    expect(await records(p.userId)).toEqual([]);
    const again = jobCtx();
    const r = await w.putWorkout(again, authedBatch(again.db, p), id, put);
    expect(r.applied).toBe(false);
    expect(r.outcome).not.toBeNull();
    expect(await records(p.userId)).toContain("e1rm:bench-press");
  });

  it("recomputes for a delete, so a deleted session's record goes", async () => {
    const { user: p } = await authed();
    const ctx = jobCtx();
    const id = crypto.randomUUID();
    const now = ctx.clock.now();
    await w.putWorkout(ctx, authedBatch(ctx.db, p), id, body(now - 3_600_000, now - 1000));
    expect(await records(p.userId)).toContain("e1rm:bench-press");
    const dying = await failingRecompute(p);
    await expect(w.deleteWorkout(dying.ctx, dying.a, id, now)).rejects.toThrow("the invocation died");
    const again = jobCtx();
    const r = await w.deleteWorkout(again, authedBatch(again.db, p), id, now);
    expect(r.applied).toBe(false);
    expect(await records(p.userId)).toEqual([]);
  });

  it("an older edit arriving late still writes and recomputes nothing", async () => {
    const { user: p } = await authed();
    const ctx = jobCtx();
    const id = crypto.randomUUID();
    const now = ctx.clock.now();
    await w.putWorkout(ctx, authedBatch(ctx.db, p), id, body(now - 3_600_000, now));
    const late = jobCtx();
    const r = await w.putWorkout(late, authedBatch(late.db, p), id, body(now - 3_600_000, now - 1000));
    expect(r.applied).toBe(false);
    expect(r.outcome).toBeNull();
    expect(late.stats.roundTrips).toBe(1);
  });
});

describe("sync on the Free plan's statement budget", () => {
  it("the largest batch the 1 MiB body limit allows (200 sessions, about 15,000 sets) fits one request", async () => {
    const me = await person();
    const iso = (ms: number) => new Date(ms).toISOString();
    const now = Date.now();
    const ops = (perSession: number) =>
      Array.from({ length: 200 }, (_, i) => ({
        op: "put",
        id: crypto.randomUUID(),
        client_updated_at: iso(now),
        workout: {
          discipline: "strength",
          started_at: iso(now - (i + 2) * 3_600_000),
          client_updated_at: iso(now),
          sets: Array.from({ length: perSession }, (_, k) => ({
            exercise_id: "bench-press",
            position: 0,
            set_index: k,
            reps: 5,
          })),
        },
      }));
    let per = 80;
    while (JSON.stringify({ ops: ops(per) }).length > 1024 * 1024 - 1024) per--;
    // `api()` fails a request over the Free plan's 45 statements.
    const res = await api("/v1/workouts/batch", { token: me.token, json: { ops: ops(per) } });
    expect(res.status, (await res.clone().text()).slice(0, 300)).toBe(200);
    expect(per * 200).toBeGreaterThan(14_000);
  }, 120_000);
});

describe("plans on the Free plan's statement budget", () => {
  it("a shared plan that embeds a routine in every session imports in one request", async () => {
    const me = await person();
    const weeks = Array.from({ length: MAX_WEEKS }, (_, w) =>
      Array.from({ length: MAX_PER_WEEK }, (_, k) => ({
        day: k % 7,
        discipline: "strength",
        title: `Session ${w}-${k}`,
        routine: {
          name: `Routine ${(w * MAX_PER_WEEK + k) % MAX_ROUTINES}`,
          items: [{ exercise_id: "back-squat", sets: 3, reps: 5 }],
        },
      })),
    );
    // `api()` fails a request over the Free plan's 45 statements: the 100 new routines are one insert.
    const res = await api("/v1/plans/import", {
      token: me.token,
      json: { format: "pacestreak-plan", version: 1, name: "Everything", weeks },
    });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    const routines = await api("/v1/routines", { token: me.token });
    expect(((await routines.json()) as unknown[]).length).toBe(MAX_ROUTINES);
  });
});

describe("the routine limit", () => {
  async function full() {
    const me = await person();
    const now = Date.now();
    const rows = Array.from({ length: MAX_ROUTINES - 1 }, (_, i) => ({
      id: uuid7(now + i),
      userId: me.userId,
      name: `Mine ${i}`,
      nameFold: `mine ${i}`,
      createdAt: now,
      updatedAt: now,
    }));
    // D1 binds at most 100 values a statement.
    for (let i = 0; i < rows.length; i += 10)
      await testDb()
        .db.insert(routines)
        .values(rows.slice(i, i + 10));
    return me;
  }
  const count = async (userId: string) =>
    (await testDb().db.select().from(routines).where(eq(routines.userId, userId))).length;
  const shared = (names: string[]) => ({
    format: "pacestreak-plan",
    version: 1,
    name: "Shared",
    weeks: [
      names.map((name, day) => ({
        day,
        discipline: "strength",
        title: name,
        routine: { name, items: [{ exercise_id: "back-squat", sets: 3, reps: 5 }] },
      })),
    ],
  });

  it("holds for a routine made from a template", async () => {
    const me = await full();
    const post = () => api("/v1/routines/from-template/tpl-upper", { method: "POST", token: me.token });
    expect((await post()).status).toBe(201);
    const over = await post();
    expect(over.status, await over.clone().text()).toBe(409);
    expect(await over.json()).toEqual({ detail: "Routine limit reached" });
    expect(await count(me.userId)).toBe(MAX_ROUTINES);
  });

  it("holds for the routines a plan import or a plan template makes, and still lets them reuse one", async () => {
    const me = await full();
    const imp = (names: string[]) => api("/v1/plans/import", { json: shared(names), token: me.token });
    const over = await imp(["New A", "New B"]);
    expect(over.status, await over.clone().text()).toBe(409);
    expect(await over.json()).toEqual({ detail: "Routine limit reached" });
    expect(await count(me.userId)).toBe(MAX_ROUTINES - 1);
    // A routine the account already has is reused, not made again: no limit applies.
    expect((await imp(["mine 3", "New A"])).status).toBe(201);
    expect(await count(me.userId)).toBe(MAX_ROUTINES);
    expect((await imp(["Mine 4", "new a"])).status).toBe(201);
    const tpl = await api("/v1/plans", { json: { template_id: "plan-two-a-week" }, token: me.token });
    expect(tpl.status, await tpl.clone().text()).toBe(409);
    expect(await count(me.userId)).toBe(MAX_ROUTINES);
  });
});

describe("import helpers", () => {
  it("make Python's uuid5 ids from Python's isoformat", async () => {
    expect(pyIsoUtc(Date.UTC(2026, 4, 1, 7))).toBe("2026-05-01T07:00:00+00:00");
    expect(pyIsoUtc(Date.UTC(2026, 4, 1, 7, 0, 0, 120))).toBe("2026-05-01T07:00:00.120000+00:00");
    // python -c "import uuid; print(uuid.uuid5(uuid.NAMESPACE_DNS, 'python.org'))"
    expect(await uuid5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "python.org")).toBe(
      "886313e1-3b8a-5372-9b90-0c9aee199e5d",
    );
  });

  it("summarise a 48-hour heart-rate stream without running out of call stack", () => {
    // One sample a second for two days: a long FIT file. `Math.max(...)` over it threw a RangeError (a 500).
    const samples = Array.from({ length: 172_800 }, (_, i) => [i * 1000, 100 + (i % 90)] as const);
    expect(hrSummary(samples)).toEqual([expect.any(Number), 189]);
  });

  describe("keep an imported session within what the app can save back", () => {
    // What PUT /v1/workouts/{id} would get when the app sends the stored session back (QuickEdit, "Log again").
    const saveable = (p: ParsedSession) =>
      WorkoutIn.safeParse({
        discipline: p.discipline,
        started_at: new Date(p.startedAt).toISOString(),
        client_updated_at: new Date(p.startedAt).toISOString(),
        duration_sec: p.durationSec,
        distance_m: p.distanceM,
        elevation_m: p.elevationM,
        effort: p.effort,
        feel: p.feel,
        avg_hr: p.avgHr,
        max_hr: p.maxHr,
        splits: p.splits,
      }).error?.issues.map((i) => i.path.join("."));

    it("a 600 km ride keeps its first 500 kilometre splits", () => {
      const splits = kmSplits([
        [0, 0],
        [600_000, 20 * 3_600_000],
      ]);
      expect(splits).toHaveLength(500);
      expect(splits.every((x) => x.m === 1000)).toBe(true);
    });

    it("an elevation from a CSV outside 0..20,000 m is dropped", () => {
      const csv =
        "date,duration_min,elevation_m\n2026-05-01 07:00,60,-12\n2026-05-02 07:00,60,25000\n2026-05-03 07:00,60,800\n";
      const parsed = parseCsvFile(new TextEncoder().encode(csv), "UTC").sessions;
      expect(parsed.map((x) => x.elevationM)).toEqual([null, null, 800]);
      for (const x of parsed) expect(saveable(x)).toBeUndefined();
    });

    it("a device's heart rate outside 30..240 and splits past the limits are dropped", () => {
      const odd = inWorkoutRanges({
        startedAt: Date.UTC(2026, 4, 1, 7),
        offsetMin: 0,
        discipline: "ride",
        durationSec: 3600,
        distanceM: 30_000,
        elevationM: 20_001,
        title: null,
        notes: null,
        effort: null,
        feel: null,
        splits: [
          { m: 1000, sec: 120 },
          { m: 1000, sec: 90_000 },
          { m: 1000, sec: 120 },
        ],
        avgHr: 250.7,
        maxHr: 254,
        hrSamples: [],
      });
      expect(odd).toMatchObject({
        elevationM: null,
        avgHr: null,
        maxHr: null,
        splits: [{ m: 1000, sec: 120 }],
      });
      expect(saveable(odd)).toBeUndefined();
    });
  });

  it("match library names the way the Python matcher did", () => {
    expect(matchExercise("Bench Press (Barbell)", EXERCISES)).toBe("bench-press");
    expect(matchExercise("Squat (Barbell)", EXERCISES)).toBe("back-squat");
    expect(matchExercise("Cable Thing Nobody Has (Cable)", EXERCISES)).toBeNull();
  });
});
