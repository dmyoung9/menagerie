"""Small transactional registry; immutable revisions live beside operational state."""

import hashlib
import json
import sqlite3
import time
import uuid
from collections import Counter
from contextlib import closing, contextmanager
from pathlib import Path


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def identity(value):
    return hashlib.sha256(encode(value).encode()).hexdigest()


def uid():
    return uuid.uuid4().hex


class Store:
    @staticmethod
    def check_compatible(root):
        """Check an existing registry without opening it for write or migrating it."""
        path = Path(root).expanduser().resolve() / "registry.sqlite3"
        if path.exists():
            with closing(
                sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)
            ) as existing:
                table = existing.execute(
                    "SELECT 1 FROM sqlite_master WHERE name='schema_version'"
                ).fetchone()
                if (
                    not table
                    or existing.execute(
                        "SELECT max(version) FROM schema_version"
                    ).fetchone()[0]
                    != 4
                ):
                    raise ValueError(
                        "This pool-only build requires fresh state (registry layout 4). Preserve the old state and application together for rollback and choose an empty state directory; migration is not supported."
                    )

    def __init__(self, root):
        self.root = Path(root).expanduser().resolve()
        self.check_compatible(self.root)
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = self.root / "registry.sqlite3"
        with self.connect() as c:
            c.execute("PRAGMA journal_mode=WAL")
            # executescript does not wrap DDL in a transaction. Commit the
            # layout together, before scanning potentially large histories.
            # Acquire the writer up front so concurrent opens don't have to
            # upgrade an existing read snapshot when seeding schema_version.
            c.executescript("""
            BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS schema_version(version INTEGER PRIMARY KEY);
            INSERT OR IGNORE INTO schema_version VALUES(4);
            CREATE TABLE IF NOT EXISTS objects(
              kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
              data TEXT NOT NULL, PRIMARY KEY(kind,id));
            CREATE TABLE IF NOT EXISTS revisions(
              kind TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,
              ts REAL NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id,revision));
            CREATE TABLE IF NOT EXISTS events(
              seq INTEGER PRIMARY KEY AUTOINCREMENT,ts REAL NOT NULL,
              deployment_id TEXT,kind TEXT NOT NULL,data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS samples(
              ts REAL PRIMARY KEY,data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS requests(
              id TEXT PRIMARY KEY,ts REAL NOT NULL,deployment_id TEXT NOT NULL,
              data TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS requests_time ON requests(ts);
            CREATE INDEX IF NOT EXISTS requests_history ON requests(ts,id);
            CREATE INDEX IF NOT EXISTS requests_deployment_history ON requests(deployment_id,ts,id);
            CREATE INDEX IF NOT EXISTS events_time ON events(ts);
            CREATE INDEX IF NOT EXISTS events_origin_identity ON events(deployment_id,seq)
              WHERE kind IN ('deployment_created', 'deployment_removed', 'pool_deleted')
                OR (kind = 'job' AND json_extract(data, '$.operation') = 'shared_deployment_import'
                    AND json_extract(data, '$.state') = 'SUCCEEDED');
            CREATE INDEX IF NOT EXISTS events_origin_cascade ON events(seq)
              WHERE kind IN ('delete', 'pool_deleted');
            CREATE TABLE IF NOT EXISTS request_totals(
              deployment_id TEXT PRIMARY KEY, completed INTEGER NOT NULL);
            COMMIT;
            """)
            # Sorting full session JSON can spill to SQLite's system temp directory,
            # which is read-only in the hardened service. Stream scalar values and
            # retain only one counter per deployment instead.
            retained = Counter(
                row[0] for row in c.execute("SELECT deployment_id FROM requests")
            )
            sessions = Counter()
            for ident, count in c.execute(
                "SELECT json_extract(data,'$.deployment_id'), json_extract(data,'$.request_count') "
                "FROM objects WHERE kind='session'"
            ):
                if ident is not None and type(count) is int and count >= 0:
                    sessions[ident] += count
            for ident, count in sessions.items():
                retained[ident] = max(retained[ident], count)
            c.executemany(
                "INSERT INTO request_totals VALUES(?,?) "
                "ON CONFLICT(deployment_id) DO UPDATE SET completed=max(completed,excluded.completed)",
                retained.items(),
            )
        self.path.chmod(0o600)

    @contextmanager
    def connect(self):
        c = sqlite3.connect(self.path, timeout=15)
        c.row_factory = sqlite3.Row
        try:
            with c:
                yield c
        finally:
            c.close()

    @contextmanager
    def transaction(self):
        with self.connect() as c:
            c.execute("BEGIN IMMEDIATE")
            yield c

    def list(self, kind, c=None):
        if c is None:
            with self.connect() as c:
                return self.list(kind, c)
        return [
            json.loads(r[0])
            for r in c.execute(
                "SELECT data FROM objects WHERE kind=? ORDER BY id", (kind,)
            )
        ]

    def get(self, kind, ident, c=None):
        if c is None:
            with self.connect() as c:
                return self.get(kind, ident, c)
        row = c.execute(
            "SELECT data FROM objects WHERE kind=? AND id=?", (kind, ident)
        ).fetchone()
        if row is None:
            raise KeyError(f"Unknown {kind}: {ident}")
        return json.loads(row[0])

    def put(self, kind, data, expected=None, historical=True, c=None):
        if c is None:
            with self.transaction() as c:
                return self.put(kind, data, expected, historical, c)
        data = dict(data)
        ident = data.setdefault("id", uid())
        row = c.execute(
            "SELECT revision FROM objects WHERE kind=? AND id=?", (kind, ident)
        ).fetchone()
        revision = row[0] if row else 0
        if expected is not None and revision != expected:
            raise ValueError("Revision changed; refresh before saving")
        # Recreating a removed identity (for example a managed engine recipe)
        # must extend retained history, not collide with its first revision.
        historical_revision = (
            c.execute(
                "SELECT COALESCE(MAX(revision),0) FROM revisions WHERE kind=? AND id=?",
                (kind, ident),
            ).fetchone()[0]
            if row is None and historical
            else revision
        )
        data["revision"] = max(revision, historical_revision) + 1
        c.execute(
            "INSERT OR REPLACE INTO objects VALUES(?,?,?,?)",
            (kind, ident, data["revision"], encode(data)),
        )
        if historical:
            c.execute(
                "INSERT INTO revisions VALUES(?,?,?,?,?)",
                (kind, ident, data["revision"], time.time(), encode(data)),
            )
        return data

    def delete(self, kind, ident, c=None):
        if c is None:
            with self.connect() as c:
                return self.delete(kind, ident, c)
        cur = c.execute("DELETE FROM objects WHERE kind=? AND id=?", (kind, ident))
        if kind == "deployment" and cur.rowcount:
            self.delete("deployment_appearance", ident, c)
        return cur.rowcount

    def event(self, kind, data, deployment=None, c=None):
        if c is None:
            with self.connect() as c:
                return self.event(kind, data, deployment, c)
        cur = c.execute(
            "INSERT INTO events(ts,deployment_id,kind,data) VALUES(?,?,?,?)",
            (time.time(), deployment, kind, encode(data)),
        )
        return cur.lastrowid

    def daemon_ready(self):
        """Record an actual ready daemon while its caller owns the instance lock."""
        with self.transaction() as c:
            previous = c.execute(
                "SELECT data FROM events WHERE kind='daemon' ORDER BY seq DESC LIMIT 1"
            ).fetchone()
            last = json.loads(previous["data"]) if previous else {}
            data = {"state": "ready", "lifecycle_version": 1}
            # An intervening legacy start breaks the tracked lifecycle chain:
            # legacy daemons did not write a stop, so no outcome can be inferred.
            if (
                type(last.get("lifecycle_version")) is int
                and last["lifecycle_version"] == 1
            ):
                operation = last.get("operation_id")
                if (
                    last.get("state") == "stopped"
                    and isinstance(operation, str)
                    and operation
                ):
                    data["operation_id"] = operation
                elif last.get("state") == "ready":
                    data.update(operation_id=uid(), unexpected_stop=True)
            self.event("daemon", data, c=c)

    def daemon_stopped(self):
        self.event(
            "daemon",
            {"state": "stopped", "lifecycle_version": 1, "operation_id": uid()},
        )

    def events(self, after=0, limit=500):
        with self.connect() as c:
            rows = c.execute(
                "SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?", (after, limit)
            ).fetchall()
        return [dict(r) | {"data": json.loads(r["data"])} for r in rows]

    def recent_event_cursor(self, count=100):
        with self.connect() as connection:
            rows = connection.execute(
                "SELECT seq FROM events ORDER BY seq DESC LIMIT ?", (count,)
            ).fetchall()
        return max(0, rows[-1][0] - 1) if rows else 0

    def history(self, kind, ident):
        with self.connect() as c:
            return [
                json.loads(r[0])
                for r in c.execute(
                    "SELECT data FROM revisions WHERE kind=? AND id=? ORDER BY revision DESC",
                    (kind, ident),
                )
            ]

    def backup(self):
        path = self.root / f"registry-backup-{time.time_ns()}.sqlite3"
        with self.connect() as source:
            dest = sqlite3.connect(path)
            try:
                source.backup(dest)
            finally:
                dest.close()
        path.chmod(0o600)
        return path

    def request_totals(self):
        with self.connect() as c:
            return {
                r[0]: r[1]
                for r in c.execute(
                    "SELECT deployment_id, completed FROM request_totals"
                )
            }
