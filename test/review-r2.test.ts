/**
 * Bugs found in the second review round (2026-12-01): merges, sign-out everywhere, who counts as social, blocks,
 * second-factor challenges, sign-in code caps, security notices and search snippets. Each test failed on the code
 * before its fix.
 */
import { and, eq, sql } from "drizzle-orm";
import { unzipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import {
  auditLog,
  buddyPairs,
  notifications,
  profiles,
  pushSubscriptions,
  userStats,
} from "../src/db/schema/index.ts";
import { buddyClock } from "../src/jobs/tasks/buddies.ts";
import { b64urlEncode } from "../src/lib/b64url.ts";
import { totpAt } from "../src/lib/crypto/totp.ts";
import { uuid7 } from "../src/lib/uuid7.ts";
import { snippet } from "../src/modules/search/service.ts";
import { signupAs } from "./fixtures/admin.ts";
import { Client, loginToken, otpCode, PASSWORD, register, sent, signup } from "./fixtures/auth.ts";
import { useFixedClock } from "./fixtures/clock.ts";
import { testDb } from "./fixtures/db.ts";
import { api, jsonOf } from "./fixtures/http.ts";
import { backedUp, putPhoto } from "./fixtures/photos.ts";
import { person } from "./fixtures/profile.ts";
import { logSession } from "./fixtures/training.ts";
import { runFor } from "./jobs/helpers.ts";

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
type Json = any;
const { db } = testDb();
const ok = async (res: Response): Promise<Json> => {
  expect(res.status, await res.clone().text()).toBeLessThan(400);
  return jsonOf<Json>(res);
};

async function mergeDone(source: string): Promise<void> {
  await vi.waitFor(
    async () => {
      const rows = await db
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.action, "user.merge"),
            sql`json_extract(${auditLog.detail}, '$.source') = ${source}`,
          ),
        );
      if ((rows[0]?.detail as { moved?: unknown } | null)?.moved === undefined)
        throw new Error("merge still running");
    },
    { timeout: 15_000, interval: 50 },
  );
}

describe("admin merge", () => {
  it("gives moved sessions fresh seq values, so the destination's devices hear of them", async () => {
    const old = await signup();
    const neu = await signup();
    const a = await logSession(old.token);
    const b = await logSession(old.token);
    await logSession(neu.token);
    // The destination's device is up to date before the merge.
    const before = await ok(await api("/v1/workouts/changes?since=0", { token: neu.token }));
    expect(before.workouts).toHaveLength(1);

    const admin = await signupAs("admin");
    const res = await api(`/v1/admin/users/${old.userId}/merge`, {
      json: { into: neu.userId, confirm_email: old.email },
      token: admin.token,
    });
    expect(res.status, await res.clone().text()).toBe(202);
    await mergeDone(old.userId);

    const after = await ok(await api(`/v1/workouts/changes?since=${before.cursor}`, { token: neu.token }));
    expect(after.workouts.map((w: Json) => w.id).sort()).toEqual([a.workout.id, b.workout.id].sort());
    const seqs = after.workouts.map((w: Json) => w.seq);
    expect(new Set(seqs).size).toBe(2);
  });
});

const PUSH = "https://fcm.googleapis.com/fcm/send/";

async function browserKeys() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return { p256dh: b64urlEncode(raw), auth: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))) };
}

async function subscribe(token: string): Promise<string> {
  const endpoint = `${PUSH}${crypto.randomUUID()}`;
  const res = await api("/v1/notifications/push/subscribe", {
    token,
    json: { endpoint, keys: await browserKeys() },
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return endpoint;
}

const endpointsOf = async (userId: string) =>
  (await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId)))
    .map((s) => s.endpoint)
    .sort();

