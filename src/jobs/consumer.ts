/**
 * Consumer of `pacestreak-jobs` (DESIGN.md §9 lane 2): validates each message, routes it by `type` to a registered
 * handler and acks or retries it individually. Handlers must be idempotent (redelivery is normal). After
 * `max_retries` (wrangler.jsonc) a message lands in `pacestreak-jobs-dlq`.
 *
 * - malformed body: logged and acked; retrying cannot make it valid.
 * - no handler registered: retried, so a deploy that adds the handler (or the DLQ) still sees it.
 * - handler throws: retried with exponential backoff.
 *
 * The dead-letter queues (`pacestreak-jobs-dlq`, `pacestreak-jobs-staging-dlq`) come through the same entry point
 * and are routed by queue name to `handleDeadLetters`, which records each message for the hourly error alert, then
 * runs the type's dead-letter handler if it has one (a job its owner is waiting on is failed and they are told).
 */
import * as z from "zod";
import { type Ctx, createCtx, type Deferrer } from "../ctx.ts";
import { loadConfig } from "../env.ts";
import { createLogger } from "../lib/logger.ts";
import { type DeadLetter, recordDeadLetters } from "../modules/ops/service.ts";
import type { JobMessage, MessageOf, MessageType } from "./dispatch.ts";
import { JOB_NAMES } from "./scheduled.ts";

const ids = z.array(z.string().min(1)).min(1).max(100);

export const JobMessageSchema: z.ZodType<JobMessage> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("deliver"), ids }),
  z.object({ type: z.literal("recompute"), userId: z.string().min(1), full: z.boolean().optional() }),
  z.object({ type: z.literal("rebuild-slice"), userId: z.string().min(1), cursor: z.string().nullable() }),
  z.object({ type: z.literal("job-slice"), job: z.enum(JOB_NAMES), ids }),
  z.object({ type: z.literal("import-slice"), jobId: z.string().min(1) }),
  z.object({ type: z.literal("file-import"), jobId: z.string().min(1) }),
  z.object({ type: z.literal("export-slice"), jobId: z.string().min(1), part: z.int().min(0) }),
  z.object({ type: z.literal("purge"), userIds: ids }),
  z.object({ type: z.literal("game-summaries") }),
  z.object({
    type: z.literal("merge-slice"),
    source: z.string().min(1),
    into: z.string().min(1),
    keepSourceProfile: z.boolean(),
    auditId: z.string().min(1),
    from: z.int().min(0),
    moved: z.record(z.string(), z.int().min(0)),
  }),
]);

export interface MessageMeta {
  id: string;
  attempts: number;
}

export type MessageHandler<T extends MessageType> = (
  ctx: Ctx,
  msg: MessageOf<T>,
  meta: MessageMeta,
) => Promise<void>;

export interface ConsumerRegistry {
  register<T extends MessageType>(type: T, handler: MessageHandler<T>): void;
  get<T extends MessageType>(type: T): MessageHandler<T> | undefined;
  /** What to do once a message of `type` has run out of retries; must be idempotent (a DLQ redelivers too). */
  registerDeadLetter<T extends MessageType>(type: T, handler: MessageHandler<T>): void;
  getDeadLetter<T extends MessageType>(type: T): MessageHandler<T> | undefined;
}

export function createConsumerRegistry(): ConsumerRegistry {
  const handlers: { [T in MessageType]?: MessageHandler<T> } = {};
  const dead: { [T in MessageType]?: MessageHandler<T> } = {};
  return {
    register(type, handler) {
      if (handlers[type] !== undefined) throw new Error(`consumer ${type} registered twice`);
      // A computed key: TypeScript cannot correlate a generic `T` key with its mapped value on plain assignment.
      Object.assign(handlers, { [type]: handler });
    },
    get: (type) => handlers[type],
    registerDeadLetter(type, handler) {
      if (dead[type] !== undefined) throw new Error(`dead-letter handler ${type} registered twice`);
      Object.assign(dead, { [type]: handler });
    },
    getDeadLetter: (type) => dead[type],
  };
}

/** The production registry: NOTIF registers `deliver`, GAME `recompute`/`rebuild-slice`, and so on. */
export const consumers = createConsumerRegistry();

/** A registry's handlers of one kind: the consumers, or the dead-letter handlers. */
type Lookup = { get<T extends MessageType>(type: T): MessageHandler<T> | undefined };

/** Binds a message to its handler; the switch lets TypeScript narrow each message to its own handler type. */
function handlerFor(r: Lookup, m: JobMessage): ((ctx: Ctx, meta: MessageMeta) => Promise<void>) | null {
  const bind = <T extends MessageType>(h: MessageHandler<T> | undefined, msg: MessageOf<T>) =>
    h === undefined ? null : (ctx: Ctx, meta: MessageMeta) => h(ctx, msg, meta);
  switch (m.type) {
    case "deliver":
      return bind(r.get("deliver"), m);
    case "recompute":
      return bind(r.get("recompute"), m);
    case "rebuild-slice":
      return bind(r.get("rebuild-slice"), m);
    case "job-slice":
      return bind(r.get("job-slice"), m);
    case "import-slice":
      return bind(r.get("import-slice"), m);
    case "file-import":
      return bind(r.get("file-import"), m);
    case "export-slice":
      return bind(r.get("export-slice"), m);
    case "purge":
      return bind(r.get("purge"), m);
    case "merge-slice":
      return bind(r.get("merge-slice"), m);
    case "game-summaries":
      return bind(r.get("game-summaries"), m);
  }
}

