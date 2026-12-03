/**
 * Regressions for what the API fuzzer (test/fuzz) found: each bug once more, on its own, with the input that
 * triggered it.
 */
import { describe, expect, it } from "vitest";
import { person } from "./fixtures/game.ts";
import { api } from "./fixtures/http.ts";

describe("fuzz regressions", () => {
  it("a race date at the end of the calendar is a 422, not a 500", async () => {
    const me = await person();
    for (const race_date of ["9999-12-31", "9999-06-01"]) {
      const res = await api("/v1/plans/race", { json: { race: "10k", race_date }, token: me.token });
      expect(res.status, await res.clone().text()).toBe(422);
      expect(await res.json()).toEqual({ detail: "Pick a race within the next two years" });
    }
    const far = new Date(Date.now() + 700 * 86_400_000).toISOString().slice(0, 10);
    const ok = await api("/v1/plans/race", { json: { race: "10k", race_date: far }, token: me.token });
    expect(ok.status, await ok.clone().text()).toBe(201);
  });

  it("cancelling a wager for a week at the end of the calendar answers like any week without one", async () => {
    // Found when the fuzzer met the calendar fix that looks a wager's week up under today's week start.
    const me = await person();
    // A future week with no wager is a 204 that changes nothing; so is one the calendar can barely hold.
    for (const week of ["9999-12-31", "9999-12-27"]) {
      const res = await api(`/v1/me/wager/${week}`, { method: "DELETE", token: me.token });
      expect(res.status, await res.clone().text()).toBe(204);
    }
  });

  it("the monthly goal for the calendar's last month is a 200, not a 500", async () => {
    const me = await person();
    const got = await api("/v1/me/monthly-goal?month=9999-12", { token: me.token });
    expect(got.status, await got.clone().text()).toBe(200);
    expect(await got.json()).toMatchObject({
      month: "9999-12",
      goal: null,
      days_in_month: 31,
      days_left: 31,
    });
    const put = await api("/v1/me/monthly-goal", {
      method: "PUT",
      json: { month: "9999-12", days: 5 },
      token: me.token,
    });
    expect(put.status, await put.clone().text()).toBe(200);
    expect(await put.json()).toMatchObject({ month: "9999-12", goal: 5, days_in_month: 31 });
  });
});
