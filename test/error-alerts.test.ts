/**
 * What reaches the hourly error_alerts email besides client reports: unhandled 500s and failed cron jobs, grouped,
 * with a route pattern or job name for a place and nothing about the caller. Client reports have their own cap,
 * so they can never keep a server error out.
 */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { runBatch } from "../src/db/batch.ts";
import { clientErrors } from "../src/db/schema/index.ts";
import { createJobRegistry, runTick } from "../src/jobs/scheduled.ts";
import { ALERT_LIMIT, unalertedErrors } from "../src/jobs/tasks/repo.ts";
import { uuid7 } from "../src/lib/uuid7.ts";
import { upsertClientError } from "../src/modules/ops/repo.ts";
import {
  MAX_GROUPS,
  MAX_SERVER_GROUPS,
  recordFailures,
  scrubMessage,
  stackFrames,
} from "../src/modules/ops/service.ts";
import { mountRoutes } from "../src/routes.ts";
import { testDb } from "./fixtures/db.ts";
import { api } from "./fixtures/http.ts";
import { jobCtx, recordingQueue } from "./jobs/helpers.ts";

const { db } = testDb();

const app = createApp((a) => {
  a.get("/v1/boom/:thing_id", () => {
    throw new TypeError(
      'bad value "someone@example.com" for user 1234567 (0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b)',
    );
  });
  mountRoutes(a);
});

async function call(path: string) {
  const exec = createExecutionContext();
  const res = await app.request(`https://api.pacestreak.test${path}`, {}, env, exec);
  await waitOnExecutionContext(exec);
  return res;
}

const rowsOf = (source: "server" | "job") =>
  db.select().from(clientErrors).where(eq(clientErrors.source, source));

describe("unhandled server errors", () => {
  it("are recorded once per route and kind: the route pattern, no query, no personal data", async () => {
    await db.delete(clientErrors);
    for (const id of ["42", "43"]) {
      const res = await call(`/v1/boom/${id}?token=reset-secret`);
      expect(res.status).toBe(500);
    }
    const rows = await rowsOf("server");
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row?.count).toBe(2);
    expect(row?.path).toBe("GET /v1/boom/:thing_id");
    expect(row?.message).toBe('Server error: TypeError: bad value "..." for user <n> (<id>)');
    const stored = JSON.stringify(row);
    for (const secret of ["someone@example.com", "reset-secret", "1234567", "token"])
      expect(stored).not.toContain(secret);
    expect(row?.userAgent).toBeNull();
  });

  it("scrubbing keeps the shape of a message and drops its values", () => {
    expect(scrubMessage("D1_ERROR: UNIQUE constraint failed: users.email")).toBe(
      "D1_ERROR: UNIQUE constraint failed: users.email",
    );
    expect(scrubMessage("no row for a@b.co\nsecond line")).toBe("no row for <email>");
    expect(scrubMessage("hash deadbeefdeadbeefdeadbeef mismatch")).toBe("hash <hex> mismatch");
    const err = new Error("first line with a@b.co");
    const frames = stackFrames(err) ?? "";
    expect(frames).not.toContain("a@b.co");
    expect(frames.split("\n").every((l) => /^\s+at /.test(l))).toBe(true);
  });
});

describe("failed cron jobs", () => {
  it("are recorded as job groups beside the heartbeat, with the trigger and job as the place", async () => {
    await db.delete(clientErrors);
    const reg = createJobRegistry();
    reg.register("housekeeping", async () => {
      throw new RangeError("slice 9999 out of range");
    });
    const ctx = jobCtx();
    const report = await runTick(ctx, "daily", Date.UTC(2026, 9, 14, 3, 23), {
      registry: reg,
      queue: recordingQueue(),
    });
    expect(report).toEqual({ housekeeping: { error: "RangeError" } });
    const rows = await rowsOf("job");
    expect(rows.map((r) => [r.path, r.message])).toEqual([
      ["cron:daily housekeeping", "Job failed: RangeError: slice <n> out of range"],
    ]);
  });
});

describe("caps", () => {
  it("a table full of client reports still takes server errors, and a client report cannot touch them", async () => {
    await db.delete(clientErrors);
    const now = Date.now();
    const filler = Array.from({ length: MAX_GROUPS }, (_, i) => ({
      id: uuid7(now),
      createdAt: now,
      updatedAt: now,
      fingerprint: `client-${i}`,
      message: `m${i}`,
      count: 1000,
      firstSeen: now,
      lastSeen: now,
    }));
    for (let i = 0; i < filler.length; i += 10) await db.insert(clientErrors).values(filler.slice(i, i + 10));
    const full = await api("/v1/client-errors", { json: { message: "one more" } });
    expect(await full.json()).toEqual({ received: false });

    await recordFailures(jobCtx(), [{ source: "server", where: "GET /v1/x", err: new Error("server side") }]);
    const [server] = await rowsOf("server");
    expect(server?.count).toBe(1);

    // A client report crafted to land on the server group's fingerprint is refused and changes nothing.
    await db
      .update(clientErrors)
      .set({ fingerprint: "shared" })
      .where(eq(clientErrors.id, server?.id ?? ""));
    await db.delete(clientErrors).where(eq(clientErrors.fingerprint, "client-0"));
    const [res] = await runBatch(db, [
      upsertClientError(db, {
        id: uuid7(now),
        source: "client",
        fingerprint: "shared",
        message: "spoof",
        stack: null,
        path: "/evil",
        release: "x",
        userAgent: "ua",
        now,
      }),
    ]);
    expect(res?.results).toEqual([]);
    const [after] = await db.select().from(clientErrors).where(eq(clientErrors.fingerprint, "shared"));
    expect([after?.source, after?.count, after?.path]).toEqual(["server", 1, "GET /v1/x"]);

    // The alert email lists server-side groups first, however often clients reported theirs.
    const alerts = await unalertedErrors(db, 0);
    expect(alerts).toHaveLength(ALERT_LIMIT);
    expect(alerts[0]?.id).toBe(server?.id);
    expect(MAX_SERVER_GROUPS).toBeGreaterThan(0);
    await db.delete(clientErrors).where(inArray(clientErrors.source, ["client", "server"]));
  });
});
