/** Fuzz shard 0 of test/fuzz/runner.ts `PLACES`: see runner.ts for what is sent and checked. */
import { expect, it } from "vitest";
import { FULL, report, runShard, summary } from "./runner.ts";

it(
  "no request to these operations fails the fuzzer's checks",
  async () => {
    const out = await runShard(0);
    console.warn(report(0, out));
    expect(summary(out), `${out.requests} requests`).toBe("");
  },
  FULL ? 3_600_000 : 120_000,
);
