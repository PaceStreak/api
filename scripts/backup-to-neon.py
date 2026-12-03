#!/usr/bin/env python3
"""Copy the production D1 database into Postgres as an off-host backup.

    python3 scripts/backup-to-neon.py dump.sql "$NEON_DATABASE_URL"   # from a `wrangler d1 export` file
    python3 scripts/backup-to-neon.py --api "$NEON_DATABASE_URL"      # straight from D1's query API

`--api` reads every table through the D1 REST query endpoint (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and
D1_DATABASE_ID in the environment). It needs only a token allowed to query D1, where the export endpoint refused
an account-scoped D1 Edit token. Either way the data lands in an in-memory SQLite, then every table is copied into
the Postgres schema `d1_backup`. The copy is built in `d1_backup_new` and swapped
in at the end in one transaction, so a failed run leaves the previous night's
backup untouched. Column types follow SQLite affinity (INTEGER -> bigint, REAL ->
double precision, BLOB -> bytea, everything else -> text); constraints and
indexes are not copied, since this is a restorable copy, not a live database.

Tables are read in pages by rowid (keyset: each page starts after the last rowid seen), so a page costs the same
however deep into a table it is.

With `--api`, once the copy is committed in Postgres the script records it in D1's `backup_runs` row `neon`
(finished time, tables, rows): one upsert through the same query endpoint. That needs the token to have D1 Edit;
with a read-only token the copy still succeeds and the record is skipped with a warning. `GET /health/backup` reads it and
answers `stale` once the newest copy is older than 36 hours. Counts only, never data.

Needs only the standard library and `psql` on PATH. Prints counts, never data.
"""

import http.client
import io
import json
import os
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request

NEW, LIVE = "d1_backup_new", "d1_backup"


def pg_type(decl: str) -> str:
    d = (decl or "").upper()
    if "INT" in d:
        return "bigint"
    if any(k in d for k in ("REAL", "FLOA", "DOUB")):
        return "double precision"
    if "BLOB" in d:
        return "bytea"
    return "text"


