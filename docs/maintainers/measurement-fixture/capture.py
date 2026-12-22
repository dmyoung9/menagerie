"""Linux synthetic baseline, run with the pinned checkout's .venv/bin/python."""

import concurrent.futures
import contextlib
import http.client
import json
import math
import os
import select
import shutil
import signal
import socket
import statistics
import struct
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import psutil

PIN = "34ee0a295"
HOST = "127.0.0.1"
ROOT = Path.cwd()
PROMPT = [{"role": "user", "content": "synthetic"}]
SIZE = 96 * 1024**2
CHUNK = bytes(256 * 1024)
REVISION = "1" * 40


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def until(fn, *, seconds=20, description):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = fn()
        if value:
            return value
        time.sleep(0.02)
    raise RuntimeError(f"{description}: timed out")


def ports(count):
    with contextlib.ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket()) for _ in range(count)]
        for bound in sockets:
            bound.bind((HOST, 0))
        return [bound.getsockname()[1] for bound in sockets]


def listening(port):
    with socket.socket() as sock:
        sock.settimeout(0.2)
        return sock.connect_ex((HOST, port)) == 0


def running_descendants(processes):
    running = []
    for process in processes:
        with contextlib.suppress(psutil.NoSuchProcess):
            if process.is_running() and process.status() != psutil.STATUS_ZOMBIE:
                running.append(process)
    return running


def fixture_source():
    """Keep pinned router behavior, adding the OpenAI completion envelope."""
    source = (ROOT / "tests/fake_runtime.py").read_text().split("\n", 1)[1]
    changes = {
        '"choices": [{"message": {"content": "fixture response"}}],': '"id": "chatcmpl-fixture", "created": 1, "object": "chat.completion", '
        '"model": body["model"], "choices": [{"index": 0, "finish_reason": "stop", '
        '"message": {"role": "assistant", "content": "fixture response"}}],',
        '"completion_tokens": 2}': '"completion_tokens": 2, "total_tokens": 14}',
        'b\'data: {"choices":[{"delta":{"content":"word"}}]}\\n\\n\'': 'b\'data: {"id":"chatcmpl-fixture","created":1,"object":"chat.completion.chunk",'
        '"model":"fixture","choices":[{"index":0,"finish_reason":null,'
        '"delta":{"role":"assistant","content":"word"}}]}\\n\\n\'',
        'b\'data:{"usage":null,"choices":[{"delta":{},"finish_reason":"stop"}],\'': 'b\'data:{"id":"chatcmpl-fixture","created":1,"object":"chat.completion.chunk",'
        '"model":"fixture","usage":null,"choices":[{"index":0,"delta":{},'
        '"finish_reason":"stop"}],\'',
    }
    for old, new in changes.items():
        check(source.count(old) == 1, "pinned fixture source drift")
        source = source.replace(old, new)
    return source


def ms(start):
    return (time.perf_counter_ns() - start) / 1e6


def request(port, path, body=None, token=None, *, stream=False, timeout=3):
    start = time.perf_counter_ns()
    conn = http.client.HTTPConnection(HOST, port, timeout=timeout)
    phase = "connect"
    try:
        conn.connect()
        connected = ms(start)
        headers = {"Content-Type": "application/json"} if body is not None else {}
        if token:
            headers |= {"X-Menagerie-Token": token, "Origin": f"http://{HOST}:{port}"}
        phase = "request headers"
        conn.request(
            "GET" if body is None else "POST",
            path,
            None if body is None else json.dumps(body),
            headers,
        )
        res = conn.getresponse()
        check(res.status == 200, f"{path}: HTTP {res.status}")
        timings = {"connect": connected, "headers": ms(start)}
        phase = "response body"
        if not stream:
            obj = json.loads(res.read(65536))
        else:
            check(
                res.getheader("Content-Type", "").startswith("text/event-stream"),
                "expected SSE content type",
            )
            chunks = []
            finish = []
            done = False
            for _ in range(64):
                check(ms(start) < timeout * 1000, "SSE response deadline exceeded")
                line = res.readline(8192)
                if not line:
                    break
                check(not done or not line.strip(), "non-empty frame after [DONE]")
                if not line.startswith(b"data:"):
                    continue
                payload = line[5:].strip()
                if payload == b"[DONE]":
                    done = True
                    continue
                chunk = json.loads(payload)
                check(
                    chunk.get("object") == "chat.completion.chunk"
                    and chunk.get("model") == "fixture"
                    and chunk.get("id") == "chatcmpl-fixture"
                    and chunk.get("created") == 1,
                    "unexpected SSE completion envelope",
                )
                for choice in chunk.get("choices", []):
                    check(choice.get("index") == 0, "unexpected SSE choice index")
                    content = choice.get("delta", {}).get("content")
                    if content:
                        timings.setdefault("first_content", ms(start))
                        chunks.append(content)
                    if choice.get("finish_reason"):
                        finish.append(choice["finish_reason"])
            else:
                raise RuntimeError("too many SSE lines")
            check(
                done and chunks == ["word"] * 3 and finish == ["stop"],
                "SSE did not contain three content frames, stop, and [DONE]",
            )
            obj = None
        timings["complete"] = ms(start)
        check(timings["complete"] < timeout * 1000, "completed past response deadline")
        return obj, timings
    except TimeoutError:
        raise TimeoutError(
            f"{'POST' if body is not None else 'GET'} "
            f"{path.rsplit('/', 1)[-1]} ({phase}): {timeout}s socket timeout"
        ) from None
    finally:
        conn.close()


