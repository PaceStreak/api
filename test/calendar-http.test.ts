/**
 * Date and time edges over HTTP: sessions written from a client clock ahead of or behind the server, the 30-day
 * backdate and 10-minute future limits, the calendar feed's planned days, and the date the deletion notice names.
 */
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { notifications } from "../src/db/schema/index.ts";
import { localDate, pyWeekday } from "../src/lib/time.ts";
import { login } from "./fixtures/auth.ts";
import { useFixedClock } from "./fixtures/clock.ts";
import { testDb } from "./fixtures/db.ts";
import { person, setProfile } from "./fixtures/game.ts";
import { api, jsonOf } from "./fixtures/http.ts";
import type { Json } from "./fixtures/training.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

const session = (startedAt: number, clientAt: number, extra: Record<string, unknown> = {}) => ({
  discipline: "run",
  started_at: iso(startedAt),
  client_updated_at: iso(clientAt),
  duration_sec: 1800,
  ...extra,
});

describe("sessions from clocks that disagree with the server", () => {
  it.each([
    // [label, skew of the first device's clock, gap before the second device's edit]
    ["first device 2 hours ahead", 2 * HOUR, 11 * MIN],
    ["first device a day ahead", DAY, HOUR],
    ["first device 30 minutes ahead", 30 * MIN, 11 * MIN],
  ])(
    "%s: an edit from a device on time, past the 10-minute tolerance, still lands",
    async (_label, skew, gap) => {
      const now = Date.UTC(2026, 11, 31, 22);
      const clock = useFixedClock(now);
      const me = await person({ timezone: "Pacific/Kiritimati" });
      const id = crypto.randomUUID();
      const first = await api(`/v1/workouts/${id}`, {
        method: "PUT",
        token: me.token,
        json: session(now - HOUR, now + skew, { title: "Phone" }),
      });
      expect(first.status, await first.clone().text()).toBe(200);
      clock.set(now + gap);
      const token = (await login(me.email)).token;
      const second = await api(`/v1/workouts/${id}`, {
        method: "PUT",
        token,
        json: session(now - HOUR, now + gap, { title: "Laptop" }),
      });
      expect(second.status, await second.clone().text()).toBe(200);
      const body = await jsonOf<Json>(second);
      expect(body.applied).toBe(true);
      expect(body.workout.title).toBe("Laptop");
      // And a delete from the device on time removes it.
      clock.set(now + gap + MIN);
      const del = await api(
        `/v1/workouts/${id}?client_updated_at=${encodeURIComponent(iso(now + gap + MIN))}`,
        {
          method: "DELETE",
          token,
        },
      );
      expect(del.status, await del.clone().text()).toBe(200);
      expect((await jsonOf<Json>(del)).applied).toBe(true);
    },
  );

  it("an older offline edit arriving late still loses to the newer one (behind is not clamped)", async () => {
    const now = Date.UTC(2027, 0, 1, 10);
    const clock = useFixedClock(now);
    const me = await person({ timezone: "Pacific/Pago_Pago" });
    const id = crypto.randomUUID();
    const newer = await api(`/v1/workouts/${id}`, {
      method: "PUT",
      token: me.token,
      json: session(now - 3 * HOUR, now, { title: "Newer" }),
    });
    expect(newer.status).toBe(200);
    clock.set(now + HOUR);
    const late = await api(`/v1/workouts/${id}`, {
      method: "PUT",
      token: (await login(me.email)).token,
      json: session(now - 3 * HOUR, now - 2 * HOUR, { title: "Older" }),
    });
    const body = await jsonOf<Json>(late);
    expect(body.applied).toBe(false);
    expect(body.workout.title).toBe("Newer");
  });
});

