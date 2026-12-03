/**
 * Merge one account into another (Python app/admin/merge.py): everything the source owns moves to the
 * destination, then the source is deleted. The tables come from the generated FK-to-users list
 * (src/db/fk-users.gen.ts), so a table added later is merged too instead of being cascaded away.
 *
 * - Sign-in material (sessions and, through them, refresh tokens; one-time codes, passkeys, recovery codes,
 *   WebAuthn challenges, pending sign-in codes, trusted devices) is not moved: the source's credentials must not
 *   start opening the destination. A trusted device moved across would let the source's browser skip the
 *   destination's sign-in code whenever the two token versions happen to match.
 * - A row that would point an account at itself (following, blocking, pairing with yourself) is dropped.
 * - When a moved row collides with one the destination already has, the destination's row wins, except the
 *   profile and its projection with `keep_source_profile`.
 *
 * Postgres did this with a savepoint per column and a row-by-row retry. D1 has no savepoints, so each column is
 * `UPDATE OR IGNORE` (moves every row that does not collide; OR IGNORE also skips CHECK failures) followed by
 * `DELETE ... WHERE col = source` (the rows left are exactly the colliding copies). The statements run in atomic
 * slices on the queue (admin/service.ts `mergeSlice`: the Free plan caps D1 queries per invocation), with the moved
 * counts read from each UPDATE's `changes`.
 */
import { type SQL, sql } from "drizzle-orm";
import type { Stmt } from "../../db/batch.ts";
import type { Db } from "../../db/client.ts";
import { FK_USERS } from "../../db/fk-users.gen.ts";

export const NOT_MOVED: ReadonlySet<string> = new Set([
  "sessions",
  "refresh_tokens",
  "one_time_tokens",
  "passkeys",
  "recovery_codes",
  "webauthn_challenges",
  "email_login_challenges",
  "trusted_devices",
]);

// Identifiers come from the generated schema list, never from a request; quoted anyway.
const q = (name: string) => sql.raw(`"${name.replace(/"/g, '""')}"`);

export interface MergePlan {
  /** Statements in batch order. */
  stmts: Stmt[];
  /** For each statement index that moves rows, the table it counts toward. */
  counts: Map<number, string>;
}

export function mergePlan(db: Db, source: string, dest: string, keepSourceProfile: boolean): MergePlan {
  const byTable = new Map<string, string[]>();
  for (const fk of FK_USERS) {
    if (NOT_MOVED.has(fk.table)) continue;
    const cols = byTable.get(fk.table) ?? [];
    cols.push(fk.column);
    byTable.set(fk.table, cols);
  }
  const statements: SQL[] = [];
  const counts = new Map<number, string>();
  // The destination keeps its login; with `keepSourceProfile` the person-facing profile and its projection come
  // from the source. One `UPDATE OR REPLACE` moves the source's row and drops the destination's colliding one: a
  // DELETE of the destination's row slices ahead of the move let a request from the destination (still signed in)
  // recreate a blank profile in between, which then won the collision and the source's profile was deleted.
  const sourceWins = new Set(keepSourceProfile ? ["profiles", "user_stats"] : []);
  if (byTable.has("workouts")) {
    // Sessions sync by `seq`: moved with the seq they had, they sit below every cursor the destination's devices
    // already hold, and `/workouts/changes` never hands them over. The cursor moves by the number of sessions,
    // then each takes its own value in `seq` order (training/repo.ts `unlinkSessions`). These are the plan's
    // first statements, so they always run in the same atomic slice.
    const theirs = sql`FROM workouts WHERE user_id = ${source}`;
    statements.push(
      sql`INSERT INTO sync_seq (id, value) SELECT 1, count(*) ${theirs}
        ON CONFLICT (id) DO UPDATE SET value = value + excluded.value`,
    );
    counts.set(statements.length, "workouts");
    statements.push(
      sql`UPDATE OR IGNORE workouts SET user_id = ${dest},
          seq = (SELECT value FROM sync_seq WHERE id = 1) - r.n + r.rn
        FROM (SELECT id, row_number() OVER (ORDER BY seq, id) AS rn, count(*) OVER () AS n ${theirs}) AS r
        WHERE workouts.id = r.id`,
    );
    statements.push(sql`DELETE FROM workouts WHERE user_id = ${source}`);
    byTable.delete("workouts");
  }
  for (const [table, columns] of byTable) {
    const t = q(table);
    for (const a of columns) {
      for (const b of columns) {
        if (a !== b) statements.push(sql`DELETE FROM ${t} WHERE ${q(a)} = ${source} AND ${q(b)} = ${dest}`);
      }
    }
    for (const column of columns) {
      const c = q(column);
      counts.set(statements.length, table);
      const conflict = sql.raw(sourceWins.has(table) ? "OR REPLACE" : "OR IGNORE");
      statements.push(sql`UPDATE ${conflict} ${t} SET ${c} = ${dest} WHERE ${c} = ${source}`);
      statements.push(sql`DELETE FROM ${t} WHERE ${c} = ${source}`);
    }
  }
  statements.push(sql`DELETE FROM users WHERE id = ${source}`);
  return { stmts: statements.map((s) => db.run(s)), counts };
}

/**
 * `{table: moved}` for tables that moved rows, sorted by table name (Python's return value). `results[i + offset]`
 * is plan statement `i`'s result; only statements in `[from, to)` are counted (one slice of the plan).
 */
export function movedCounts(
  plan: MergePlan,
  results: readonly unknown[],
  offset: number,
  from = 0,
  to = Number.POSITIVE_INFINITY,
): Record<string, number> {
  const moved = new Map<string, number>();
  for (const [i, table] of plan.counts) {
    if (i < from || i >= to) continue;
    const r = results[i + offset] as D1Result | undefined;
    const n = r?.meta.changes ?? 0;
    moved.set(table, (moved.get(table) ?? 0) + n);
  }
  return Object.fromEntries([...moved].filter(([, n]) => n > 0).sort(([a], [b]) => (a < b ? -1 : 1)));
}
