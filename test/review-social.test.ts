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

describe("buddies", () => {
  it("accepting an invite never takes someone past five buddies", async () => {
    const hub = await person();
    const friends = [];
    for (let i = 0; i < 6; i++) {
      const f = await person();
      await post(f.token, `/v1/people/${hub.handle}/follow`);
      friends.push(f);
    }
    // Six invites: each inviter has room, so all of them land.
    const pairs = [];
    for (const f of friends) pairs.push(await ok(await post(f.token, "/v1/buddies", { handle: hub.handle })));
    for (const p of pairs.slice(0, 5)) await ok(await post(hub.token, `/v1/buddies/${p.id}/accept`));
    const sixth = await post(hub.token, `/v1/buddies/${pairs[5].id}/accept`);
    expect(sixth.status).toBe(409);
    const active = ((await ok(await api("/v1/buddies", { token: hub.token }))) as Json[]).filter(
      (p) => p.status === "active",
    );
    expect(active).toHaveLength(5);
  }, 60_000);
});

describe("buddies who are leaving", () => {
  it("a buddy who is no longer social shows no weekly progress, but the pair can still be ended", async () => {
    const a = await person();
    const b = await person();
    await post(b.token, `/v1/people/${a.handle}/follow`);
    const pair = await ok(await post(a.token, "/v1/buddies", { handle: b.handle }));
    await ok(await post(b.token, `/v1/buddies/${pair.id}/accept`));
    const view = async () => ((await ok(await api("/v1/buddies", { token: a.token }))) as Json[])[0];
    expect(await view()).toHaveProperty("them");
    await db.update(profiles).set({ deletionScheduledAt: Date.now() }).where(eq(profiles.userId, b.userId));
    const after = await view();
    expect(after.id).toBe(pair.id);
    for (const key of ["them", "me", "current", "longest", "weeks"]) expect(after).not.toHaveProperty(key);
    expect(after.buddy).not.toHaveProperty("current_streak");
    expect((await post(a.token, `/v1/buddies/${pair.id}/end`)).status).toBe(204);
  });
});

describe("habit pauses", () => {
  it("resuming after a pause already ended leaves its end where it was", async () => {
    const { token } = await person();
    const t = today();
    const h = await ok(await post(token, "/v1/habits", { name: "Read" }));
    await ok(await call(token, "PUT", `/v1/habits/${h.id}/days/${addDays(t, -12)}`, { amount: 1 }));
    const paused = await ok(
      await post(token, `/v1/habits/${h.id}/pause`, { start: addDays(t, -10), until: addDays(t, -5) }),
    );
    expect([paused.paused_from, paused.paused_until, paused.paused]).toEqual([
      addDays(t, -10),
      addDays(t, -5),
      false,
    ]);
    const resumed = await ok(await post(token, `/v1/habits/${h.id}/resume`));
    // Before the fix the ended pause was stretched to yesterday, sheltering days that were never paused.
    expect([resumed.paused_from, resumed.paused_until]).toEqual([addDays(t, -10), addDays(t, -5)]);
  });

  it("resuming a running pause still ends it yesterday", async () => {
    const { token } = await person();
    const t = today();
    const h = await ok(await post(token, "/v1/habits", { name: "Walk" }));
    await ok(await call(token, "PUT", `/v1/habits/${h.id}/days/${addDays(t, -12)}`, { amount: 1 }));
    await ok(await post(token, `/v1/habits/${h.id}/pause`, { start: addDays(t, -3) }));
    const resumed = await ok(await post(token, `/v1/habits/${h.id}/resume`));
    expect([resumed.paused_from, resumed.paused_until, resumed.paused]).toEqual([
      addDays(t, -3),
      addDays(t, -1),
      false,
    ]);
  });
});

describe("habit import", () => {
  it("two columns with the same name (any case) make one habit, not two", async () => {
    const { token } = await person();
    const t = today();
    const y = addDays(t, -1);
    const csv = `Date,Read,read\n${y},1,0\n${t},0,1\n`;
    const form = new FormData();
    form.append("file", new Blob([csv], { type: "text/csv" }), "habits.csv");
    const res = await SELF.fetch(`${BASE}/v1/habits/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "CF-Connecting-IP": randomIp() },
      body: form,
    });
    const out = await ok(res);
    expect(out.imported_days).toBe(2);
    const list = (await ok(await api("/v1/habits", { token }))) as Json[];
    expect(list.map((h) => h.name)).toEqual(["Read"]);
    expect(list[0].recent.filter((r: Json) => r.amount > 0).map((r: Json) => r.date)).toEqual([y, t]);
  });
});

describe("inbox paging", () => {
  it("never skips a note created in the same millisecond as the last one on a page", async () => {
    const me = await signup(uniqueEmail("inbox"));
    const at = Date.now() - 60_000;
    const ids = Array.from({ length: 5 }, () => uuid7(at));
    await db.insert(notifications).values(
      ids.map((id, i) => ({
        id,
        userId: me.userId,
        kind: "test",
        category: "social",
        title: `Note ${i}`,
        createdAt: at,
        updatedAt: at,
      })),
    );
    const seen: string[] = [];
    let before: string | null = null;
    for (let i = 0; i < 5; i++) {
      const page: Json = await ok(
        await api(`/v1/notifications?limit=2${before ? `&before=${encodeURIComponent(before)}` : ""}`, {
          token: me.token,
        }),
      );
      seen.push(...page.items.map((n: Json) => n.id));
      before = page.next;
      if (before === null) break;
    }
    expect(seen.sort()).toEqual([...ids].sort());
  });
});

describe("meal entries", () => {
  it("a recipe entry with a food id that isn't the caller's stores no reference to it", async () => {
    const owner = await person();
    const other = await person();
    const theirs = await ok(await post(other.token, "/v1/nutrition/foods", { name: "Secret", kcal: 100 }));
    const mine = await ok(await post(owner.token, "/v1/nutrition/foods", { name: "Oats", kcal: 150 }));
    const recipe = await ok(
      await post(owner.token, "/v1/nutrition/recipes", { name: "Bowl", items: [{ food_id: mine.id }] }),
    );
    const entry = (food_id: string) =>
      call(owner.token, "PUT", `/v1/nutrition/entries/${crypto.randomUUID()}`, {
        date: today(),
        meal: "breakfast",
        recipe_id: recipe.id,
        food_id,
      });
    // Someone else's food: the entry is the recipe, and does not point at their food.
    const a = await ok(await entry(theirs.id));
    expect([a.name, a.food_id]).toEqual(["Bowl", null]);
    // A food id that does not exist at all failed the foreign key: a 409 "saved twice at once".
    const b = await ok(await entry(crypto.randomUUID()));
    expect([b.name, b.food_id]).toEqual(["Bowl", null]);
    // The caller's own food is kept, as before.
    const c = await ok(await entry(mine.id));
    expect(c.food_id).toBe(mine.id);
  });
});

describe("search", () => {
  it("a habit found by its why shows the why, not the cue", async () => {
    const { token } = await person();
    await ok(
      await post(token, "/v1/habits", { name: "Stretch", cue: "After coffee", why: "Fewer zzqaches" }),
    );
    const found = await ok(await api("/v1/search?q=zzqache", { token }));
    const habit = found.results.find((r: Json) => r.kind === "habit");
    expect(habit.detail).toBe("Fewer zzqaches");
  });
});
