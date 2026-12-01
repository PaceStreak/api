/**
 * D1 counts every statement, each one inside a batch too, against a per-invocation cap: 50 queries on Workers Free,
 * 1,000 on Paid (https://developers.cloudflare.com/d1/platform/limits/; src/lib/plan.ts). The queue consumer takes
 * one message per invocation and a cron tick is one invocation, so each must fit with room to spare: this measures
 * the per-id cost of the heavy jobs on the seeded heavy account (5 years, 3,000 workouts, 20 habits) and holds the
 * pack sizes (src/jobs/dispatch.ts) and every split job to the plan's budget, 90% of the cap.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { and, count, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { type Ctx, createCtx } from "../../src/ctx.ts";
import { runBatch, type Stmt } from "../../src/db/batch.ts";
import {
  activityEvents,
  auditLog,
  challengeParticipants,
  challenges,
  clientErrors,
  exportJobs,
  groupMembers,
  habits,
  importJobs,
  notifications,
  profiles,
  users,
  workouts,
} from "../../src/db/schema/index.ts";
import { loadConfig } from "../../src/env.ts";
import { createConsumerRegistry } from "../../src/jobs/consumer.ts";
import { chunk, DELIVER_IDS, idsPerSlice, SLICE_COSTS, SLICE_OVERHEAD } from "../../src/jobs/dispatch.ts";
import { createJobRegistry, runTick } from "../../src/jobs/scheduled.ts";
import { registerConsumers as registerJobConsumers, registerJobs } from "../../src/jobs/tasks/index.ts";
import { d1Budget } from "../../src/lib/plan.ts";
import { fixedClock, setClock, systemClock } from "../../src/lib/time.ts";
import { uuid7 } from "../../src/lib/uuid7.ts";
import "../../src/modules/account/service.ts";
import { exportAttachment } from "../../src/modules/account/service.ts";
import { mergePlan } from "../../src/modules/admin/merge.ts";
import { mergeSlice } from "../../src/modules/admin/service.ts";
import * as game from "../../src/modules/game/service.ts";
import { MAX_MEMBERS, RESOLVE_STATEMENTS, resolveChallenge } from "../../src/modules/groups/service.ts";
import {
  ATTACHMENT_STATEMENTS,
  deliver,
  notifyMany,
  registerConsumers as registerNotificationConsumers,
} from "../../src/modules/notifications/service.ts";
import { type HeavyUser, heavyUser } from "../contract/heavy.ts";
import { signup } from "../fixtures/auth.ts";
import { testDb, uniqueEmail } from "../fixtures/db.ts";
import { api, jsonOf } from "../fixtures/http.ts";
import { person } from "../fixtures/profile.ts";
import { jobCtx, recordingQueue } from "./helpers.ts";

const FREE = d1Budget("free");
const DAY = 86_400_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Runs `stmts` against the test D1 in batches of 50 (setup only; not counted against any invocation). */
async function seed(stmts: readonly Stmt[]): Promise<void> {
  for (const part of chunk(stmts, 50)) await runBatch(testDb().db, part);
}

/** `n` onboarded, public people written straight to D1 (no sign-up round trips); returns their ids. */
async function crowd(n: number, prefix: string): Promise<string[]> {
  const { db } = testDb();
  const now = Date.now();
  const ids = Array.from({ length: n }, () => uuid7(now));
  await seed(
    ids.flatMap((id, i) => [
      db.insert(users).values({
        id,
        createdAt: now,
        updatedAt: now,
        email: uniqueEmail(prefix),
        hashedPassword: "pbkdf2-sha256$v=1$i=1$placeholder$placeholder",
        isVerified: true,
      }),
      db.insert(profiles).values({
        userId: id,
        createdAt: now,
        updatedAt: now,
        handle: `${prefix}${i}`,
        handleFold: `${prefix}${i}`,
        timezone: "UTC",
        birthYear: 1990,
        visibility: "public",
        onboardedAt: now,
        acceptedTermsAt: now,
      }),
    ]),
  );
  return ids;
}

/** Statements `run` spends on a fresh context. */
async function cost(run: (ctx: Ctx) => Promise<unknown>, ctx: Ctx = jobCtx()): Promise<number> {
  const before = ctx.stats.statements;
  await run(ctx);
  return ctx.stats.statements - before;
}

