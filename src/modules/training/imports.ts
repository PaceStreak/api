/**
 * POST /v1/workouts/import (spec/training-a.md §2): GPX, FIT, CSV, and Strong/Hevy/FitNotes set exports.
 *
 * Parsing is the expensive part (on local workerd, `test/bench/readers.bench.ts`: about 20 ms of CPU per MiB for GPX
 * and FIT, 25 for CSV, 50 for CSV whose naive times are placed in the profile's zone), and the Workers Free plan
 * gives a request 10 ms. So (DESIGN.md §13):
 * - A file up to `INLINE_FILE_BYTES` is parsed in the request and answered exactly as before: the caller, profile
 *   and rate counter; the duplicate check (ids and the ±3 minute window, all sessions at once); one write of every
 *   imported row as JSON.
 * - A larger one is staged in R2 (`imports/<job id>`) with an `import_jobs` row, and the answer carries zero counts,
 *   `"queued": true` and `job_id`. `file-import` queue messages then parse it once (the sessions are kept in R2
 *   next to it) and write `WRITE_SESSIONS` sessions a message, each within the D1 budget and guarded by the job's
 *   offset so a redelivered message writes nothing twice. The last one marks the job done with the same counts the
 *   inline answer has, sends an `import_done` note to the inbox and queues one rebuild.
 *   `GET /v1/workouts/import/{job_id}` reports the job.
 * Imports never post to the feed and earn nothing, so the aggregates and records are rebuilt by a queued full
 * rebuild (`enqueueRebuild`) instead of an inline recompute.
 */
import { sql } from "drizzle-orm";
import { CUSTOM_PREFIX, DISCIPLINE_BY_ID, EXERCISES } from "../../catalog/exercises.ts";
import type { Ctx } from "../../ctx.ts";
import { type AuthedBatch, abortUnless, isCondAbort, runBatch, type Stmt, toWire } from "../../db/batch.ts";
import { collectMultipart } from "../../heavy/multipart.ts";
import { enqueue } from "../../jobs/dispatch.ts";
import { conflict, HttpError, notFound } from "../../lib/errors.ts";
import { fold } from "../../lib/fold.ts";
import { pyRound } from "../../lib/format.ts";
import { BUCKETS, bucketKey, perUser, windowStart } from "../../lib/ratelimit.ts";
import { localParts } from "../../lib/time.ts";
import { uuid7 } from "../../lib/uuid7.ts";
import { enqueueRebuild } from "../game/service.ts";
import { dispatchNotified, notify } from "../notifications/service.ts";
import {
  check,
  clip,
  ImportFormatError,
  MAX_BYTES,
  MAX_SESSIONS,
  parse,
  problemFor,
  sniff,
  zoneSeconds,
} from "./importers.ts";
import {
  guessPattern,
  isLiftingCsv,
  LiftingFormatError,
  type LiftingSession,
  matchExercise,
  parseLifting,
} from "./lifting.ts";
import * as repo from "./repo.ts";
import { profileOf, type setJson, type WorkoutRow } from "./workouts.ts";

const NAMESPACE = "6f1c2a52-6b8e-4c0e-9d7e-3a1f5b8c9e01";
const WINDOW_MS = 3 * 60_000;
const MAX_CUSTOMS = 300;

/** Python `started_at.astimezone(UTC).isoformat()`: microseconds only when non-zero. */
export function pyIsoUtc(ms: number): string {
  const frac = ((ms % 1000) + 1000) % 1000;
  return `${new Date(ms).toISOString().slice(0, 19)}${frac ? `.${String(frac).padStart(3, "0")}000` : ""}+00:00`;
}