describe("signing out everywhere", () => {
  it("logout-all drops every device's push subscription", async () => {
    const me = await signup();
    const phone = await loginToken(new Client(), me.email);
    await subscribe(me.token);
    await subscribe(phone);
    expect(await endpointsOf(me.userId)).toHaveLength(2);
    expect((await api("/v1/auth/logout-all", { method: "POST", token: me.token })).status).toBe(204);
    expect(await endpointsOf(me.userId)).toEqual([]);
  });

  it("a password reset or a recovery-code reset drops them too", async () => {
    const me = await signup();
    await subscribe(me.token);
    await me.client.call("/v1/auth/forgot-password", { json: { email: me.email } });
    const code = otpCode("reset-password", me.email);
    const reset = await me.client.call("/v1/auth/reset-password", {
      json: { email: me.email, code, new_password: "a-brand-new-long-password" },
    });
    expect(reset.status).toBe(200);
    expect(await endpointsOf(me.userId)).toEqual([]);

    const other = await signup();
    const setup = await ok(await api("/v1/auth/2fa/setup", { method: "POST", token: other.token }));
    const enable = await ok(
      await api("/v1/auth/2fa/enable", {
        token: other.token,
        json: { password: PASSWORD, code: await totpAt(setup.secret, Date.now()) },
      }),
    );
    await subscribe(other.token);
    const recovered = await other.client.call("/v1/auth/recover", {
      json: {
        email: other.email,
        recovery_code: enable.recovery_codes[0],
        new_password: "recovered-long-password",
      },
    });
    expect(recovered.status).toBe(200);
    expect(await endpointsOf(other.userId)).toEqual([]);
  });

  it("changing the password keeps this device's subscription and drops the others", async () => {
    const me = await signup();
    const phone = await loginToken(new Client(), me.email);
    const mine = await subscribe(me.token);
    await subscribe(phone);
    const res = await me.client.call("/v1/auth/change-password", {
      json: { current_password: PASSWORD, new_password: "another-long-password" },
      token: me.token,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await endpointsOf(me.userId)).toEqual([mine]);
    // The kept subscription follows the new session: signing that one out everywhere drops it too.
    const fresh = (await jsonOf<{ access_token: string }>(res)).access_token;
    const sessions = await ok(await api("/v1/auth/sessions", { token: fresh }));
    expect(sessions).toHaveLength(1);
    expect((await api("/v1/auth/logout-all", { method: "POST", token: fresh })).status).toBe(204);
    expect(await endpointsOf(me.userId)).toEqual([]);
  });

  it("revoking one session drops that device's subscription only", async () => {
    const me = await signup();
    const phone = await loginToken(new Client(), me.email);
    const mine = await subscribe(me.token);
    await subscribe(phone);
    const list = await ok(await api("/v1/auth/sessions", { token: me.token }));
    const other = list.find((s: Json) => !s.current);
    expect((await api(`/v1/auth/sessions/${other.id}`, { method: "DELETE", token: me.token })).status).toBe(
      204,
    );
    expect(await endpointsOf(me.userId)).toEqual([mine]);
  });

  it("signing out of one device: the app's unsubscribe call drops that endpoint", async () => {
    const me = await signup();
    const mine = await subscribe(me.token);
    const res = await api("/v1/notifications/push/unsubscribe", {
      token: me.token,
      json: { endpoint: mine },
    });
    expect(res.status).toBe(200);
    expect(await endpointsOf(me.userId)).toEqual([]);

    // When that call never arrived (a dead connection, a 5 s timeout), the logout itself drops the session's.
    const phone = new Client();
    const phoneToken = await loginToken(phone, me.email);
    await subscribe(phoneToken);
    const kept = await subscribe(me.token);
    const out = await phone.call("/v1/auth/logout", { method: "POST", headers: phone.csrf() });
    expect(out.status).toBe(204);
    expect(await endpointsOf(me.userId)).toEqual([kept]);
  });
});

describe("deactivated accounts", () => {
  it("leave search, profiles, follow lists, groups and the feed", async () => {
    const a = await person();
    const b = await person();
    await ok(await api(`/v1/people/${b.handle}/follow`, { method: "POST", token: a.token }));
    const g = await ok(await api("/v1/groups", { token: a.token, json: { name: "Crew" } }));
    await ok(await api("/v1/groups/join", { token: b.token, json: { code: g.invite_code } }));
    await logSession(b.token);
    const surfaces = [
      `/v1/people/search?q=${b.handle}`,
      "/v1/feed",
      `/v1/groups/${g.id}`,
      `/v1/people/${a.handle}/following`,
    ];
    for (const path of surfaces) {
      expect(await (await api(path, { token: a.token })).text(), path).toContain(b.handle);
    }

    const mod = await signupAs("admin");
    await ok(
      await api(`/v1/admin/users/${b.userId}`, {
        method: "PATCH",
        token: mod.token,
        json: { is_active: false },
      }),
    );

    for (const path of surfaces) {
      const res = await api(path, { token: a.token });
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).not.toContain(b.handle);
    }
    expect((await api(`/v1/people/${b.handle}`, { token: a.token })).status).toBe(404);
    expect((await api(`/v1/people/${b.handle}/follow`, { method: "POST", token: a.token })).status).toBe(404);
  });
});

