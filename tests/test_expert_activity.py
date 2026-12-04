import json

from controlplane import expert_activity
from controlplane.expert_activity import sanitize


def capture():
    return {
        "captured_at": 1796300000,
        "sampled_steps": 4,
        "experts_per_layer": 8,
        "top_k": 2,
        "layers": [{"layer": 3, "counts": [[6, 4], [2, 3], [0, 1]]}],
    }


def test_expert_activity_retains_only_aggregate_data():
    data = capture()
    assert sanitize(data | {"prompt": "discard", "token_ids": [7]}) == data


def test_expert_activity_rejects_invalid_counts_and_oversize_dimensions():
    data = capture()
    assert sanitize(data | {"sampled_steps": 256}) is None
    assert sanitize(data | {"experts_per_layer": 4096}) is None
    assert (
        sanitize(data | {"layers": [{"layer": 3, "counts": [[6, 4], [6, 4]]}]}) is None
    )
    assert (
        sanitize(data | {"layers": [{"layer": 3, "counts": [[6, 4], [5, 1]]}]}) is None
    )
    assert (
        sanitize(data | {"layers": [{"layer": 3, "counts": [[8, 4], [2, 4]]}]}) is None
    )


def test_worker_log_snapshot_never_crosses_ports_or_loses_freshness(monkeypatch):
    monkeypatch.setattr(expert_activity.time, "time", lambda: 1796300001)
    reports = expert_activity.WorkerReports()
    data = capture()
    reports.feed("[52123] MENAGERIE_EXPERT_V1 " + json.dumps(data))
    reports.feed("[52124] unrelated server output " + json.dumps(data))
    assert reports.recent(52123) == data
    assert reports.recent(52124) is None
    assert reports.recent(52123, now=1796300009) is None
