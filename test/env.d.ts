import type { D1Migration } from "cloudflare:test";

declare module "vitest" {
  /** Set in vitest.config.ts from FUZZ_FULL, FUZZ_SEED and FUZZ_ONLY (test/fuzz). */
  export interface ProvidedContext {
    fuzzFull: boolean;
    fuzzSeed: number;
    fuzzOnly: string;
  }
}

declare global {
  /** Vite's eager `import.meta.glob`, used by the EXPLAIN lint to find every module's repo.ts. */
  interface ImportMeta {
    glob<T>(pattern: string, options: { eager: true; query?: string; import?: string }): Record<string, T>;
  }

  namespace Cloudflare {
    interface Env {
      /** Migrations read by vitest.config.ts and applied in test/setup.ts. */
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
