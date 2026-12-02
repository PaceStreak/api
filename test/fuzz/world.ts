/**
 * The people and data the fuzzer works against. The owner holds one of every resource a path names, each carrying
 * a private marker string; `other` is an unrelated signed-in user who must never read or change any of it;
 * `friend` is the counterpart a social resource needs (a buddy invite, a follow request, a group member); `admin`
 * and `victim` serve the admin routes.
 */
import { expect } from "vitest";
import { ROUTINE_TEMPLATE_BY_ID } from "../../src/catalog/exercises.ts";
import { makeRole } from "../fixtures/admin.ts";
import { Client, loginResponse, PASSWORD, type SignedIn, signup } from "../fixtures/auth.ts";
import { uniqueEmail } from "../fixtures/db.ts";
import { api } from "../fixtures/http.ts";
import { JPEG, putPhoto } from "../fixtures/photos.ts";
import { uniqueHandle } from "../fixtures/profile.ts";
import { SoftAuthenticator } from "../soft-webauthn.ts";
import { fuzzNow, monday, thisMonth, today } from "./schema.ts";

export interface Actor extends SignedIn {
  handle: string;
}

export interface World {
  owner: Actor;
  other: Actor;
  friend: Actor;
  admin: Actor;
  victim: Actor;
  /** The owner's resources, by kind. */
  ids: Record<string, string>;
  /** Private strings stored in the owner's habits, notes, foods and the like: no one else may ever see them. */
  marker: string;
}

// biome-ignore lint/suspicious/noExplicitAny: seed responses are read loosely.
type Json = any;

const iso = (ms: number) => new Date(ms).toISOString();

/** The rows of a list response, whatever its envelope calls them. */
function rows(x: Json): Json[] {
  if (Array.isArray(x)) return x;
  for (const k of [
    "items",
    "events",
    "requests",
    "sessions",
    "devices",
    "reports",
    "errors",
    "groups",
    "entries",
  ]) {
    if (Array.isArray(x?.[k])) return x[k];
  }
  throw new Error(`no rows in ${JSON.stringify(x).slice(0, 200)}`);
}

async function ok(label: string, res: Response): Promise<Json> {
  const text = await res.text();
  expect(res.status, `seed ${label}: ${text.slice(0, 300)}`).toBeLessThan(300);
  return text === "" ? null : JSON.parse(text);
}

async function actor(visibility: "public" | "followers" = "public"): Promise<Actor> {
  const handle = uniqueHandle("fz");
  const me = await signup(uniqueEmail(handle));
  await ok(
    "onboarding",
    await api("/v1/me/onboarding", {
      token: me.token,
      json: { handle, birth_year: 1990, accept_terms: true, visibility },
    }),
  );
  return { ...me, handle };
}

let worlds = 0;

export interface Place {
  /** The owner's time zone and first day of the week (0 = Monday). */
  timezone: string;
  weekStartsOn: number;
  /** A fixed start for the server clock (it then moves a second per request), or null for the real time. */
  clock: number | null;
}

export const HOME: Place = { timezone: "UTC", weekStartsOn: 0, clock: null };