/** RFC 4122 UUIDv5 (SHA-1), as Python's `uuid5`. */
export async function uuid5(namespace: string, name: string): Promise<string> {
  const ns = Uint8Array.from(namespace.replaceAll("-", "").match(/../g) ?? [], (h) => Number.parseInt(h, 16));
  const bytes = new Uint8Array([...ns, ...new TextEncoder().encode(name)]);
  const h = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)).slice(0, 16);
  h[6] = ((h[6] ?? 0) & 0x0f) | 0x50;
  h[8] = ((h[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const missingFile = () =>
  new HttpError(422, [{ type: "missing", loc: ["body", "file"], msg: "Field required", input: null }]);

/**
 * Files up to this size are parsed in the request (about 5 ms for GPX or FIT); larger ones go to the queue. A queued
 * file is still parsed in one message with the same 10 ms, so a higher threshold would only move that parse into a
 * request that also reads and writes D1.
 */
export const INLINE_FILE_BYTES = 256 * 1024;
/** Sessions one queued `file-import` message writes: a duplicate read and one write, well inside the D1 budget. */
export const WRITE_SESSIONS = 250;

/** D1 rows one imported session writes: the row and its seven index entries. */
export const ROWS_PER_SESSION = 8;
/** D1 rows one imported set writes: the row, its primary key and two index entries. */
export const ROWS_PER_SET = 4;
/**
 * Most D1 rows one person's workout file imports write in a UTC day (D1's own day), against the 100,000 rows written
 * a day that every account, production and staging share on Free (src/lib/plan.ts), as the habits import is held to
 * IMPORT_MAX_DAYS: years of Strong history would spend most of the day in one upload. Counted across uploads on a
 * `rate_counters` row (`importRowsKey`), bumped in the batch that writes the sessions, so uploading the file again
 * the same day writes nothing more. New sessions past it are counted and left; the same file uploaded the next day
 * skips what is already here and continues.
 */
export const IMPORT_MAX_ROWS = 20_000;
const DAY_SECONDS = 86_400;

/** The `rate_counters` key of a person's imported rows today (IMPORT_MAX_ROWS). */
export const importRowsKey = (userId: string) => bucketKey("import_rows", userId);

const rowsFor = (sets: number) => ROWS_PER_SESSION + ROWS_PER_SET * sets;

/** Rows today's imports may still write, from `repo.importRowsOn`'s result. */
const rowsLeft = (today: readonly { count: number }[]) =>
  Math.max(0, IMPORT_MAX_ROWS - (today[0]?.count ?? 0));

/** What the answer and the inbox note say about new sessions left for another day (IMPORT_MAX_ROWS). */
export const waitingText = (n: number) =>
  `${n} more session${n === 1 ? " is" : "s are"} waiting: imports are limited to ${IMPORT_MAX_ROWS.toLocaleString("en")} rows a day. Upload the same file again tomorrow (after 00:00 UTC) to import ${n === 1 ? "it" : "them"}; sessions already here are skipped.`;

/** The upload's form fields, kept on the job for the queued path. */
interface UploadOptions {
  filename: string;
  discipline: string | null;
  unit: string | null;
}

/** A parsed file, ready to write: what the inline answer and the queued job both work from. */
interface Prepared {
  format: string;
  found: number;
  problems: string[];
  /** Activity sessions (GPX, FIT, CSV), oldest first. */
  activity: Candidate[];
  /** Lifting sessions (Strong, Hevy, FitNotes) with their ids, in file order. */
  lifting: { s: LiftingSession; id: string }[];
}

/** Totals so far, kept on the job between messages. */
interface Counts {
  imported: number;
  duplicates: number;
  sets: number;
  newExercises: string[];
  /** New sessions left for an upload of the file on another day (IMPORT_MAX_ROWS). */
  remaining: number;
}

const LIFTING_FORMATS: ReadonlySet<string> = new Set(["strong", "hevy", "fitnotes"]);

const noCounts = (): Counts => ({ imported: 0, duplicates: 0, sets: 0, newExercises: [], remaining: 0 });

/** The answer the app reads, from a prepared file and what was written. */
function answer(p: Prepared, c: Counts) {
  const base = { format: p.format, found: p.found, imported: c.imported, duplicates: c.duplicates };
  const all = c.remaining > 0 ? [waitingText(c.remaining), ...p.problems] : p.problems;
  const problems = { problems: all.slice(0, 50), more_problems: Math.max(0, all.length - 50) };
  if (!LIFTING_FORMATS.has(p.format)) return { ...base, ...problems };
  return { ...base, sets: c.sets, new_exercises: c.newExercises.slice(0, 50), ...problems };
}

/** Reads the form: the file and its options, refusing what can be refused without parsing. */
async function readUpload(req: Request) {
  const form = await collectMultipart(req.body, req.headers.get("Content-Type"), {
    maxFileBytes: MAX_BYTES,
    tooLarge: () => new HttpError(422, "That file is larger than 15 MB."),
  });
  const discipline = form.fields.get("discipline") ?? null;
  if (discipline !== null && !DISCIPLINE_BY_ID.has(discipline))
    throw new HttpError(422, "Unknown discipline");
  const file = form.files.get("file");
  if (file === undefined) throw missingFile();
  const unit = form.fields.get("unit") ?? null;
  if (unit !== null && unit !== "kg" && unit !== "lb") throw new HttpError(422, "Unit is kg or lb");
  return { file, opts: { filename: file.filename, discipline, unit } satisfies UploadOptions };
}

const isLifting = (opts: UploadOptions, bytes: Uint8Array) =>
  opts.filename.toLowerCase().endsWith(".csv") && isLiftingCsv(bytes);

/** Parses the file and builds its candidates (Python's checks, uuid5 ids). Throws the 422s of the inline route. */
async function prepare(
  ctx: Ctx,
  uid: string,
  bytes: Uint8Array,
  opts: UploadOptions,
  p: ReturnType<typeof profileOf>,
): Promise<Prepared> {
  const now = ctx.clock.now();
  if (isLifting(opts, bytes)) {
    let parsed: ReturnType<typeof parseLifting>;
    try {
      parsed = parseLifting(bytes, p.timezone, opts.unit ?? p.weightUnit);
    } catch (err) {
      if (err instanceof LiftingFormatError) throw new HttpError(422, err.message);
      throw err;
    }
    if (parsed.sessions.length > MAX_SESSIONS)
      throw new HttpError(422, `One upload can hold at most ${MAX_SESSIONS} sessions.`);
    const problems = [...parsed.problems];
    const lifting: Prepared["lifting"] = [];
    for (const s of parsed.sessions) {
      const year = Number(new Date(s.startedAt + s.offsetMin * 60_000).toISOString().slice(0, 4));
      if (s.startedAt > now + 10 * 60_000 || year < 1990) {
        problems.push(
          `Session on ${new Date(s.startedAt + s.offsetMin * 60_000).toISOString().slice(0, 10)} has an impossible date.`,
        );
        continue;
      }
      lifting.push({ s, id: await uuid5(NAMESPACE, `${uid}:strength:${pyIsoUtc(s.startedAt)}`) });
    }
    return { format: parsed.format, found: parsed.sessions.length, problems, activity: [], lifting };
  }
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(opts.filename, bytes, p.timezone, opts.discipline);
  } catch (err) {
    if (err instanceof ImportFormatError) throw new HttpError(422, err.message);
    throw err;
  }
  const year = new Date(now).getUTCFullYear();
  const maxHr = p.maxHr || (p.birthYear ? 220 - (year - p.birthYear) : null);
  const problems = [...parsed.problems];
  const activity: Candidate[] = [];
  for (const s of [...parsed.sessions].sort((a, b) => a.startedAt - b.startedAt)) {
    const reason = check(s, now);
    if (reason !== null) {
      problems.push(problemFor(s, reason));
      continue;
    }
    activity.push({
      id: await uuid5(NAMESPACE, `${uid}:${s.discipline}:${pyIsoUtc(s.startedAt)}`),
      startedAt: s.startedAt,
      anyDiscipline: true,
      fields: {
        discipline: s.discipline,
        title: s.title,
        notes: s.notes,
        durationSec: s.durationSec,
        distanceM: s.distanceM,
        elevationM: s.elevationM,
        effort: s.effort,
        feel: s.feel,
        splits: s.splits,
        avgHr: s.avgHr,
        maxHr: s.maxHr,
        hrZones: maxHr && s.hrSamples.length > 0 ? zoneSeconds(s.hrSamples, maxHr) : [],
      },
      sets: [],
    });
  }
  return { format: parsed.format, found: parsed.sessions.length, problems, activity, lifting: [] };
}

/** Writes `part` of a prepared file (all of it inline, a slice when queued); `pre`/`post` ride in its write batch. */
async function writePart(
  ctx: Ctx,
  batch: Batch,
  tz: string,
  p: Prepared,
  part: { from: number; to: number },
  extra: { pre: Stmt[]; post: (c: Counts) => Stmt[]; rebuild: boolean; budget: number },
  known: readonly { id: string; name: string }[] | null = null,
): Promise<Counts> {
  if (LIFTING_FORMATS.has(p.format)) {
    // The request read them with its first batch; a queued slice reads them fresh, after the slices before it.
    const customs = known ?? (await batch.read(repo.allCustoms(ctx.db, batch.userId)))[1];
    return importLifting(ctx, batch, tz, p.lifting.slice(part.from, part.to), customs, extra);
  }
  const counts = (w: Written): Counts => ({
    imported: w.imported,
    duplicates: w.duplicates,
    sets: 0,
    newExercises: [],
    remaining: w.remaining,
  });
  const w = await write(ctx, batch, tz, p.activity.slice(part.from, part.to), extra.pre, {
    post: (x) => extra.post(counts(x)),
    rebuild: extra.rebuild,
    budget: extra.budget,
  });
  return counts(w);
}

const sessionsOf = (p: Prepared) => p.activity.length + p.lifting.length;

export async function importFile(ctx: Ctx, authed: AuthedBatch, req: Request) {
  const db = ctx.db;
  const uid = authed.userId;
  const now = ctx.clock.now();
  const limit = perUser(db, BUCKETS.importFile, uid, now);
  const [, counter, prof, customs, today] = await authed.read(
    limit.counter,
    repo.profile(db, uid),
    repo.allCustoms(db, uid),
    repo.importRowsOn(db, importRowsKey(uid), windowStart(now, DAY_SECONDS)),
  );
  limit.check(counter);
  const { file, opts } = await readUpload(req);
  if (file.bytes.length > INLINE_FILE_BYTES) return queueImport(ctx, authed, file.bytes, opts);
  const p = profileOf(prof);
  const prepared = await prepare(ctx, uid, file.bytes, opts, p);
  let counts: Counts;
  try {
    counts = await writePart(
      ctx,
      authed,
      p.timezone,
      prepared,
      { from: 0, to: sessionsOf(prepared) },
      { pre: [], post: () => [], rebuild: true, budget: rowsLeft(today) },
      customs,
    );
  } catch (err) {
    // Another import of this person's spent the day's rows between the read and the write.
    if (isCondAbort(err))
      throw conflict(
        "Another import is being written. Upload this file again in a minute: sessions already here are skipped.",
      );
    throw err;
  }
  return answer(prepared, counts);
}

// ---- queued imports ---------------------------------------------------------------------------------------------

/** What a queued file import carries between messages, on `import_jobs.state`. */
interface FileJobState extends UploadOptions {
  /** `parse` until the sessions are staged, then `write` until every slice is written. */
  step: "parse" | "write";
  counts: Counts;
}

const parsedKey = (objectKey: string) => `${objectKey}.parsed`;

/** Every R2 object a file import job may have staged: the upload and, once parsed, its sessions. */
export const stagedImportKeys = (objectKey: string) => [objectKey, parsedKey(objectKey)];

/** Stages a large file and answers at once: zero counts, `queued`, and the job to ask about. */
async function queueImport(ctx: Ctx, authed: AuthedBatch, bytes: Uint8Array, opts: UploadOptions) {
  // Refuse what the first bytes already rule out, as the inline path would.
  if (!isLifting(opts, bytes)) {
    try {
      sniff(opts.filename, bytes);
    } catch (err) {
      if (err instanceof ImportFormatError) throw new HttpError(422, err.message);
      throw err;
    }
  }
  const now = ctx.clock.now();
  const id = uuid7(now);
  const key = `imports/${id}`;
  await ctx.env.STAGING.put(key, bytes);
  const state: FileJobState = { ...opts, step: "parse", counts: noCounts() };
  await authed.write(
    repo.insertImportJob(ctx.db, {
      id,
      userId: authed.userId,
      kind: isLifting(opts, bytes) ? "lifting" : "activity",
      objectKey: key,
      size: bytes.length,
      state: state as unknown as Record<string, unknown>,
      createdAt: now,
      updatedAt: now,
    }),
  );
  await enqueue(ctx.env.JOBS, [{ type: "file-import", jobId: id }]);
  return {
    format: isLifting(opts, bytes) ? "csv" : sniffFormat(opts.filename, bytes),
    found: 0,
    imported: 0,
    duplicates: 0,
    problems: [],
    more_problems: 0,
    queued: true,
    job_id: id,
  };
}

function sniffFormat(filename: string, bytes: Uint8Array): string {
  try {
    return sniff(filename, bytes);
  } catch {
    return "csv";
  }
}

/** The job as `GET /v1/workouts/import/{job_id}` shows it: status, and the inline answer's counts once done. */
function jobOut(job: repo.ImportJobRow) {
  const result = (job.counts as Record<string, unknown> | null)?.result ?? null;
  return {
    id: job.id,
    status: job.status,
    error: job.error,
    result,
    created_at: toWire(job.createdAt),
    finished_at: toWire(job.finishedAt),
  };
}

export async function importStatus(ctx: Ctx, authed: AuthedBatch, jobId: string) {
  const [, rows] = await authed.read(repo.fileImportJob(ctx.db, jobId, authed.userId));
  const job = rows[0];
  if (job === undefined) throw notFound();
  return jobOut(job);
}

/** A write path for the consumer: the same `read`/`write` shape as a request's, with no session to check. */
function jobBatch(ctx: Ctx, userId: string): Batch {
  const read = async (...stmts: Stmt[]) => [null, ...((await runBatch(ctx.db, stmts)) as unknown[])];
  const writeAll = async (...stmts: Stmt[]) => (await runBatch(ctx.db, stmts)) as unknown[];
  return { userId, read, write: writeAll } as unknown as Batch;
}

/** Closes an open job and tells its owner, in one write: the `import_done` note goes once per job. */
function finishJob(
  ctx: Ctx,
  job: repo.ImportJobRow,
  noteId: string,
  status: "done" | "failed",
  error: string | null,
  result: Record<string, unknown> | null,
  /** New sessions left for another day (IMPORT_MAX_ROWS), which only the inbox note reports once the app stops asking. */
  waiting = 0,
): Stmt[] {
  const now = ctx.clock.now();
  return [
    repo.updateFileImportJob(
      ctx.db,
      job.id,
      { status, error, finishedAt: now, counts: { result } as unknown as Record<string, number> },
      now,
    ),
    notify(ctx, {
      id: noteId,
      userId: job.userId,
      kind: "import_done",
      category: "backup",
      title: status === "done" ? "Your import is done" : "Your import failed",
      body:
        status === "done" && result !== null
          ? `Imported ${result.imported} of ${result.found} sessions; ${result.duplicates} were already here.${waiting > 0 ? ` ${waitingText(waiting)}` : ""}`
          : (error ?? "That file could not be imported."),
      url: "/settings/data",
      dedupeKey: `import:${job.id}`,
    }),
  ];
}

/**
 * A `file-import` message that ran out of retries (dead-lettered): a parse or a slice that kept failing, most often
 * a file too large for the Free plan's CPU limit, which kills the attempt before the handler can fail the job. The
 * job is failed and its owner told, as the handler would have, so it no longer reads "queued" until housekeeping
 * deletes it. Sessions already written stay, and get the rebuild the last slice would have asked for.
 */
export async function fileImportDeadLettered(ctx: Ctx, jobId: string): Promise<void> {
  const [jobs] = await runBatch(ctx.db, [repo.fileImportJob(ctx.db, jobId)] as const);
  const job = jobs[0];
  if (job === undefined || (job.status !== "queued" && job.status !== "running")) return;
  const imported = (job.state as unknown as FileJobState).counts.imported;
  const error =
    imported > 0
      ? `Imported ${imported} sessions, then the rest of the file could not be imported. Upload it again to finish: sessions already here are skipped.`
      : "That file could not be imported. Try a smaller file.";
  const noteId = uuid7(ctx.clock.now());
  await runBatch(ctx.db, finishJob(ctx, job, noteId, "failed", error, null));
  dispatchNotified(ctx, [{ id: noteId }]);
  await ctx.env.STAGING.delete(stagedImportKeys(job.objectKey));
  if (imported > 0) await enqueueRebuild(ctx, job.userId);
}

/**
 * One `file-import` message: the parse (once; the sessions go to R2) or the next `WRITE_SESSIONS` sessions. A failed
 * parse or write the person can act on (a 4xx: unreadable file, too many custom exercises) fails the job with its
 * message; anything else throws, so the queue retries it.
 */
export async function fileImportSlice(ctx: Ctx, jobId: string): Promise<void> {
  const [jobs] = await runBatch(ctx.db, [repo.fileImportJob(ctx.db, jobId)] as const);
  const job = jobs[0];
  if (job === undefined) return;
  if (job.status === "done") {
    // A message delivered again after the last slice committed: what follows that commit (the rebuild, the staged
    // objects' removal) may never have run, and both are safe to repeat. The note is left to the delivery sweep.
    const result = (job.counts as { result?: { imported?: number } } | null)?.result;
    if ((result?.imported ?? 0) > 0) await enqueueRebuild(ctx, job.userId);
    await ctx.env.STAGING.delete(stagedImportKeys(job.objectKey));
    return;
  }
  if (job.status !== "queued" && job.status !== "running") return;
  const state = job.state as unknown as FileJobState;
  const now = ctx.clock.now();
  // The note's id is fixed up front, so it can be delivered after a batch whose results are not returned here.
  const noteId = uuid7(now);
  const finish = (
    status: "done" | "failed",
    error: string | null,
    result: Record<string, unknown> | null,
    waiting = 0,
  ) => finishJob(ctx, job, noteId, status, error, result, waiting);
  const cleanUp = async () => {
    dispatchNotified(ctx, [{ id: noteId }]);
    await ctx.env.STAGING.delete(stagedImportKeys(job.objectKey));
  };
  const fail = async (error: string) => {
    await runBatch(ctx.db, finish("failed", error, null));
    await cleanUp();
  };
  const userError = (err: unknown) => (err instanceof HttpError && err.status < 500 ? err.message : null);

  const [prof, today] = await runBatch(ctx.db, [
    repo.profile(ctx.db, job.userId),
    repo.importRowsOn(ctx.db, importRowsKey(job.userId), windowStart(now, DAY_SECONDS)),
  ] as const);
  const p = profileOf(prof);
  if (state.step === "parse") {
    const obj = await ctx.env.STAGING.get(job.objectKey);
    if (obj === null) return fail("The uploaded file is gone. Upload it again.");
    let prepared: Prepared;
    try {
      prepared = await prepare(ctx, job.userId, new Uint8Array(await obj.arrayBuffer()), state, p);
    } catch (err) {
      const message = userError(err);
      if (message === null) throw err;
      return fail(message);
    }
    await ctx.env.STAGING.put(parsedKey(job.objectKey), JSON.stringify(prepared));
    const next: FileJobState = { ...state, step: "write" };
    await runBatch(ctx.db, [
      repo.updateFileImportJob(
        ctx.db,
        job.id,
        { status: "running", offset: 0, state: next as unknown as Record<string, unknown> },
        now,
      ),
    ]);
    await enqueue(ctx.env.JOBS, [{ type: "file-import", jobId: job.id }]);
    return;
  }

  const staged = await ctx.env.STAGING.get(parsedKey(job.objectKey));
  if (staged === null) return fail("The uploaded file is gone. Upload it again.");
  const prepared = JSON.parse(await staged.text()) as Prepared;
  const from = job.offset;
  const to = Math.min(sessionsOf(prepared), from + WRITE_SESSIONS);
  const last = to >= sessionsOf(prepared);
  const plus = (c: Counts): Counts => ({
    imported: state.counts.imported + c.imported,
    duplicates: state.counts.duplicates + c.duplicates,
    sets: state.counts.sets + c.sets,
    newExercises: [...state.counts.newExercises, ...c.newExercises],
    // A job queued before the cap existed carries no `remaining`.
    remaining: (state.counts.remaining ?? 0) + c.remaining,
  });
  let counts: Counts;
  try {
    counts = await writePart(
      ctx,
      jobBatch(ctx, job.userId),
      p.timezone,
      prepared,
      { from, to },
      {
        // A redelivered message finds the offset moved on and writes nothing.
        pre: [abortUnless(ctx.db, sql`(SELECT "offset" FROM import_jobs WHERE id = ${job.id}) = ${from}`)],
        // The progress, and on the last slice the result and its note, commit with the sessions.
        post: (c) => {
          const next: FileJobState = { ...state, counts: plus(c) };
          return [
            repo.updateFileImportJob(
              ctx.db,
              job.id,
              { status: "running", offset: to, state: next as unknown as Record<string, unknown> },
              now,
            ),
            ...(last ? finish("done", null, answer(prepared, plus(c)), plus(c).remaining) : []),
          ];
        },
        rebuild: false,
        // The job's earlier slices are in today's count already.
        budget: rowsLeft(today),
      },
    );
  } catch (err) {
    if (isCondAbort(err)) {
      // A copy of this message moved the offset on: nothing to do. Otherwise another import spent today's rows
      // between the read and the write, and the queue's retry reads them again.
      const [again] = await runBatch(ctx.db, [repo.fileImportJob(ctx.db, job.id)] as const);
      if (again[0]?.offset === from && (again[0].status === "queued" || again[0].status === "running"))
        throw err;
      return;
    }
    const message = userError(err);
    if (message === null) throw err;
    return fail(message);
  }
  if (!last) {
    await enqueue(ctx.env.JOBS, [{ type: "file-import", jobId: job.id }]);
    return;
  }
  await cleanUp();
  if (plus(counts).imported > 0) await enqueueRebuild(ctx, job.userId);
}

interface Candidate {
  id: string;
  startedAt: number;
  /** Activity imports clash with any discipline; lifting imports only with strength. */
  anyDiscipline: boolean;
  fields: Partial<WorkoutRow> & { discipline: string };
  sets: Omit<ReturnType<typeof setJson>, "workout_id" | "id" | "created_at" | "updated_at" | "user_id">[];
}

/** The request's batch, or the consumer's (`jobBatch`): the same `read`/`write` shape. */
type Batch = Pick<AuthedBatch, "userId" | "read" | "write">;

type Written = { imported: number; duplicates: number; sets: number; remaining: number };

/**
 * Duplicate check and one write for every imported session; then a queued rebuild unless `opts.rebuild` is false.
 * `pre` and `opts.post` (built from the counts) ride in the same write batch, even when nothing is imported.
 */
async function write(
  ctx: Ctx,
  authed: Batch,
  tz: string,
  candidates: readonly Candidate[],
  pre: readonly Stmt[],
  opts: { post?: (w: Written) => Stmt[]; rebuild?: boolean; seenBefore?: boolean; budget: number },
): Promise<Written & { importedIds: Set<string> }> {
  const db = ctx.db;
  const uid = authed.userId;
  const now = ctx.clock.now();
  const out = { imported: 0, duplicates: 0, sets: 0, remaining: 0, importedIds: new Set<string>() };
  // Rows today's imports may still spend (IMPORT_MAX_ROWS); once a session does not fit, every later new one waits.
  let left = opts.budget;
  let spent = 0;
  // Sessions of this very file already written (an upload retried after its rebuild could not be queued): the
  // rebuild is asked for again, since nothing else would ever fold them into the streak. It is idempotent.
  let seenBefore = opts.seenBefore ?? false;
  const rebuildIfSeen = async () => {
    if (seenBefore && opts.rebuild !== false) await enqueueRebuild(ctx, uid);
  };
  if (candidates.length === 0) {
    const stmts = [...pre, ...(opts.post?.(out) ?? [])];
    if (stmts.length > 0) await authed.write(...(stmts as [Stmt, ...Stmt[]]));
    await rebuildIfSeen();
    return out;
  }
  const times = candidates.map((c) => c.startedAt);
  const [, existing, window] = await authed.read(
    repo.workoutsByIds(
      db,
      candidates.map((c) => c.id),
    ),
    repo.workoutsBetween(db, uid, Math.min(...times) - WINDOW_MS, Math.max(...times) + WINDOW_MS),
  );
  const byId = new Map(existing.filter((w) => w.userId === uid).map((w) => [w.id, w]));
  const live = window.map((w) => ({ startedAt: w.startedAt, discipline: w.discipline }));
  const rows: Record<string, unknown>[] = [];
  const setRows: ReturnType<typeof setJson>[] = [];
  const revived: string[] = [];
  for (const c of candidates) {
    const old = byId.get(c.id);
    const clash = live.some(
      (w) =>
        (c.anyDiscipline || w.discipline === "strength") &&
        w.startedAt >= c.startedAt - WINDOW_MS &&
        w.startedAt <= c.startedAt + WINDOW_MS,
    );
    // Someone else's row under this id (only possible by a forged collision) is never touched.
    const foreign = existing.some((w) => w.id === c.id && w.userId !== uid);
    if (clash || foreign || (old !== undefined && old.deletedAt === null)) {
      if (old !== undefined && old.deletedAt === null && old.source === "import") seenBefore = true;
      out.duplicates++;
      continue;
    }
    if (out.remaining > 0 || rowsFor(c.sets.length) > left) {
      out.remaining++;
      continue;
    }
    left -= rowsFor(c.sets.length);
    spent += rowsFor(c.sets.length);
    const local = localParts(c.startedAt, tz);
    const w: WorkoutRow = {
      ...(old ?? {
        id: c.id,
        createdAt: now,
        userId: uid,
        title: null,
        notes: null,
        durationSec: null,
        distanceM: null,
        elevationM: null,
        effort: null,
        feel: null,
        soreness: null,
        pump: null,
        avgHr: null,
        maxHr: null,
        hrZones: [],
        routineId: null,
        tags: [],
        splits: [],
        gearId: null,
        gymId: null,
        seq: 0,
      }),
      ...c.fields,
      startedAt: c.startedAt,
      localDate: local.date,
      localHour: local.hour,
      source: "import",
      clientUpdatedAt: now,
      deletedAt: null,
      updatedAt: now,
    } as WorkoutRow;
    if (old !== undefined) revived.push(c.id);
    out.imported++;
    out.importedIds.add(c.id);
    live.push({ startedAt: c.startedAt, discipline: c.fields.discipline });
    rows.push({ ...rowOf(w), seq: out.imported });
    for (const s of c.sets) {
      setRows.push({
        ...s,
        id: uuid7(now),
        created_at: now,
        updated_at: now,
        workout_id: c.id,
        user_id: uid,
      });
      out.sets++;
    }
  }
  const stmts: Stmt[] = [...pre];
  if (rows.length > 0) {
    // Today's count, read before this write, still has room for it (a concurrent import may have spent it: the
    // batch aborts), and moves on with the sessions.
    const key = importRowsKey(uid);
    const day = windowStart(now, DAY_SECONDS);
    stmts.push(
      abortUnless(
        db,
        sql`coalesce((SELECT count FROM rate_counters WHERE key = ${key} AND window_start = ${day}), 0) + ${spent} <= ${IMPORT_MAX_ROWS}`,
      ),
      repo.addImportRows(db, key, day, spent),
    );
    stmts.push(repo.bumpSeq(db, rows.length), ...repo.upsertWorkouts(db, rows, rows.length));
    // A session imported again after it was deleted is live: its trash entry would offer to restore it.
    if (revived.length > 0)
      stmts.push(repo.deleteSetsOf(db, uid, revived), repo.deleteTrash(db, uid, "workout", revived));
    stmts.push(...repo.insertSets(db, setRows));
  }
  stmts.push(...(opts.post?.(out) ?? []));
  if (stmts.length > 0) await authed.write(...(stmts as [Stmt, ...Stmt[]]));
  if (rows.length > 0 && opts.rebuild !== false) await enqueueRebuild(ctx, uid);
  else await rebuildIfSeen();
  return out;
}

const rowOf = (w: WorkoutRow) => ({
  id: w.id,
  created_at: w.createdAt,
  updated_at: w.updatedAt,
  user_id: w.userId,
  discipline: w.discipline,
  title: w.title,
  notes: w.notes,
  started_at: w.startedAt,
  local_date: w.localDate,
  local_hour: w.localHour,
  duration_sec: w.durationSec,
  distance_m: w.distanceM,
  elevation_m: w.elevationM,
  effort: w.effort,
  feel: w.feel,
  soreness: w.soreness,
  pump: w.pump,
  avg_hr: w.avgHr,
  max_hr: w.maxHr,
  hr_zones: w.hrZones,
  routine_id: w.routineId,
  tags: w.tags,
  splits: w.splits,
  gear_id: w.gearId,
  gym_id: w.gymId,
  source: w.source,
  client_updated_at: w.clientUpdatedAt,
  deleted_at: w.deletedAt,
});

/**
 * Strong, Hevy and FitNotes sessions (already date-checked, with their ids): the duplicate check, then names for the
 * sessions that will be written (Python resolved names only for sessions that were not duplicates; resolving all of
 * them could create a custom exercise for a name seen only in a duplicate), then one write.
 */
async function importLifting(
  ctx: Ctx,
  authed: Batch,
  tz: string,
  sessions: readonly { s: LiftingSession; id: string }[],
  customs: readonly { id: string; name: string }[],
  extra: { pre: Stmt[]; post: (c: Counts) => Stmt[]; rebuild: boolean; budget: number },
): Promise<Counts> {
  const now = ctx.clock.now();
  const uid = authed.userId;
  const byName = new Map(customs.map((c) => [c.name.trim().toLowerCase(), `${CUSTOM_PREFIX}${c.id}`]));
  const resolved = new Map<string, string>();
  const created: { id: string; name: string; pattern: string; equipment: string; primary: string[] }[] = [];
  const exerciseId = (name: string) => {
    const known = resolved.get(name);
    if (known !== undefined) return known;
    let found = matchExercise(name, EXERCISES) ?? byName.get(clip(name.trim().toLowerCase(), 60)) ?? null;
    if (found === null) {
      if (customs.length + created.length >= MAX_CUSTOMS)
        throw conflict(`This file has more new exercises than your custom-exercise limit (${MAX_CUSTOMS}).`);
      const [pattern, equipment, primary] = guessPattern(name);
      const id = uuid7(now);
      created.push({ id, name: clip(name.trim(), 60), pattern, equipment, primary });
      found = `${CUSTOM_PREFIX}${id}`;
      byName.set(clip(name.trim().toLowerCase(), 60), found);
    }
    resolved.set(name, found);
    return found;
  };
  // New sessions past the row budget: left before their exercise names are resolved, so they create no customs.
  let remaining = 0;
  const counts = (w: Written): Counts => ({
    imported: w.imported,
    duplicates: sessions.length - w.imported - remaining - w.remaining,
    sets: w.sets,
    newExercises: created.map((c) => c.name),
    remaining: remaining + w.remaining,
  });
  const db = ctx.db;
  const candidates: Candidate[] = [];
  let seenBefore = false;
  let left = extra.budget;
  if (sessions.length > 0) {
    const times = sessions.map((x) => x.s.startedAt);
    const [, existing, window] = await authed.read(
      repo.workoutsByIds(
        db,
        sessions.map((x) => x.id),
      ),
      repo.workoutsBetween(db, uid, Math.min(...times) - WINDOW_MS, Math.max(...times) + WINDOW_MS),
    );
    const live = window.filter((w) => w.discipline === "strength").map((w) => w.startedAt);
    const byId = new Map(existing.map((w) => [w.id, w]));
    const fresh: { s: LiftingSession; id: string }[] = [];
    for (const x of sessions) {
      const old = byId.get(x.id);
      const clash = live.some((t) => t >= x.s.startedAt - WINDOW_MS && t <= x.s.startedAt + WINDOW_MS);
      if (old !== undefined && old.userId === uid && old.deletedAt === null && old.source === "import")
        seenBefore = true;
      if (clash || (old !== undefined && (old.deletedAt === null || old.userId !== uid))) continue;
      if (remaining > 0 || rowsFor(x.s.sets.length) > left) {
        remaining++;
        continue;
      }
      left -= rowsFor(x.s.sets.length);
      live.push(x.s.startedAt);
      fresh.push(x);
    }
    for (const { s, id } of fresh) {
      const positions = new Map<string, number>();
      candidates.push({
        id,
        startedAt: s.startedAt,
        anyDiscipline: false,
        fields: {
          discipline: "strength",
          title: s.title,
          notes: s.notes,
          durationSec: s.durationSec,
          distanceM: null,
          elevationM: null,
        },
        sets: s.sets.map((st) => {
          const ex = exerciseId(st.exercise);
          if (!positions.has(ex)) positions.set(ex, positions.size);
          return {
            exercise_id: ex,
            position: positions.get(ex) ?? 0,
            set_index: st.setIndex,
            superset: st.superset,
            kind: (["work", "warmup", "drop", "failure"].includes(st.kind) ? st.kind : "work") as "work",
            weight_kg: st.weightKg === null ? null : pyRound(st.weightKg, 3),
            reps: st.reps,
            rpe: st.rpe,
            duration_sec: st.durationSec,
            distance_m: st.distanceM,
            completed: true,
          };
        }),
      });
    }
  }
  const pre = [
    ...extra.pre,
    ...repo.insertCustoms(
      db,
      created.map((c) => ({
        id: c.id,
        created_at: now,
        updated_at: now,
        user_id: uid,
        name: c.name,
        name_fold: fold(c.name),
        pattern: c.pattern,
        equipment: c.equipment,
        primary: c.primary,
        secondary: [],
        load_type: "weight",
        rest_sec: 90,
        unilateral: false,
        cue: "Imported - edit it to set the muscles and cue.",
        archived: false,
      })),
    ),
  ];
  const w = await write(ctx, authed, tz, candidates, pre, {
    post: (x) => extra.post(counts(x)),
    rebuild: extra.rebuild,
    seenBefore,
    budget: extra.budget,
  });
  return counts(w);
}
