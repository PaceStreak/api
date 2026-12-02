import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { experimental_readRawConfig } from "wrangler";

const root = import.meta.dirname;

// Tests get their bindings only from this file: never from a developer's .env or .dev.vars.
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";
process.env.CLOUDFLARE_INCLUDE_PROCESS_ENV = "false";

/**
 * Wrangler reads `.dev.vars` from beside whichever config file it is given, with no switch to turn that off, so a
 * developer's real SMTP or Brevo key would reach the test Worker. The pool is therefore pointed at a copy of
 * wrangler.jsonc (same bindings, paths made absolute) in a directory that never holds a `.dev.vars`.
 */
function testWranglerConfig(): string {
  const { rawConfig } = experimental_readRawConfig({ config: path.join(root, "wrangler.jsonc") });
  const abs = (p: string | undefined) => (p === undefined ? p : path.resolve(root, p));
  const fixD1 = (dbs: typeof rawConfig.d1_databases) =>
    dbs?.map((d) => ({ ...d, migrations_dir: abs(d.migrations_dir) }));
  const { $schema: _schema, ...rest } = rawConfig as typeof rawConfig & { $schema?: string };
  const config = {
    ...rest,
    main: abs(rawConfig.main),
    d1_databases: fixD1(rawConfig.d1_databases),
    env: Object.fromEntries(
      Object.entries(rawConfig.env ?? {}).map(([k, e]) => [k, { ...e, d1_databases: fixD1(e.d1_databases) }]),
    ),
  };
  const dir = path.join(root, "node_modules", ".cache", "vitest-wrangler");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "wrangler.json");
  writeFileSync(file, JSON.stringify(config, null, 2));
  return file;
}

// Fixed, obviously fake secrets: tests must never depend on real credentials.
const TEST_KEY = btoa("not-a-secret-test-key-32-bytes!!"); // 32 bytes, base64

// A VAPID key pair made fresh for each run (never committed), so push routes run as configured.
const vapid = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
const b64url = (s: string | undefined) => Buffer.from(s ?? "", "base64url");
const VAPID_PUBLIC_KEY = Buffer.concat([Buffer.of(4), b64url(vapid.x), b64url(vapid.y)]).toString(
  "base64url",
);

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(root, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        main: "./src/index.ts",
        wrangler: { configPath: testWranglerConfig() },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            ENVIRONMENT: "test",
            MAILER: "console",
            // Email on in tests by default; test/email-off.test.ts runs the same Worker with "0".
            EMAIL_ENABLED: "1",
            COOKIE_DOMAIN: "",
            CORS_ORIGINS: "http://localhost:5173,https://app.pacestreak.com",
            FRONTEND_URL: "http://localhost:5173",
            PUBLIC_API_URL: "http://localhost:8787",
            JWT_KEYS: JSON.stringify({ current: "t1", keys: { t1: TEST_KEY } }),
            PEPPER: TEST_KEY,
            DATA_KEY: TEST_KEY,
            VAPID_PRIVATE_JWK: JSON.stringify(vapid),
            VAPID_PUBLIC_KEY,
            TURNSTILE_SECRET_KEY: "",
            // Mail transport secrets stay unset: MAILER is console, and no real key can reach a test.
            BREVO_API_KEY: "",
            SMTP_USER: "",
            SMTP_PASSWORD: "",
            IP_LIMITS_OFF: "0",
          },
        },
      }),
    ],
    test: {
      // `pnpm bench` (BENCH=1) runs only the CPU benches; `pnpm vitest run` never does.
      include:
        process.env.BENCH === "1" ? ["test/bench/**/*.bench.ts"] : ["src/**/*.test.ts", "test/**/*.test.ts"],
      setupFiles: ["./test/setup.ts"],
      // Route tests sign people up (PBKDF2) and run in parallel workerd isolates; 5 s flakes under full load.
      testTimeout: 20_000,
      // The API fuzzer (test/fuzz): `FUZZ_FULL=1` sends every hostile value instead of a seeded sample,
      // `FUZZ_SEED` picks another sample, `FUZZ_ONLY` narrows it to operations whose key contains the text.
      provide: {
        fuzzFull: process.env.FUZZ_FULL === "1",
        fuzzSeed: Number(process.env.FUZZ_SEED ?? "20261201"),
        fuzzOnly: process.env.FUZZ_ONLY ?? "",
      },
    },
  };
});
