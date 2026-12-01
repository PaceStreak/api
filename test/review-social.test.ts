/**
 * Bugs found reviewing habits, social, groups, notifications and nutrition (2026-12-01). Each test failed on the
 * code before its fix.
 */
import { SELF } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { notifications, profiles } from "../src/db/schema/index.ts";
import { addDays } from "../src/lib/time.ts";
import { uuid7 } from "../src/lib/uuid7.ts";
import { signup } from "./fixtures/auth.ts";
import { testDb, uniqueEmail } from "./fixtures/db.ts";
import { api, BASE, jsonOf, randomIp } from "./fixtures/http.ts";
import { person } from "./fixtures/profile.ts";

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
type Json = any;
const { db } = testDb();
const today = () => new Date().toISOString().slice(0, 10);
const call = (token: string, method: string, path: string, json?: unknown) =>
  api(path, { token, method, ...(json === undefined ? {} : { json }) });
const post = (token: string, path: string, json?: unknown) => call(token, "POST", path, json);
const ok = async (res: Response): Promise<Json> => {
  expect(res.status, await res.clone().text()).toBeLessThan(400);
  return jsonOf<Json>(res);
};

describe("challenge leaderboards", () => {
  it("leave out participants the viewer blocked, or who blocked them, and anyone no longer social", async () => {
    const a = await person();
    const b = await person();
    const c = await person();
    const d = await person();
    const day = today();
    const ch = await ok(
      await post(a.token, "/v1/challenges", { title: "Board", starts_on: day, ends_on: addDays(day, 6) }),
    );
    for (const p of [b, c, d]) await ok(await post(p.token, "/v1/challenges/join", { code: ch.invite_code }));
    const handles = async (token: string) =>
      ((await ok(await api(`/v1/challenges/${ch.id}`, { token }))).leaderboard as Json[]).map(
        (r) => r.handle,
      );
    expect((await handles(a.token)).sort()).toEqual([a.handle, b.handle, c.handle, d.handle].sort());

    // c blocks a: neither sees the other on the board any more.
    await post(c.token, `/v1/people/${a.handle}/block`);
    // d asked to delete their account: gone from everyone's board but their own.
    await db.update(profiles).set({ deletionScheduledAt: Date.now() }).where(eq(profiles.userId, d.userId));

    expect((await handles(a.token)).sort()).toEqual([a.handle, b.handle].sort());
    expect((await handles(c.token)).sort()).toEqual([b.handle, c.handle].sort());
    expect(await handles(d.token)).toContain(d.handle);
    // The count is still everyone taking part.
    expect((await ok(await api(`/v1/challenges/${ch.id}`, { token: a.token }))).participants).toBe(4);
  });
});

describe("group joins", () => {
  it("someone the owner blocked joining by code sends the owner no notice", async () => {
    const owner = await person();
    const blocked = await person();
    const friend = await person();
    const g = await ok(await post(owner.token, "/v1/groups", { name: "Crew" }));
    await post(owner.token, `/v1/people/${blocked.handle}/block`);
    await ok(await post(blocked.token, "/v1/groups/join", { code: g.invite_code }));
    await ok(await post(friend.token, "/v1/groups/join", { code: g.invite_code }));
    const inbox = await ok(await api("/v1/notifications", { token: owner.token }));
    const joins = inbox.items.filter((n: Json) => n.kind === "group_join").map((n: Json) => n.actor?.handle);
    expect(joins).toEqual([friend.handle]);
  });
});
