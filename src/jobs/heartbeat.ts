/**
 * Worker heartbeat (spec/misc.md §4 `record_heartbeat`, spec/core.md §1 `/health/worker`, `worker_state()`).
 * Every trigger upserts the single `scheduler` row; `jobs` is merged with `json_patch`, so the row keeps the last
 * result of every job even though the three triggers run different jobs.
 *
 * Each trigger also keeps its own row (`trigger:<name>`) with its last tick and its own run of failing ticks.
 * The shared row alone could not show a daily trigger that stopped (the 5-minute one keeps it fresh) or a daily
 * job failing every night (the next good 5-minute tick reset its count).
 */
import { eq, inArray, sql } from "drizzle-orm";
import { runBatch } from "../db/batch.ts";
import type { Db } from "../db/client.ts";
import { type HeartbeatJobs, workerHeartbeats } from "../db/schema/index.ts";
import type { Logger } from "../lib/logger.ts";
import { toWire } from "../lib/time.ts";
import { uuid7 } from "../lib/uuid7.ts";

export const WORKER_NAME = "scheduler";
/**
 * The most frequent trigger fires every 5 minutes; three missed ticks is stale (DESIGN.md §9: "stale after 15 min").
 * Python used max(180 s, 3 x WORKER_INTERVAL_SECONDS) for the same three-ticks rule.
 */
export const STALE_AFTER_SECONDS = 900;

export type JobReport = HeartbeatJobs;

/** Mirrors `Trigger` in scheduled.ts (which imports this file). */
export type TriggerName = "frequent" | "quarter" | "daily";

export const triggerRowName = (t: TriggerName) => `trigger:${t}`;

/**
 * Per trigger: stale after three missed ticks (the daily one after a day and two hours: a missed night shows by the
 * next morning), failing after this many ticks in a row with a failed job. One bad tick is an error email
 * (`error_alerts`), not an outage on the status page.
 */
export const TRIGGER_HEALTH: Readonly<
  Record<TriggerName, { staleAfterSeconds: number; failingTicks: number }>
> = {
  frequent: { staleAfterSeconds: 900, failingTicks: 3 },
  quarter: { staleAfterSeconds: 2700, failingTicks: 2 },
  daily: { staleAfterSeconds: 26 * 3600, failingTicks: 2 },
};
const TRIGGER_NAMES = Object.keys(TRIGGER_HEALTH) as TriggerName[];

export const heartbeatStmt = (db: Db, report: JobReport, durationMs: number, now: number) => {
  const failed = Object.values(report).some((r) => "error" in r);
  const clearKeys = JSON.stringify(Object.fromEntries(Object.keys(report).map((k) => [k, null])));
  return db
    .insert(workerHeartbeats)
    .values({
      id: uuid7(now),
      name: WORKER_NAME,
      lastTickAt: now,
      durationMs,
      jobs: report,
      failingTicks: failed ? 1 : 0,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: workerHeartbeats.name,
      set: {
        lastTickAt: sql`excluded.last_tick_at`,
        durationMs: sql`excluded.duration_ms`,
        // RFC 7396 merges nested objects, so first null out this tick's jobs: a job's entry is replaced whole
        // (`{error}` must not survive next to a later `{result}`).
        jobs: sql`json_patch(json_patch(${workerHeartbeats.jobs}, ${clearKeys}), excluded.jobs)`,
        failingTicks: failed ? sql`${workerHeartbeats.failingTicks} + 1` : sql`0`,
        updatedAt: now,
      },
    });
};

/** The trigger's own row: its last tick, this tick's jobs only, and its own run of failing ticks. */
export const triggerHeartbeatStmt = (
  db: Db,
  trigger: TriggerName,
  report: JobReport,
  durationMs: number,
  now: number,
) => {
  const failed = Object.values(report).some((r) => "error" in r);
  return db
    .insert(workerHeartbeats)
    .values({
      id: uuid7(now),
      name: triggerRowName(trigger),
      lastTickAt: now,
      durationMs,
      jobs: report,
      failingTicks: failed ? 1 : 0,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: workerHeartbeats.name,
      set: {
        lastTickAt: sql`excluded.last_tick_at`,
        durationMs: sql`excluded.duration_ms`,
        jobs: sql`excluded.jobs`,
        failingTicks: failed ? sql`${workerHeartbeats.failingTicks} + 1` : sql`0`,
        updatedAt: now,
      },
    });
};

