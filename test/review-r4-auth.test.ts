/**
 * Bugs found in the fourth review round (2026-12-03) in auth, the admin merge, the calendar feed and the error
 * groups. Each test failed on the code before its fix.
 */
import { describe, expect, it } from "vitest";
import { Client, PASSWORD, register, sent } from "./fixtures/auth.ts";
import { useFixedClock } from "./fixtures/clock.ts";
import { jsonOf } from "./fixtures/http.ts";

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
type Json = any;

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
