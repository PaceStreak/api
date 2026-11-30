# Contributing

See the [organization guide](https://github.com/PaceStreak/.github/blob/main/CONTRIBUTING.md)
for anything general. This file covers what is specific to the API.

## Before you start

The API is TypeScript on Cloudflare Workers: [Hono](https://hono.dev) routes,
D1 through [Drizzle](https://orm.drizzle.team), [Zod](https://zod.dev)
validation, a queue and three cron triggers, all in one Worker. It is live at
`api.pacestreak.com`. Read, in this order:

1. [`README.md`](./README.md): how to run it, the email switch, the commands.
2. [`AGENTS.md`](./AGENTS.md): the rules for this repository, short.
3. [`docs/rewrite/CONVENTIONS.md`](./docs/rewrite/CONVENTIONS.md): how a module,
   a query and a test are written here.
4. [`docs/rewrite/DESIGN.md`](./docs/rewrite/DESIGN.md): the architecture, and
   [`docs/rewrite/OWNER-DECISIONS.md`](./docs/rewrite/OWNER-DECISIONS.md), which
   overrides it.

**Open an issue first for anything beyond a bug fix.** A new feature is a
conversation about the data and the privacy rules before it is a diff.

## Running the checks

Node 24 and pnpm (`corepack enable`; the version is pinned in `package.json`).

```bash
pnpm install --frozen-lockfile
pnpm typecheck && pnpm biome ci . && pnpm check:deps
pnpm vitest run          # every suite inside workerd, each file on its own fresh D1
pnpm build               # dry-run deploy and the 400 KiB gzip budget
```

CI (`.github/workflows/ci.yml`) runs these plus the migration drift check,
`openapi.json` freshness, the pytest-name parity record and a secret scan.

## Non-negotiables

These come from decisions already made and fail review if broken:

- **Production runs on the Workers Free plan.** D1 allows 50 statements per
  invocation, every statement of a batch counted; route tests fail above it.
  One read batch and one write batch per request; split work across queue
  messages when it cannot fit. The fix for a limit is a better design, never
  weaker security or quality.
- **Routes are versioned** under `/v1` (`src/routes.ts`). What counts as a
  breaking change: [VERSIONING.md](./VERSIONING.md).
- **Schema changes are new migrations**: edit `src/db/schema`, run
  `pnpm db:generate` and `pnpm db:fk-users`, commit the new numbered file. A
  migration must stay backward compatible, because it lands before the code.
- **The refresh cookie** is `__Secure-`, `HttpOnly`, `Secure`,
  `SameSite=Lax`, `Domain=pacestreak.com`. Not `__Host-` (it forbids
  `Domain`), not `SameSite=None` (app and API are same-site).
- **CORS lists explicit origins**; credentials are sent, so `*` is refused.
- **Habits never reach anyone else**: no feed, profile, group or leaderboard.
- **No third-party services.** Cloudflare, Brevo (mail) and Neon (the nightly
  backup) are the only providers, and `/privacy` names each one.
- **Never commit a secret.** They live in `wrangler secret` and the gitignored
  `.dev.vars`; tests never read either.

## Changing what the app calls

If a route the app uses changes, change [`PaceStreak/app`](https://github.com/PaceStreak/app)
with it, then refresh the contract with `pnpm check:app` (see the README). If
the API host ever changes, the app's `public/_headers` `connect-src` changes in
the same commit, or every request fails silently.

## Security

Do not open an issue for a vulnerability. Email **<hello@pacestreak.com>**; see
[SECURITY.md](./SECURITY.md).
