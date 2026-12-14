"""Exercise the real stable CUDA router with and without the sampler."""

import json
import os
import re
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from stable_sampler_fixture import EXPERTS, LAYERS, TOP, expected_ids


def request(port, path, body=None):
    payload = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}", payload, {"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=100) as response:
        return json.load(response)


def run(engine, sampler, model, work, name, aliases=None, package=None):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    folder = work / name
    folder.mkdir()
    preset = folder / "models.ini"
    preset.write_text(
        "version = 1\n\n[fixture]\n"
        f"model = {model}\nctx-size = 512\nparallel = 1\n"
        "n-gpu-layers = 99\nthreads = 2\nverbosity = 5\n"
    )
    logfile = folder / "router.log"
    env = {
        name: value
        for name, value in os.environ.items()
        if name not in {"LD_PRELOAD", "LD_LIBRARY_PATH", "MENAGERIE_EXPERT_ALIASES"}
        and not name.startswith("M43_")
    }
    from stable_sampler import cuda_toolkit

    env.update(LLAMA_CACHE=str(folder / "cache"), CUDA_VISIBLE_DEVICES="0")
    toolkit = cuda_toolkit()
    if toolkit:
        env["LD_LIBRARY_PATH"] = str(toolkit / "lib64")
    if aliases is not None and package is not None:
        sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
        from controlplane import native_expert_sampler

        native_expert_sampler.ASSETS = package
        injected = native_expert_sampler.environment(
            {
                "engine": "llama.cpp",
                "execution_kind": "native",
                "trust": True,
                "executable": str(engine / "llama-server"),
                "capabilities": {"flags": sorted(native_expert_sampler.ROUTER_FLAGS)},
            },
            [aliases],
            env,
        )
        if injected.get("LD_PRELOAD") != str(package / "expert-capture.so"):
            raise RuntimeError(
                "Menagerie's stock engine loader did not arm the sampler"
            )
        env.update(injected)
    elif aliases is not None:
        env.update(
            LD_PRELOAD=str(sampler),
            M43_CUDA_BACKEND=str(engine / "libggml-cuda.so"),
            MENAGERIE_EXPERT_ALIASES=aliases,
        )
    with logfile.open("wb") as log:
        child = subprocess.Popen(
            [
                str(engine / "llama-server"),
                "--models-preset",
                str(preset),
                "--models-max",
                "1",
                "--models-autoload",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--no-ui",
            ],
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            deadline = time.monotonic() + 35
            while time.monotonic() < deadline and child.poll() is None:
                try:
                    if request(port, "/health").get("status") == "ok":
                        break
                except (OSError, urllib.error.URLError):
                    pass
                time.sleep(0.15)
            else:
                raise RuntimeError(f"Stable router did not start: {logfile}")
            results = [
                request(
                    port,
                    "/completion",
                    {
                        "model": "fixture",
                        "prompt": prompt,
                        "n_predict": 32,
                        "temperature": 0.0,
                        "seed": 47,
                        "ignore_eos": True,
                        "cache_prompt": False,
                        "return_tokens": True,
                    },
                )
                for prompt in (
                    "A small dog crosses the park.",
                    "Red green blue, count to ten.",
                )
            ]
            tokens = [row["tokens"] for row in results]
            if any(len(row) != 32 for row in tokens):
                raise RuntimeError(
                    "Stable router did not generate the expected token sequence"
                )
        finally:
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                child.wait(timeout=12)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
    text = logfile.read_text(errors="replace")
    if not re.search(r"offloaded [1-9][0-9]*/[0-9]+ layers to GPU", text):
        raise RuntimeError(f"Qualification must use CUDA offload: {logfile}")
    reports = [
        json.loads(line.split("MENAGERIE_EXPERT_V1 ", 1)[1])
        for line in text.splitlines()
        if re.search(r"^\[\s*\d+\]\s+MENAGERIE_EXPERT_V1 ", line)
    ]
    return (
        tokens,
        reports,
        [row.get("timings", {}).get("predicted_per_second") for row in results],
    )


def qualify(
    engine: Path, sampler: Path, model: Path, work: Path, *, fixture=False, package=None
):
    stock_tokens, stock, stock_speed = run(engine, sampler, model, work, "stock")
    off_tokens, off, _ = run(
        engine, sampler, model, work, "not-opted-in", "different-model", package
    )
    on_tokens, reports, capture_speed = run(
        engine, sampler, model, work, "opted-in", "fixture", package
    )
    if stock or off or not reports:
        raise RuntimeError("Only the opted-in worker should emit expert samples")
    if stock_tokens != on_tokens or stock_tokens != off_tokens:
        raise RuntimeError("Sampling changed greedy output on the same stable binary")
    for report in reports:
        steps = report["sampled_steps"]
        if not 1 <= steps <= 128:
            raise RuntimeError("Invalid sample count")
        if fixture:
            if (report["experts_per_layer"], report["top_k"]) != (EXPERTS, TOP):
                raise RuntimeError("Fixture trace has the wrong routing shape")
            if [r["layer"] for r in report["layers"]] != list(LAYERS):
                raise RuntimeError("Fixture trace is missing routed layers")
            for row in report["layers"]:
                if dict(row["counts"]) != dict.fromkeys(
                    expected_ids(row["layer"]), steps
                ):
                    raise RuntimeError(f"Incorrect expert IDs for layer {row['layer']}")
        else:
            for row in report["layers"]:
                if sum(count for _, count in row["counts"]) != steps * report["top_k"]:
                    raise RuntimeError("Incomplete routing sample")
    print(
        f"Short synthetic decode tokens/sec: stock {stock_speed}; sampled {capture_speed}",
        flush=True,
    )
    print(
        f"CUDA parity, routing counts and opt-in isolation passed ({len(reports)} reports)",
        flush=True,
    )
