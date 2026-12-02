/**
 * Fuzz, cross-user: a second signed-in user aims every operation at the owner's resources (their ids in the path
 * and in every id field of a body) and reads every list. None of it may answer with the owner's data, change it,
 * or show the private marker stored in the owner's habits, notes and foods. The owner's own reads are compared
 * before and after.
 */
import { expect, it } from "vitest";
import { api } from "../fixtures/http.ts";
import { type Case, concretePath, Fuzzer, summary, validBody } from "./runner.ts";
import { fieldsOf, type Operation, operations, resolve, type Schema, today } from "./schema.ts";
import type { World } from "./world.ts";

/** Path parameters that name something of the owner's own (the rest are days, handles and catalogue ids). */
const OWNED = new Set([
  "id",
  "workout_id",
  "routine_id",
  "weigh_in_id",
  "chain_id",
  "pause_id",
  "gear_id",
  "gym_id",
  "block_id",
  "photo_id",
  "plan_id",
  "entry_id",
  "food_id",
  "recipe_id",
  "event_id",
  "comment_id",
  "pair_id",
  "request_id",
  "group_id",
  "member_id",
  "announcement_id",
  "challenge_id",
  "trash_id",
  "session_id",
  "device_id",
  "passkey_id",
  "job_id",
]);

/**
 * Operations another user may perform on the owner's resource by design. The owner's profile is public, so their
 * workout's feed event can be read, commented on and given kudos by anyone. Custom exercise ids are only owned
 * under `/exercises/custom/`; elsewhere `exercise_id` is a catalogue id.
 */
const ALLOWED = new Set([
  "GET /v1/events/{event_id}",
  "GET /v1/events/{event_id}/comments",
  "POST /v1/events/{event_id}/comments",
  "POST /v1/events/{event_id}/kudos",
  "DELETE /v1/events/{event_id}/kudos",
]);

/** Routes whose id the client chooses: a PUT to a missing one creates it. */
const CLIENT_IDS = new Set([
  "/v1/workouts/{workout_id}",
  "/v1/weigh-ins/{weigh_in_id}",
  "/v1/nutrition/entries/{entry_id}",
  "/v1/body-photos/{photo_id}",
]);

const owns = (op: Operation) =>
  op.params.some(
    (p) =>
      p.in === "path" && (OWNED.has(p.name) || (p.name === "exercise_id" && op.path.includes("/custom/"))),
  );

/** The owner's reads that must look the same after everything the other user tried. */
function ownerReads(w: World): string[] {
  const i = w.ids;
  return [
    "/v1/habits?archived=true",
    `/v1/habits/${i.habit}`,
    "/v1/habit-routines",
    "/v1/workouts",
    `/v1/workouts/${i.workout}`,
    "/v1/exercises/custom",
    "/v1/routines",
    "/v1/weigh-ins",
    "/v1/body-metrics",
    "/v1/chains",
    "/v1/pauses",
    "/v1/gear",
    "/v1/gyms",
    "/v1/exercise-notes",
    "/v1/blocks/active",
    "/v1/readiness",
    "/v1/reflections",
    "/v1/body-photos",
    "/v1/plans",
    `/v1/plans/${i.plan}`,
    `/v1/nutrition/days/${today()}`,
    "/v1/nutrition/foods",
    "/v1/nutrition/recipes",
    "/v1/journal",
    "/v1/me/rest-days",
    "/v1/me/monthly-goal",
    "/v1/buddies",
    `/v1/groups/${i.group}`,
    `/v1/groups/${i.group}/announcements`,
    `/v1/challenges/${i.challenge}`,
    "/v1/trash",
    "/v1/auth/sessions",
    "/v1/auth/trusted-devices",
    "/v1/auth/passkeys",
    "/v1/me/calendar",
  ];
}

async function snapshot(w: World): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const path of ownerReads(w)) {
    const res = await api(path, { token: w.owner.token });
    out.set(path, `${res.status} ${await res.text()}`);
  }
  return out;
}

