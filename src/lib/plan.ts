/**
 * The Cloudflare Workers plan the API runs on, and the limits that follow from it. The single switch is the `PLAN`
 * var in wrangler.jsonc ("free" or "paid"); everything sized by a plan limit reads it from here.
 *
 * Free (OWNER-DECISIONS.md, 2026-10-19: try Free first):
 * - D1: 50 queries per Worker invocation, every statement of a `batch()` counted
 *   (https://developers.cloudflare.com/d1/platform/limits/). Paid: 1,000.
 * - Workers: 10 ms CPU per invocation, no `cpu_ms` setting; 100,000 requests a day; 50 subrequests
 *   (https://developers.cloudflare.com/workers/platform/limits/).
 * - Queues: 10,000 operations a day, about three per message (https://developers.cloudflare.com/queues/platform/pricing/).
 * - D1: 100,000 rows written and 5 million rows read a day, for the whole account (production and staging share
 *   them). Each index entry counts as a row written, so one workout insert is about seven. A staging run of normal
 *   use wrote 57,000 rows on 1 December 2026; bulk writes (imports) are capped with this in mind
 *   (habits: IMPORT_MAX_DAYS a request, BUCKETS.importHabitDays an account a day; workout files:
 *   IMPORT_MAX_ROWS an account a day).
 */
export const PLANS = ["free", "paid"] as const;
export type Plan = (typeof PLANS)[number];

export const D1_QUERIES_PER_INVOCATION: Record<Plan, number> = { free: 50, paid: 1000 };

/** Share of the D1 cap that one request or queue message may plan to spend; the rest is headroom. */
export const BUDGET_SHARE = 0.9;

/** Statements one invocation may spend on `plan`: 45 on Free, 900 on Paid. */
export const d1Budget = (plan: Plan): number => Math.floor(D1_QUERIES_PER_INVOCATION[plan] * BUDGET_SHARE);

/** Outbound subrequests (fetch, SMTP sockets) per invocation (Workers limits page). Paid: 10,000 by default. */
export const SUBREQUESTS_PER_INVOCATION: Record<Plan, number> = { free: 50, paid: 10_000 };

/** Subrequests one invocation may plan to spend: 45 on Free. */
export const subrequestBudget = (plan: Plan): number =>
  Math.floor(SUBREQUESTS_PER_INVOCATION[plan] * BUDGET_SHARE);

/**
 * Progress-photo bytes one CSV export may bundle (account `exportData`). The zip is built in the request, in
 * memory (128 MB a Worker), and every photo byte is checksummed (about 5 ms of CPU a MiB, even stored without
 * compression), so a full backup (up to 500 photos of 2 MiB) can never fit one request; a streamed zip would
 * bound the memory but not the CPU. Photos past this stay backed up and the export's README says how many.
 */
export const EXPORT_PHOTO_BYTES: Record<Plan, number> = { free: 4 * 1024 * 1024, paid: 32 * 1024 * 1024 };
