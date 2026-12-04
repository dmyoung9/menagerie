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