describe("buddy nudges", () => {
  it("never talk about, or to, a buddy whose social features are suspended", async () => {
    const a = await person();
    const b = await person();
    await api(`/v1/people/${b.handle}/follow`, { method: "POST", token: a.token });
    const pair = await ok(await api("/v1/buddies", { token: a.token, json: { handle: b.handle } }));
    await ok(await api(`/v1/buddies/${pair.id}/accept`, { method: "POST", token: b.token }));
    await logSession(b.token);
    const now = Date.now();
    const short = { recentWeeks: ["kept" as const, "open" as const], thisWeekDays: 2, thisWeekTarget: 3 };
    for (const userId of [a.userId, b.userId]) {
      await db
        .insert(userStats)
        .values({
          id: uuid7(now),
          userId,
          computedAt: now,
          computedFor: new Date().toISOString().slice(0, 10),
          seasonId: "2026-Q4",
          createdAt: now,
          updatedAt: now,
          ...short,
        })
        .onConflictDoUpdate({ target: userStats.userId, set: short });
    }
    await db.update(buddyPairs).set({ status: "active" }).where(eq(buddyPairs.id, pair.id));
    await db.update(profiles).set({ socialSuspendedAt: now }).where(eq(profiles.userId, b.userId));

    const saved = { ...buddyClock };
    buddyClock.hour = new Date().getUTCHours();
    buddyClock.weekStart = () => new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10);
    try {
      expect(await runFor("buddies", [a.userId, b.userId])).toEqual([]);
    } finally {
      Object.assign(buddyClock, saved);
    }
  });
});

describe("blocks", () => {
  it("keep group announcements from, and their notices to, anyone with a block either way with the author", async () => {
    const owner = await person();
    const blocked = await person();
    const blocker = await person();
    const friend = await person();
    const g = await ok(await api("/v1/groups", { token: owner.token, json: { name: "Crew" } }));
    for (const p of [blocked, blocker, friend])
      await ok(await api("/v1/groups/join", { token: p.token, json: { code: g.invite_code } }));
    await api(`/v1/people/${blocked.handle}/block`, { method: "POST", token: owner.token });
    await api(`/v1/people/${owner.handle}/block`, { method: "POST", token: blocker.token });
    await ok(
      await api(`/v1/groups/${g.id}/announcements`, {
        token: owner.token,
        json: { body: "Hill repeats Sunday" },
      }),
    );
    const seen = async (token: string) =>
      (await ok(await api(`/v1/groups/${g.id}/announcements`, { token }))).map((a: Json) => a.body);
    const noticed = async (token: string) =>
      (await ok(await api("/v1/notifications", { token }))).items.filter(
        (n: Json) => n.kind === "group_announcement",
      ).length;
    expect(await seen(friend.token)).toEqual(["Hill repeats Sunday"]);
    expect(await noticed(friend.token)).toBe(1);
    for (const p of [blocked, blocker]) {
      expect(await seen(p.token)).toEqual([]);
      expect(await noticed(p.token)).toBe(0);
    }
  });

  it("hide inbox notes whose actor has a block either way with the reader", async () => {
    const me = await person();
    const fan = await person();
    const other = await person();
    await api(`/v1/people/${me.handle}/follow`, { method: "POST", token: fan.token });
    await api(`/v1/people/${me.handle}/follow`, { method: "POST", token: other.token });
    const actors = async () =>
      (await ok(await api("/v1/notifications", { token: me.token }))).items
        .map((n: Json) => n.actor?.handle)
        .filter((h: string | undefined) => h !== undefined)
        .sort();
    expect(await actors()).toEqual([fan.handle, other.handle].sort());
    const unreadBefore = (await ok(await api("/v1/notifications/unread-count", { token: me.token }))).unread;

    await api(`/v1/people/${fan.handle}/block`, { method: "POST", token: me.token }); // I block them
    await api(`/v1/people/${me.handle}/block`, { method: "POST", token: other.token }); // they block me
    expect(await actors()).toEqual([]);
    const unread = (await ok(await api("/v1/notifications/unread-count", { token: me.token }))).unread;
    expect(unread).toBe(unreadBefore - 2);
  });
});

