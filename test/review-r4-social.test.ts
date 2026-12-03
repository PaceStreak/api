/**
 * Bugs found in the fourth review round over social, groups and habits (2026-12-03). Each test failed on the code
 * before its fix.
 */
import { describe, expect, it } from "vitest";
import { api, jsonOf } from "./fixtures/http.ts";
import { person } from "./fixtures/profile.ts";
import { get, type Json, logSession } from "./fixtures/training.ts";

const call = (token: string, method: string, path: string, json?: unknown) =>
  api(path, { token, method, ...(json === undefined ? {} : { json }) });
const post = (token: string, path: string, json?: unknown) => call(token, "POST", path, json);
const ok = async (res: Response): Promise<Json> => {
  expect(res.status, await res.clone().text()).toBeLessThan(400);
  return jsonOf<Json>(res);
};

describe("a group feed item", () => {
  it("from a followers-only member opens, takes kudos and comments for a group-mate who doesn't follow them", async () => {
    const a = await person();
    const b = await person(undefined, { visibility: "followers" });
    const outsider = await person();
    const g = await ok(await post(a.token, "/v1/groups", { name: "Crew" }));
    await ok(await post(b.token, "/v1/groups/join", { code: g.invite_code }));
    await logSession(b.token);

    const event = (await get(a.token, `/v1/groups/${g.id}/feed`)).events.find(
      (e: Json) => e.kind === "workout" && e.author.handle === b.handle,
    );
    expect(event).toBeDefined();
    const path = `/v1/events/${event.id}`;
    expect((await ok(await api(path, { token: a.token }))).id).toBe(event.id);
    expect((await ok(await post(a.token, `${path}/kudos`, { reaction: "fire" }))).kudos).toBe(1);
    await ok(await post(a.token, `${path}/comments`, { body: "Nice one" }));
    expect(await ok(await api(`${path}/comments`, { token: a.token }))).toHaveLength(1);

    // Someone in no group with b, who doesn't follow them, still can't see it.
    expect((await api(path, { token: outsider.token })).status).toBe(404);
    // Nor can a group-mate b has blocked.
    expect((await post(b.token, `/v1/people/${a.handle}/block`)).status).toBeLessThan(300);
    expect((await api(path, { token: a.token })).status).toBe(404);
  });
});
