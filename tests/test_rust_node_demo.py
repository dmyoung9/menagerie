from types import SimpleNamespace

import pytest

from scripts import rust_node_demo


@pytest.mark.parametrize(
    ("exit_reason", "observed_ms", "failure"),
    [
        ("client_disconnect", 20, None),
        ("timed_out", 20, "did not confirm client disconnect"),
        ("peer_closed", 20, "did not confirm client disconnect"),
        ("client_disconnect", 1500, "not confirmed within the deadline"),
    ],
)
def test_confirmation_requires_disconnect_reason_and_timely_status(
    monkeypatch, exit_reason, observed_ms, failure
):
    samples = iter([10, observed_ms])
    monkeypatch.setattr(rust_node_demo, "elapsed", lambda _: next(samples))
    node = SimpleNamespace(
        status=lambda: {
            "gateway_active": False,
            "upstream": {"active": False, "served": 1, "last_exit": exit_reason},
        }
    )
    if failure:
        with pytest.raises(RuntimeError, match=failure):
            rust_node_demo.confirm_cancellation(node, 0)
    else:
        assert rust_node_demo.confirm_cancellation(node, 0) == observed_ms
