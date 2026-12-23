"""Measure paired idle node lifecycles in a Linux loopback-only, GPU-hidden sandbox."""

import http.client
import json
import math
import os
import signal
import socket
import statistics
import subprocess
import threading
import time
from contextlib import ExitStack, suppress
from pathlib import Path

import psutil

from scripts.rust_node_demo import endpoint, released, require

HOST = "127.0.0.1"
PIN = "34ee0a2953e49abbdb9aca55608f047bae1db765"


def probe_http(port, path, *, expected=200, headers=None):
    with ExitStack() as stack:
        client = http.client.HTTPConnection(HOST, port, timeout=0.5)
        stack.callback(client.close)
        client.request("GET", path, headers={"Connection": "close", **(headers or {})})
        reply = stack.enter_context(client.getresponse())
        require(reply.status == expected, "unexpected readiness HTTP status")
        payload = reply.read()
        return json.loads(payload) if payload else None


def python_setup(root, source):
    env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
    for key in (
        "HOME",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
        "XDG_RUNTIME_DIR",
        "TMPDIR",
        "HF_HOME",
    ):
        path = root / key.lower()
        path.mkdir(mode=0o700)
        env[key] = str(path)
    env.update(HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_DISABLE_IMPLICIT_TOKEN="1")
    state = root / "state"
    state.mkdir()
    (state / "app-updates.json").write_text(
        '{"preferences":{"channel":"stable","background":false},"releases":[]}'
    )
    with socket.socket() as management, socket.socket() as serving:
        management.bind((HOST, 0))
        serving.bind((HOST, 0))
        ports = management.getsockname()[1], serving.getsockname()[1]
    command = [
        source / "bin/menagerie",
        "serve",
        "--state",
        state,
        "--port",
        str(ports[0]),
        "--gateway-port",
        str(ports[1]),
    ]
    return command, env, ports, state / "instance.json"


def ready_python(instance, ports, owner):
    if not instance.exists():
        return False
    meta = json.loads(instance.read_text())
    status = probe_http(ports[0], "/api/status")
    models = probe_http(ports[1], "/v1/models")
    require(
        meta["pid"] == owner.pid
        and abs(meta["pid_started"] - owner.create_time()) < 0.001
        and (meta["port"], meta["gateway_port"]) == ports
        and status["instance_id"] == meta["instance_id"]
        and status["version"] == "3.5.0"
        and status["state_path"] == str(instance.parent)
        and models["data"] == [],
        "unexpected Python daemon identity or nonempty catalog",
    )
    return True


def ready_rust(ports, headers):
    status = probe_http(ports[0], "/_node_demo/status", headers=headers)
    require(
        status["node_id"] == "node-a"
        and status["launches"] == 0
        and status["engine"] is None,
        "unexpected Rust node identity or active engine",
    )
    require(
        probe_http(ports[1], "/stream", expected=503, headers=headers) is None,
        "unexpected idle Rust stream body",
    )
    return True


def await_ready(child, owner, ports, instance):
    record = bytearray()
    headers = None
    if instance is None:
        os.set_blocking(child.stdout.fileno(), False)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        require(child.poll() is None, "daemon exited before readiness")
        if ports is None:
            with suppress(BlockingIOError):
                record.extend(os.read(child.stdout.fileno(), 1024))
                require(len(record) <= 1024, "oversized Rust startup notice")
                if record.endswith(b"\n"):
                    notice = json.loads(record)
                    ports = tuple(
                        endpoint(notice[key])[1] for key in ("address", "stream")
                    )
                    headers = {"X-Menagerie-Token": notice["local"]}
        if ports is not None:
            with suppress(OSError, http.client.HTTPException):
                ready = (
                    ready_python(instance, ports, owner)
                    if instance is not None
                    else ready_rust(ports, headers)
                )
                if ready:
                    owned = {
                        c.laddr.port
                        for c in owner.net_connections("tcp")
                        if c.status == "LISTEN" and c.laddr.ip == HOST
                    }
                    require(
                        len(set(ports)) == 2 and set(ports) <= owned,
                        "listener ownership mismatch",
                    )
                    return ports
        time.sleep(0.02)
    raise RuntimeError("readiness deadline expired")


