/**
 * Bugs found in the second review round (2026-12-01): merges, sign-out everywhere, who counts as social, blocks,
 * second-factor challenges, sign-in code caps, security notices and search snippets. Each test failed on the code
 * before its fix.
 */
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { auditLog } from "../src/db/schema/index.ts";
import { signupAs } from "./fixtures/admin.ts";
import { signup } from "./fixtures/auth.ts";
import { testDb } from "./fixtures/db.ts";
import { api, jsonOf } from "./fixtures/http.ts";
import { logSession } from "./fixtures/training.ts";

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