class Hub(ThreadingHTTPServer):
    def __init__(self):
        super().__init__((HOST, 0), HubHandler)
        self.stop = threading.Event()
        self.transfers = {}

    def __enter__(self):
        self.thread = threading.Thread(target=self.serve_forever)
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.stop.set()
        self.shutdown()
        self.thread.join()
        self.server_close()
        check(not listening(self.server_port), "Hub listener survived shutdown")


class HubHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_HEAD(self):
        self.model()

    def do_GET(self):
        path = urlsplit(self.path).path
        if path.startswith("/api/models/synthetic/fixture-"):
            repo = "/".join(path.split("/")[3:5])
            raw = json.dumps(
                {
                    "id": repo,
                    "sha": REVISION,
                    "gated": False,
                    "siblings": [{"rfilename": "fixture.gguf", "size": SIZE}],
                    "tags": ["gguf"],
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        else:
            self.model()

    def model(self):
        path = urlsplit(self.path).path
        if not path.startswith("/synthetic/fixture-") or not path.endswith(
            f"/resolve/{REVISION}/fixture.gguf"
        ):
            self.send_error(404)
            return
        if self.headers.get("Range"):
            self.send_error(416)
            return
        self.send_response(200)
        self.send_header("X-Repo-Commit", REVISION)
        self.send_header("ETag", '"' + "2" * 40 + '"')
        self.send_header("Content-Length", str(SIZE))
        self.end_headers()
        if self.command == "HEAD":
            return
        repo = "/".join(path.split("/")[1:3])
        record = {"bytes": 0, "first": None, "disconnected": None}
        self.server.transfers[repo] = record
        self.connection.settimeout(2)
        try:
            for _ in range(SIZE // len(CHUNK)):
                if self.server.stop.is_set():
                    return
                self.wfile.write(CHUNK)
                record["bytes"] += len(CHUNK)
                if record["first"] is None:
                    record["first"] = time.time_ns() / 1e6
                time.sleep(0.020)
        except (BrokenPipeError, ConnectionResetError):
            record["disconnected"] = time.time_ns() / 1e6
        except TimeoutError:
            record["timeout"] = True


def trial(mode, invalid=False):
    with tempfile.TemporaryDirectory(prefix="menagerie-baseline-") as tmp:
        root = Path(tmp)
        env = {
            k: str(root / k.lower())
            for k in (
                "HOME",
                "XDG_CONFIG_HOME",
                "XDG_CACHE_HOME",
                "XDG_DATA_HOME",
                "XDG_STATE_HOME",
                "XDG_RUNTIME_DIR",
                "TMPDIR",
                "HF_HOME",
            )
        }
        for path in env.values():
            Path(path).mkdir(mode=0o700)
        # No inherited client configuration/credentials. Refuse non-loopback
        # HTTP via a reserved local port with no listener.
        dashboard, gateway, native, blocked = ports(4)
        blocked_socket = socket.socket()
        blocked_socket.bind((HOST, blocked))
        proxy = f"http://{HOST}:{blocked}"
        env |= {
            "PATH": "/usr/bin:/bin",
            "LANG": "C.UTF-8",
            "HTTP_PROXY": proxy,
            "HTTPS_PROXY": proxy,
            "ALL_PROXY": proxy,
            "NO_PROXY": HOST,
            "HF_HUB_DISABLE_TELEMETRY": "1",
            "HF_HUB_DISABLE_XET": "1",
            "HF_HUB_DISABLE_IMPLICIT_TOKEN": "1",
        }
        state = root / "state"
        state.mkdir(mode=0o700)
        (state / "app-updates.json").write_text(
            '{"preferences":{"channel":"stable","background":false},"releases":[]}'
        )
        worker = root / "fixture"
        worker.write_text(f"#!{sys.executable}\n" + fixture_source())
        worker.chmod(0o700)
        model = root / "fixture.gguf"
        if not invalid:
            model.write_bytes(b"GGUF" + struct.pack("<IQQ", 3, 0, 0))
        step = "daemon readiness"
        proc = None
        observed = {}
        stop_sampler = threading.Event()
        sampler = None
        result = {}
        trial_failed = False
        stalled_shutdown = False
        with contextlib.ExitStack() as stack:
            stack.enter_context(blocked_socket)
            log = stack.enter_context((root / "daemon.log").open("wb"))
            if mode.startswith("stop"):
                hub = stack.enter_context(Hub())
                env["HF_ENDPOINT"] = f"http://{HOST}:{hub.server_port}"
                node = shutil.which("node")
                check(node, "Node is required for browser instrumentation")
                browser_env = env | {
                    "PLAYWRIGHT_BROWSERS_PATH": os.environ.get(
                        "PLAYWRIGHT_BROWSERS_PATH",
                        str(Path.home() / ".cache/ms-playwright"),
                    )
                }
            try:
                start = time.perf_counter_ns()
                proc = subprocess.Popen(
                    [
                        str(ROOT / "bin/menagerie"),
                        "serve",
                        "--state",
                        str(state),
                        "--port",
                        str(dashboard),
                        "--gateway-port",
                        str(gateway),
                    ],
                    env=env,
                    stdout=log,
                    stderr=log,
                    start_new_session=True,
                )
                owner = psutil.Process(proc.pid)
                rss = []

                def sample():
                    while not stop_sampler.is_set():
                        try:
                            rss.append(owner.memory_info().rss)
                            for child in owner.children(recursive=True):
                                observed.setdefault(
                                    (child.pid, child.create_time()), child
                                )
                        except psutil.Error:
                            pass
                        stop_sampler.wait(0.01)

                sampler = threading.Thread(target=sample)
                sampler.start()

                def ready():
                    check(proc.poll() is None, f"daemon exited ({proc.returncode})")
                    try:
                        meta = json.loads((state / "instance.json").read_text())
                        status, _ = request(dashboard, "/api/status", timeout=0.5)
                        request(gateway, "/v1/models", timeout=0.5)
                    except (OSError, http.client.HTTPException):
                        return None
                    check(
                        meta["pid"] == proc.pid
                        and abs(meta["pid_started"] - owner.create_time()) < 0.001
                        and meta["port"] == dashboard
                        and meta["gateway_port"] == gateway
                        and status["instance_id"] == meta["instance_id"]
                        and status["version"] == "3.5.0"
                        and status["state_path"] == str(state),
                        "dashboard identity did not match launched daemon",
                    )
                    owned_ports = {
                        c.laddr.port
                        for c in owner.net_connections("tcp")
                        if c.status == "LISTEN" and c.laddr.ip == HOST
                    }
                    check(
                        {dashboard, gateway} <= owned_ports,
                        "daemon does not own both ports",
                    )
                    return status["csrf_token"]

                token = until(ready, description=step)
                result["startup_ms"] = ms(start)
                result["idle_rss_bytes"] = owner.memory_info().rss

                def api(path, body=None):
                    return request(dashboard, path, body, token, timeout=8)[0]

                def job_done(job):
                    def examine():
                        value = next(
                            (
                                job_row
                                for job_row in api("/api/registry/jobs")
                                if job_row["id"] == job["id"]
                            ),
                            None,
                        )
                        if value and value["state"] in ("FAILED", "CANCELLED"):
                            raise RuntimeError(
                                f"job {value['state']}: {value.get('error', '')}"
                            )
                        return (
                            value if value and value["state"] == "SUCCEEDED" else None
                        )

                    return until(examine, description=step)

                step = "local GGUF import"
                artifact = job_done(api("/api/models/local", {"path": str(model)}))[
                    "result"
                ]
                step = "fixture runtime registration"
                runtime = api(
                    "/api/runtimes",
                    {
                        "name": "Synthetic fixture runtime",
                        "engine": "llama.cpp",
                        "execution_kind": "native",
                        "executable": str(worker),
                        "trust": True,
                    },
                )
                step = "fixture pool creation"
                pool = api(
                    "/api/deployment-sets",
                    {
                        "name": "Synthetic fixture pool",
                        "engine_pool": True,
                        "runtime_id": runtime["id"],
                        "port": native,
                        "gpu": None,
                        "max_loaded": 4,
                        "residency": "on-demand",
                        "priority": 50,
                        "idle_timeout": 300,
                        "allow_eviction": False,
                        "queue_timeout": 300,
                        "enabled": True,
                        "member_ids": [],
                    },
                )
                step = "fixture deployment creation"
                entry = api(
                    "/api/deployments",
                    {
                        "name": "Synthetic fixture",
                        "alias": "fixture",
                        "artifact_id": artifact["id"],
                        "runtime_id": runtime["id"],
                        "config": {"gpu-layers": 0},
                        "pool_id": pool["id"],
                    },
                )
                step = "validate and start synthetic deployment"
                unit = f"/api/serving-deployments/{pool['id']}"

                def start_provider():
                    plan = api(unit + "/validate", {})
                    check(not plan["errors"], f"launch rejected: {plan['errors']}")
                    job_done(api(unit + "/start", {"plan_token": plan["plan_token"]}))
                    rows = api("/api/status")["deployments"]
                    row = next(item for item in rows if item["id"] == entry["id"])
                    parent = psutil.Process(row["pid"])
                    check(
                        parent in owner.children(recursive=True)
                        and native
                        in {
                            c.laddr.port
                            for c in parent.net_connections("tcp")
                            if c.status == "LISTEN" and c.laddr.ip == HOST
                        },
                        "fixture process/listener ownership mismatch",
                    )
                    observed.setdefault((parent.pid, parent.create_time()), parent)
                    return parent

                provider = start_provider()
                models, _ = request(gateway, "/v1/models")
                check(
                    "fixture" in [m["id"] for m in models["data"]],
                    "fixture alias absent",
                )
                step = "post-start control"
                if mode == "post-start-fail":
                    proc.kill()
                    raise RuntimeError("post-start daemon kill simulated")
                if mode == "shutdown-timeout":
                    proc.send_signal(signal.SIGSTOP)
                    stalled_shutdown = True
                    raise RuntimeError("daemon stalled before graceful shutdown")

                def complete(port, stream):
                    try:
                        response, timing = request(
                            port,
                            "/v1/chat/completions",
                            {"model": "fixture", "messages": PROMPT, "stream": stream},
                            stream=stream,
                            timeout=30,
                        )
                    except Exception as exc:
                        route = "gateway" if port == gateway else "direct"
                        raise RuntimeError(
                            f"{route} {'SSE' if stream else 'JSON'}: {exc}"
                        ) from None
                    if not stream:
                        check(
                            response.get("object") == "chat.completion"
                            and response.get("id") == "chatcmpl-fixture"
                            and response.get("model") == "fixture"
                            and response.get("created") == 1
                            and response["choices"]
                            == [
                                {
                                    "index": 0,
                                    "finish_reason": "stop",
                                    "message": {
                                        "role": "assistant",
                                        "content": "fixture response",
                                    },
                                }
                            ]
                            and response["usage"]
                            == {
                                "prompt_tokens": 12,
                                "completion_tokens": 2,
                                "total_tokens": 14,
                            },
                            "unexpected non-streaming completion",
                        )
                    return timing

                step = "non-streaming completion"
                result["smoke_json_ms"] = complete(gateway, False)
                step = "complete SSE stream"
                result["smoke_stream_ms"] = complete(gateway, True)
                if mode.startswith("stop"):

                    def click(kind, ident):
                        process = subprocess.run(
                            [
                                node,
                                str(Path(__file__).with_name("stop.cjs")),
                                str(dashboard),
                                kind,
                                ident,
                            ],
                            env=browser_env,
                            text=True,
                            capture_output=True,
                            timeout=23,
                        )
                        check(
                            process.returncode == 0,
                            "browser: " + process.stderr.splitlines()[0]
                            if process.stderr
                            else f"browser exited ({process.returncode})",
                        )
                        return json.loads(process.stdout)

                    def delta(sample, epoch):
                        elapsed = epoch - sample["inputEpoch"]
                        check(elapsed >= -sample["uncertainty"], "event preceded click")
                        return elapsed

                    result["stops"] = {"deployment": [], "download": []}
                    for i in range(1 if mode == "stop-smoke" else 4):
                        step = "deployment Stop"
                        if i:
                            provider = start_provider()
                        pidfd = os.pidfd_open(provider.pid)
                        try:

                            def observe_exit():
                                readable, _, _ = select.select([pidfd], [], [], 25)
                                check(readable, "provider exit timed out")
                                return time.time_ns() / 1e6

                            with concurrent.futures.ThreadPoolExecutor(
                                max_workers=1
                            ) as ex:
                                exited = ex.submit(observe_exit)
                                sample = click("deployment", pool["id"])
                                exit_time = exited.result(timeout=25)
                        finally:
                            os.close(pidfd)
                        until(
                            lambda: not listening(native),
                            description="native port closure",
                        )
                        result["stops"]["deployment"].append(
                            {
                                "feedback": sample["feedback"],
                                "next_frame": sample["nextFrame"],
                                "process_exit": delta(sample, exit_time),
                                "clock_uncertainty": sample["uncertainty"],
                            }
                        )

                        step = "download Stop setup"
                        repo = f"synthetic/fixture-{i}"
                        job = api(
                            "/api/downloads",
                            {
                                "repo": repo,
                                "revision": REVISION,
                                "filename": "fixture.gguf",
                            },
                        )

                        def status_job():
                            return next(
                                row
                                for row in api("/api/registry/jobs")
                                if row["id"] == job["id"]
                            )

                        def flowing():
                            row = status_job()
                            check(
                                row["state"]
                                not in ("FAILED", "CANCELLED", "SUCCEEDED"),
                                f"unexpected {row['state']}: {row.get('error', '')}",
                            )
                            transfer = hub.transfers.get(repo)
                            return (
                                transfer
                                if (
                                    row["state"] == "RUNNING"
                                    and transfer
                                    and transfer["bytes"] >= 4 * len(CHUNK)
                                )
                                else None
                            )

                        transfer = until(
                            flowing, seconds=10, description="bounded transfer"
                        )
                        step = "download Stop"

                        def observe_cancel():
                            def cancelled():
                                row = status_job()
                                check(
                                    row["state"] not in ("FAILED", "SUCCEEDED"),
                                    f"unexpected {row['state']}: {row.get('error', '')}",
                                )
                                return (
                                    time.time_ns() / 1e6
                                    if row["state"] == "CANCELLED"
                                    else None
                                )

                            return until(cancelled, description="CANCELLED job")

                        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as ex:
                            cancelled = ex.submit(observe_cancel)
                            sample = click("download", job["id"])
                            cancel_time = cancelled.result(timeout=20)
                        disconnected = until(
                            lambda: transfer["disconnected"],
                            seconds=3,
                            description="sender observed peer disconnect",
                        )
                        bytes_sent = transfer["bytes"]
                        time.sleep(0.25)
                        check(
                            hub.transfers[repo] is transfer
                            and 0 < bytes_sent == transfer["bytes"] < SIZE
                            and transfer["first"] < sample["inputEpoch"]
                            and not transfer.get("timeout"),
                            "not a verified partial byte flow stop",
                        )
                        result["stops"]["download"].append(
                            {
                                "feedback": sample["feedback"],
                                "next_frame": sample["nextFrame"],
                                "job_cancelled": delta(sample, cancel_time),
                                "byte_flow_stopped": delta(sample, disconnected),
                                "confirmed_cancel": delta(
                                    sample, max(cancel_time, disconnected)
                                ),
                                "clock_uncertainty": sample["uncertainty"],
                                "bytes_sent": bytes_sent,
                            }
                        )
                        result["chromium"] = sample["chromium"]
                if mode == "baseline":
                    step = "repeated completion samples"
                    result["requests"] = {}
                    for stream in (False, True):
                        label = "stream" if stream else "json"
                        complete(native, stream)
                        for route, port in (("direct", native), ("gateway", gateway)):
                            result["requests"][route + "_" + label] = [
                                complete(port, stream) for _ in range(20)
                            ]
                        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
                            result["requests"]["concurrent_" + label] = []
                            for _ in range(5):
                                barrier = threading.Barrier(4)

                                def parallel():
                                    barrier.wait(timeout=3)
                                    return complete(gateway, stream)

                                batch = [ex.submit(parallel) for _ in range(4)]
                                result["requests"]["concurrent_" + label].extend(
                                    task.result(timeout=32) for task in batch
                                )
                result["sampled_peak_rss_bytes"] = max(rss)
            except Exception as exc:
                trial_failed = True
                text = (
                    str(exc)
                    .replace(str(root), "<temp>")
                    .replace(str(ROOT), "<checkout>")
                )
                raise RuntimeError(f"{step}: {type(exc).__name__}: {text}") from None
            finally:
                timed_out = False
                requested_shutdown = False
                if proc is not None:
                    if proc.poll() is None:
                        proc.terminate()
                        requested_shutdown = True
                    try:
                        proc.wait(timeout=1 if stalled_shutdown else 35)
                    except subprocess.TimeoutExpired:
                        timed_out = True
                        with contextlib.suppress(ProcessLookupError):
                            os.killpg(proc.pid, signal.SIGKILL)
                        proc.wait(timeout=5)
                    finally:
                        stop_sampler.set()
                        if sampler is not None:
                            sampler.join()
                descendants = running_descendants(observed.values())
                for child in descendants:
                    with contextlib.suppress(psutil.NoSuchProcess):
                        child.kill()
                _, alive = psutil.wait_procs(descendants, timeout=3)
                check(
                    not running_descendants(alive), "fixture descendants still running"
                )
                until(
                    lambda: not any(map(listening, (dashboard, gateway, native))),
                    seconds=3,
                    description="fixture listener closure",
                )
                instance = state / "instance.json"
                # Uvicorn can re-raise our SIGTERM after lifespan cleanup.
                abnormal_exit = proc is not None and not (
                    proc.returncode == 0
                    or (requested_shutdown and proc.returncode == -signal.SIGTERM)
                )
                if abnormal_exit:
                    # Only discard stale metadata inside this trial's temp state.
                    instance.unlink(missing_ok=True)
                check(not instance.exists(), "instance metadata survived")
                check(
                    not stalled_shutdown or timed_out,
                    "shutdown timeout control did not reach the forced-kill path",
                )
                if timed_out:
                    print(
                        "Graceful shutdown timed out; daemon killed.", file=sys.stderr
                    )
                print(
                    "Teardown verified: daemon exited; no fixture descendants, "
                    "listeners, or instance metadata.",
                    file=sys.stderr,
                )
                if not trial_failed and (timed_out or descendants or abnormal_exit):
                    raise RuntimeError("fixture did not shut down cleanly")
        return result


def summary(values):
    return {
        "n": len(values),
        "p50": round(statistics.median(values), 3),
        "p95": round(sorted(values)[math.ceil(len(values) * 0.95) - 1], 3),
        "min": round(min(values), 3),
        "max": round(max(values), 3),
    }


if __name__ == "__main__":
    try:
        mode = sys.argv[1]
        check(
            mode
            in (
                "smoke",
                "baseline",
                "invalid",
                "post-start-fail",
                "shutdown-timeout",
                "stop-smoke",
                "stops",
            ),
            "bad mode",
        )
        check(
            [name for _, name in socket.if_nameindex()] == ["lo"],
            "run in a dedicated loopback-only network namespace",
        )
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        check(sha.startswith(PIN), "not the pinned checkout")
        if mode == "baseline":
            trials = [trial(mode) for _ in range(5)]
            output = {
                key: summary([t[key] for t in trials])
                for key in ("startup_ms", "idle_rss_bytes", "sampled_peak_rss_bytes")
            }
            output["requests_ms"] = {
                route: {
                    metric: summary(
                        [row[metric] for t in trials for row in t["requests"][route]]
                    )
                    for metric in samples[0]
                }
                for route, samples in trials[0]["requests"].items()
            }
        elif mode == "stops":
            trials = [trial(mode) for _ in range(5)]
            output = {
                "chromium": trials[0]["chromium"],
                "stops": {
                    kind: {
                        metric: summary(
                            [row[metric] for t in trials for row in t["stops"][kind]]
                        )
                        for metric in samples[0]
                    }
                    for kind, samples in trials[0]["stops"].items()
                },
            }
        else:
            output = trial(mode, invalid=mode == "invalid")
        print(json.dumps({"revision": sha, "mode": mode, **output}, indent=2))
    except Exception as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        sys.exit(1)
