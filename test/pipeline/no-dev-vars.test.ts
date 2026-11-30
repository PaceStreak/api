/**
 * Tests take their bindings from vitest.config.ts alone. Wrangler would otherwise merge a developer's `.dev.vars`
 * (real SMTP or Brevo keys, IP_LIMITS_OFF=1) into the test Worker; the config points the pool at a copy of
 * wrangler.jsonc kept where no `.dev.vars` exists.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("test bindings", () => {
  it("never carry a mail transport secret", () => {
    const e = env as unknown as Record<string, unknown>;
    expect(e.MAILER).toBe("console");
    for (const k of ["BREVO_API_KEY", "SMTP_USER", "SMTP_PASSWORD"]) expect(e[k] ?? "", k).toBe("");
    expect(e.IP_LIMITS_OFF).toBe("0");
  });

  it("have no R2 access keys: photos go through the binding", () => {
    const e = env as unknown as Record<string, unknown>;
    expect(e.R2_ACCESS_KEY_ID).toBeUndefined();
    expect(e.R2_SECRET_ACCESS_KEY).toBeUndefined();
  });
});
