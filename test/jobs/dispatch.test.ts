import { describe, expect, it } from "vitest";
import {
  chunk,
  dispatchDeliver,
  dispatchJobSlices,
  dispatchPurge,
  enqueue,
  type JobMessage,
} from "../../src/jobs/dispatch.ts";
import { d1Budget } from "../../src/lib/plan.ts";
import { recordingQueue } from "./helpers.ts";

const FREE = d1Budget("free");
const PAID = d1Budget("paid");

const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`);

describe("dispatch", () => {
  it("an empty selection sends nothing", async () => {
    const q = recordingQueue();
    expect(await dispatchDeliver(q, [])).toBe(0);
    expect(await dispatchJobSlices(q, "nudges", [], FREE)).toBe(0);
    expect(await dispatchPurge(q, [])).toBe(0);
    expect(await enqueue(q, [])).toBe(0);
    expect(q.calls).toEqual([]);
  });

  it("packs at most 20 notes per deliver message, in order, deduplicated", async () => {
    const q = recordingQueue();
    const sent = await dispatchDeliver(q, [...ids(120), "id-3", "id-7"]);
    expect(sent).toBe(6);
    expect(q.calls).toHaveLength(1);
    const sizes = q.messages.map((m) => (m.type === "deliver" ? m.ids.length : -1));
    expect(sizes).toEqual([20, 20, 20, 20, 20, 20]);
    expect(q.messages.flatMap((m) => (m.type === "deliver" ? m.ids : []))).toEqual(ids(120));
  });

  it("exactly 50 ids is one message for a light job; heavy jobs pack to the plan's budget", async () => {
    const q = recordingQueue();
    expect(await dispatchJobSlices(q, "habits", ids(50), FREE)).toBe(1);
    expect(q.messages[0]).toEqual({ type: "job-slice", job: "habits", ids: ids(50) });
    // Free: 45 statements a message, so four snapshots (sized for creating a missing chain) or two recomputes.
    expect(await dispatchJobSlices(q, "digest", ids(50), FREE)).toBe(13);
    expect(await dispatchJobSlices(q, "stats", ids(50), FREE)).toBe(25);
    // Paid: 900, so every job takes the full 50.
    expect(await dispatchJobSlices(q, "digest", ids(50), PAID)).toBe(1);
    expect(await dispatchJobSlices(q, "stats", ids(50), PAID)).toBe(1);
  });

  it("purge packs user ids", async () => {
    const q = recordingQueue();
    await dispatchPurge(q, ids(51));
    expect(q.messages.map((m) => m.type)).toEqual(["purge", "purge"]);
  });

  it("splits more than 100 messages over several sendBatch calls", async () => {
    const q = recordingQueue();
    const msgs: JobMessage[] = ids(230).map((jobId) => ({ type: "import-slice", jobId }));
    expect(await enqueue(q, msgs)).toBe(230);
    expect(q.calls.map((c) => c.length)).toEqual([100, 100, 30]);
  });

  it("chunk rejects a bad size", () => {
    expect(() => chunk([1], 0)).toThrow(RangeError);
    expect(chunk([], 5)).toEqual([]);
  });
});