export async function buildWorld(place: Place = HOME): Promise<World> {
  worlds++;
  const marker = `SECRETMARK${worlds}${crypto.randomUUID().slice(0, 8)}`;
  const [owner, other, friend, admin, victim] = await Promise.all([
    actor(),
    actor(),
    actor("followers"),
    actor(),
    actor(),
  ]);
  await makeRole(admin.userId, "admin");
  const t = owner.token;
  const ids: Record<string, string> = {};
  const call = (path: string, json?: unknown, method?: string, token = t) =>
    api(path, {
      token,
      ...(json === undefined ? {} : { json }),
      ...(method === undefined ? {} : { method }),
    });

  await ok(
    "profile",
    await call(
      "/v1/me/profile",
      { photo_backup: true, timezone: place.timezone, week_starts_on: place.weekStartsOn },
      "PATCH",
    ),
  );

  const habit = await ok(
    "habit",
    await call("/v1/habits", { name: `${marker} habit`, cue: `${marker} cue`, why: `${marker} why` }),
  );
  ids.habit = habit.id;
  await ok("habit day", await call(`/v1/habits/${ids.habit}/days/${today()}`, { amount: 1 }, "PUT"));
  const routine = await ok(
    "habit routine",
    await call("/v1/habit-routines", { name: `${marker} routine`, habit_ids: [ids.habit] }),
  );
  ids.habitRoutine = routine.id;

  ids.workout = crypto.randomUUID();
  const now = fuzzNow();
  await ok(
    "workout",
    await call(
      `/v1/workouts/${ids.workout}`,
      {
        discipline: "run",
        started_at: iso(now - 3_600_000),
        client_updated_at: iso(now),
        duration_sec: 1800,
        distance_m: 5000,
        notes: `${marker} workout note`,
      },
      "PUT",
    ),
  );
  const custom = await ok(
    "custom exercise",
    await call("/v1/exercises/custom", { name: `${marker} lift`, pattern: "squat", equipment: "barbell" }),
  );
  ids.customExercise = custom.id;
  const trainingRoutine = await ok(
    "routine",
    await call("/v1/routines", {
      name: `${marker} routine`,
      items: [{ exercise_id: "back-squat", sets: 3 }],
    }),
  );
  ids.routine = trainingRoutine.id;
  ids.weighIn = crypto.randomUUID();
  await ok(
    "weigh-in",
    await call(
      `/v1/weigh-ins/${ids.weighIn}`,
      { weighed_at: iso(now), moment: "waking", weight_kg: 80, note: `${marker} weigh` },
      "PUT",
    ),
  );
  await ok("body metric", await call(`/v1/body-metrics/${today()}`, { note: `${marker} metric` }, "PUT"));
  const chain = await ok("chain", await call("/v1/chains", { name: "Chain", disciplines: ["run"] }));
  ids.chain = chain.id;
  const pause = await ok("pause", await call("/v1/pauses", { starts_on: today(), note: `${marker} pause` }));
  ids.pause = pause.id;
  const gear = await ok("gear", await call("/v1/gear", { name: `${marker} shoes`.slice(0, 60) }));
  ids.gear = gear.id;
  const gym = await ok("gym", await call("/v1/gyms", { name: `${marker} gym`.slice(0, 60) }));
  ids.gym = gym.id;
  await ok("exercise note", await call("/v1/exercise-notes/back-squat", { note: `${marker} note` }, "PUT"));
  const block = await ok("block", await call("/v1/blocks", {}));
  ids.block = block.id;
  await ok("readiness", await call(`/v1/readiness/${today()}`, { sleep: 3, energy: 3, soreness: 3 }, "PUT"));
  await ok("reflection", await call(`/v1/reflections/${monday()}`, { went_well: `${marker} well` }, "PUT"));
  await ok("rest day", await call(`/v1/me/rest-days/${today()}`, { note: `${marker} rest` }, "PUT"));
  await ok("journal", await call(`/v1/journal/${today()}`, { mood: 3, note: `${marker} journal` }, "PUT"));
  await ok("month goal", await call("/v1/me/monthly-goal", { month: thisMonth(), days: 12 }, "PUT"));
  ids.photo = crypto.randomUUID();
  await ok("photo", await putPhoto(t, ids.photo, JPEG, "image/jpeg", { date: today() }));
  const plan = await ok(
    "plan",
    await call("/v1/plans", {
      plan: { name: "Plan", weeks: [[{ day: 0, discipline: "run", title: "Easy run", minutes: 30 }]] },
    }),
  );
  ids.plan = plan.id;
  const food = await ok("food", await call("/v1/nutrition/foods", { name: `${marker} food`, kcal: 100 }));
  ids.food = food.id;
  const recipe = await ok(
    "recipe",
    await call("/v1/nutrition/recipes", { name: `${marker} recipe`, items: [{ food_id: ids.food }] }),
  );
  ids.recipe = recipe.id;
  ids.entry = crypto.randomUUID();
  await ok(
    "nutrition entry",
    await call(
      `/v1/nutrition/entries/${ids.entry}`,
      { date: today(), meal: "lunch", food_id: ids.food, name: `${marker} entry` },
      "PUT",
    ),
  );

  // Social: the workout's feed event, a comment, a buddy invite, a follow request, a group and a challenge.
  const events = await ok("events", await call(`/v1/people/${owner.handle}/events`));
  ids.event = rows(events)[0]?.id;
  expect(ids.event, "seed: the workout made no feed event").toBeTruthy();
  const comment = await ok("comment", await call(`/v1/events/${ids.event}/comments`, { body: "Nice" }));
  ids.comment = comment.id;
  await ok(
    "friend follows",
    await call(`/v1/people/${owner.handle}/follow`, undefined, "POST", friend.token),
  );
  const pair = await ok("buddy", await call("/v1/buddies", { handle: friend.handle }));
  ids.pair = pair.id;
  await ok("follow friend", await call(`/v1/people/${friend.handle}/follow`, undefined, "POST"));
  const requests = await ok(
    "follow requests",
    await call("/v1/me/follow-requests", undefined, "GET", friend.token),
  );
  ids.followRequest = rows(requests)[0]?.request_id;
  expect(ids.followRequest, "seed: no follow request").toBeTruthy();
  const group = await ok("group", await call("/v1/groups", { name: "Fuzz crew", kind: "coaching" }));
  ids.group = group.id;
  await ok("join group", await call("/v1/groups/join", { code: group.invite_code }, "POST", friend.token));
  ids.member = friend.userId;
  ids.groupCode = group.invite_code;
  await ok(
    "share with coach",
    await call(`/v1/groups/${ids.group}/me`, { shares_with_coach: true }, "PATCH", friend.token),
  );
  const announcement = await ok(
    "announcement",
    await call(`/v1/groups/${ids.group}/announcements`, { body: "Hello crew" }),
  );
  ids.announcement = announcement.id;
  const challenge = await ok(
    "challenge",
    await call("/v1/challenges", {
      title: "Fuzz challenge",
      starts_on: today(),
      ends_on: today(),
      target: 3,
    }),
  );
  ids.challenge = challenge.id;
  ids.challengeCode = challenge.invite_code;

  // Trash: a deleted habit.
  const doomed = await ok("doomed habit", await call("/v1/habits", { name: `${marker} doomed` }));
  await ok("delete habit", await call(`/v1/habits/${doomed.id}`, undefined, "DELETE"));
  const trash = await ok("trash", await call("/v1/trash"));
  ids.trash = rows(trash)[0]?.id;
  expect(ids.trash, "seed: empty trash").toBeTruthy();

  // Account: the calendar feed, the session list, a trusted device and a passkey.
  const cal = await ok("calendar", await call("/v1/me/calendar", undefined, "POST"));
  ids.calendarFile = String(cal.url).split("/").pop() ?? "";
  const sessions = await ok("sessions", await call("/v1/auth/sessions"));
  ids.session = rows(sessions).find((s: Json) => s.current)?.id ?? rows(sessions)[0]?.id;
  const trusting = new Client();
  await loginResponse(trusting, owner.email, PASSWORD, true);
  const devices = await ok("trusted devices", await call("/v1/auth/trusted-devices"));
  ids.device = rows(devices)[0]?.id;
  ids.passkey = await enrolPasskey(owner);

  // Admin: a report and a client error to act on.
  await ok(
    "report",
    await call("/v1/reports", { target_type: "user", target_id: victim.handle, reason: "spam" }),
  );
  const reports = await ok("reports", await call("/v1/admin/reports", undefined, "GET", admin.token));
  ids.report = rows(reports)[0]?.id;
  await ok("client error", await api("/v1/client-errors", { json: { message: "fuzz" } }));
  const errors = await ok(
    "client errors",
    await call("/v1/admin/client-errors", undefined, "GET", admin.token),
  );
  ids.clientError = rows(errors)[0]?.id;

  for (const [k, v] of Object.entries(ids)) expect(v, `seed: no ${k}`).toBeTruthy();
  return { owner, other, friend, admin, victim, ids, marker };
}

