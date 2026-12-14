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
    assert reports.recent(52123, now=now + 30) is None
    assert reports.for_model("model-a", 52123, resident=True, now=now + 30) == new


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


def test_default_expert_sampling_requires_supported_moe_and_one_slot():
    from controlplane import adapters, runtime_protocol

    option = expert_activity.OPTION
    flags = [option, "parallel", "models-preset", "models-autoload", "models-max"]
    runtime = {
        "engine": "llama.cpp",
        "execution_kind": "native",
        "capabilities": {"flags": flags, "formats": ["gguf"]},
    }
    model = {
        "format": "gguf",
        "architecture": "qwen35moe",
        "metadata": {
            "qwen35moe.block_count": 41,
            "qwen35moe.expert_count": 256,
            "qwen35moe.expert_used_count": 8,
        },
    }
    profile = {"config": {option: True, "parallel": 1}, "raw_args": []}
    assert runtime_protocol.mechanisms(runtime, flags)["expert_activity"]
    assert not runtime_protocol.mechanisms(runtime, flags[1:])["expert_activity"]
    caps = runtime["capabilities"] | {
        "mechanisms": runtime_protocol.mechanisms(runtime, flags)
    }
    assert expert_activity.enabled({"config": {"parallel": 1}}, model, caps)
    assert not expert_activity.enabled(
        {"config": {option: False, "parallel": 1}}, model, caps
    )
    assert not expert_activity.enabled(profile, model | {"architecture": "dense"}, caps)
    assert not expert_activity.enabled({"config": {"parallel": 2}}, model, caps)
    assert not adapters.validate_profile(profile, model, runtime)
    assert not adapters.validate_profile(
        profile, model, runtime | {"execution_kind": "docker"}
    )  # A saved preference never prevents ordinary serving.
    assert adapters.validate_profile(
        {"config": {option: "true", "parallel": 1}, "raw_args": []}, model, runtime
    ) == ["Sample expert activity requires a boolean setting"]


def test_router_config_arms_only_enabled_alias_and_never_passes_internal_option(
    tmp_path,
):
    from controlplane import runtime_pool

    class Store:
        root = tmp_path

        def get(self, kind, key):
            if kind == "artifact":
                return {
                    "local_path": "/models/synthetic.gguf",
                    "id": key,
                    "architecture": "qwen35moe",
                    "metadata": {
                        "qwen35moe.block_count": 41,
                        "qwen35moe.expert_count": 256,
                        "qwen35moe.expert_used_count": 8,
                    },
                }
            return {
                "execution_kind": "native",
                "executable": "/bin/example",
                "capabilities": {
                    "flags": [expert_activity.OPTION],
                    "mechanisms": {"router": True, "expert_activity": True},
                },
            }

    def member(alias, enabled):
        return {
            "id": alias,
            "alias": alias,
            "profile_snapshot": {
                "artifact_id": "weights",
                "runtime_id": "experimental",
                "config": {
                    "parallel": 1,
                    **({expert_activity.OPTION: False} if not enabled else {}),
                },
            },
        }

    unit = {
        "engine_pool": True,
        "runtime_id": "experimental",
        "port": 9000,
        "residency": "on-demand",
        "idle_timeout": 0,
        "allow_eviction": True,
        "members": [member("instrumented", True), member("ordinary", False)],
    }
    launch = runtime_pool.launch_spec(
        unit, Store(), {"env": {}}, {"gpu_headroom_mib": 0}, "instrumented"
    )
    assert launch["env"][expert_activity.ALIASES_ENV] == "instrumented"
    assert (
        expert_activity.OPTION
        not in (tmp_path / "deployments/instrumented/models.ini").read_text()
    )
    assert all(expert_activity.OPTION not in arg for arg in launch["argv"])


def test_architecture_detection_requires_matching_runtime_and_routed_layers():
    artifact = {
        "architecture": "lfm2moe",
        "metadata": {
            "lfm2moe.block_count": 24,
            "lfm2moe.leading_dense_block_count": 2,
            "lfm2moe.expert_count": 32,
            "lfm2moe.expert_used_count": 4,
        },
    }
    flag = "menagerie-expert-lfm2moe"
    assert expert_activity.layout(artifact, ["menagerie-expert-activity"]) is None
    expected = expert_activity.layout(artifact, [flag])
    assert expected == (2, 24, 32, 4)
    sample = {
        "experts_per_layer": 32,
        "top_k": 4,
        "layers": [{"layer": n} for n in range(2, 24)],
    }
    assert expert_activity.matches(sample, expected)
    assert not expert_activity.matches(
        sample | {"layers": sample["layers"][1:]}, expected
    )
    assert not expert_activity.matches(sample | {"top_k": 8}, expected)
    assert not expert_activity.matches(
        sample | {"layers": [{"layer": n} for n in range(24)]}, expected
    )


def test_late_status_read_does_not_reopen_or_discard_a_newer_window(monkeypatch):
    now = 1796300001
    monkeypatch.setattr(expert_activity.time, "time", lambda: now)
    reports = expert_activity.WorkerReports()
    prefix = "[52123] MENAGERIE_EXPERT_V1 "
    data = capture()
    reports.feed(prefix + json.dumps(data))
    assert reports.for_model("a", 52123, resident=True, observed=1) == data
    reports.for_model("a", None, resident=False, observed=3)
    assert reports.for_model("a", 52123, resident=True, observed=2) is None
    now += 2
    fresh = data | {"captured_at": now}
    reports.feed(prefix + json.dumps(fresh))
    assert reports.for_model("a", 52123, resident=True, observed=4) == fresh
    assert reports.for_model("a", None, resident=False, observed=3) is None
    assert reports.for_model("a", 52123, resident=True, observed=5) == fresh
