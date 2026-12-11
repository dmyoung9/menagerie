from controlplane import effective_settings
from controlplane.resource_history import fit_hardware
from controlplane.store import Store


def test_only_worker_measured_capacity_is_pinnable():
    facts = {
        "residency": "resident",
        "memory": {"status": "measured", "effective": {"n_ctx": 131072}},
    }
    assert effective_settings.measured_context(facts, {"parallel": 1}) == {
        "value": 131072,
        "pin": True,
    }
    assert not effective_settings.measured_context(facts, {"parallel": 2})["pin"]
    assert not effective_settings.measured_context(
        facts, {"parallel": 1, "ctx-size": 8192}
    )["pin"]
    assert (
        effective_settings.measured_context(facts | {"residency": "sleeping"}, {})
        is None
    )
    assert (
        effective_settings.measured_context(
            facts | {"memory": {"status": "measuring", "max": {"n_ctx": 131072}}}, {}
        )
        is None
    )


def test_last_run_matches_configuration_and_hardware(tmp_path):
    from time import time

    store = Store(tmp_path)
    host = {
        "gpus": [{"name": "Fixture", "index": 0, "total_mib": 8192}],
        "ram_total_mib": 32768,
        "cpu_count": 8,
    }
    runtime = {
        "id": "runtime",
        "engine": "llama.cpp",
        "capabilities": {"sha256": "fixture"},
    }
    artifact = {"id": "artifact", "size_bytes": 40}
    deployment = {
        "id": "model",
        "state": "STOPPED",
        "gpu": 0,
        "profile_snapshot": {"config": {"parallel": 1}, "raw_args": []},
    }
    run = {
        "id": "recent",
        "deployment_id": "model",
        "started_at": time() - 10,
        "ended_at": time(),
        "outcome": "stopped",
        "deployment_snapshot": deployment,
        "artifact_identity": artifact,
        "runtime_identity": runtime,
        "worker_fit_hardware": fit_hardware(host),
        "runtime_observation": {
            "residency": "resident",
            "placement": {"devices": [{}], "n_ctx": 131072},
        },
    }
    store.put("session", run)
    assert effective_settings.context_for(
        store, deployment, runtime, artifact, host
    ) == {
        "value": 131072,
        "pin": True,
        "state": "last",
    }
    assert (
        effective_settings.context_for(
            store, deployment, runtime, artifact, host | {"cpu_count": 2}
        )
        is None
    )
    replacement = runtime | {"capabilities": {"sha256": "other"}}
    assert (
        effective_settings.context_for(store, deployment, replacement, artifact, host)
        is None
    )
    # A newer run that failed blocks reuse of older history.
    store.put(
        "session", run | {"id": "newer", "started_at": time(), "outcome": "failed"}
    )
    assert (
        effective_settings.context_for(store, deployment, runtime, artifact, host)
        is None
    )
