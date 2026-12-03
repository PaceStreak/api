/**
 * Bugs found in the fourth review round (2026-12-03) in auth, the admin merge, the calendar feed and the error
 * groups. Each test failed on the code before its fix.
 */
import { eq, like } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { auditLog, clientErrors, profiles, rateCounters } from "../src/db/schema/index.ts";
import { SITEVERIFY_URL, verifyTurnstile } from "../src/lib/turnstile.ts";
import { uuid7 } from "../src/lib/uuid7.ts";
import { mergeSlice } from "../src/modules/admin/service.ts";
import { recordFailures } from "../src/modules/ops/service.ts";
import { Client, PASSWORD, register, sent, signup } from "./fixtures/auth.ts";
import { useFixedClock } from "./fixtures/clock.ts";
import { testDb } from "./fixtures/db.ts";
import { mockFetch } from "./fixtures/fetch.ts";
import { api, jsonOf, randomIp } from "./fixtures/http.ts";
import { person } from "./fixtures/profile.ts";
import { jobCtx } from "./jobs/helpers.ts";
import { SoftAuthenticator } from "./soft-webauthn.ts";

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
type Json = any;
const { db } = testDb();

const mailsTo = (email: string, subject: string) =>
  sent.filter((m) => m.startsWith(`[email:console] to=${email} `) && m.includes(subject)).length;

describe("emailed sign-in codes and the anonymous code routes", () => {
  it("codes anyone can request for an address do not use up that account's sign-ins", async () => {
    const clock = useFixedClock();
    const email = await register(new Client());
    // Ten codes in the account's day, five an hour (the per-address cap), each from a fresh client and IP: all
    // anyone needs is the address. The account is not yet verified, so resend-verification mails it too.
    for (const route of ["forgot-password", "resend-verification"]) {
      for (let i = 0; i < 5; i++) {
        const res = await new Client().call(`/v1/auth/${route}`, { json: { email } });
        expect(res.status).toBe(200);
      }
      clock.advance(3_600_000);
    }
    expect(mailsTo(email, "subject=Reset your")).toBe(5);
    expect(mailsTo(email, "subject=Confirm your PaceStreak email")).toBe(5);

    // The owner signs in with the right password and still gets a challenge and a code.
    const res = await new Client().call("/v1/auth/login", { json: { email, password: PASSWORD } });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await jsonOf<Json>(res);
    expect(body.mfa_required).toBe(true);
    expect(body.method).toBe("email");
    expect(mailsTo(email, "subject=Your PaceStreak sign-in code")).toBe(1);
  });
});

describe("a merge that keeps the source's profile", () => {
  it("keeps it when the destination makes a request between slices", async () => {
    const a = await signup();
    const b = await signup();
    const now = Date.now();
    const handle = `kept_${crypto.randomUUID().slice(0, 8)}`;
    await db
      .insert(profiles)
      .values({ userId: a.userId, createdAt: now, updatedAt: now, handle, onboardedAt: now });
    await db
      .insert(profiles)
      .values({ userId: b.userId, createdAt: now, updatedAt: now, handle: `gone_${now}` });
    const auditId = uuid7(now);
    await db.insert(auditLog).values({
      id: auditId,
      actorId: b.userId,
      action: "user.merge",
      targetType: "user",
      targetId: b.userId,
      detail: { source: a.userId, status: "running" },
      createdAt: now,
      updatedAt: now,
    });
    let msg: Parameters<typeof mergeSlice>[1] | null = {
      type: "merge-slice",
      source: a.userId,
      into: b.userId,
      keepSourceProfile: true,
      auditId,
      from: 0,
      moved: {},
    };
    let slices = 0;
    while (msg !== null) {
      msg = await mergeSlice(jobCtx(), msg);
      slices++;
      // The destination stays signed in during the merge, and its app reads /v1/me between queue messages.
      if (msg !== null) expect((await api("/v1/me", { token: b.token })).status).toBe(200);
    }
    expect(slices).toBeGreaterThan(2);
    const kept = await db.select().from(profiles).where(eq(profiles.userId, b.userId));
    expect(kept.map((p) => p.handle)).toEqual([handle]);
    expect(kept[0]?.onboardedAt).toBe(now);
  });
});

