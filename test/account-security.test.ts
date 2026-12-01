/**
 * Regressions in sign-in, account and operations paths: each test failed before its fix.
 */
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { auditLog, trustedDevices } from "../src/db/schema/index.ts";
import { signupAs } from "./fixtures/admin.ts";
import { Client, loginResponse, PASSWORD, register, sent, signup } from "./fixtures/auth.ts";
import { testDb, uniqueEmail } from "./fixtures/db.ts";
import { api, jsonOf } from "./fixtures/http.ts";

const { db } = testDb();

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
  it("does not hand the source's trusted devices to the destination", async () => {
    // The source person trusts their browser; the destination account belongs to someone else's sign-in.
    const browser = new Client();
    const oldEmail = await register(browser, uniqueEmail("merge-src"));
    await loginResponse(browser, oldEmail, PASSWORD, true);
    expect(browser.cookies.has("trusted_device")).toBe(true);
    const neu = await signup();
    const src = (await db.select().from(trustedDevices)).find((d) => d.userId !== neu.userId);
    expect(src).toBeDefined();
    const sourceId = src?.userId ?? "";

    const admin = await signupAs("admin");
    const res = await api(`/v1/admin/users/${sourceId}/merge`, {
      json: { into: neu.userId, confirm_email: oldEmail },
      token: admin.token,
    });
    expect(res.status, await res.clone().text()).toBe(202);
    await mergeDone(sourceId);

    // The source's browser still holds its cookie: signing in to the destination must still ask for a code.
    const login = await browser.call("/v1/auth/login", { json: { email: neu.email, password: PASSWORD } });
    expect(login.status).toBe(200);
    expect(await jsonOf(login)).toMatchObject({ mfa_required: true, method: "email" });
    expect(await db.select().from(trustedDevices).where(eq(trustedDevices.userId, neu.userId))).toEqual([]);
  });
});

describe("change-password", () => {
  it("is capped per account, so a loop cannot spend the day's mail budget on notices", async () => {
    const { client, token: first, email } = await signup();
    const notices = () =>
      sent.filter((m) => m.includes(`to=${email} `) && m.includes("password was changed")).length;
    let token = first;
    let current = PASSWORD;
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const next = `${PASSWORD}-${i}`;
      const res = await client.call("/v1/auth/change-password", {
        json: { current_password: current, new_password: next },
        token,
      });
      statuses.push(res.status);
      if (res.status !== 200) continue;
      token = (await jsonOf<{ access_token: string }>(res)).access_token;
      current = next;
    }
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(statuses.slice(10)).toEqual([429, 429]);
    expect(notices()).toBe(10);
  });
});

describe("security events", () => {
  type Event = { kind: string; label: string };
  const events = async (token: string) => jsonOf<Event[]>(await api("/v1/me/security-events", { token }));

  it("label every kind the API writes, and log a device revocation only when one was revoked", async () => {
    const { token, password } = await signup();
    const missing = await api(`/v1/auth/trusted-devices/${crypto.randomUUID()}`, { method: "DELETE", token });
    expect(missing.status).toBe(404);
    expect((await events(token)).map((e) => e.kind)).not.toContain("trusted_device_revoked");

    expect((await api("/v1/auth/trusted-devices", { method: "DELETE", token })).status).toBe(204);
    expect((await api("/v1/auth/2fa/email", { json: { password, enabled: false }, token })).status).toBe(200);
    expect((await api("/v1/auth/2fa/email", { json: { password, enabled: true }, token })).status).toBe(200);
    expect((await api("/v1/me/calendar", { method: "POST", token })).status).toBe(201);
    expect((await api("/v1/me/calendar", { method: "POST", token })).status).toBe(201);
    expect((await api("/v1/me/calendar", { method: "DELETE", token })).status).toBe(204);

    const all = await events(token);
    expect(all.map((e) => e.kind)).toEqual(
      expect.arrayContaining([
        "trusted_devices_revoked",
        "email_2fa_disabled",
        "email_2fa_enabled",
        "calendar_feed_created",
        "calendar_feed_rotated",
        "calendar_feed_revoked",
      ]),
    );
    for (const e of all) expect(e.label, e.kind).not.toBe(e.kind);
  });
});

describe("client crash reports", () => {
  it("are scrubbed like server errors, so quoted data is never kept and one bug is one group", async () => {
    const report = (value: string) => ({
      message: `unhandled rejection: SyntaxError: Unexpected token 'Q', "${value}" is not valid JSON`,
      stack: `SyntaxError: Unexpected token 'Q', "${value}" is not valid JSON\n    at JSON.parse (<anonymous>)\n    at load (https://app.pacestreak.com/assets/index-a1b2c3.js:1:23456)`,
      url: "/habits",
    });
    for (const value of ["Quit drinking", "Stop smoking"]) {
      const res = await api("/v1/client-errors", { json: report(value) });
      expect(await jsonOf(res)).toEqual({ received: true });
    }
    const admin = await signupAs("admin");
    const rows = await jsonOf<{ message: string; stack: string | null; count: number }[]>(
      await api("/v1/admin/client-errors", { token: admin.token }),
    );
    const mine = rows.filter((r) => r.message.includes("is not valid JSON"));
    expect(mine).toHaveLength(1);
    expect(mine[0]?.count).toBe(2);
    const stored = JSON.stringify(mine);
    expect(stored).not.toContain("Quit drinking");
    expect(stored).not.toContain("Stop smoking");
    // Code locations are kept as they were: they are what groups a crash.
    expect(mine[0]?.stack).toContain("index-a1b2c3.js:1:23456");
  });
});