/** 10 s, 20 s, 40 s ... capped at 10 minutes. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(600, 10 * 2 ** Math.max(0, attempts - 1));
}

/** Dead-letter queues end in `-dlq` (wrangler.jsonc). */
export const isDeadLetterQueue = (queue: string) => queue.endsWith("-dlq");

const MAX_IDS_SHOWN = 10;

const idList = (ids: readonly string[]) =>
  ids.length <= MAX_IDS_SHOWN
    ? ids.join(", ")
    : `${ids.slice(0, MAX_IDS_SHOWN).join(", ")} (+${ids.length - MAX_IDS_SHOWN} more)`;

/** The job type and its ids, nothing else: message bodies are never copied into the errors table. */
export function deadLetterSummary(body: unknown): string {
  const parsed = JobMessageSchema.safeParse(body);
  if (!parsed.success) return "malformed message";
  const m = parsed.data;
  switch (m.type) {
    case "deliver":
      return `deliver ids=${idList(m.ids)}`;
    case "recompute":
      return `recompute userId=${m.userId}`;
    case "rebuild-slice":
      return `rebuild-slice userId=${m.userId}`;
    case "job-slice":
      return `job-slice ${m.job} ids=${idList(m.ids)}`;
    case "import-slice":
      return `import-slice jobId=${m.jobId}`;
    case "file-import":
      return `file-import jobId=${m.jobId}`;
    case "export-slice":
      return `export-slice jobId=${m.jobId} part=${m.part}`;
    case "purge":
      return `purge userIds=${idList(m.userIds)}`;
    case "merge-slice":
      return `merge-slice source=${m.source} into=${m.into} from=${m.from}`;
    case "game-summaries":
      return "game-summaries";
  }
}

/**
 * Records every dead message in one write batch (a failed write retries the batch), then runs each one's dead-letter
 * handler: a message whose handler fails is retried on its own (and recorded again, as a redelivery), the rest acked.
 */
export async function handleDeadLetters(
  ctx: Ctx,
  batch: MessageBatch,
  registry: ConsumerRegistry = consumers,
): Promise<void> {
  const letters: DeadLetter[] = batch.messages.map((m) => ({
    msgId: m.id,
    summary: deadLetterSummary(m.body),
    queue: batch.queue,
  }));
  try {
    await recordDeadLetters(ctx, letters);
  } catch (err) {
    ctx.log.error("could not record dead letters", err, { count: letters.length });
    batch.retryAll({ delaySeconds: 60 });
    return;
  }
  for (const l of letters) ctx.log.warn("dead-lettered job", { msgId: l.msgId, summary: l.summary });
  const dead = { get: registry.getDeadLetter };
  for (const message of batch.messages) {
    const parsed = JobMessageSchema.safeParse(message.body);
    const run = parsed.success ? handlerFor(dead, parsed.data) : null;
    try {
      await run?.(ctx, { id: message.id, attempts: message.attempts });
      message.ack();
    } catch (err) {
      ctx.log.error("dead-letter handler failed", err, { msgId: message.id });
      message.retry({ delaySeconds: 60 });
    }
  }
}

/** `queue()` entry point. Messages are processed one at a time, in order. */
export async function handleQueue(
  batch: MessageBatch,
  env: Env,
  exec: Deferrer,
  registry: ConsumerRegistry = consumers,
): Promise<void> {
  const log = createLogger({ queue: batch.queue });
  const cfg = loadConfig(env);
  if (!cfg.ok) {
    log.error("refusing to consume: bad config", undefined, { reasons: cfg.reasons.join("; ") });
    batch.retryAll({ delaySeconds: 60 });
    return;
  }
  const ctx = createCtx(env, cfg.config, exec, `queue:${batch.queue}`);
  if (isDeadLetterQueue(batch.queue)) {
    await handleDeadLetters(ctx, batch, registry);
    return;
  }
  for (const message of batch.messages) {
    const parsed = JobMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      log.error("malformed job message dropped", undefined, { msgId: message.id });
      message.ack();
      continue;
    }
    const body = parsed.data;
    const run = handlerFor(registry, body);
    if (run === null) {
      log.warn("no consumer for message type", { type: body.type, msgId: message.id });
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      continue;
    }
    const started = Date.now();
    try {
      await run(ctx, { id: message.id, attempts: message.attempts });
      message.ack();
      // The request log's counterpart: max_batch_size is 1, so these are this message's own D1 numbers, the ones
      // the 50-a-invocation cap applies to (Workers Logs and `wrangler tail` showed nothing per message before).
      log.info("job", {
        type: body.type,
        ms: Date.now() - started,
        d1_round_trips: ctx.stats.roundTrips,
        d1_statements: ctx.stats.statements,
      });
    } catch (err) {
      log.error("job message failed", err, {
        type: body.type,
        msgId: message.id,
        attempts: message.attempts,
      });
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}