describe("authenticator sign-in challenges", () => {
  async function totpAccount() {
    const me = await signup();
    const setup = await ok(await api("/v1/auth/2fa/setup", { method: "POST", token: me.token }));
    const enable = await ok(
      await api("/v1/auth/2fa/enable", {
        token: me.token,
        json: { password: PASSWORD, code: await totpAt(setup.secret, Date.now()) },
      }),
    );
    return { ...me, secret: setup.secret as string, codes: enable.recovery_codes as string[] };
  }
  const challenge = async (client: Client, email: string): Promise<string> => {
    const res = await ok(await client.call("/v1/auth/login", { json: { email, password: PASSWORD } }));
    expect(res.method).toBe("totp");
    return res.mfa_token;
  };

  it("die after five wrong codes, and sign-in starts over", async () => {
    const me = await totpAccount();
    const client = new Client();
    const token = await challenge(client, me.email);
    // A code from ten minutes ago: always wrong now.
    const wrong = await totpAt(me.secret, Date.now() - 600_000);
    for (let i = 0; i < 5; i++) {
      const res = await client.call("/v1/auth/2fa/verify", { json: { mfa_token: token, code: wrong } });
      expect(res.status).toBe(401);
    }
    const late = await client.call("/v1/auth/2fa/verify", {
      json: { mfa_token: token, code: await totpAt(me.secret, Date.now()) },
    });
    expect(late.status).toBe(401);
    // A recovery code cannot revive it either.
    const rescue = await client.call("/v1/auth/2fa/verify", {
      json: { mfa_token: token, code: me.codes[0] },
    });
    expect(rescue.status).toBe(401);
    // A fresh sign-in gets a fresh challenge.
    const again = await challenge(client, me.email);
    const res = await client.call("/v1/auth/2fa/verify", { json: { mfa_token: again, code: me.codes[0] } });
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it("are single use", async () => {
    const me = await totpAccount();
    const client = new Client();
    const token = await challenge(client, me.email);
    const first = await client.call("/v1/auth/2fa/verify", { json: { mfa_token: token, code: me.codes[0] } });
    expect(first.status, await first.clone().text()).toBe(200);
    const second = await client.call("/v1/auth/2fa/verify", {
      json: { mfa_token: token, code: me.codes[1] },
    });
    expect(second.status).toBe(401);
  });
});

describe("emailed sign-in codes", () => {
  const codesTo = (email: string) =>
    sent.filter((m) => m.startsWith(`[email:console] to=${email} `) && m.includes("sign-in code")).length;
  // A fresh client (and IP) each time: the per-IP sign-in limits are not what is tested here.
  const login = (_: Client, email: string) =>
    new Client().call("/v1/auth/login", { json: { email, password: PASSWORD } });

  it("signing in again counts toward the hourly cap, like a resend", async () => {
    useFixedClock();
    const client = new Client();
    const email = await register(client);
    for (let i = 0; i < 5; i++) expect((await login(client, email)).status).toBe(200);
    expect(codesTo(email)).toBe(5);
    const sixth = await login(client, email);
    expect(sixth.status).toBe(429);
    expect(await sixth.json()).toEqual({ detail: "Slow down - try again in a little while." });
    expect(codesTo(email)).toBe(5);
    // A wrong password still answers as it always did.
    const wrong = await client.call("/v1/auth/login", {
      json: { email, password: "not-the-password-at-all" },
    });
    expect(wrong.status).toBe(401);
  });

  it("and toward the account's daily cap on mailed codes", async () => {
    const clock = useFixedClock();
    const client = new Client();
    const email = await register(client);
    for (let hour = 0; hour < 2; hour++) {
      for (let i = 0; i < 5; i++) expect((await login(client, email)).status).toBe(200);
      clock.advance(3_600_000);
    }
    expect(codesTo(email)).toBe(10);
    const over = await login(client, email);
    expect(over.status, await over.clone().text()).toBe(429);
    expect(await over.json()).toEqual({ detail: "Slow down - try again in a little while." });
    expect(codesTo(email)).toBe(10);
  });
});

describe("security notices by email", () => {
  it("are capped per account per day, so they cannot spend the codes' reserve", async () => {
    const clock = useFixedClock();
    const me = await signup();
    for (let i = 0; i < 7; i++) {
      // The push test is 5 per 10 minutes; each one is a security notice, emailed.
      if (i === 5) clock.advance(10 * 60_000);
      expect((await api("/v1/notifications/push/test", { method: "POST", token: me.token })).status).toBe(
        200,
      );
    }
    await vi.waitFor(
      async () => {
        const rows = await db
          .select({ at: notifications.deliveredAt })
          .from(notifications)
          .where(and(eq(notifications.userId, me.userId), eq(notifications.kind, "test")));
        if (rows.length !== 7 || rows.some((r) => r.at === null)) throw new Error("still delivering");
      },
      { timeout: 15_000, interval: 50 },
    );
    const mailed = sent.filter(
      (m) => m.startsWith(`[email:console] to=${me.email} `) && m.includes("Notifications are working"),
    );
    expect(mailed).toHaveLength(5);
    // Codes still go out.
    const login = await new Client().call("/v1/auth/login", {
      json: { email: me.email, password: PASSWORD },
    });
    expect(login.status).toBe(200);
    expect(otpCode("sign-in", me.email)).not.toBeNull();
  });
});

describe("search snippets", () => {
  it("land on the match when lowercasing changes the text's length", () => {
    // "İ" lowercases to two code points ("i" and a combining dot), so offsets in the lowercased text run ahead.
    const text = `${"İ".repeat(100)} hill repeats ${"a".repeat(100)}`;
    const out = snippet(text, "HILL") ?? "";
    expect(out).toContain("hill repeats");
    expect(out.startsWith("…")).toBe(true);
    // A match that is itself such a letter.
    const turkish = `${"x".repeat(150)} İstanbul ${"y".repeat(150)}`;
    expect(snippet(turkish, "i̇stanbul")).toContain("İstanbul");
  });
});

describe("the CSV export's photos", () => {
  it("are bounded in bytes, and the README says which were left out", async () => {
    const me = await backedUp();
    // Three photos just under the 2 MiB upload cap: about 5.7 MiB together.
    const big = new Uint8Array(2 * 1024 * 1024 - 1024);
    big.set([0xff, 0xd8, 0xff, 0xe0]);
    for (const date of ["2026-11-01", "2026-11-08", "2026-11-15"]) {
      const res = await putPhoto(me.token, crypto.randomUUID(), big, "image/jpeg", { date });
      expect(res.status, await res.clone().text()).toBeLessThan(300);
    }
    const res = await api("/v1/me/export?format=csv", { token: me.token });
    expect(res.status).toBe(200);
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    const photos = Object.entries(files).filter(([name]) => name.startsWith("photos/"));
    const bytes = photos.reduce((n, [, data]) => n + data.length, 0);
    expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(photos.length).toBe(2);
    const readme = new TextDecoder().decode(files["README.txt"]);
    expect(readme).toContain("1 of your 3 progress photos");
  });
});
