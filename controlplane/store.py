"""Small transactional registry; immutable revisions live beside operational state.

Provides crash-safe SQLite persistence with exclusive process ownership,
transactional expected revisions, monotonic revision tracking, atomic commits,
and fail-closed incompatible layout detection. Never share one live SQLite
file across nodes or replicas.
"""

import hashlib
import json
import logging
import os
import sqlite3
import time
import uuid
from collections import Counter
from contextlib import closing, contextmanager
from pathlib import Path

logger = logging.getLogger("menagerie")


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def identity(value):
    return hashlib.sha256(encode(value).encode()).hexdigest()


def uid():
    return uuid.uuid4().hex


class Store:
    _SCHEMA_VERSION = 4
    _MAX_HISTORY = 100  # max revisions retained per object

    def __init__(self, root):
        self.root = Path(root).expanduser().resolve()
        self.check_compatible(self.root)
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = self.root / "registry.sqlite3"
        self._setup_schema()

    def _setup_schema(self):
        """Initialise the database schema and migrate operational data."""
        with self.connect() as c:
            c.execute("PRAGMA journal_mode=WAL")
            c.execute("PRAGMA synchronous=NORMAL")
            c.execute("PRAGMA wal_autocheckpoint=-1")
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
            CREATE INDEX IF NOT EXISTS requests_deployment_history
              ON requests(deployment_id,ts,id);
            CREATE INDEX IF NOT EXISTS events_time ON events(ts);
            CREATE INDEX IF NOT EXISTS events_origin_identity ON events(deployment_id,seq)
              WHERE kind IN ('deployment_created', 'deployment_removed', 'pool_deleted')
                OR (kind = 'job' AND json_extract(data, '$.operation') = 'shared_deployment_import'
                    AND json_extract(data, '$.state') = 'SUCCEEDED');
            CREATE INDEX IF NOT EXISTS events_origin_cascade ON events(seq)
              WHERE kind IN ('delete', 'pool_deleted');
            CREATE TABLE IF NOT EXISTS request_totals(
              deployment_id TEXT PRIMARY KEY, completed INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS samples_ts ON samples(ts);
            CREATE INDEX IF NOT EXISTS revisions_ts
              ON revisions(kind,id,revision);
            COMMIT;
            """)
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
                "ON CONFLICT(deployment_id) DO UPDATE "
                "SET completed=max(completed,excluded.completed)",
                retained.items(),
            )
        self.path.chmod(0o600)

    @staticmethod
    def check_compatible(root):
        """Check an existing registry without opening it for write or migrating it.

        Raises ValueError if the registry has an incompatible layout.
        """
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
                    != Store._SCHEMA_VERSION
                ):
                    raise ValueError(
                        "This build requires fresh state (registry layout "
                        f"{Store._SCHEMA_VERSION}). Preserve the old state and "
                        "application together for rollback and choose an empty "
                        "state directory; migration is not supported."
                    )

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
            self._insert_revision(c, kind, ident, data["revision"], data)
        return data

    def _insert_revision(self, c, kind, ident, revision, data):
        """Insert a revision entry, pruning history if bounded."""
        c.execute(
            "INSERT INTO revisions VALUES(?,?,?,?,?)",
            (kind, ident, revision, time.time(), encode(data)),
        )
        if self._MAX_HISTORY is not None:
            try:
                c.execute(
                    "DELETE FROM revisions WHERE kind=? AND id=? AND revision NOT IN "
                    "(SELECT revision FROM revisions WHERE kind=? AND id=? "
                    "ORDER BY revision DESC LIMIT ?)",
                    (kind, ident, kind, ident, self._MAX_HISTORY),
                )
            except sqlite3.OperationalError as exc:
                # Expected during concurrent access (e.g. stale WAL snapshot or
                # busy database). The prune is best-effort: history still grows
                # within bounds on the next successful insertion.
                logger.warning("bounded history prune failed (best-effort): %s", exc)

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
            dest = sqlite3.connect(str(path))
            try:
                source.backup(dest)
            finally:
                dest.close()
        path.chmod(0o600)
        return path

    def restore(self, path):
        """Restore state from a backup file.

        Args:
            path: Path to the backup SQLite file.

        Raises FileNotFoundError if the backup file does not exist.
        """
        backup_path = Path(path).expanduser().resolve()
        if not backup_path.exists():
            raise FileNotFoundError(f"Backup file not found: {backup_path}")
        # Swap files atomically; os.replace() is atomic on POSIX
        os.replace(self.path, self.path.with_name(f"{self.path.name}.corrupt"))
        try:
            os.replace(str(backup_path), str(self.path))
        except Exception:
            # Restore the corrupt file and re-initialise
            self.path.unlink(missing_ok=True)
            (self.path.with_name(f"{self.path.name}.corrupt")).rename(self.path)
            self._setup_schema()
            return
        self.path.chmod(0o600)

    def request_totals(self):
        with self.connect() as c:
            return {
                r[0]: r[1]
                for r in c.execute(
                    "SELECT deployment_id, completed FROM request_totals"
                )
            }

    def telemetry(self, kind, data, deployment=None):
        """Record operational telemetry without generating configuration revisions.

        Writes to the samples table; does not create or modify objects.

        Args:
            kind: Telemetry category (e.g., 'resource', 'system').
            data: Arbitrary telemetry payload.
            deployment: Optional deployment identifier for context.
        """
        with self.connect() as c:
            c.execute(
                "INSERT INTO samples(ts, data) VALUES(?,?)",
                (
                    time.time(),
                    encode({"kind": kind, "data": data, "deployment_id": deployment}),
                ),
            )

    def prune_samples(self, before=None):
        """Remove telemetry samples older than the given timestamp.

        Args:
            before: Cutoff timestamp; samples with ts < before are deleted.
        """
        if before is not None:
            with self.connect() as c:
                c.execute("DELETE FROM samples WHERE ts < ?", (before,))

    def prune_history(self, kind, ident, max_revisions=None):
        """Bounded pruning of revision history for an object.

        Args:
            kind: Object type.
            ident: Object identifier.
            max_revisions: Maximum revisions to retain (defaults to class constant).
        """
        if max_revisions is None:
            max_revisions = self._MAX_HISTORY
        with self.connect() as c:
            c.execute(
                "DELETE FROM revisions WHERE kind=? AND id=? AND revision NOT IN "
                "(SELECT revision FROM revisions WHERE kind=? AND id=? "
                "ORDER BY revision DESC LIMIT ?)",
                (kind, ident, kind, ident, max_revisions),
            )