describe("D1 queries per invocation", () => {
  let h: HeavyUser;
  beforeAll(async () => {
    h = await heavyUser();
  }, 120_000);

  it("the tests run on the Free plan's budget: 45 statements of 50", () => {
    expect(jobCtx().cfg.plan).toBe("free");
    expect(jobCtx().cfg.d1Budget).toBe(45);
    expect(d1Budget("paid")).toBe(900);
  });

  it("a recompute and a snapshot of the heavy account stay within their declared per-id cost", async () => {
    // A recompute that writes (the stats job's per-id cost), from a stale projection.
    await testDb().db.run(sql`UPDATE user_stats SET computed_for = '2000-01-01' WHERE user_id = ${h.userId}`);
    const recompute = await cost((ctx) => game.recompute(ctx, h.userId, { notify: false }));
    expect(recompute).toBeGreaterThan(0);
    expect(recompute).toBeLessThanOrEqual(SLICE_COSTS.stats ?? 0);
    // A snapshot (nudges, digest), plus its share of the notes insert.
    const snapshot = await cost((ctx) => game.snapshotsFor(ctx, [h.userId]));
    expect(snapshot + 1).toBeLessThanOrEqual(SLICE_COSTS.nudges ?? 0);
    expect(snapshot + 1).toBeLessThanOrEqual(SLICE_COSTS.digest ?? 0);
  });

  it("every heavy pack fits the budget, and a single id always goes alone at worst", () => {
    for (const job of ["stats", "nudges", "digest"] as const) {
      const n = idsPerSlice(job, FREE);
      expect(n).toBeGreaterThanOrEqual(1);
      expect(n * (SLICE_COSTS[job] ?? 0) + SLICE_OVERHEAD, job).toBeLessThanOrEqual(FREE);
    }
  });

  it("a full rebuild of the heavy account (import, merge, restore) fits one invocation", async () => {
    const n = await cost((ctx) => game.rebuild(ctx, h.userId));
    expect(n).toBeLessThanOrEqual(game.REBUILD_STATEMENTS);
    expect(game.REBUILD_STATEMENTS).toBeLessThanOrEqual(FREE);
  });

  it("a backup attachment of the heavy account costs at most ATTACHMENT_STATEMENTS", async () => {
    const n = await cost((ctx) => exportAttachment(ctx, h.userId));
    expect(n).toBeLessThanOrEqual(ATTACHMENT_STATEMENTS);
  });

  it("a delivery hands the backup notes that do not fit to a fresh message", async () => {
    const me = await signup();
    const queue = recordingQueue();
    const cfg = loadConfig(env);
    if (!cfg.ok) throw new Error(cfg.reasons.join("; "));
    const ctx = createCtx(
      { ...env, JOBS: queue as unknown as Queue },
      cfg.config,
      createExecutionContext(),
      "t",
    );
    const ids = Array.from({ length: 5 }, () => uuid7());
    const [inserted] = (await runBatch(testDb().db, [
      notifyMany(
        jobCtx(),
        ids.map((id, i) => ({
          id,
          userId: me.userId,
          kind: "monthly_backup",
          category: "backup" as const,
          title: "Your monthly PaceStreak backup",
          data: { export_attachment: true },
          dedupeKey: `backup:test-${i}`,
        })),
      ),
    ])) as unknown as [{ id: string }[]];
    expect(inserted).toHaveLength(5);
    await deliver(ctx, ids);
    expect(ctx.stats.statements).toBeLessThanOrEqual(FREE);
    const resent = queue.messages.flatMap((m) => (m.type === "deliver" ? m.ids : []));
    expect(resent.length).toBeGreaterThan(0);
    expect(resent.length).toBeLessThan(5);
    expect(new Set([...ids].slice(5 - resent.length))).toEqual(new Set(resent));
  });

  it("a merge runs in slices, each within the budget, and finishes", async () => {
    const a = await signup();
    const b = await signup();
    const auditId = uuid7();
    const now = Date.now();
    await testDb()
      .db.insert(auditLog)
      .values({
        id: auditId,
        actorId: b.userId,
        action: "user.merge",
        targetType: "user",
        targetId: b.userId,
        detail: { source: a.userId, status: "running" },
        createdAt: now,
        updatedAt: now,
      });
    const total = mergePlan(testDb().db, a.userId, b.userId, false).stmts.length;
    expect(total).toBeGreaterThan(FREE);
    let msg: Parameters<typeof mergeSlice>[1] | null = {
      type: "merge-slice",
      source: a.userId,
      into: b.userId,
      keepSourceProfile: false,
      auditId,
      from: 0,
      moved: {},
    };
    let slices = 0;
    while (msg !== null) {
      const ctx = jobCtx();
      const m: Parameters<typeof mergeSlice>[1] = msg;
      msg = await mergeSlice(ctx, m);
      expect(ctx.stats.statements, `slice ${slices}`).toBeLessThanOrEqual(FREE);
      slices++;
    }
    expect(slices).toBe(Math.ceil(total / (FREE - 5)));
    expect(await testDb().db.select().from(users).where(eq(users.id, a.userId))).toEqual([]);
    const [entry] = await testDb()
      .db.select()
      .from(auditLog)
      .where(and(eq(auditLog.id, auditId)));
    expect(entry?.detail).toHaveProperty("moved");
    expect(entry?.detail).not.toHaveProperty("status");
  });

  it("an announcement to a full group is one inbox statement, delivered in bounded messages", async () => {
    const owner = await person();
    const group = await jsonOf<{ id: string }>(
      await api("/v1/groups", { token: owner.token, json: { name: "Big crew" } }),
    );
    const post = () =>
      api(`/v1/groups/${group.id}/announcements`, {
        token: owner.token,
        json: { body: "Race day is Sunday. Meet at the gate at 7.", pinned: true },
      });
    const statements = (res: Response) => Number(res.headers.get("X-D1-Statements"));
    const members = await crowd(MAX_MEMBERS - 1, "ann");
    const now = Date.now();
    const { db } = testDb();
    const join = (ids: readonly string[]) =>
      seed(
        ids.map((userId) =>
          db
            .insert(groupMembers)
            .values({ id: uuid7(now), groupId: group.id, userId, createdAt: now, updatedAt: now }),
        ),
      );
    await join(members.slice(0, 1));
    const small = await post();
    expect(small.status, await small.clone().text()).toBe(201);
    await join(members.slice(1));
    // `api()` fails a request above the Free budget; the cost must not grow with the group at all.
    const res = await post();
    expect(res.status, await res.clone().text()).toBe(201);
    expect(statements(res)).toBe(statements(small));
    const announcement = await jsonOf<{ id: string }>(res);
    const notes = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.dedupeKey, `announce:${announcement.id}`));
    expect(notes).toHaveLength(MAX_MEMBERS - 1);
    // Delivery goes out as `deliver` messages of DELIVER_IDS notes; each fits its own invocation.
    const ctx = jobCtx();
    await deliver(
      ctx,
      notes.slice(0, DELIVER_IDS).map((n) => n.id),
    );
    expect(ctx.stats.statements).toBeLessThanOrEqual(FREE);
  }, 60_000);

  it("a full challenge resolves in one message of RESOLVE_STATEMENTS, exactly once", async () => {
    const people = await crowd(MAX_MEMBERS, "chal");
    const creator = people[0] as string;
    const now = Date.now();
    const today = utcDay(now);
    const id = uuid7(now);
    const { db } = testDb();
    await db.insert(challenges).values({
      id,
      createdAt: now,
      updatedAt: now,
      title: "Big month",
      kind: "active_days",
      target: 3,
      startsOn: utcDay(now - 12 * DAY),
      endsOn: utcDay(now - 3 * DAY),
      creatorId: creator,
      inviteCode: `z${crypto.randomUUID().replaceAll("-", "").slice(0, 7)}`,
    });
    // Person i logged i % 5 sessions inside the window, so scores, ranks and completions all vary.
    let seq = 1;
    await seed([
      ...people.map((userId) =>
        db
          .insert(challengeParticipants)
          .values({ id: uuid7(now), challengeId: id, userId, createdAt: now, updatedAt: now }),
      ),
      ...people.flatMap((userId, i) =>
        Array.from({ length: i % 5 }, (_, k) => {
          const at = now - (10 - k) * DAY;
          return db.insert(workouts).values({
            id: uuid7(at),
            createdAt: at,
            updatedAt: at,
            userId,
            discipline: "run",
            startedAt: at,
            localDate: utcDay(at),
            clientUpdatedAt: at,
            seq: seq++,
          });
        }),
      ),
    ]);
    const ctx = jobCtx();
    const ids = await resolveChallenge(ctx, id, today);
    expect(ctx.stats.statements).toBeLessThanOrEqual(RESOLVE_STATEMENTS);
    expect(RESOLVE_STATEMENTS).toBeLessThanOrEqual(SLICE_COSTS.challenges ?? 0);
    expect(idsPerSlice("challenges", FREE)).toBe(1);
    expect(ids).toHaveLength(MAX_MEMBERS);
    const frozen = await db
      .select({ n: count() })
      .from(challengeParticipants)
      .where(and(eq(challengeParticipants.challengeId, id), isNotNull(challengeParticipants.finalRank)));
    expect(frozen[0]?.n).toBe(MAX_MEMBERS);
    const done = await db
      .select({ userId: challengeParticipants.userId })
      .from(challengeParticipants)
      .where(and(eq(challengeParticipants.challengeId, id), eq(challengeParticipants.completed, true)));
    // Three or four sessions complete a target of 3: 2 people in every 5.
    expect(done).toHaveLength((MAX_MEMBERS / 5) * 2);
    const events = await db
      .select({ userId: activityEvents.userId })
      .from(activityEvents)
      .where(
        and(
          eq(activityEvents.refKey, `challenge:${id}`),
          inArray(
            activityEvents.userId,
            done.slice(0, 90).map((d) => d.userId),
          ),
        ),
      );
    expect(events).toHaveLength(Math.min(90, done.length));
    // A redelivered message (or the next hour's tick) finds it resolved and writes nothing.
    const again = jobCtx();
    expect(await resolveChallenge(again, id, today)).toEqual([]);
    expect(again.stats.statements).toBeLessThanOrEqual(6);
  }, 120_000);

  it("each cron tick fits one invocation on a busy database, and so does every message it sends", async () => {
    // A tick on an empty database proves little: seed every job's candidates, well past one pack each.
    const now = Date.now();
    const { db } = testDb();
    const zones = [
      "UTC",
      "Asia/Kolkata",
      "America/New_York",
      "Europe/London",
      "Asia/Tokyo",
      "Australia/Sydney",
    ];
    const people = await crowd(240, "busy");
    expect(people.length).toBeGreaterThanOrEqual(zones.length * 24);
    const admin = await signup();
    await db.update(users).set({ role: "admin" }).where(eq(users.id, admin.userId));
    const owner = people[0] as string;
    const stale = now - 9 * DAY;
    await seed([
      // Every local hour has people whose habits remind now, and every person has a snooze that just ran out.
      // Training reminders at every local hour too, so streak nudges are due whatever hour the tick runs.
      ...people.map((userId, i) =>
        db
          .update(profiles)
          // Zone by i, hour by i / zones: every zone gets all 24 local hours. `(i * 7) % 24` covered only a few
          // per zone (the zone count shares a factor with 24), so at some hours of the real day no nudge was due.
          .set({
            timezone: zones[i % zones.length] as string,
            reminderHour: Math.floor(i / zones.length) % 24,
          })
          .where(eq(profiles.userId, userId)),
      ),
      ...people.flatMap((userId, i) =>
        Array.from({ length: 2 }, (_, k) =>
          db.insert(habits).values({
            id: uuid7(now),
            userId,
            name: `Habit ${k}`,
            nameFold: `habit ${k}`,
            startedOn: utcDay(now - 30 * DAY),
            remindHour: (i + k) % 24,
            snoozedUntil: now - 60_000,
            createdAt: now,
            updatedAt: now,
          }),
        ),
      ),
      // 600 notes whose delivery never finished, past one claim (500).
      ...Array.from({ length: 600 }, (_, i) =>
        db.insert(notifications).values({
          id: uuid7(now - 10 * 60_000),
          userId: people[i % people.length] as string,
          kind: "test",
          category: "social",
          title: "Hello",
          createdAt: now - 10 * 60_000,
          updatedAt: now - 10 * 60_000,
        }),
      ),
      // 120 finished challenges, two people each.
      ...Array.from({ length: 120 }, (_, i) => {
        const id = uuid7(now);
        return [
          db.insert(challenges).values({
            id,
            createdAt: now,
            updatedAt: now,
            title: `Done ${i}`,
            startsOn: utcDay(now - 20 * DAY),
            endsOn: utcDay(now - 5 * DAY),
            creatorId: owner,
            inviteCode: `b${crypto.randomUUID().replaceAll("-", "").slice(0, 7)}`,
          }),
          ...[owner, people[1 + (i % 50)] as string].map((userId) =>
            db
              .insert(challengeParticipants)
              .values({ id: uuid7(now), challengeId: id, userId, createdAt: now, updatedAt: now }),
          ),
        ];
      }).flat(),
      // A week-old import and export job per person, past one sweep's chunk.
      ...people.flatMap((userId) => [
        db.insert(importJobs).values({
          id: uuid7(stale),
          userId,
          kind: "account",
          objectKey: `imports/${uuid7(stale)}`,
          size: 1,
          createdAt: stale,
          updatedAt: stale,
        }),
        db.insert(exportJobs).values({
          id: uuid7(stale),
          userId,
          kind: "json",
          createdAt: stale,
          updatedAt: stale,
        }),
      ]),
      // New app errors for the hourly alert, past ALERT_LIMIT.
      ...Array.from({ length: 30 }, (_, i) =>
        db.insert(clientErrors).values({
          id: uuid7(now),
          fingerprint: `busy-${i}-${crypto.randomUUID()}`,
          message: `Busy error ${i}`,
          firstSeen: now - 60_000,
          lastSeen: now - 60_000,
          createdAt: now,
          updatedAt: now,
        }),
      ),
    ]);
    // 60 accounts whose deletion grace ran out, past one purge pack.
    const leaving = await crowd(60, "gone");
    await seed(
      leaving.map((userId) =>
        db
          .update(profiles)
          .set({ deletionScheduledAt: now - DAY })
          .where(eq(profiles.userId, userId)),
      ),
    );

    const reg = createJobRegistry();
    registerJobs(reg);
    const consumers = createConsumerRegistry();
    registerJobConsumers(consumers);
    registerNotificationConsumers(consumers);
    game.registerConsumers(consumers);
    const sent: Record<string, number> = {};
    const hour = now - (now % 3_600_000);
    const day = now - (now % DAY);
    /** A job context whose `env.JOBS` is `queue`, as the delivery test builds one. */
    const queued = (queue: ReturnType<typeof recordingQueue>) => {
      const cfg = loadConfig(env);
      if (!cfg.ok) throw new Error(cfg.reasons.join("; "));
      return createCtx(
        { ...env, JOBS: queue as unknown as Queue },
        cfg.config,
        createExecutionContext(),
        "t",
      );
    };
    for (const [trigger, at] of [
      ["quarter", hour + 2 * 60_000],
      ["quarter", hour + 17 * 60_000],
      ["frequent", hour + 5 * 60_000],
      ["daily", day + 3 * 3_600_000 + 23 * 60_000],
    ] as const) {
      // Every invocation of this tick reads the tick's time, as production does: a slice decides who is due from
      // its own clock, and a real clock would make what this test exercises depend on when it runs.
      setClock(fixedClock(at));
      const queue = recordingQueue();
      const ctx = queued(queue);
      const report = await runTick(ctx, trigger, at, { registry: reg, queue });
      expect(report, trigger).not.toBeNull();
      for (const [job, r] of Object.entries(report ?? {}))
        expect(r, `${trigger}: ${job}`).not.toHaveProperty("error");
      expect(ctx.stats.statements, `${trigger} tick`).toBeLessThanOrEqual(FREE);
      // Each message is its own invocation in production: run every one, and every one they send, on a fresh
      // context, holding each to the budget.
      for (let done = 0; done < queue.messages.length; done++) {
        const msg = queue.messages[done] as (typeof queue.messages)[number];
        const kind = msg.type === "job-slice" ? `job-slice:${msg.job}` : msg.type;
        sent[kind] = (sent[kind] ?? 0) + 1;
        const one = queued(queue);
        const meta = { id: "m", attempts: 1 };
        if (msg.type === "job-slice") await consumers.get("job-slice")?.(one, msg, meta);
        else if (msg.type === "purge") await consumers.get("purge")?.(one, msg, meta);
        else if (msg.type === "deliver") await consumers.get("deliver")?.(one, msg, meta);
        else if (msg.type === "game-summaries") await consumers.get("game-summaries")?.(one, msg, meta);
        else throw new Error(`unexpected ${msg.type}`);
        expect(one.stats.statements, `${trigger}: ${JSON.stringify(msg).slice(0, 80)}`).toBeLessThanOrEqual(
          FREE,
        );
      }
    }
    setClock(systemClock);
    // The work went out in packs: one challenge a message, 500 claimed notes in deliver packs, purges of 50.
    expect(sent).toMatchObject({ "job-slice:challenges": 120, purge: 2, "game-summaries": 1 });
    // Streak nudges ran for people without a default chain yet: `load`'s create path, the costliest snapshot.
    expect(sent["job-slice:nudges"]).toBeGreaterThan(0);
    expect(sent.deliver).toBeGreaterThanOrEqual(25);
    // The hourly tick resolved nothing inline: every challenge went out alone and is resolved by now.
    const open = await db
      .select({ n: count() })
      .from(challenges)
      .where(and(eq(challenges.creatorId, owner), sql`${challenges.resolvedAt} IS NULL`));
    expect(open[0]?.n).toBe(0);
  }, 180_000);
});
