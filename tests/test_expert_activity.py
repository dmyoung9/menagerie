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


def test_sleep_on_same_port_requires_fresh_report(monkeypatch):
    now = 1796300001
    monkeypatch.setattr(expert_activity.time, "time", lambda: now)
    reports = expert_activity.WorkerReports()
    frame = "[52123] MENAGERIE_EXPERT_V1 "
    before = capture()
    assert reports.feed(frame + json.dumps(before))
    assert reports.for_model("model-a", 52123, resident=True) == before

    now += 1
    assert reports.for_model("model-a", None, resident=False) is None
    assert reports.feed(frame + json.dumps(before))
    now += 1
    assert reports.for_model("model-a", 52123, resident=True) is None
    new = before | {"captured_at": now}
    assert reports.feed(frame + json.dumps(new))
    assert reports.for_model("model-a", 52123, resident=True) == new


def test_return_to_model_on_new_port_never_pulls_old_worker_data(monkeypatch):
    monkeypatch.setattr(expert_activity.time, "time", lambda: 1796300001)
    reports = expert_activity.WorkerReports()
    data = capture()
    frame = " MENAGERIE_EXPERT_V1 " + json.dumps(data)
    assert reports.feed("[52123]" + frame)
    assert reports.for_model("model-a", 52123, resident=True) == data
    assert reports.feed("[52124]" + frame)
    assert reports.for_model("model-b", 52124, resident=True) == data
    assert reports.for_model("model-a", 52125, resident=True) is None
    assert reports.recent(52123) is None
    assert reports.for_model("model-b", 52124, resident=True) == data


def test_runtime_log_framing_preserves_valid_large_telemetry(monkeypatch):
    monkeypatch.setattr(expert_activity.time, "time", lambda: 1796300001)
    data = capture() | {
        "layers": [
            {"layer": i, "counts": [[n, 1] for n in range(64)]} for i in range(40)
        ],
        "sampled_steps": 8,
        "experts_per_layer": 256,
        "top_k": 8,
    }
    entry = b"[52123] MENAGERIE_EXPERT_V1 " + json.dumps(data).encode()
    assert len(entry) > 16384
    lines, reports = expert_activity.RuntimeLines(), expert_activity.WorkerReports()
    actual = []
    for offset in range(0, len(entry), 4096):
        actual.extend(lines.feed(entry[offset : offset + 4096]))
    assert actual == []
    assert list(lines.feed(b"\nordinary next line\n")) == [entry, b"ordinary next line"]
    assert reports.feed(entry.decode())
    assert reports.recent(52123) == data


def test_runtime_log_framing_drops_oversized_telemetry_tail():
    lines = expert_activity.RuntimeLines()
    assert list(lines.feed(b"[52123] MENAGERIE_EXPERT_V1 " + b"x" * 100_000)) == []
    assert list(lines.feed(b"discard this fragment\nkeep this line\n")) == [
        b"keep this line"
    ]
    assert list(lines.finish()) == []
