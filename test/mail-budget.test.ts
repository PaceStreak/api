/**
 * Mail protection: the daily send budget with its reserve for codes (src/lib/mailer/budget.ts), and the
 * per-recipient and per-account caps on mailed codes (resend-verification, forgot-password, change-email). A
 * throttled request answers exactly like any other, so it never says whether an account exists.
 */
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rateCounters } from "../src/db/schema/index.ts";
import { loadConfig } from "../src/env.ts";
import { createLogger } from "../src/lib/logger.ts";
import { capFor, claimMailSlot, MAIL_DAY_KEY, type MailBudget } from "../src/lib/mailer/budget.ts";
import { wrapTransport } from "../src/lib/mailer/index.ts";
import { BUCKETS, windowStart } from "../src/lib/ratelimit.ts";
import { Client, otpCode, PASSWORD, sent, signup } from "./fixtures/auth.ts";
import { T0, useFixedClock } from "./fixtures/clock.ts";
import { testDb, uniqueEmail } from "./fixtures/db.ts";
import { jsonOf } from "./fixtures/http.ts";

const { db } = testDb();
const log = createLogger({ test: "mail-budget" });
const DAY = 86_400_000;

const cfg = (() => {
  const c = loadConfig(env);
  if (!c.ok) throw new Error(c.reasons.join("; "));
  return c.config;
})();

/** Puts the day's counter at `count` for the day containing `now`. */
async function setDayCount(count: number, now = T0) {
  await db
    .insert(rateCounters)
    .values({ key: MAIL_DAY_KEY, windowStart: windowStart(now, 86_400), count })
    .onConflictDoUpdate({ target: rateCounters.key, set: { count, windowStart: windowStart(now, 86_400) } });
}

async function dayCount(): Promise<number | undefined> {
  const rows = await db.select().from(rateCounters).where(eq(rateCounters.key, MAIL_DAY_KEY));
  return rows[0]?.count;
}

const mailsTo = (email: string, subject: string) =>
  sent.filter((m) => m.startsWith(`[email:console] to=${email} `) && m.includes(subject)).length;

beforeEach(() => {
  useFixedClock(T0);
});

