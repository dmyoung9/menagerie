"""An incompatible registry must remain byte-for-byte usable by its old build."""

import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from controlplane.store import Store


@pytest.mark.parametrize("version", [None, 2, 3])
def test_old_layout_is_rejected_without_mutation(tmp_path, version):
    path = tmp_path / "registry.sqlite3"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE retained(value TEXT)")
        db.execute("INSERT INTO retained VALUES ('configuration')")
        if version is not None:
            db.execute("CREATE TABLE schema_version(version INTEGER PRIMARY KEY)")
            db.execute("INSERT INTO schema_version VALUES (?)", (version,))
    before = path.read_bytes()
    with pytest.raises(ValueError, match="requires fresh state"):
        Store.check_compatible(tmp_path)
    with pytest.raises(ValueError, match="requires fresh state"):
        Store(tmp_path)
    assert path.read_bytes() == before


def test_current_layout_reopens(tmp_path):
    Store(tmp_path).put("artifact", {"id": "weights", "name": "Fixture"})
    assert Store(tmp_path).get("artifact", "weights")["name"] == "Fixture"


def test_concurrent_reopens_preserve_existing_registry(tmp_path):
    Store(tmp_path).put("artifact", {"id": "weights", "name": "Fixture"})
    ready = threading.Barrier(4, timeout=10)

    def reopen():
        ready.wait()
        return Store(tmp_path).get("artifact", "weights")["name"]

    with ThreadPoolExecutor(max_workers=4) as pool:
        readers = [pool.submit(reopen) for _ in range(4)]
        assert [reader.result() for reader in readers] == ["Fixture"] * 4


def test_failed_schema_setup_rolls_back_earlier_ddl(tmp_path):
    # A current layout with an incompatible requests table fails while
    # creating its time index, after the registry tables would be created.
    path = tmp_path / "registry.sqlite3"
    with sqlite3.connect(path) as db:
        db.executescript("""
        CREATE TABLE schema_version(version INTEGER PRIMARY KEY);
        INSERT INTO schema_version VALUES(4);
        CREATE TABLE requests(retained TEXT);
        INSERT INTO requests VALUES('existing');
        """)
    with pytest.raises(sqlite3.OperationalError, match="no such column"):
        Store(tmp_path)
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT * FROM requests").fetchall() == [("existing",)]
        assert not db.execute(
            "SELECT 1 FROM sqlite_master WHERE name='objects'"
        ).fetchone()


def test_compatibility_preflight_does_not_create_state(tmp_path):
    absent = tmp_path / "absent"
    Store.check_compatible(absent)
    assert not absent.exists()
