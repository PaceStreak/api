/** Fuzz shard 1 of test/fuzz/runner.ts `PLACES`: see runner.ts for what is sent and checked. */
import { expect, it } from "vitest";
import { FULL, report, runShard, summary } from "./runner.ts";

it(
  "no request to these operations fails the fuzzer's checks",
  async () => {
    const out = await runShard(1);
    console.warn(report(1, out));
    expect(summary(out), `${out.requests} requests`).toBe("");
  },
  FULL ? 3_600_000 : 120_000,
);
