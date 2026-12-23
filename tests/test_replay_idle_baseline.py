from contextlib import nullcontext
from types import SimpleNamespace

from scripts import replay_idle_baseline as replay


def test_idle_sampling_starts_after_verified_readiness(monkeypatch, tmp_path):
    verified = False
    reads = []
    idle_samples = iter([200, 300])

    def memory_info():
        rss = next(idle_samples) if verified else 900
        reads.append(rss)
        return SimpleNamespace(rss=rss)

    def ready(*_):
        nonlocal verified
        verified = True
        return (10001, 10002)

    waits = iter([False, True])
    stop = SimpleNamespace(wait=lambda _: next(waits), set=lambda: None)
    child = SimpleNamespace(
        pid=1234,
        stdin=SimpleNamespace(close=lambda: None),
        poll=lambda: None,
        wait=lambda **_: 0,
    )

    def exited(*_):
        raise ProcessLookupError

    monkeypatch.setattr(
        replay,
        "threading",
        SimpleNamespace(
            Event=lambda: stop,
            Thread=lambda target: SimpleNamespace(start=target, join=lambda: None),
        ),
    )
    monkeypatch.setattr(replay.subprocess, "Popen", lambda *_, **__: nullcontext(child))
    monkeypatch.setattr(
        replay.psutil, "Process", lambda _: SimpleNamespace(memory_info=memory_info)
    )
    monkeypatch.setattr(replay, "await_ready", ready)
    monkeypatch.setattr(replay, "connect_ms", lambda _: 0.0)
    monkeypatch.setattr(replay, "released", lambda _: None)
    monkeypatch.setattr(replay.os, "killpg", exited)

    result = replay.trial(tmp_path, None, tmp_path / "daemon", rust=True)

    assert reads == [200, 300]
    assert result["idle_rss_bytes"] == [200]
    assert result["sampled_peak_idle_rss_bytes"] == [300]