describe("daily budget", () => {
  const budget = (now: number): MailBudget => ({ db, now: () => now, limit: 5, reserve: 2 });

  it("bulk stops at limit - reserve, essential runs on to the limit, and a new UTC day starts again", async () => {
    await db.delete(rateCounters).where(eq(rateCounters.key, MAIL_DAY_KEY));
    const b = budget(T0);
    expect(capFor(b, "bulk")).toBe(3);
    const bulk = [];
    for (let i = 0; i < 4; i++) bulk.push(await claimMailSlot(b, "bulk"));
    expect(bulk).toEqual([true, true, true, false]);
    const essential = [];
    for (let i = 0; i < 3; i++) essential.push(await claimMailSlot(b, "essential"));
    expect(essential).toEqual([true, true, false]);
    expect(await dayCount()).toBe(5);
    // Refused claims never move the counter.
    expect(await claimMailSlot(b, "bulk")).toBe(false);
    expect(await dayCount()).toBe(5);
    expect(await claimMailSlot(budget(T0 + DAY), "bulk")).toBe(true);
    expect(await dayCount()).toBe(1);
  });

  it("a refused slot is a failed send that never reaches the transport; unset kind counts as bulk", async () => {
    await setDayCount(3);
    const transport = vi.fn(async () => {});
    const mailer = wrapTransport(transport, log, budget(T0));
    expect(await mailer.send({ to: "a@example.com", subject: "Digest", text: "t" })).toBe(false);
    expect(await mailer.send({ to: "a@example.com", subject: "Code", text: "t", kind: "essential" })).toBe(
      true,
    );
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("production defaults: 300 a day, 60 kept for codes; the config gate refuses a reserve that eats the limit", () => {
    expect(cfg.mailBudget).toEqual({ limit: 300, reserve: 60 });
    const bad = loadConfig({ ...env, MAIL_DAILY_LIMIT: "50", MAIL_DAILY_RESERVE: "50" } as unknown as Env);
    expect(bad.ok).toBe(false);
  });

  it("over the bulk cap a reset code still goes out; at the limit it does not, and the answer is the same", async () => {
    const { email } = await signup();
    await setDayCount(cfg.mailBudget.limit - cfg.mailBudget.reserve);
    const client = new Client();
    const first = await client.call("/v1/auth/forgot-password", { json: { email } });
    expect(first.status).toBe(200);
    expect(otpCode("reset-password", email)).toBeTruthy();

    await setDayCount(cfg.mailBudget.limit);
    const before = mailsTo(email, "subject=Reset your");
    const second = await new Client().call("/v1/auth/forgot-password", { json: { email } });
    expect(second.status).toBe(200);
    expect(await jsonOf(second)).toEqual(await jsonOf(first));
    expect(mailsTo(email, "subject=Reset your")).toBe(before);
    await setDayCount(0);
  });
});

describe("mailed-code caps", () => {
  it("forgot-password: five mails an hour per address, then silence with the same answer", async () => {
    await setDayCount(0);
    const { email } = await signup();
    const bodies = [];
    for (let i = 0; i < BUCKETS.codeMailRecipient.limit + 2; i++) {
      // A fresh client (and IP) each time: the per-IP minute limit is not what stops this.
      const res = await new Client().call("/v1/auth/forgot-password", { json: { email } });
      expect(res.status).toBe(200);
      bodies.push(await jsonOf(res));
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    expect(mailsTo(email, "subject=Reset your")).toBe(BUCKETS.codeMailRecipient.limit);
    // The newest mailed code still works: a throttled call did not replace it with one nobody received.
    const code = otpCode("reset-password", email);
    const reset = await new Client().call("/v1/auth/reset-password", {
      json: { email, code, new_password: "another-long-password-1" },
    });
    expect(reset.status).toBe(200);

    // The window moves on: mail flows again.
    useFixedClock(T0 + 3_600_000);
    await new Client().call("/v1/auth/forgot-password", { json: { email } });
    expect(mailsTo(email, "subject=Reset your")).toBe(BUCKETS.codeMailRecipient.limit + 1);
  });

  it("an address with no account answers the same and is counted the same", async () => {
    const nobody = uniqueEmail("nobody");
    const someone = (await signup()).email;
    const answer = async (email: string) =>
      jsonOf(await new Client().call("/v1/auth/forgot-password", { json: { email } }));
    expect(await answer(nobody)).toEqual(await answer(someone));
    const rows = await db.select().from(rateCounters);
    expect(rows.filter((r) => r.key.startsWith("limit:code-mail-to:"))).not.toHaveLength(0);
    // The key is an HMAC: no address is ever stored.
    expect(rows.some((r) => r.key.includes("@"))).toBe(false);
  });

  it("resend-verification shares the per-address cap", async () => {
    const email = uniqueEmail("unverified");
    const client = new Client();
    const res = await client.call("/v1/auth/signup", { json: { email, password: PASSWORD } });
    expect(res.status).toBe(201);
    for (let i = 0; i < BUCKETS.codeMailRecipient.limit + 1; i++) {
      const r = await new Client().call("/v1/auth/resend-verification", { json: { email } });
      expect(r.status).toBe(200);
    }
    expect(mailsTo(email, "subject=Confirm your PaceStreak email")).toBe(BUCKETS.codeMailRecipient.limit);
  });

  it("change-email: ten requests a day per account, whether or not the address is taken", async () => {
    await setDayCount(0);
    const { token } = await signup();
    const taken = (await signup()).email;
    const auth = { Authorization: `Bearer ${token}` };
    const ask = async (newEmail: string) => {
      const res = await new Client().call("/v1/auth/change-email", {
        json: { password: PASSWORD, new_email: newEmail },
        headers: auth,
      });
      expect(res.status).toBe(200);
      return jsonOf<{ detail: string }>(res);
    };
    // Spread over fresh hours so only the daily account cap applies, not the hourly per-address one. The account's
    // own sign-in code has a cap of its own and does not count toward it.
    for (let i = 0; i < BUCKETS.codeMailAccount.limit - 1; i++) {
      useFixedClock(T0 + i * 60_000);
      await ask(i % 2 === 0 ? taken : uniqueEmail("next"));
    }
    const last = uniqueEmail("last");
    await ask(last);
    expect(mailsTo(last, "subject=Confirm your new")).toBe(1);
    const over = uniqueEmail("over");
    expect((await ask(over)).detail).toBe(`If ${over} can be used, a confirmation code is on its way there.`);
    expect(mailsTo(over, "subject=Confirm your new")).toBe(0);
  });
});
