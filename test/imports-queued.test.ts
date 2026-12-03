/**
 * Workout file imports too large to parse inside a request (training imports.ts, DESIGN.md §13): staged in R2, then
 * parsed and written by `file-import` queue messages, each held to the Free plan's D1 budget, with the same counts
 * the inline answer has, exactly once however often a message is delivered.
 */
import { createExecutionContext, createMessageBatch, env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { type Ctx, createCtx } from "../src/ctx.ts";
import {
  customExercises,
  importJobs,
  notifications,
  profiles,
  rateCounters,
  workoutSets,
  workouts,
} from "../src/db/schema/index.ts";
import { loadConfig } from "../src/env.ts";
import { createConsumerRegistry, handleDeadLetters } from "../src/jobs/consumer.ts";
import { housekeeping, purgeAccounts } from "../src/jobs/tasks/maintenance.ts";
import { d1Budget } from "../src/lib/plan.ts";
import {
  fileImportSlice,
  IMPORT_MAX_ROWS,
  INLINE_FILE_BYTES,
  importFile,
  importRowsKey,
  importStatus,
  ROWS_PER_SESSION,
  ROWS_PER_SET,
  WRITE_SESSIONS,
  waitingText,
} from "../src/modules/training/imports.ts";
import { registerConsumers as registerTrainingConsumers } from "../src/modules/training/service.ts";
import { authedBatch, seedUser, testDb } from "./fixtures/db.ts";
import { person } from "./fixtures/game.ts";
import { api, jsonOf } from "./fixtures/http.ts";
import { upload } from "./fixtures/training.ts";
import { type RecordingQueue, recordingQueue } from "./jobs/helpers.ts";

const FREE = d1Budget("free");
const DAY = 86_400_000;
type Json = Record<string, unknown>;

/** A context whose queue is `queue`, so no message reaches the test worker's own consumer. */
function queuedCtx(queue: RecordingQueue): Ctx {
  const cfg = loadConfig(env);
  if (!cfg.ok) throw new Error(cfg.reasons.join("; "));
  return createCtx({ ...env, JOBS: queue as unknown as Queue }, cfg.config, createExecutionContext(), "t");
}

function request(filename: string, text: string, fields: Record<string, string> = {}): Request {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append("file", new Blob([new TextEncoder().encode(text)]), filename);
  return new Request("https://api.pacestreak.test/v1/workouts/import", { method: "POST", body: form });
}

/** Runs every `file-import` message the import sends, each as its own invocation on a fresh context. */
async function drain(queue: RecordingQueue, redeliver = false): Promise<number> {
  let n = 0;
  for (let i = 0; i < queue.messages.length; i++) {
    const msg = queue.messages[i];
    if (msg?.type !== "file-import") continue;
    const ctx = queuedCtx(queue);
    await fileImportSlice(ctx, msg.jobId);
    expect(ctx.stats.statements, `message ${n}`).toBeLessThanOrEqual(FREE);
    // Delivered twice: the copy moves the job on or finds nothing to do; it never writes a slice twice.
    if (redeliver) {
      const again = queuedCtx(queue);
      await fileImportSlice(again, msg.jobId);
      expect(again.stats.statements, `message ${n} again`).toBeLessThanOrEqual(FREE);
    }
    n++;
  }
  return n;
}

/** Activity CSV: one session a day back from yesterday, long notes so the file passes the inline limit. */
function activityCsv(sessions: number): string {
  const note = "Easy aerobic run along the river, ".repeat(12);
  const rows = Array.from({ length: sessions }, (_, i) => {
    const day = new Date(Date.now() - (i + 1) * DAY).toISOString().slice(0, 10);
    return `${day},Running,0:30:00,5,Run ${i},${note}`;
  });
  return `date,type,duration,distance,title,notes\n${rows.join("\n")}\n`;
}

/**
 * A Strong export: `sessions` workouts of `sets` sets (at least 6), three exercises not in the library; `note` is the
 * workout note Strong repeats on every row.
 */
function strongCsv(sessions: number, sets = 20, note = ""): string {
  const head =
    "Date;Workout Name;Duration;Exercise Name;Set Order;Weight;Reps;Distance;Seconds;Notes;Workout Notes;RPE";
  const rows: string[] = [];
  for (let w = 0; w < sessions; w++) {
    const when = new Date(Date.UTC(2024, 0, 1, 18) + w * DAY).toISOString().slice(0, 19).replace("T", " ");
    for (let k = 0; k < sets; k++) {
      const exercise = k < sets - 5 ? "Bench Press (Barbell)" : `Mystery Press ${k % 3}`;
      rows.push(`${when};Push;1h;${exercise};${k + 1};60;5;0;0;;${note};`);
    }
  }
  return `${head}\n${rows.join("\n")}\n`;
}

describe("queued workout file imports", () => {
  it("a large activity CSV is staged, then written in budgeted slices with the inline answer's counts", async () => {
    const { db } = testDb();
    const user = await seedUser(db);
    const csv = activityCsv(2 * WRITE_SESSIONS + 100);
    expect(csv.length).toBeGreaterThan(INLINE_FILE_BYTES);
    const queue = recordingQueue();
    const ctx = queuedCtx(queue);
    const res = (await importFile(ctx, authedBatch(ctx.db, user), request("runs.csv", csv))) as Json;
    expect(res).toMatchObject({ found: 0, imported: 0, duplicates: 0, queued: true });
    expect(ctx.stats.statements).toBeLessThanOrEqual(FREE);
    const jobId = res.job_id as string;

    // The parse, then three slices of WRITE_SESSIONS, every message delivered twice.
    expect(await drain(queue, true)).toBeGreaterThanOrEqual(2);
    const status = await importStatus(queuedCtx(recordingQueue()), authedBatch(db, user), jobId);
    expect(status).toMatchObject({
      status: "done",
      error: null,
      result: { format: "csv", found: 600, imported: 600, duplicates: 0, problems: [], more_problems: 0 },
    });
    const rows = await db.select({ id: workouts.id }).from(workouts).where(eq(workouts.userId, user.userId));
    expect(rows).toHaveLength(600);
    const note = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, user.userId), eq(notifications.kind, "import_done")));
    expect(note.map((n) => n.title)).toEqual(["Your import is done"]);
    // The staged file and its parsed sessions are gone.
    const [job] = await db.select().from(importJobs).where(eq(importJobs.id, jobId));
    expect(await env.STAGING.head(job?.objectKey ?? "")).toBeNull();
    expect(await env.STAGING.head(`${job?.objectKey}.parsed`)).toBeNull();

    // The same file again: every session is a duplicate.
    const second = recordingQueue();
    const ctx2 = queuedCtx(second);
    const again = (await importFile(ctx2, authedBatch(ctx2.db, user), request("runs.csv", csv))) as Json;
    await drain(second);
    expect(await importStatus(ctx2, authedBatch(db, user), again.job_id as string)).toMatchObject({
      status: "done",
      result: { found: 600, imported: 0, duplicates: 600 },
    });
  }, 120_000);

  it("a last slice redelivered after its write committed still queues the rebuild", async () => {
    const { db } = testDb();
    const user = await seedUser(db);
    const queue = recordingQueue();
    const ctx = queuedCtx(queue);
    const res = (await importFile(
      ctx,
      authedBatch(ctx.db, user),
      request("runs.csv", activityCsv(2 * WRITE_SESSIONS + 100)),
    )) as Json;
    const jobId = res.job_id as string;
    // The parse and the first two slices.
    for (let i = 0; i < 3; i++) await fileImportSlice(queuedCtx(queue), jobId);
    // The last slice commits, then the queue refuses the rebuild: the message throws and is retried.
    const flaky: RecordingQueue = {
      ...recordingQueue(),
      async sendBatch() {
        throw new Error("queue unavailable");
      },
    };
    await expect(fileImportSlice(queuedCtx(flaky), jobId)).rejects.toThrow("queue unavailable");
    expect((await db.select().from(importJobs).where(eq(importJobs.id, jobId)))[0]?.status).toBe("done");
    // The retry finds the job done; the sessions it wrote must still reach the streak and the records.
    const retry = recordingQueue();
    await fileImportSlice(queuedCtx(retry), jobId);
    expect(retry.messages).toContainEqual({ type: "recompute", userId: user.userId, full: true });
  });

  describe("a message that runs out of retries", () => {
    /** The DLQ consumer's turn, with the production routing: the job's own handler never runs again. */
    async function deadLetter(queue: RecordingQueue, jobId: string) {
      const reg = createConsumerRegistry();
      registerTrainingConsumers(reg);
      const batch = createMessageBatch("pacestreak-jobs-dlq", [
        { id: `dead-${jobId}`, timestamp: new Date(), attempts: 1, body: { type: "file-import", jobId } },
      ]);
      await handleDeadLetters(queuedCtx(queue), batch, reg);
    }
    const notes = (userId: string) =>
      testDb()
        .db.select()
        .from(notifications)
        .where(and(eq(notifications.userId, userId), eq(notifications.kind, "import_done")));

    it("fails the job and tells its owner, once, when the parse keeps dying (a file too big for the CPU limit)", async () => {
      const { db } = testDb();
      const user = await seedUser(db);
      const queue = recordingQueue();
      const ctx = queuedCtx(queue);
      const res = (await importFile(
        ctx,
        authedBatch(ctx.db, user),
        request("runs.csv", activityCsv(2 * WRITE_SESSIONS + 100)),
      )) as Json;
      const jobId = res.job_id as string;
      // Every attempt at the parse is killed before the handler can fail the job; the queue dead-letters it.
      const after = recordingQueue();
      await deadLetter(after, jobId);
      await deadLetter(after, jobId); // the DLQ redelivers too
      const status = await importStatus(queuedCtx(recordingQueue()), authedBatch(db, user), jobId);
      expect(status).toMatchObject({
        status: "failed",
        error: "That file could not be imported. Try a smaller file.",
      });
      expect(status.finished_at).not.toBeNull();
      expect((await notes(user.userId)).map((n) => n.title)).toEqual(["Your import failed"]);
      const [job] = await db.select().from(importJobs).where(eq(importJobs.id, jobId));
      expect(await env.STAGING.head(job?.objectKey ?? "")).toBeNull();
      // Nothing was written, so nothing to rebuild.
      expect(after.messages.filter((m) => m.type === "recompute")).toEqual([]);
    }, 120_000);

    it("keeps the slices already written, rebuilds for them and says how far it got", async () => {
      const { db } = testDb();
      const user = await seedUser(db);
      const queue = recordingQueue();
      const ctx = queuedCtx(queue);
      const res = (await importFile(
        ctx,
        authedBatch(ctx.db, user),
        request("runs.csv", activityCsv(2 * WRITE_SESSIONS + 100)),
      )) as Json;
      const jobId = res.job_id as string;
      // The parse and the first slice, then the second slice keeps failing.
      for (let i = 0; i < 2; i++) await fileImportSlice(queuedCtx(queue), jobId);
      const after = recordingQueue();
      await deadLetter(after, jobId);
      const status = await importStatus(queuedCtx(recordingQueue()), authedBatch(db, user), jobId);
      expect(status.status).toBe("failed");
      expect(status.error).toContain(`Imported ${WRITE_SESSIONS} sessions`);
      expect((await notes(user.userId)).map((n) => n.title)).toEqual(["Your import failed"]);
      const rows = await db
        .select({ id: workouts.id })
        .from(workouts)
        .where(eq(workouts.userId, user.userId));
      expect(rows).toHaveLength(WRITE_SESSIONS);
      expect(after.messages).toContainEqual({ type: "recompute", userId: user.userId, full: true });
      const [job] = await db.select().from(importJobs).where(eq(importJobs.id, jobId));
      expect(await env.STAGING.head(`${job?.objectKey ?? ""}.parsed`)).toBeNull();
    }, 120_000);
  });

  it("an inline import retried after its rebuild could not be queued queues it on the retry", async () => {
    const { db } = testDb();
    const user = await seedUser(db);
    const small = activityCsv(3);
    expect(small.length).toBeLessThan(INLINE_FILE_BYTES);
    const flaky: RecordingQueue = {
      ...recordingQueue(),
      async sendBatch() {
        throw new Error("queue unavailable");
      },
    };
    const ctx = queuedCtx(flaky);
    await expect(importFile(ctx, authedBatch(ctx.db, user), request("runs.csv", small))).rejects.toThrow(
      "queue unavailable",
    );
    // The app retries the upload: every session is already there, and the rebuild must still be asked for.
    const queue = recordingQueue();
    const again = queuedCtx(queue);
    const res = (await importFile(again, authedBatch(again.db, user), request("runs.csv", small))) as Json;
    expect(res).toMatchObject({ imported: 0, duplicates: 3 });
    expect(queue.messages).toContainEqual({ type: "recompute", userId: user.userId, full: true });
  });

  it("an unfinished import's parsed sessions go with the account and with the weekly sweep", async () => {
    const { db } = testDb();
    const csv = activityCsv(2 * WRITE_SESSIONS + 100);
    const staged = async (user: Awaited<ReturnType<typeof seedUser>>) => {
      const queue = recordingQueue();
      const ctx = queuedCtx(queue);
      const res = (await importFile(ctx, authedBatch(ctx.db, user), request("runs.csv", csv))) as Json;
      await fileImportSlice(queuedCtx(queue), res.job_id as string); // the parse: `<key>.parsed` holds the sessions
      const [job] = await db
        .select()
        .from(importJobs)
        .where(eq(importJobs.id, res.job_id as string));
      const key = job?.objectKey ?? "";
      expect(await env.STAGING.head(`${key}.parsed`)).not.toBeNull();
      return { id: res.job_id as string, key };
    };

    // The account is deleted while the import is still running (or stuck): nothing of it may stay in R2.
    const leaving = await seedUser(db);
    const a = await staged(leaving);
    await db
      .update(profiles)
      .set({ deletionScheduledAt: Date.now() - 1000 })
      .where(eq(profiles.userId, leaving.userId));
    expect(await purgeAccounts(queuedCtx(recordingQueue()), [leaving.userId])).toBe(1);
    expect(await env.STAGING.head(a.key)).toBeNull();
    expect(await env.STAGING.head(`${a.key}.parsed`)).toBeNull();

    // A job left behind for a week is swept with both objects.
    const stays = await seedUser(db);
    const b = await staged(stays);
    await db
      .update(importJobs)
      .set({ createdAt: Date.now() - 8 * DAY })
      .where(eq(importJobs.id, b.id));
    await housekeeping(queuedCtx(recordingQueue()));
    expect(await db.select().from(importJobs).where(eq(importJobs.id, b.id))).toEqual([]);
    expect(await env.STAGING.head(b.key)).toBeNull();
    expect(await env.STAGING.head(`${b.key}.parsed`)).toBeNull();
  });

  it("a large Strong export creates its custom exercises once across slices", async () => {
    const { db } = testDb();
    const user = await seedUser(db);
    // Twelve sets keep it inside IMPORT_MAX_ROWS; the note makes it a queued file.
    const csv = strongCsv(WRITE_SESSIONS + 50, 12, "Felt strong today ".repeat(3));
    expect(csv.length).toBeGreaterThan(INLINE_FILE_BYTES);
    const queue = recordingQueue();
    const ctx = queuedCtx(queue);
    const res = (await importFile(ctx, authedBatch(ctx.db, user), request("strong.csv", csv))) as Json;
    expect(res.queued).toBe(true);
    // The parse, then two slices of WRITE_SESSIONS.
    expect(await drain(queue)).toBe(3);
    const status = (await importStatus(ctx, authedBatch(db, user), res.job_id as string)) as unknown as {
      result: Json;
    };
    expect(status.result).toMatchObject({
      format: "strong",
      found: WRITE_SESSIONS + 50,
      imported: WRITE_SESSIONS + 50,
      duplicates: 0,
      sets: (WRITE_SESSIONS + 50) * 12,
    });
    expect([...(status.result.new_exercises as string[])].sort()).toEqual([
      "Mystery Press 0",
      "Mystery Press 1",
      "Mystery Press 2",
    ]);
    const customs = await db.select().from(customExercises).where(eq(customExercises.userId, user.userId));
    expect(customs).toHaveLength(3);
  }, 120_000);

  it("imports write at most IMPORT_MAX_ROWS rows a day; the same file again the next day continues", async () => {
    const { db } = testDb();
    const user = await seedUser(db);
    // 300 sessions of 20 sets: 6,000 sets, about 26,000 D1 rows, more than a quarter of the account's day on Free.
    const total = WRITE_SESSIONS + 50;
    const csv = strongCsv(total);
    const perSession = ROWS_PER_SESSION + 20 * ROWS_PER_SET;
    const fits = Math.floor(IMPORT_MAX_ROWS / perSession);
    expect(fits).toBeLessThan(total);
    const result = async () => {
      const queue = recordingQueue();
      const ctx = queuedCtx(queue);
      const res = (await importFile(ctx, authedBatch(ctx.db, user), request("strong.csv", csv))) as Json;
      await drain(queue);
      const status = (await importStatus(ctx, authedBatch(db, user), res.job_id as string)) as unknown as {
        status: string;
        result: Json;
      };
      expect(status.status).toBe("done");
      return status.result;
    };
    const sets = async () =>
      (await db.select().from(workoutSets).where(eq(workoutSets.userId, user.userId))).length;
    const notes = async () =>
      (
        await db
          .select({ body: notifications.body })
          .from(notifications)
          .where(and(eq(notifications.userId, user.userId), eq(notifications.kind, "import_done")))
          .orderBy(notifications.id)
      ).map((n) => n.body);

    const first = await result();
    expect(first).toMatchObject({ found: total, imported: fits, duplicates: 0, sets: fits * 20 });
    expect((first.problems as string[])[0]).toBe(waitingText(total - fits));
    expect(waitingText(total - fits)).toContain("again tomorrow");
    expect(fits * perSession).toBeLessThanOrEqual(IMPORT_MAX_ROWS);
    expect(await sets()).toBe(fits * 20);
    // The app stops asking after two minutes; the inbox note alone tells the person the rest is waiting.
    expect(await notes()).toEqual([
      `Imported ${fits} of ${total} sessions; 0 were already here. ${waitingText(total - fits)}`,
    ]);

    // The same day, uploading the file again (as many times as the hourly limit allows) writes nothing more.
    const again = await result();
    expect(again).toMatchObject({ found: total, imported: 0, duplicates: fits, sets: 0 });
    expect((again.problems as string[])[0]).toBe(waitingText(total - fits));
    expect(await sets()).toBe(fits * 20);
    const [today] = await db
      .select()
      .from(rateCounters)
      .where(eq(rateCounters.key, importRowsKey(user.userId)));
    expect(today?.count).toBe(fits * perSession);

    // The next UTC day, the same file continues where it stopped.
    await db
      .update(rateCounters)
      .set({ windowStart: (today?.windowStart ?? 0) - DAY })
      .where(eq(rateCounters.key, importRowsKey(user.userId)));
    const next = await result();
    expect(next).toMatchObject({ found: total, imported: total - fits, duplicates: fits, problems: [] });
    expect(await sets()).toBe(total * 20);
    expect((await notes())[2]).toBe(
      `Imported ${total - fits} of ${total} sessions; ${fits} were already here.`,
    );
    const customs = await db.select().from(customExercises).where(eq(customExercises.userId, user.userId));
    expect(customs).toHaveLength(3);
  }, 180_000);

  it("an inline upload writes what fits in the day's import rows and says the rest waits", async () => {
    const { db } = testDb();
    const user = await seedUser(db);
    const ctx = queuedCtx(recordingQueue());
    const day = Date.now() - (Date.now() % DAY);
    await db.insert(rateCounters).values({
      key: importRowsKey(user.userId),
      windowStart: day,
      count: IMPORT_MAX_ROWS - ROWS_PER_SESSION,
    });
    const res = (await importFile(
      ctx,
      authedBatch(ctx.db, user),
      request("runs.csv", activityCsv(3)),
    )) as Json;
    expect(res).toMatchObject({ found: 3, imported: 1, duplicates: 0 });
    expect((res.problems as string[])[0]).toBe(waitingText(2));
    expect(waitingText(1)).toContain("1 more session is waiting");
    const [row] = await db
      .select()
      .from(rateCounters)
      .where(eq(rateCounters.key, importRowsKey(user.userId)));
    expect(row?.count).toBe(IMPORT_MAX_ROWS);
  });

  it("an inline upload whose day's rows another import spent first writes nothing and answers 409", async () => {
    const { db } = testDb();
    const user = await seedUser(db);
    const ctx = queuedCtx(recordingQueue());
    const authed = authedBatch(ctx.db, user);
    const write = authed.write.bind(authed);
    // Between this upload's read and its write, another one spends the day.
    authed.write = (async (...stmts: Parameters<typeof write>) => {
      await db.insert(rateCounters).values({
        key: importRowsKey(user.userId),
        windowStart: Date.now() - (Date.now() % DAY),
        count: IMPORT_MAX_ROWS,
      });
      return write(...stmts);
    }) as typeof authed.write;
    await expect(importFile(ctx, authed, request("runs.csv", activityCsv(3)))).rejects.toMatchObject({
      status: 409,
    });
    expect(await db.select().from(workouts).where(eq(workouts.userId, user.userId))).toHaveLength(0);
  });

  it("an unreadable large file fails the job with the inline route's message", async () => {
    const { db } = testDb();
    const user = await seedUser(db);
    const queue = recordingQueue();
    const ctx = queuedCtx(queue);
    const bad = `<gpx><trk><trkseg>${"<trkpt lat='1' lon='2'>".repeat(20_000)}`;
    const res = (await importFile(ctx, authedBatch(ctx.db, user), request("broken.gpx", bad))) as Json;
    await drain(queue);
    expect(await importStatus(ctx, authedBatch(db, user), res.job_id as string)).toMatchObject({
      status: "failed",
      error: "That GPX file could not be read.",
      result: null,
    });
  });

  it("over HTTP: the large upload answers queued within budget, and only its owner sees the job", async () => {
    const me = await person();
    const other = await person();
    const res = await upload(me.token, "/v1/workouts/import", { name: "runs.csv", data: activityCsv(600) });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(Number(res.headers.get("X-D1-Statements"))).toBeLessThanOrEqual(FREE);
    const body = await jsonOf<Json>(res);
    expect(body).toMatchObject({ queued: true, imported: 0, found: 0 });
    const mine = await api(`/v1/workouts/import/${body.job_id}`, { token: me.token });
    expect(mine.status).toBe(200);
    expect(["queued", "running", "done"]).toContain((await jsonOf<Json>(mine)).status);
    expect((await api(`/v1/workouts/import/${body.job_id}`, { token: other.token })).status).toBe(404);
    // A small file is still answered inline, exactly as before.
    const small = await upload(me.token, "/v1/workouts/import", { name: "one.csv", data: activityCsv(1) });
    expect(await jsonOf<Json>(small)).toMatchObject({ format: "csv", found: 1, imported: 1, duplicates: 0 });
  });
});
