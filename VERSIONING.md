# API versioning

This is the policy, not just the mechanism. If a change doesn't fit cleanly
into one of the categories below, that's a sign to slow down and decide
deliberately rather than guess.

## The strategy: URI path versioning

Every route is mounted under `/v1/...`. `AGENTS.md` and `README.md` already
settled this before any code existed ("prefix routes with `/v1/`"); this
document is about what happens *after* that prefix is in place.

URI path versioning was chosen over header-based or media-type versioning for
reasons that hold specifically for this API, not versioning in the abstract:

- **The consumer is a single first-party frontend** (`app.pacestreak.com`),
  not a broad ecosystem of third-party integrators picking their own upgrade
  pace. Header-based versioning earns its complexity when different clients
  need to stay pinned to different versions indefinitely; here, `app` and
  `api` deploy from the same organisation and can move together.
- **It works with the infrastructure for free.** Load balancers, CDNs, and
  Cloudflare's edge all route on URL path natively. A header-based scheme
  needs `Vary` handled correctly everywhere or caching silently breaks.
- **It's testable in a browser and with curl** without custom headers, which
  matters more than usual here because this is a small team, not a platform
  team with dedicated API tooling.
- **The version boundary is visible in the code.** `src/routes.ts`
  (`mountRoutes`) is the one place that mounts anything under `/v1`; each
  module's `routes.ts` exports a Hono sub-app with paths relative to its
  mount. Every `/v1` response carries `PaceStreak-Version` (`API_VERSION` in
  `src/lib/http.ts`); `/health` sits outside the versioned tree.

The trade-off, accepted deliberately: an app-level version bump (see below)
never requires a URL change, but a genuine breaking change to a resource's
shape does - and that shows up in every client URL. That's the intended
behaviour, not a limitation to work around.

## Two different version numbers, on purpose

It is easy to conflate these. They answer different questions:

| | Lives where | Answers | Changes when |
| --- | --- | --- | --- |
| **URL version** (`/v1`, the `PaceStreak-Version` header) | `src/routes.ts`, `API_VERSION` in `src/lib/http.ts` | "which contract am I calling?" | A breaking change ships |
| **Package version** (`version` in `package.json`, shown as `info.version` in `openapi.json`) | `package.json` | "which build am I running?" | A release, per semver |

A patch release, a new optional field, a new endpoint, a bug fix - all of
these ship inside the existing `/v1`. None of them
justify `/v2`.

## What is and isn't a breaking change

Requires a new URL version (`/v2`):

- Removing or renaming a field, endpoint, or query parameter a client relies on.
- Changing a field's type or the meaning of an existing value.
- Making a previously-optional request field required.
- Changing authentication or authorization requirements on an existing route.
- Changing error response shape in a way clients parse.

Does **not** require one - ships inside `/v1`:

- Adding a new endpoint.
- Adding a new optional request field with a sensible default.
- Adding a new response field (clients that ignore unknown fields are
  unaffected - and every client here is first-party, so this is enforceable).
- Widening a validation rule (accepting more than before).
- Performance, internal refactors, bug fixes that bring behaviour in line
  with the documented contract rather than away from it.

## Adding /v2, when it's actually warranted

1. Fork only the feature area that actually needs the breaking change - a
   `/v2/auth` does not require a `/v2/workouts` if workouts didn't change.
   The new sub-app lives beside the old one in that module's `routes.ts`, and
   both call the same `service.ts` wherever behaviour is shared.
2. Mount both in `src/routes.ts`: `app.route("/v1/auth", authRoutes)` and
   `app.route("/v2/auth", authRoutesV2)` stay side by side for the entire
   deprecation window, and unchanged areas are mounted under `/v2` from their
   existing sub-apps. `/v1` is never rewritten in place - that would silently
   break every client still on it.
3. Teach `versionHeader()` (`src/lib/http.ts`) to answer `2` under `/v2`, and
   regenerate `openapi.json` (`pnpm openapi`) and the app contract
   (`pnpm check:app`).

## Deprecating a version

Not needed yet - `/v1` is the only version and has no announced end date.
When a version is deprecated, do it with headers, not just a changelog entry
a client has to go read:

- **`Deprecation` header** ([RFC 9745](https://datatracker.ietf.org/doc/html/rfc9745)) -
  a structured-field date marking when deprecation took effect. Present as
  soon as a version is discouraged, even before a removal date is set.
- **`Sunset` header** ([RFC 8594](https://datatracker.ietf.org/doc/html/rfc8594)) -
  an HTTP-date for when the version actually stops responding. Only added
  once a real date is committed to - an empty promise is worse than no
  header. Per RFC 8594, `Sunset` must never predate `Deprecation`.
- **`Link` header** ([RFC 8288](https://datatracker.ietf.org/doc/html/rfc8288))
  with `rel="successor-version"` pointing at the replacement endpoint, so a
  client (or a bored engineer with curl) doesn't have to go find the
  changelog.

Minimum sunset window: not yet decided, because there has never been a
version to retire. Decide the window *when* a `/v2` is proposed, based on who
is actually still calling `/v1` at that point - `app.pacestreak.com` being
the only consumer today means this could be short, but that stops being true
the moment anything else calls this API.

## What this is not

Not database migration versioning (the numbered D1 migrations in
`migrations/`, applied before every deploy) and not this package's semver
(`package.json`'s `version`).
Those are real, separate axes and conflating them with the URL version is how
"just bump the version" stops meaning anything.