/**
 * Upserts the heartbeat (and, given the trigger, its own row) in one batch. Failure is logged, never thrown: a
 * heartbeat problem must not stop the jobs.
 */
export async function recordHeartbeat(
  db: Db,
  log: Logger,
  report: JobReport,
  durationMs: number,
  now: number,
  trigger?: TriggerName,
): Promise<void> {
  try {
    await runBatch(db, [
      heartbeatStmt(db, report, durationMs, now),
      ...(trigger === undefined ? [] : [triggerHeartbeatStmt(db, trigger, report, durationMs, now)]),
    ]);
  } catch (err) {
    log.error("worker heartbeat not recorded", err);
  }
}

export type WorkerState =
  | { status: "never_ran"; last_tick_at: null }
  | {
      status: "ok" | "stale";
      last_tick_at: string;
      age_seconds: number;
      duration_ms: number;
      failing_ticks: number;
      jobs: JobReport;
    };

export const readHeartbeatStmt = (db: Db) =>
  db.select().from(workerHeartbeats).where(eq(workerHeartbeats.name, WORKER_NAME)).limit(1);

type HeartbeatRow = typeof workerHeartbeats.$inferSelect;

/** `/health/worker`'s read: the shared row and the three trigger rows. */
export const readHealthStmt = (db: Db) =>
  db
    .select()
    .from(workerHeartbeats)
    .where(inArray(workerHeartbeats.name, [WORKER_NAME, ...TRIGGER_NAMES.map(triggerRowName)]));

export type HealthVerdict = "ok" | "stale" | "failing" | "never_ran";

/**
 * The public verdict. `stale`: the scheduler or any one trigger missed its ticks (a trigger with no row yet is
 * timed from the scheduler's first tick, so a new deployment gets one full window). `failing`: a trigger's jobs
 * failed on `failingTicks` ticks in a row.
 */
export function workerVerdict(rows: readonly HeartbeatRow[], now: number): HealthVerdict {
  const scheduler = rows.find((r) => r.name === WORKER_NAME);
  if (scheduler === undefined) return "never_ran";
  if (now - scheduler.lastTickAt > STALE_AFTER_SECONDS * 1000) return "stale";
  let failing = false;
  for (const t of TRIGGER_NAMES) {
    const rule = TRIGGER_HEALTH[t];
    const row = rows.find((r) => r.name === triggerRowName(t));
    const last = row?.lastTickAt ?? scheduler.createdAt;
    if (now - last > rule.staleAfterSeconds * 1000) return "stale";
    if ((row?.failingTicks ?? 0) >= rule.failingTicks) failing = true;
  }
  return failing ? "failing" : "ok";
}

/** `worker_state()`: the admin view (spec/misc.md §3 `/v1/admin/metrics`). */
export function workerState(row: HeartbeatRow | undefined, now: number): WorkerState {
  if (row === undefined) return { status: "never_ran", last_tick_at: null };
  // Truncated like Python's int(age.total_seconds()).
  const age = Math.trunc((now - row.lastTickAt) / 1000);
  return {
    status: age > STALE_AFTER_SECONDS ? "stale" : "ok",
    last_tick_at: toWire(row.lastTickAt),
    age_seconds: age,
    duration_ms: row.durationMs,
    failing_ticks: row.failingTicks,
    jobs: row.jobs,
  };
}

/**
 * `/health/worker`: status 200 only when ok, else 503 with the verdict (`stale`, `failing`, `never_ran`); the body
 * never carries jobs, durations, failing counts or which trigger it was. `age_seconds` is the newest tick's age.
 * Pass `rows = "error"` when the read failed (503 `{"status":"unknown"}`).
 */
export function healthWorker(
  rows: readonly HeartbeatRow[] | "error",
  now: number,
): { status: 200 | 503; body: { status: string; age_seconds?: number | null } } {
  if (rows === "error") return { status: 503, body: { status: "unknown" } };
  const verdict = workerVerdict(rows, now);
  const scheduler = rows.find((r) => r.name === WORKER_NAME);
  if (verdict === "never_ran" || scheduler === undefined)
    return { status: 503, body: { status: "never_ran", age_seconds: null } };
  const age = Math.trunc((now - scheduler.lastTickAt) / 1000);
  return { status: verdict === "ok" ? 200 : 503, body: { status: verdict, age_seconds: age } };
}