describe("the calendar feed and made-up tokens", () => {
  const madeUp = () => `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, "");
  const feedCounters = async () =>
    (await db.select().from(rateCounters).where(like(rateCounters.key, "cal:%"))).length;

  it("a token that opens no feed writes nothing", async () => {
    const before = await feedCounters();
    for (let i = 0; i < 5; i++) expect((await api(`/v1/calendar/${madeUp()}.ics`)).status).toBe(404);
    expect(await feedCounters()).toBe(before);
    // A real feed is still counted.
    const { token } = await person();
    const created = await api("/v1/me/calendar", { token, method: "POST" });
    const path = new URL((await jsonOf<{ url: string }>(created)).url).pathname;
    expect((await api(path)).status).toBe(200);
    expect(await feedCounters()).toBe(before + 1);
  });

  it("is limited per IP", async () => {
    // 61 calls cross at most one fixed-window boundary, so one window sees at least 31 of them.
    const ip = randomIp();
    let limited: Response | undefined;
    for (let i = 0; i < 61 && limited === undefined; i++) {
      const res = await api(`/v1/calendar/${madeUp()}.ics`, { headers: { "CF-Connecting-IP": ip } });
      if (res.status === 429) limited = res;
      else expect(res.status).toBe(404);
    }
    expect(limited?.status).toBe(429);
    expect(await limited?.json()).toEqual({ error: "Rate limit exceeded: 30 per 1 minute" });
  });
});

describe("crash groups", () => {
  it("a client report cannot take a server error's group", async () => {
    // Route patterns are public and the scrubber's output is predictable, so a client can send the server's
    // fingerprint input as its message and the stack's second line.
    const where = "POST /v1/workouts/import";
    const res = await api("/v1/client-errors", {
      method: "POST",
      json: {
        message: `server|${where}|TypeError`,
        stack: "x\nCannot read properties of undefined (reading '...')",
      },
    });
    expect(await jsonOf<Json>(res)).toEqual({ received: true });
    await recordFailures(jobCtx(), [
      { source: "server", where, err: new TypeError("Cannot read properties of undefined (reading 'id')") },
    ]);
    const rows = await db.select().from(clientErrors).where(eq(clientErrors.path, where));
    expect(rows.map((r) => r.source)).toEqual(["server"]);
    expect(rows[0]?.message).toBe(
      "Server error: TypeError: Cannot read properties of undefined (reading '...')",
    );
  });
});

describe("Turnstile's retry", () => {
  it("gets the first attempt's answer when that attempt redeemed the token", async () => {
    // Siteverify as Cloudflare documents it: a token validates once; a repeat with the first call's
    // idempotency_key gets the first call's answer, anything else `timeout-or-duplicate`.
    const redeemed = new Map<string, string>();
    let calls = 0;
    mockFetch(SITEVERIFY_URL, async (req) => {
      calls++;
      const form = new URLSearchParams(await req.text());
      const token = form.get("response") ?? "";
      const key = form.get("idempotency_key") ?? "";
      if (!redeemed.has(token)) {
        redeemed.set(token, key);
        // Redeemed, but the answer never makes it back.
        return new Response("upstream reset", { status: 502 });
      }
      const again = key !== "" && redeemed.get(token) === key;
      return Response.json(
        again ? { success: true } : { success: false, "error-codes": ["timeout-or-duplicate"] },
      );
    });
    await expect(verifyTurnstile({ secret: "s", token: "tok", remoteIp: null })).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });
});

describe("passkey names", () => {
  it("a rename to only whitespace is refused, not saved empty", async () => {
    const { client, token } = await signup();
    const start = await client.call("/v1/auth/passkeys/register/options", {
      json: { password: PASSWORD },
      token,
    });
    const ceremony = await jsonOf<Json>(start);
    const d = new SoftAuthenticator("http://localhost:5173", "localhost");
    const finish = await client.call("/v1/auth/passkeys/register", {
      json: {
        challenge_id: ceremony.challenge_id,
        credential: await d.register(ceremony.options),
        name: "Phone",
      },
      token,
    });
    expect(finish.status).toBe(201);
    const { id } = await jsonOf<Json>(finish);
    const res = await client.call(`/v1/auth/passkeys/${id}`, {
      method: "PATCH",
      json: { name: "   " },
      token,
    });
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).toContain("A name is required");
    const list = await jsonOf<Json>(await client.call("/v1/auth/passkeys", { token }));
    expect(list.map((p: Json) => p.name)).toEqual(["Phone"]);
  });
});
