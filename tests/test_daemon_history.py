"""Durable daemon lifecycle using disposable state and no inference workers."""

import pytest

from controlplane import telemetry
from controlplane.api import create_app
from controlplane.app_updates import AppUpdates
from controlplane.store import Store


@pytest.fixture(autouse=True)
def isolated_daemon(monkeypatch):
    monkeypatch.setattr(
        telemetry, "sample_hardware", lambda: ({"gpus": [], "errors": []}, {})
    )
    monkeypatch.setattr(AppUpdates, "start", lambda self: None)


def lifecycle(store):
    return [row["data"] for row in store.events() if row["kind"] == "daemon"]


async def test_orderly_restarts_correlate_stop_and_ready_even_for_update_boot(tmp_path):
    app = create_app(tmp_path)
    store = app.state.store
    app.state.instance_metadata = {"fixture": True}
    async with app.router.lifespan_context(app):
        assert lifecycle(store) == [{"state": "ready", "lifecycle_version": 1}]
        assert (tmp_path / "instance.json").is_file()
    assert not (tmp_path / "instance.json").exists()
    first_ready, stop = lifecycle(store)
    assert stop["state"] == "stopped"
    assert stop["lifecycle_version"] == 1
    assert stop["operation_id"]
    assert "operation_id" not in first_ready

    candidate = create_app(tmp_path, boot_check=True)
    async with candidate.router.lifespan_context(candidate):
        assert lifecycle(store)[-1] == {
            "state": "ready",
            "lifecycle_version": 1,
            "operation_id": stop["operation_id"],
        }
    assert lifecycle(store)[-1]["state"] == "stopped"
    assert lifecycle(store)[-1]["operation_id"] != stop["operation_id"]


async def test_next_ready_records_interruption_without_inventing_a_stop(tmp_path):
    store = Store(tmp_path)
    store.daemon_ready()
    store.event("collector_recovered", {})
    app = create_app(tmp_path)
    async with app.router.lifespan_context(app):
        first, second = lifecycle(store)
        assert first == {"state": "ready", "lifecycle_version": 1}
        assert second == {
            "state": "ready",
            "lifecycle_version": 1,
            "unexpected_stop": True,
            "operation_id": second["operation_id"],
        }
        assert second["operation_id"]
    assert lifecycle(store)[-1]["state"] == "stopped"


@pytest.mark.parametrize("prior_tracking", [False, True])
async def test_legacy_ready_does_not_suggest_an_interrupted_stop(
    tmp_path, prior_tracking
):
    store = Store(tmp_path)
    if prior_tracking:
        store.daemon_ready()
    store.event("daemon", {"state": "ready"})
    app = create_app(tmp_path)
    async with app.router.lifespan_context(app):
        assert lifecycle(store)[-1] == {"state": "ready", "lifecycle_version": 1}


async def test_failed_cleanup_does_not_record_a_clean_stop_and_releases_lock(
    tmp_path, monkeypatch
):
    app = create_app(tmp_path)

    async def failed_close():
        raise OSError("fixture cleanup failed")

    monkeypatch.setattr(app.state.update_installer, "close", failed_close)
    with pytest.raises(OSError, match="fixture cleanup failed"):
        async with app.router.lifespan_context(app):
            pass
    assert lifecycle(app.state.store) == [{"state": "ready", "lifecycle_version": 1}]

    restarted = create_app(tmp_path)
    async with restarted.router.lifespan_context(restarted):
        assert lifecycle(restarted.state.store)[-1]["unexpected_stop"] is True


async def test_failed_startup_does_not_record_ready_or_stopped(tmp_path, monkeypatch):
    app = create_app(tmp_path, boot_check=True)

    def updates_could_not_start(self):
        raise RuntimeError("fixture startup failed")

    monkeypatch.setattr(AppUpdates, "start", updates_could_not_start)
    with pytest.raises(RuntimeError, match="fixture startup failed"):
        async with app.router.lifespan_context(app):
            pytest.fail("The daemon should not reach ready")
    assert lifecycle(app.state.store) == []