def connect_ms(port):
    with socket.socket() as client:
        client.settimeout(0.5)
        start = time.perf_counter_ns()
        client.connect((HOST, port))
        return (time.perf_counter_ns() - start) / 1e6


def trial(root, source, binary, *, rust):
    if rust:
        command, env, ports, instance = (
            [binary, "--node-demo", root / "state", "node-a"],
            {},
            None,
            None,
        )
    else:
        command, env, ports, instance = python_setup(root, source)
    rss = []
    stop = threading.Event()

    def sample():
        while not stop.wait(0.01):
            with suppress(psutil.NoSuchProcess):
                rss.append(owner.memory_info().rss)

    start = time.perf_counter_ns()
    with subprocess.Popen(
        command,
        env=env,
        start_new_session=True,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE if rust else subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as child:
        sampler = None
        try:
            owner = psutil.Process(child.pid)
            ports = await_ready(child, owner, ports, instance)
            startup = (time.perf_counter_ns() - start) / 1e6
            idle = owner.memory_info().rss
            sampler = threading.Thread(target=sample)
            sampler.start()
            for port in ports:
                connect_ms(port)
            samples = [[connect_ms(port) for _ in range(20)] for port in ports]
        finally:
            stop.set()
            if sampler is not None:
                sampler.join()
            try:
                running = child.poll() is None
                if rust:
                    child.stdin.close()
                elif running:
                    child.terminate()
                code = child.wait(timeout=5)
            finally:
                # Kill and report any surviving process group, even if an earlier
                # assertion failed before we learned the listener addresses.
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                else:
                    child.wait(timeout=5)
                    raise RuntimeError(
                        "process group survived graceful teardown"
                    ) from None
            require(
                running and code in ({0} if rust else {0, -signal.SIGTERM}),
                "abnormal daemon exit",
            )
            for port in ports or ():
                released(f"{HOST}:{port}")
            require(
                instance is None or not instance.exists(), "instance metadata survived"
            )

    return {
        "startup_ms": [startup],
        "idle_rss_bytes": [idle],
        "sampled_peak_idle_rss_bytes": [max([idle, *rss])],
        "management_tcp_ms": samples[0],
        "serving_tcp_ms": samples[1],
    }


def summary(values):
    values = sorted(values)
    return {
        "n": len(values),
        "p50": round(statistics.median(values), 3),
        "p95": round(values[math.ceil(len(values) * 0.95) - 1], 3),
    }


def main():
    import argparse
    import tempfile

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("python_source", type=Path)
    parser.add_argument("rust_daemon", type=Path)
    args = parser.parse_args()
    require(
        [name for _, name in socket.if_nameindex()] == ["lo"],
        "expected loopback-only namespace",
    )
    require(
        not any(Path("/sys").iterdir())
        and not any(Path("/dev").glob("nvidia*"))
        and not any(Path("/dev", name).exists() for name in ("dri", "kfd", "dxg")),
        "expected minimal /dev and empty /sys; use the documented Bubblewrap sandbox",
    )
    source = args.python_source.resolve()
    binary = args.rust_daemon.resolve(strict=True)
    require(
        subprocess.check_output(
            ["git", "-C", source, "rev-parse", "HEAD"], text=True
        ).strip()
        == PIN
        and not subprocess.check_output(["git", "-C", source, "status", "--porcelain"]),
        "expected clean pinned Python checkout",
    )
    runs = {"python": {}, "rust": {}}
    for index in range(5):
        for rust in (False, True)[:: 1 if index % 2 == 0 else -1]:
            with tempfile.TemporaryDirectory(
                prefix="menagerie-idle-replay-"
            ) as directory:
                result = trial(Path(directory), source, binary, rust=rust)
            target = runs["rust" if rust else "python"]
            for metric, samples in result.items():
                target.setdefault(metric, []).extend(samples)
    print(
        json.dumps(
            {
                target: {key: summary(values) for key, values in series.items()}
                for target, series in runs.items()
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
