"""Tests for backup-to-neon.py. Standard library only, like the script:

    python3 -m unittest discover -s scripts -p 'test_*.py'

D1's query API is replaced by an in-memory SQLite that answers the way D1's REST endpoint does (JSON, a BLOB as an
array of byte values), and psql by a stub that keeps the script it would have run. With BACKUP_TEST_DATABASE_URL
set to a throwaway Postgres database, the same copies are also loaded through the real psql.
"""

import http.client
import importlib.util
import io
import json
import os
import sqlite3
import subprocess
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

_spec = importlib.util.spec_from_file_location("backup_to_neon", Path(__file__).with_name("backup-to-neon.py"))
backup = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(backup)

ENV = {"CLOUDFLARE_ACCOUNT_ID": "acct", "D1_DATABASE_ID": "db", "CLOUDFLARE_API_TOKEN": "not-a-token"}

SCHEMA = """
CREATE TABLE client_error_groups (id text PRIMARY KEY NOT NULL, message text NOT NULL, count integer NOT NULL);
CREATE TABLE passkeys (id text PRIMARY KEY NOT NULL, public_key blob NOT NULL);
CREATE TABLE backup_runs (name text PRIMARY KEY NOT NULL, finished_at integer, table_count integer,
    row_count integer);
"""


class FakeD1:
    """D1's /query endpoint over an in-memory SQLite: same request body, same JSON answer."""

    def __init__(self, schema: str = SCHEMA):
        self.db = sqlite3.connect(":memory:")
        self.db.executescript(schema)
        self.write_error: BaseException | None = None

    def urlopen(self, req, timeout=None):
        body = json.loads(req.data)
        if body["sql"].lstrip().upper().startswith("INSERT") and self.write_error is not None:
            raise self.write_error
        cur = self.db.execute(body["sql"], body.get("params", []))
        names = [d[0] for d in cur.description or []]
        # JSON has no bytes: D1 answers a BLOB as an array of byte values.
        rows = [
            {n: list(v) if isinstance(v, bytes) else v for n, v in zip(names, r, strict=True)}
            for r in cur.fetchall()
        ]
        self.db.commit()
        return io.BytesIO(json.dumps({"success": True, "result": [{"results": rows}]}).encode())


def run_backup(d1: FakeD1, psql_url: str | None = None) -> str:
    """Runs `backup-to-neon.py --api` against the fake D1. Returns the script psql was given; with `psql_url` the
    real psql runs it too."""
    seen = {}
    real_run = subprocess.run

    def fake_run(args, input, **kw):
        seen["script"] = input
        if psql_url is not None:
            return real_run(["psql", psql_url, *args[2:]], input=input, **kw)
        return subprocess.CompletedProcess(args, 0)

    with (
        mock.patch.dict(os.environ, ENV),
        mock.patch.object(backup.urllib.request, "urlopen", d1.urlopen),
        mock.patch.object(backup.subprocess, "run", fake_run),
        mock.patch("builtins.print"),
    ):
        backup.main("--api", psql_url or "postgresql://unused")
    return seen["script"]


class NulInText(unittest.TestCase):
    """Postgres text cannot hold U+0000, and psql reads its input as C strings: one NUL in any stored text (an
    anonymous crash report can carry one) used to fail every night's copy."""

    def test_a_nul_in_stored_text_never_reaches_psql(self):
        d1 = FakeD1()
        d1.db.execute("INSERT INTO client_error_groups VALUES ('g1', ?, 1)", ["x\x00y'z"])
        script = run_backup(d1)
        self.assertNotIn("\x00", script)
        self.assertIn("'x\ufffdy''z'", script)


class BlobColumns(unittest.TestCase):
    """D1's query API answers a BLOB (passkeys.public_key) as an array of byte values, which sqlite3 cannot bind:
    the first registered passkey used to fail every night's copy before anything reached Postgres."""

    def test_a_passkey_public_key_is_copied_as_bytea(self):
        d1 = FakeD1()
        d1.db.execute("INSERT INTO passkeys VALUES ('p1', ?)", [b"\x01\x02\xff"])
        script = run_backup(d1)
        self.assertIn("('p1', '\\x0102ff'::bytea)", script)


class RecordingTheRun(unittest.TestCase):
    """Once Postgres has committed the copy, failing to stamp backup_runs only warns: the backup is good."""

    def test_a_committed_copy_is_recorded(self):
        d1 = FakeD1()
        run_backup(d1)
        self.assertEqual(d1.db.execute("SELECT name, table_count FROM backup_runs").fetchall(), [("neon", 3)])

    def test_a_network_failure_while_recording_only_warns(self):
        for error in (
            urllib.error.URLError(ConnectionResetError(104, "Connection reset by peer")),
            TimeoutError("The read operation timed out"),
            http.client.IncompleteRead(b'{"result": [', 40),
            http.client.BadStatusLine("garbled"),
        ):
            with self.subTest(error=type(error).__name__):
                d1 = FakeD1()
                d1.write_error = error
                run_backup(d1)
                self.assertEqual(d1.db.execute("SELECT count(*) FROM backup_runs").fetchone(), (0,))


@unittest.skipUnless(os.environ.get("BACKUP_TEST_DATABASE_URL"), "BACKUP_TEST_DATABASE_URL not set")
class AgainstPostgres(unittest.TestCase):
    """The same copies loaded by the real psql into a throwaway database."""

    url = os.environ.get("BACKUP_TEST_DATABASE_URL", "")

    def query(self, sql: str) -> str:
        return subprocess.run(
            ["psql", self.url, "--no-psqlrc", "-tA", "-c", sql], capture_output=True, text=True, check=True
        ).stdout.strip()

    def test_a_nul_in_stored_text_loads(self):
        d1 = FakeD1()
        d1.db.execute("INSERT INTO client_error_groups VALUES ('g1', ?, 1)", ["x\x00y"])
        run_backup(d1, self.url)
        self.assertEqual(self.query("SELECT message FROM d1_backup.client_error_groups"), "x\ufffdy")

    def test_a_passkey_public_key_loads_as_bytea(self):
        d1 = FakeD1()
        d1.db.execute("INSERT INTO passkeys VALUES ('p1', ?)", [b"\x01\x02\xff"])
        run_backup(d1, self.url)
        self.assertEqual(self.query("SELECT encode(public_key, 'hex') FROM d1_backup.passkeys"), "0102ff")


if __name__ == "__main__":
    unittest.main()
