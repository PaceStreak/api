/**
 * Regressions in sign-in, account and operations paths: each test failed before its fix.
 */
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { auditLog, trustedDevices } from "../src/db/schema/index.ts";
import { signupAs } from "./fixtures/admin.ts";
import { Client, loginResponse, PASSWORD, register, signup } from "./fixtures/auth.ts";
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