def q(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def lit(v) -> str:
    """A SQL literal. Plain INSERTs, not COPY: COPY's end marker is read differently by older psql clients
    against a newer server, which broke the load in CI."""
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        return repr(v)
    if isinstance(v, bytes):
        return f"'\\x{v.hex()}'::bytea"
    # Postgres text cannot hold U+0000 and psql reads its input as C strings, so one NUL anywhere (an anonymous
    # crash report can carry one) failed every night's copy. U+FFFD keeps the spot visible.
    return "'" + str(v).replace("\x00", "\ufffd").replace("'", "''") + "'"


PAGE = 2000
# The rowid's alias in each page: no table has a column by this name.
KEY = "__backup_rowid"


def d1(sql: str, params: list | None = None) -> list[dict]:
    env = os.environ
    url = (
        f"https://api.cloudflare.com/client/v4/accounts/{env['CLOUDFLARE_ACCOUNT_ID']}"
        f"/d1/database/{env['D1_DATABASE_ID']}/query"
    )
    req = urllib.request.Request(
        url,
        data=json.dumps({"sql": sql, **({"params": params} if params else {})}).encode(),
        headers={"Authorization": f"Bearer {env['CLOUDFLARE_API_TOKEN']}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            body = json.load(res)
    except urllib.error.HTTPError as e:
        # Cloudflare's answer names the cause (a read-only token, an SQL error); it carries no data or secret.
        try:
            errors = json.load(e).get("errors")
        except ValueError:
            errors = None
        raise SystemExit(f"D1 query failed: HTTP {e.code} {errors}") from None
    except (OSError, ValueError, http.client.HTTPException) as e:
        # No usable answer: a reset, a DNS failure, a timeout (URLError and TimeoutError are OSErrors), a connection
        # dropped mid-body (IncompleteRead) or a garbled status line (BadStatusLine), which are HTTPExceptions that
        # urllib doesn't wrap, or a body that isn't JSON. A SystemExit like the rest, so a failed backup_runs stamp
        # after the commit only warns.
        raise SystemExit(f"D1 query failed: {type(e).__name__}: {e}") from None
    if not body.get("success"):
        raise SystemExit(f"D1 query failed: {body.get('errors')}")
    return body["result"][0]["results"]


def from_api(db: sqlite3.Connection) -> None:
    tables = d1(
        "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' "
        "AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name"
    )
    for t in tables:
        db.execute(t["sql"])
        cols = [c["name"] for c in d1(f"SELECT name FROM pragma_table_info('{t['name']}')")]
        sel = ", ".join(q(c) for c in cols)
        # Keyset pagination on rowid, under an alias no column can have. OFFSET made D1 walk every earlier row
        # again for each page, so a large table cost quadratic reads.
        last = None
        while True:
            after = "" if last is None else f"WHERE rowid > {int(last)} "
            rows = d1(f"SELECT rowid AS {KEY}, {sel} FROM {q(t['name'])} {after}ORDER BY rowid LIMIT {PAGE}")
            # JSON has no bytes, so the API answers a BLOB (passkeys.public_key) as an array of byte values, which
            # sqlite3 cannot bind. Back to bytes, which lit() writes as bytea.
            db.executemany(
                f"INSERT INTO {q(t['name'])} ({sel}) VALUES ({', '.join('?' for _ in cols)})",
                [[bytes(r[c]) if isinstance(r[c], list) else r[c] for c in cols] for r in rows],
            )
            if len(rows) < PAGE:
                break
            last = rows[-1][KEY]


def record_run(tables: int, rows: int) -> None:
    """Marks the copy finished in D1 (`backup_runs`), for `GET /health/backup`. Called only after the commit."""
    d1(
        "INSERT INTO backup_runs (name, finished_at, table_count, row_count) VALUES ('neon', ?, ?, ?) "
        "ON CONFLICT (name) DO UPDATE SET finished_at = excluded.finished_at, "
        "table_count = excluded.table_count, row_count = excluded.row_count",
        [int(time.time() * 1000), tables, rows],
    )


def main(dump_path: str, url: str) -> None:
    db = sqlite3.connect(":memory:")
    if dump_path == "--api":
        from_api(db)
    else:
        with open(dump_path, encoding="utf-8") as f:
            db.executescript(f.read())

    tables = [
        r[0]
        for r in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' "
            "AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"
        )
    ]

    script = io.StringIO()
    script.write("\\set ON_ERROR_STOP on\nSET client_min_messages = warning;\nBEGIN;\n")
    script.write(f"DROP SCHEMA IF EXISTS {NEW} CASCADE;\nCREATE SCHEMA {NEW};\n")
    counts = []
    for t in tables:
        cols = list(db.execute(f"PRAGMA table_info({q(t)})"))
        names = [c[1] for c in cols]
        defs = ", ".join(f"{q(c[1])} {pg_type(c[2])}" for c in cols)
        script.write(f"CREATE TABLE {NEW}.{q(t)} ({defs});\n")
        rows = db.execute(f"SELECT {', '.join(q(n) for n in names)} FROM {q(t)}").fetchall()
        counts.append((t, len(rows)))
        if not rows:
            continue
        cols_sql = ", ".join(q(n) for n in names)
        for i in range(0, len(rows), 500):
            values = ",\n".join("(" + ", ".join(lit(v) for v in r) + ")" for r in rows[i : i + 500])
            script.write(f"INSERT INTO {NEW}.{q(t)} ({cols_sql}) VALUES\n{values};\n")
    script.write(
        f"DROP SCHEMA IF EXISTS {LIVE} CASCADE;\nALTER SCHEMA {NEW} RENAME TO {LIVE};\n"
        f"COMMENT ON SCHEMA {LIVE} IS 'Nightly copy of the production D1 database';\nCOMMIT;\n"
    )

    subprocess.run(
        ["psql", url, "--quiet", "--no-psqlrc"],
        input=script.getvalue(),
        text=True,
        check=True,
        stdout=subprocess.DEVNULL,
    )
    total = sum(n for _, n in counts)
    print(f"{len(tables)} tables, {total} rows copied to schema {LIVE}")
    if dump_path == "--api":
        # The copy is safe in Postgres by now. Recording it needs D1 write access; a read-only token can't, and
        # that must not turn a good backup red. It shows as a warning, and /health/backup keeps saying so.
        try:
            record_run(len(tables), total)
            print("backup_runs updated")
        except SystemExit as e:
            print(f"::warning::Backup copied, but not recorded for /health/backup: {e}")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: backup-to-neon.py DUMP.sql|--api POSTGRES_URL")
    main(sys.argv[1], sys.argv[2])
