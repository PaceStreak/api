/**
 * The workouts change feed and the writes that must move it: an outbox retry that changes nothing, gear and gyms
 * that disappear from under their sessions, and a deleted session imported again.
 */
import { describe, expect, it } from "vitest";
import { person } from "./fixtures/game.ts";
import { api, jsonOf } from "./fixtures/http.ts";
import { at, get, type Json, logSession, put, upload, workout } from "./fixtures/training.ts";

const uuid = () => crypto.randomUUID();

function gpx(startMs: number): string {
  const points: string[] = [];
  for (let i = 0; i <= 30; i++) {
    const t = new Date(startMs + i * 30_000).toISOString();
    points.push(`<trkpt lat="${51.5 + i * 0.001}" lon="-0.1"><time>${t}</time></trkpt>`);
  }
  return `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><type>running</type><trkseg>${points.join("")}</trkseg></trk></gpx>`;
}

describe("the workouts change feed", () => {
  it("an outbox delete retried after a lost response writes nothing the second time", async () => {
    const me = await person();
    const id = uuid();
    await put(me.token, id, workout());
    const ops = [{ op: "delete", id, client_updated_at: at(1000) }];
    const first: Json = await jsonOf(await api("/v1/workouts/batch", { json: { ops }, token: me.token }));
    expect(first.results[0].applied).toBe(true);
    const before: Json = await get(me.token, "/v1/workouts/changes?since=0");
    const again: Json = await jsonOf(await api("/v1/workouts/batch", { json: { ops }, token: me.token }));
    expect(again.results[0]).toEqual({ id, ok: true, applied: false });
    expect(again.outcome).toBeNull();
    const after: Json = await get(me.token, "/v1/workouts/changes?since=0");
    // The tombstone is untouched: no new seq for every device to fetch, and the deletion keeps its time.
    expect(after.workouts[0].seq).toBe(before.workouts[0].seq);
    expect(after.workouts[0].deleted_at).toBe(before.workouts[0].deleted_at);
  });

  it("a later delete of a deleted session keeps when it was deleted, and still beats an older edit", async () => {
    const me = await person();
    const id = uuid();
    await put(me.token, id, workout({ client_updated_at: at(-5000) }));
    await api(`/v1/workouts/${id}?client_updated_at=${encodeURIComponent(at(-4000))}`, {
      method: "DELETE",
      token: me.token,
    });
    const deleted = (await get(me.token, "/v1/workouts/changes?since=0")).workouts[0];
    const later = await jsonOf<Json>(
      await api(`/v1/workouts/${id}?client_updated_at=${encodeURIComponent(at(-1000))}`, {
        method: "DELETE",
        token: me.token,
      }),
    );
    expect(later.applied).toBe(true);
    const now = (await get(me.token, "/v1/workouts/changes?since=0")).workouts[0];
    expect(now.deleted_at).toBe(deleted.deleted_at);
    expect(now.client_updated_at).not.toBe(deleted.client_updated_at);
    // An edit made between the two deletes, arriving last, does not bring it back.
    const edit = await jsonOf<Json>(
      await put(me.token, id, workout({ title: "x", client_updated_at: at(-2000) })),
    );
    expect(edit.applied).toBe(false);
    expect((await get(me.token, "/v1/workouts")).length).toBe(0);
  });

  it("deleting gear or a gym reaches every device through the feed", async () => {
    const me = await person();
    const shoes: Json = await jsonOf(await api("/v1/gear", { json: { name: "Shoes" }, token: me.token }));
    const gym: Json = await jsonOf(await api("/v1/gyms", { json: { name: "Home" }, token: me.token }));
    const a = await logSession(me.token, { gear_id: shoes.id, gym_id: gym.id });
    const b = await logSession(me.token, { gear_id: shoes.id });
    const c = await logSession(me.token);
    const start: Json = await get(me.token, "/v1/workouts/changes?since=0");
    expect(start.workouts).toHaveLength(3);

    expect((await api(`/v1/gear/${shoes.id}`, { method: "DELETE", token: me.token })).status).toBe(204);
    const gearDelta: Json = await get(me.token, `/v1/workouts/changes?since=${start.cursor}`);
    expect(gearDelta.workouts.map((w: Json) => w.id)).toEqual([a.workout.id, b.workout.id]);
    expect(gearDelta.workouts.map((w: Json) => w.gear_id)).toEqual([null, null]);
    // Each session takes a seq of its own, so a page boundary can never fall between two equal ones.
    expect(new Set(gearDelta.workouts.map((w: Json) => w.seq)).size).toBe(2);
    expect(gearDelta.workouts.every((w: Json) => w.seq > start.cursor)).toBe(true);

    expect((await api(`/v1/gyms/${gym.id}`, { method: "DELETE", token: me.token })).status).toBe(204);
    const gymDelta: Json = await get(me.token, `/v1/workouts/changes?since=${gearDelta.cursor}`);
    expect(gymDelta.workouts.map((w: Json) => [w.id, w.gym_id])).toEqual([[a.workout.id, null]]);

    // Nothing else moved, and someone else's gear id is still a 404 that touches nothing.
    const other = await person();
    expect((await api(`/v1/gear/${shoes.id}`, { method: "DELETE", token: other.token })).status).toBe(404);
    const all: Json = await get(me.token, `/v1/workouts/changes?since=${gymDelta.cursor}`);
    expect(all.workouts).toEqual([]);
    expect(c.workout.gear_id).toBeNull();
  });

  it("a deleted session imported again leaves nothing in the trash", async () => {
    const me = await person();
    const file = { name: "run.gpx", data: gpx(Date.now() - 3 * 86_400_000) };
    const first: Json = await jsonOf(await upload(me.token, "/v1/workouts/import", file));
    expect(first.imported).toBe(1);
    const [session] = await get(me.token, "/v1/workouts");
    await api(`/v1/workouts/${session.id}`, { method: "DELETE", token: me.token });
    expect(await get(me.token, "/v1/trash")).toHaveLength(1);
    const again: Json = await jsonOf(await upload(me.token, "/v1/workouts/import", file));
    expect(again.imported).toBe(1);
    expect((await get(me.token, "/v1/workouts")).map((w: Json) => w.id)).toEqual([session.id]);
    expect(await get(me.token, "/v1/trash")).toEqual([]);
  });
});