async function enrolPasskey(who: Actor): Promise<string> {
  const d = new SoftAuthenticator("http://localhost:5173", "localhost");
  const start = await ok(
    "passkey options",
    await who.client.call("/v1/auth/passkeys/register/options", {
      json: { password: PASSWORD },
      token: who.token,
    }),
  );
  const finish = await ok(
    "passkey",
    await who.client.call("/v1/auth/passkeys/register", {
      json: { challenge_id: start.challenge_id, credential: await d.register(start.options) },
      token: who.token,
    }),
  );
  return finish.id;
}

/** The owner's value for a path parameter of `path`: their resource, or a fixed valid value. */
export function ownerParam(w: World, path: string, name: string): string {
  const i = w.ids;
  const byName: Record<string, string | undefined> = {
    workout_id: i.workout,
    routine_id: i.routine,
    weigh_in_id: i.weighIn,
    chain_id: i.chain,
    pause_id: i.pause,
    gear_id: i.gear,
    gym_id: i.gym,
    block_id: i.block,
    photo_id: i.photo,
    plan_id: i.plan,
    entry_id: i.entry,
    food_id: i.food,
    recipe_id: i.recipe,
    event_id: i.event,
    comment_id: i.comment,
    pair_id: i.pair,
    request_id: i.followRequest,
    group_id: i.group,
    member_id: i.member,
    announcement_id: i.announcement,
    challenge_id: i.challenge,
    trash_id: i.trash,
    session_id: i.session,
    device_id: i.device,
    passkey_id: i.passkey,
    report_id: i.report,
    error_id: i.clientError,
    user_id: w.victim.userId,
    file: i.calendarFile,
    job_id: "0192f000-0000-7000-8000-000000000000",
    handle: w.other.handle,
    day: today(),
    week: monday(),
    month: thisMonth(),
    decision: "accept",
    board: "streak",
    template_id: [...ROUTINE_TEMPLATE_BY_ID.keys()][0],
  };
  // Encouragement goes to someone who follows the owner.
  if (name === "handle" && path.endsWith("/encourage")) return w.friend.handle;
  if (name === "id") return path.startsWith("/v1/habit-routines") ? (i.habitRoutine ?? "") : (i.habit ?? "");
  if (name === "exercise_id") return path.includes("/custom/") ? (i.customExercise ?? "") : "back-squat";
  if (name === "code") return path.includes("barcode") ? "4006381333931" : (i.challengeCode ?? "");
  const v = byName[name];
  if (v === undefined) throw new Error(`no owner value for path parameter ${name} of ${path}`);
  return v;
}
