/**
 * The training module's public surface: the only file another module may import (groups use plans; account
 * export/import and trash restore use the row shapes and the workout write path).
 */

import type { ConsumerRegistry } from "../../jobs/consumer.ts";
import { fileImportDeadLettered, fileImportSlice } from "./imports.ts";

export { photoWipe } from "./body.ts";
export { hrSummary, kmSplits, zoneSeconds } from "./importers.ts";
export { stagedImportKeys } from "./imports.ts";
export { blockWeek } from "./personal.ts";
export {
  MAX_PLANS,
  matchWeek,
  materialize,
  PLAN_FORMAT,
  planView,
  runOnly,
  shareable,
  summary as planSummary,
  templateShared,
  viewRange,
} from "./plans.ts";
export { buildRacePlan, RacePlanError } from "./race.ts";
export { cleanTags, SharedPlan, type SharedPlanInput } from "./schemas.ts";
export {
  DEFAULT_PROFILE,
  feedVisible,
  groupSets,
  putWorkout,
  setOut,
  workoutOut,
} from "./workouts.ts";

/**
 * Registers the `file-import` consumer (queued workout file imports) and what happens when one of its messages is
 * dead-lettered (the job fails and its owner is told). Called once from the Worker entry.
 */
export function registerConsumers(registry: ConsumerRegistry): void {
  registry.register("file-import", (ctx, msg) => fileImportSlice(ctx, msg.jobId));
  registry.registerDeadLetter("file-import", (ctx, msg) => fileImportDeadLettered(ctx, msg.jobId));
}