describe("the backdate and future limits", () => {
  const now = Date.UTC(2028, 2, 1, 6); // 1 March 2028, after a leap day
  it.each([
    ["Pacific/Kiritimati", now - 30 * DAY + MIN, 200],
    ["Pacific/Kiritimati", now - 30 * DAY - MIN, 422],
    ["Pacific/Pago_Pago", now + 10 * MIN, 200],
    ["Pacific/Pago_Pago", now + 10 * MIN + 1000, 422],
    ["America/New_York", now - 29 * DAY, 200],
    ["Asia/Kathmandu", now + 9 * MIN, 200],
  ])("%s, started at %i: %i", async (tz, startedAt, status) => {
    useFixedClock(now);
    const me = await person({ timezone: tz });
    const res = await api(`/v1/workouts/${crypto.randomUUID()}`, {
      method: "PUT",
      token: me.token,
      json: session(startedAt, now),
    });
    expect(res.status, await res.clone().text()).toBe(status);
    if (status === 200) expect((await jsonOf<Json>(res)).workout.local_date).toBe(localDate(startedAt, tz));
  });

  it("limit logging, not editing: a session past the limit can still be edited and brought back", async () => {
    const clock = useFixedClock(now);
    const me = await person({ timezone: "Europe/London" });
    const id = crypto.randomUUID();
    const started = now - DAY;
    const put = (token: string, startedAt: number, at: number, extra: Record<string, unknown> = {}) =>
      api(`/v1/workouts/${id}`, { method: "PUT", token, json: session(startedAt, at, extra) });
    expect((await put(me.token, started, now)).status).toBe(200);

    // Two months on, the session is past the limit.
    const later = now + 60 * DAY;
    clock.set(later);
    const token = (await login(me.email)).token;
    const edit = await put(token, started, later, { notes: "felt strong" });
    expect(edit.status, await edit.clone().text()).toBe(200);
    expect((await jsonOf<Json>(edit)).workout.notes).toBe("felt strong");

    // Deleted, then Undo puts it back as it was.
    const del = await api(`/v1/workouts/${id}?client_updated_at=${encodeURIComponent(iso(later + MIN))}`, {
      method: "DELETE",
      token,
    });
    expect((await jsonOf<Json>(del)).applied).toBe(true);
    const undo: Json = await jsonOf(
      await api("/v1/workouts/batch", {
        token,
        json: {
          ops: [
            {
              op: "put",
              id,
              client_updated_at: iso(later + 2 * MIN),
              workout: session(started, later + 2 * MIN),
            },
          ],
        },
      }),
    );
    expect(undo.results[0], JSON.stringify(undo)).toMatchObject({ ok: true, applied: true });
    expect(undo.results[0].workout.deleted_at).toBeNull();

    // A new start past the limit, earlier or later, is logging it there: still limited.
    expect((await put(token, started - DAY, later + 3 * MIN)).status).toBe(422);
    expect((await put(token, started + DAY, later + 4 * MIN)).status).toBe(422);
  });
});

describe("the calendar feed's planned training days", () => {
  it.each([
    [0b0000100, "WE"],
    [0b1000000, "SU"],
    [0b0101010, "TU,TH,SA"],
    [0b0000001, "MO"],
  ])("training_days %i: the recurrence starts on a planned day (%s)", async (mask, byday) => {
    useFixedClock(Date.UTC(2026, 11, 31, 12));
    const me = await person({ timezone: "Pacific/Kiritimati" });
    await setProfile(me.userId, { trainingDays: mask });
    const created = await api("/v1/me/calendar", { token: me.token, method: "POST" });
    expect(created.status).toBe(201);
    const feed = await (await api(new URL((await jsonOf<{ url: string }>(created)).url).pathname)).text();
    const event = feed.split("BEGIN:VEVENT").find((e) => e.includes("UID:planned-training@"));
    expect(event).toContain(`RRULE:FREQ=WEEKLY;BYDAY=${byday}`);
    // RFC 5545 §3.8.5.3: DTSTART is itself an instance, so it must be one of the planned days.
    const start = /DTSTART;VALUE=DATE:(\d{4})(\d{2})(\d{2})/.exec(event ?? "");
    expect(start).not.toBeNull();
    const day = `${start?.[1]}-${start?.[2]}-${start?.[3]}`;
    expect(byday.split(",")).toContain(["MO", "TU", "WE", "TH", "FR", "SA", "SU"][pyWeekday(day)]);
    // Within the current week (Monday 2026-12-28 in Kiritimati, already 1 January there).
    expect(day >= "2026-12-28" && day <= "2027-01-03").toBe(true);
  });
});

describe("the deletion notice names the day in the person's own zone", () => {
  it.each([
    // [zone, when the deletion is scheduled (UTC), the local day it runs out]
    ["Pacific/Pago_Pago", Date.UTC(2026, 11, 1, 2), "30 December 2026"],
    ["Pacific/Kiritimati", Date.UTC(2026, 11, 1, 12), "01 January 2027"],
    ["Asia/Kathmandu", Date.UTC(2027, 0, 30, 18, 30), "02 March 2027"],
    ["UTC", Date.UTC(2028, 0, 30, 12), "29 February 2028"],
  ])("%s at %i: %s", async (tz, at, day) => {
    useFixedClock(at);
    const me = await person({ timezone: tz });
    const token = (await login(me.email)).token;
    const res = await api("/v1/me/delete", { token, json: { password: me.password } });
    expect(res.status, await res.clone().text()).toBe(200);
    const [note] = await testDb()
      .db.select({ body: notifications.body })
      .from(notifications)
      .where(and(eq(notifications.userId, me.userId), eq(notifications.kind, "deletion_scheduled")));
    expect(note?.body).toBe(`Everything will be deleted on ${day}. Sign in before then to cancel.`);
  });
});