/** Body fields that carry an id (a uuid, or a list of them), top level or one level down. */
function idFields(schema: Schema): { path: (string | number)[]; list: boolean }[] {
  const out: { path: (string | number)[]; list: boolean }[] = [];
  const isUuid = (s: Schema) => {
    const r = resolve(s);
    return [r, ...(r.anyOf?.map(resolve) ?? [])].some((b) => b.format === "uuid");
  };
  const arrayOf = (s: Schema) => {
    const r = resolve(s);
    return [r, ...(r.anyOf?.map(resolve) ?? [])].find((b) => b.type === "array")?.items;
  };
  for (const [f, fs] of fieldsOf(schema)) {
    if (isUuid(fs)) out.push({ path: [f], list: false });
    const items = arrayOf(fs);
    if (items !== undefined && isUuid(items)) out.push({ path: [f], list: true });
    if (items !== undefined && resolve(items).properties !== undefined) {
      for (const [g, gs] of fieldsOf(items)) if (isUuid(gs)) out.push({ path: [f, 0, g], list: false });
    }
  }
  return out;
}

function setAt(body: Record<string, unknown>, path: (string | number)[], v: unknown, items: unknown) {
  const [f, i, g] = path;
  if (typeof f !== "string") return;
  if (i === undefined) body[f] = v;
  else if (typeof g === "string") {
    const first = Array.isArray(items) && typeof items[0] === "object" ? items[0] : {};
    body[f] = [{ ...(first as object), [g]: v }];
  }
}

it("another user can neither read nor change the owner's resources, nor see their private data", async () => {
  const f = new Fuzzer();
  await f.setup();
  const w = f.world;
  const before = await snapshot(w);
  const ownerIds = Object.values(w.ids).filter((v) => /^[0-9a-f-]{36}$/.test(v));

  for (const op of operations()) {
    if (op.auth !== "bearerAuth" || op.role !== null) continue;
    const json = op.body === null ? undefined : JSON.stringify(validBody(op, f.rng, w));
    const base: Case = {
      label: "valid, as another user",
      who: "other",
      method: op.method,
      path: concretePath(op, w),
      ...(json === undefined ? {} : { body: json, contentType: "application/json" }),
    };
    const aimed = owns(op);
    // Every read, for the marker; every write aimed at an owner's resource, which must be refused.
    if (aimed && !ALLOWED.has(op.key)) {
      // The same request aimed at ids that exist nowhere sets the answer the owner's ids must get too.
      const missing: Record<string, string> = {};
      for (const p of op.params) if (p.in === "path" && OWNED.has(p.name)) missing[p.name] = f.rng.uuid();
      if (op.path.includes("/custom/")) missing.exercise_id = `custom-${f.rng.uuid()}`;
      const { status } = await f.send(op.key, {
        ...base,
        label: "missing ids",
        path: concretePath(op, w, missing),
      });
      // A PUT to a client-chosen id creates it when it is missing; one of someone else's is refused instead.
      const upsert = op.method === "PUT" && CLIENT_IDS.has(op.path);
      await f.send(op.key, { ...base, denied: upsert ? [status, 404, 409] : [status] });
    } else if (op.method === "GET" || aimed) {
      await f.send(op.key, base);
    }
    // Reads about the owner, by a stranger and by the follower, buddy and group member: never a habit or a note.
    if (op.method === "GET" && op.path.includes("{handle}")) {
      const path = concretePath(op, w, { handle: w.owner.handle });
      await f.send(op.key, { ...base, label: "about the owner, as another user", path });
      await f.send(op.key, { ...base, label: "about the owner, as their friend", who: "friend", path });
    } else if (op.method === "GET") {
      await f.send(op.key, { ...base, label: "as the owner's friend", who: "friend" });
    }
    // The owner's ids in every id field of a body (a routine of their habits, a recipe of their foods, ...).
    if (op.body !== null && !aimed) {
      const valid0 = validBody(op, f.rng, w) as Record<string, unknown>;
      for (const field of idFields(op.body)) {
        for (const id of ownerIds) {
          const body = { ...valid0 };
          setAt(body, field.path, field.list ? [id] : id, valid0[String(field.path[0])]);
          await f.send(op.key, {
            ...base,
            label: `${field.path.join(".")} = owner's ${id}`,
            body: JSON.stringify(body),
          });
        }
      }
    }
  }
  expect(f.out.rebuilds, "a cross-user request ended a session").toBe(0);
  const after = await snapshot(w);
  const changed = [...before]
    .filter(([k, v]) => after.get(k) !== v)
    .map(([k, v]) => `${k}\n  before ${v.slice(0, 400)}\n  after  ${after.get(k)?.slice(0, 400)}`);
  expect(changed, "the owner's data changed").toEqual([]);
  expect(summary(f.out), `${f.out.requests} requests`).toBe("");
}, 300_000);
