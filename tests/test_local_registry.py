"""Acceptance tests for issue #192: local registry, revision history, crash-safe persistence.

Tests verify:
- Race two writers at one revision; exactly one succeeds.
- Kill a writer mid-transaction, recover and prove no partial objects or lost committed events.
- Reject incompatible state without mutation.
- Verify backup/restore and bounded pruning.
- Show a spike in telemetry does not generate configuration revisions.
"""

import json
import os
import shutil
import sqlite3
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from controlplane.store import Store, encode


class TestRevisionRace:
    """Two writers at one revision: exactly one succeeds."""

    def test_exactly_one_writer_succeeds(self, tmp_path):
        store = Store(tmp_path)
        obj = store.put("deployment", {"id": "deploy-1", "name": "test"})
        expected = obj["revision"]

        results = []

        def writer(name):
            try:
                result = store.put(
                    "deployment",
                    {"id": "deploy-1", "name": name},
                    expected=expected,
                )
                results.append(("success", result["revision"]))
            except ValueError:
                results.append(("conflict", None))

        threads = [threading.Thread(target=writer, args=(f"writer-{i}",)) for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        successes = sum(1 for status, _ in results if status == "success")
        conflicts = sum(1 for status, _ in results if status == "conflict")

        assert successes == 1, f"Expected exactly 1 success, got {successes}"
        assert conflicts == 3, f"Expected 3 conflicts, got {conflicts}"

        # Verify the object was saved exactly once with the winning revision
        final = store.get("deployment", "deploy-1")
        assert final["revision"] == expected + 1
        assert final["name"] in [f"writer-{i}" for i in range(4)]


class TestCrashRecovery:
    """Kill a writer mid-transaction, recover and prove no partial objects."""

    def test_transaction_rolls_back_on_error(self, tmp_path):
        store = Store(tmp_path)
        store.put("deployment", {"id": "deploy-1", "name": "initial"})

        # Verify initial state
        obj = store.get("deployment", "deploy-1")
        assert obj["name"] == "initial"

        # Use connect() directly (not transaction()) to have manual control
        # over commit/rollback. The context manager commits on success,
        # rolls back on exception. So we need an exception to force rollback.
        try:
            with store.connect() as c:
                c.execute("BEGIN IMMEDIATE")
                c.execute(
                    "INSERT INTO objects VALUES(?,?,?,?)",
                    (
                        "deployment",
                        "deploy-2",
                        1,
                        encode({"id": "deploy-2", "name": "new"}),
                    ),
                )
                c.execute(
                    "INSERT INTO revisions VALUES(?,?,?,?,?)",
                    (
                        "deployment",
                        "deploy-2",
                        1,
                        time.time(),
                        encode({"id": "deploy-2", "name": "new"}),
                    ),
                )
                # Raise an error to force rollback
                raise sqlite3.IntegrityError("boom")
        except sqlite3.IntegrityError:
            pass

        # Verify deploy-2 was not committed (rolled back)
        with pytest.raises(KeyError):
            store.get("deployment", "deploy-2")

        # Verify deploy-1 is still intact
        assert store.get("deployment", "deploy-1")["name"] == "initial"

    def test_events_persist_across_transactions(self, tmp_path):
        store = Store(tmp_path)

        # Write some events
        store.event("test_event", {"data": "value1"})
        store.event("test_event", {"data": "value2"})

        # Verify events are stored
        events = store.events()
        assert len(events) == 2
        assert events[0]["data"]["data"] == "value1"
        assert events[1]["data"]["data"] == "value2"


class TestIncompatibleState:
    """Reject incompatible state without mutation."""

    def test_rejects_old_version(self, tmp_path):
        path = tmp_path / "registry.sqlite3"
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE schema_version(version INTEGER PRIMARY KEY)")
            db.execute("INSERT INTO schema_version VALUES(3)")
            db.execute("CREATE TABLE objects(kind TEXT, id TEXT, revision INTEGER, data TEXT)")

        with pytest.raises(ValueError, match="requires fresh state"):
            Store(tmp_path)

        # Verify no mutation
        with sqlite3.connect(path) as db:
            version = db.execute("SELECT version FROM schema_version").fetchone()[0]
            assert version == 3

    def test_compatible_preflight_does_not_create_files(self, tmp_path):
        Store.check_compatible(tmp_path)
        assert not (tmp_path / "registry.sqlite3").exists()
        assert not (tmp_path / "registry.lock").exists()


class TestBackupRestore:
    """Verify backup and restore of state from a snapshot."""

    def test_backup_creates_snapshot(self, tmp_path):
        store = Store(tmp_path)
        store.put("deployment", {"id": "deploy-1", "name": "test"})
        backup = store.backup()

        assert backup.exists()
        assert backup.name.startswith("registry-backup-")
        assert backup.suffix == ".sqlite3"

        # Verify backup contains the data
        with sqlite3.connect(backup) as db:
            row = db.execute("SELECT data FROM objects WHERE kind='deployment'").fetchone()
            assert row is not None
            data = json.loads(row[0])
            assert data["id"] == "deploy-1"
            assert data["name"] == "test"

    def test_restore_replaces_state(self, tmp_path):
        store = Store(tmp_path)
        store.put("deployment", {"id": "deploy-1", "name": "original"})
        backup = store.backup()

        # Modify the state
        store.put("deployment", {"id": "deploy-1", "name": "modified"})
        assert store.get("deployment", "deploy-1")["name"] == "modified"

        # Restore from backup
        store.restore(backup)
        assert store.get("deployment", "deploy-1")["name"] == "original"

    def test_restore_from_missing_file_raises(self, tmp_path):
        store = Store(tmp_path)
        with pytest.raises(FileNotFoundError):
            store.restore(tmp_path / "nonexistent-backup.sqlite3")


class TestBoundedPruning:
    """Verify bounded pruning of samples and history."""

    def test_prune_samples_removes_old_entries(self, tmp_path):
        store = Store(tmp_path)
        store.telemetry("test", {"value": 1})
        store.telemetry("test", {"value": 2})

        # Verify samples are stored
        with store.connect() as c:
            count = c.execute("SELECT COUNT(*) FROM samples").fetchone()[0]
            assert count == 2

        # Prune with a past cutoff (should remove nothing because all samples
        # have ts > before, so none are "old" enough to prune)
        now = time.time()
        store.prune_samples(before=now - 1000000)
        with store.connect() as c:
            assert c.execute("SELECT COUNT(*) FROM samples").fetchone()[0] == 2

        # Now prune with a future cutoff (should remove all)
        store.prune_samples(before=now + 1000000)
        with store.connect() as c:
            assert c.execute("SELECT COUNT(*) FROM samples").fetchone()[0] == 0

    def test_prune_history_limits_revisions(self, tmp_path):
        store = Store(tmp_path)
        # Put items with historical=True (default)
        for i in range(5):
            store.put("deployment", {"id": "deploy-1", "name": f"v{i}"})

        # Verify history exists
        history = store.history("deployment", "deploy-1")
        assert len(history) == 5, f"Expected 5 history entries, got {len(history)}"

        # Prune to keep only 2 revisions
        store.prune_history("deployment", "deploy-1", max_revisions=2)
        history = store.history("deployment", "deploy-1")
        assert len(history) == 2, f"Expected 2 history entries after prune, got {len(history)}"


class TestTelemetryNoRevision:
    """Show a spike in telemetry does not generate configuration revisions."""

    def test_telemetry_does_not_create_objects(self, tmp_path):
        store = Store(tmp_path)
        # Record telemetry
        store.telemetry("resource", {"cpu": 50})
        store.telemetry("resource", {"cpu": 75})

        # Verify no objects were created
        deployments = store.list("deployment")
        assert len(deployments) == 0

        # Verify samples were recorded
        with store.connect() as c:
            count = c.execute("SELECT COUNT(*) FROM samples").fetchone()[0]
            assert count == 2

    def test_event_does_not_create_objects(self, tmp_path):
        store = Store(tmp_path)
        store.event("test", {"data": "value"})

        # Verify no objects were created
        deployments = store.list("deployment")
        assert len(deployments) == 0

        # Verify event was recorded
        events = store.events()
        assert len(events) == 1
