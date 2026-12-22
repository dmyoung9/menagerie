"""Run the disposable Rust node checkpoint; print aggregate synthetic evidence."""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import queue
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

DEADLINE = 5
CANCELLATION_DEADLINE_MS = 1_500
UNIT = "/api/v1/deployments/pool"
STATUS = "/_node_demo/status"
PEER = "/_node_demo/peer"
EDITED_NAME = "Locally edited during partition"


def require(condition, description):
    if not condition:
        raise RuntimeError(description)


def elapsed(start):
    return (time.monotonic_ns() - start) / 1_000_000


def endpoint(address):
    host, port = address.split(":")
    require(host == "127.0.0.1" and 0 < int(port) <= 65535, "non-disposable listener")
    return host, int(port)


def request(address, path, method="GET", body=None, headers=None):
    with connection(address) as client:
        payload = (
            None
            if body is None
            else json.dumps(body, ensure_ascii=False).encode("utf-8")
        )
        fields = {"Connection": "close", **(headers or {})}
        if payload is not None:
            fields["Content-Type"] = "application/json"
        client.request(method, path, payload, fields)
        with client.getresponse() as response:
            return response.status, response.headers, json.load(response)


@contextmanager
def connection(address):
    client = http.client.HTTPConnection(*endpoint(address), timeout=DEADLINE)
    try:
        yield client
    finally:
        client.close()


def env():
    # Keep only the loader's Windows requirement. In particular the child has
    # no PATH, Python variables, project credentials, HOME or installed state.
    return {key: os.environ[key] for key in ("SystemRoot",) if key in os.environ}


class Process:
    def __init__(self, argv):
        self.child = subprocess.Popen(
            [str(part) for part in argv],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env(),
        )
        self.output = queue.Queue(maxsize=4)

        def read():
            while line := self.child.stdout.readline(32_768):
                try:
                    self.output.put_nowait(line)
                except queue.Full:
                    return
            try:
                self.output.put_nowait(b"")
            except queue.Full:
                pass

        self.reader = threading.Thread(target=read, daemon=True)
        self.reader.start()

    def receive(self):
        try:
            line = self.output.get(timeout=DEADLINE)
        except queue.Empty:
            raise RuntimeError(
                "startup or coordinator response deadline expired"
            ) from None
        require(line.endswith(b"\n"), "child exited without a complete response")
        return json.loads(line)

    def send(self, message):
        self.child.stdin.write(json.dumps(message).encode("utf-8") + b"\n")
        self.child.stdin.flush()

    def close(self, *, verify):
        if not self.child.stdin.closed:
            try:
                self.child.stdin.close()
            except BrokenPipeError:
                pass
        try:
            code = self.child.wait(timeout=DEADLINE)
        except subprocess.TimeoutExpired:
            self.child.kill()
            self.child.wait(timeout=DEADLINE)
            raise RuntimeError("child failed to stop before cleanup deadline") from None
        finally:
            self.reader.join(timeout=DEADLINE)
            self.child.stdout.close()
        if verify:
            require(
                code == 0 and not self.reader.is_alive(), "child did not exit cleanly"
            )


def released(address):
    try:
        with socket.create_connection(endpoint(address), timeout=0.3):
            pass
    except ConnectionRefusedError:
        return
    raise RuntimeError("a demo listener survived teardown")


class Node:
    def __init__(self, daemon, directory, name, *, resume=False):
        self.name = name
        argv = [daemon, "--node-demo", directory, name]
        if resume:
            argv.append("--resume-demo-state")
        start = time.monotonic_ns()
        self.process = Process(argv)
        try:
            self.startup = self.process.receive()
            self.status()
            self.startup_ms = elapsed(start)
        except BaseException:
            self.process.close(verify=False)
            raise

    def url(self, path):
        return path if path.startswith("/_") else f"{path}?node_id={self.name}"

    def call(self, path, *, method="GET", body=None, headers=None, status=200):
        response = request(
            self.startup["address"],
            self.url(path),
            method,
            body,
            {"X-Menagerie-Token": self.startup["local"], **(headers or {})},
        )
        require(
            response[0] == status,
            f"{method} {path}: expected {status}, got {response[0]}",
        )
        return response[1:]

    def status(self):
        return self.call(STATUS)[1]

    def write(self, path, tag, body, *, key=None, status=200, method="POST"):
        return self.call(
            path,
            method=method,
            body=body,
            headers={"If-Match": tag, "Idempotency-Key": key or operation_key()},
            status=status,
        )

    def close(self, *, verify=True):
        self.process.close(verify=verify)
        if verify:
            released(self.startup["address"])
            released(self.startup["stream"])


def operation_key():
    return f"m1.{time.time_ns() // 1_000_000}.{uuid.uuid4()}"


def review(node, tag, action):
    request = {
        "action": action,
        "mode": "apply",
        "unload_ids": [],
        "confirm_interrupt": False,
    }
    plan = node.write(UNIT + "/validate", tag, request)[1]
    _, unit = node.call(UNIT)
    affected = [{"node_id": node.name, "id": "pool"}]
    revisions = [{**affected[0], "revision": unit["revision"]}]
    effects = {
        "affected": affected,
        "unload": affected if action == "stop" else [],
        "required_permissions": ["deployments:operate"],
        "disk_bytes": 0,
        "downloads": [],
        "interrupt_requests": False,
    }
    require(
        plan["revisions"] == revisions
        and plan["effects"] == effects
        and plan["payload_digest"]
        == fixture_digest(
            {
                "node_id": node.name,
                "deployment_id": "pool",
                "revision": unit["revision"],
                "review": request,
                "configuration": unit["configuration"],
            }
        )
        and plan["scope_fingerprint"]
        == fixture_digest(
            {"node_id": node.name, "revisions": revisions, "effects": effects}
        ),
        "review payload or scope did not match the documented digests",
    )
    return plan


def fixture_digest(data):
    # An independent encoder for this fixture's ASCII keys/strings and small
    # integers only; this is not a general JCS implementation.
    canonical = json.dumps(data, sort_keys=True, separators=(",", ":")).encode("ascii")
    return "sha256:" + hashlib.sha256(canonical).hexdigest()


def approval(plan):
    return {
        key: plan[key] for key in ("plan_token", "scope_fingerprint", "payload_digest")
    }


def error(response, code):
    require(response["error"]["code"] == code, f"expected {code} receipt")


def operation(node, headers, receipt):
    path, scope = headers["Location"].split("?")
    require(
        scope == f"node_id={node.name}" and receipt["self"] == headers["Location"],
        "accepted receipt is not scoped to this node",
    )
    require(node.call(path)[1]["state"] == "succeeded", "operation did not complete")


def active_stream(node):
    with socket.create_connection(
        endpoint(node.startup["stream"]), timeout=DEADLINE
    ) as stream:
        stream.sendall(
            (
                "GET /stream HTTP/1.1\r\n"
                f"Host: {node.startup['stream']}\r\n"
                f"X-Menagerie-Token: {node.startup['local']}\r\n"
                "Connection: close\r\n\r\n"
            ).encode("ascii")
        )
        with http.client.HTTPResponse(stream) as response:
            response.begin()
            require(
                response.status == 200 and response.read(10) == b"synthetic\n",
                "no synthetic upstream data",
            )
            require(
                node.status()["upstream"]["active"],
                "upstream was not active before disconnect",
            )
            start = time.monotonic_ns()
            stream.shutdown(socket.SHUT_RDWR)
    disconnect = elapsed(start)
    return disconnect, confirm_cancellation(node, start)


def confirm_cancellation(node, start):
    while elapsed(start) < CANCELLATION_DEADLINE_MS:
        status = node.status()
        observed = elapsed(start)
        if observed >= CANCELLATION_DEADLINE_MS:
            break
        if not status["gateway_active"] and not status["upstream"]["active"]:
            require(
                status["upstream"]
                == {"active": False, "served": 1, "last_exit": "client_disconnect"},
                "upstream did not confirm client disconnect for exactly one request",
            )
            return observed
        time.sleep(0.005)
    raise RuntimeError("upstream cancellation was not confirmed within the deadline")


@contextmanager
def link(node):
    """A coordinator-only TCP hop. Closing it doesn't affect the local API."""

    class Relay(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802 - HTTPServer interface
            length = int(self.headers.get("Content-Length", "0"))
            if self.path != PEER or not 0 < length <= 16_384:
                self.send_error(400)
                return
            code, _, body = request(
                node.startup["address"],
                PEER,
                "POST",
                json.loads(self.rfile.read(length)),
                {"Authorization": self.headers.get("Authorization", "")},
            )
            payload = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    with HTTPServer(("127.0.0.1", 0), Relay) as listener:
        address = f"127.0.0.1:{listener.server_port}"
        thread = threading.Thread(
            target=listener.serve_forever, kwargs={"poll_interval": 0.01}
        )
        thread.start()
        try:
            yield address
        finally:
            listener.shutdown()
            thread.join(timeout=DEADLINE)
            require(not thread.is_alive(), "coordinator link did not stop")
    released(address)


def coordination():
    """Separate synthetic coordinator process; it retains the queued base itself."""
    address = identity = context = queued = None

    def peer(body):
        code, _, reply = request(
            address, PEER, "POST", body, {"Authorization": f"Bearer {identity}"}
        )
        require(code == 200, "coordinator received an unexpected HTTP response")
        return reply

    def hello():
        return peer(
            {
                "type": "hello",
                "node_id": "node-a",
                "versions": ["1.0"],
                "required_features": ["core"],
            }
        )

    def inventory(session):
        return peer(
            {"type": "inventory.get", "context": session, "correlation_id": "inventory"}
        )

    for line in sys.stdin:
        command = json.loads(line)
        match command["action"]:
            case "queue":
                address, identity = command["address"], command["peer"]
                start = time.monotonic_ns()
                context = hello()["context"]
                hello_ms = elapsed(start)
                snapshot = inventory(context)
                queued = {
                    "kind": "deployment.apply",
                    "target": snapshot["rows"][0]["ref"],
                    "expected_revision": snapshot["rows"][0]["revision"],
                    "configuration_digest": hashlib.sha256(
                        b'{"name":"queued"}'
                    ).hexdigest(),
                }
                result = {
                    "base": queued["expected_revision"],
                    "hello_ms": hello_ms,
                    "boot": context["boot_generation"],
                }
            case "offline":
                try:
                    inventory(context)
                except ConnectionRefusedError:
                    result = {"offline": True}
                else:
                    raise RuntimeError("coordinator could still reach the worker")
            case "reconnect":
                address, identity = command["address"], command["peer"]
                require(
                    inventory(context)["code"] == "stale_session",
                    "worker accepted its old boot session",
                )
                context = hello()["context"]
                snapshot = inventory(context)

                def submit(operation):
                    return peer(
                        {
                            "type": "command",
                            "context": context,
                            "operation_id": "queued-edit",
                            "correlation_id": "reconcile",
                            "budget_ms": 1000,
                            "operation": operation,
                        }
                    )

                result = {
                    "current": snapshot["rows"][0]["revision"],
                    "conflict": submit(queued)["code"],
                    "fresh_without_review": submit(
                        {**queued, "expected_revision": snapshot["rows"][0]["revision"]}
                    )["code"],
                    "boot": context["boot_generation"],
                }
            case _:
                raise RuntimeError("unsupported coordinator fixture action")
        print(json.dumps(result), flush=True)


def ask(coordinator, action, **fields):
    coordinator.send({"action": action, **fields})
    return coordinator.receive()


def rss_kib(pid):
    if not sys.platform.startswith("linux"):
        return None
    for line in Path(f"/proc/{pid}/status").read_text().splitlines():
        if line.startswith("VmRSS:"):
            return int(line.split()[1])
    raise RuntimeError("idle RSS unavailable")


def run(daemon, temporary):
    coordinator = Process([sys.executable, Path(__file__).resolve(), "--coordinator"])
    workers = []
    verified = False
    try:
        a = Node(daemon, temporary / "a", "node-a")
        workers.append(a)
        b = Node(daemon, temporary / "b", "node-b")
        workers.append(b)
        time.sleep(1)
        rss = rss_kib(a.process.child.pid)
        require(
            a.status()["launches"] == b.status()["launches"] == 0,
            "a node started an engine on boot",
        )
        start = time.monotonic_ns()
        fields, original = a.call(UNIT)
        management_ms = elapsed(start)
        tag = fields["ETag"]
        unauthenticated = request(a.startup["address"], a.url(UNIT))
        require(unauthenticated[0] == 401, "owner credential was not required")

        first = review(a, tag, "start")
        # Move the editable revision without touching committed configuration.
        fields, _ = a.write(
            UNIT, tag, {"desired": original["configuration"]}, method="PATCH"
        )
        tag = fields["ETag"]
        error(
            a.write(UNIT + "/start", tag, approval(first), status=409)[1],
            "plan_invalid",
        )
        plan = review(a, tag, "start")
        error(
            a.write(
                UNIT + "/start",
                tag,
                {**approval(plan), "plan_token": "a" * 64},
                status=409,
            )[1],
            "plan_invalid",
        )
        require(a.status()["launches"] == 0, "invalid approval started an engine")
        key = operation_key()
        headers, accepted = a.write(
            UNIT + "/start", tag, approval(plan), key=key, status=202
        )
        operation(a, headers, accepted)
        replayed, replay = a.write(
            UNIT + "/start",
            tag,
            dict(reversed(list(approval(plan).items()))),
            key=key,
            status=202,
        )
        require(
            replayed["Idempotency-Replayed"] == "true"
            and replayed["Location"] == headers["Location"]
            and replay == accepted,
            "identical delivery did not return the accepted receipt",
        )
        error(
            a.write(UNIT + "/start", tag, approval(plan), status=409)[1], "plan_invalid"
        )
        error(
            a.write(
                UNIT + "/start",
                tag,
                {**approval(plan), "plan_token": "a" * 64},
                key=key,
                status=409,
            )[1],
            "operation_key_conflict",
        )
        owned = a.status()
        require(
            owned["launches"] == owned["operations"] == 1
            and b.status()["operations"] == 0,
            "duplicate execution",
        )
        disconnect, cancellation = active_stream(a)
        stop = review(a, tag, "stop")
        stopped, receipt = a.write(UNIT + "/stop", tag, approval(stop), status=202)
        operation(a, stopped, receipt)
        released(owned["engine"])
        require(
            not a.status()["gateway_active"], "gateway retained a request after stop"
        )

        with link(a) as address:
            queued = ask(coordinator, "queue", address=address, peer=a.startup["peer"])
        require(
            ask(coordinator, "offline")["offline"],
            "failed to partition before local edit",
        )
        fields, current = a.call(UNIT)
        name = {**current["configuration"], "name": EDITED_NAME}
        edited_headers, edited = a.write(
            UNIT, fields["ETag"], {"desired": name}, method="PATCH"
        )
        require(
            edited["configuration"] == current["configuration"],
            "PATCH changed committed configuration",
        )
        require(
            edited["configuration"] != edited["desired"] == name,
            "local PATCH did not retain the edit",
        )
        require(
            queued["base"] + 1 == int(edited["revision"]),
            "the local edit did not advance the revision",
        )
        a.close()
        workers.remove(a)
        restarted = Node(daemon, temporary / "a", "node-a", resume=True)
        workers.append(restarted)
        require(
            ask(coordinator, "offline")["offline"],
            "partition disappeared during restart",
        )
        restored_headers, restored = restarted.call(UNIT)
        require(
            restored == edited and restored_headers["ETag"] == edited_headers["ETag"],
            "same-state restart lost the local edit",
        )
        with link(restarted) as address:
            observed = ask(
                coordinator,
                "reconnect",
                address=address,
                peer=restarted.startup["peer"],
            )
        require(
            observed["boot"] == queued["boot"] + 1
            and observed["current"] == int(edited["revision"])
            and observed["conflict"] == "revision_conflict"
            and observed["fresh_without_review"] == "unsupported",
            "reconnect did not fence stale authority and a stale revision",
        )
        require(
            restarted.call(UNIT)[1] == edited,
            "the stale coordinator command overwrote local state",
        )
        replayed, replay = restarted.write(
            UNIT + "/start", tag, approval(plan), key=key, status=202
        )
        require(
            replayed["Idempotency-Replayed"] == "true"
            and replay == accepted
            and restarted.status()["launches"] == 1,
            "original launch receipt was not durable across restart",
        )
        require(
            b.status()["launches"] == b.status()["operations"] == 0,
            "work escaped to the other node",
        )
        verified = True
        return {
            "node_a_startup_ms": a.startup_ms,
            "node_b_startup_ms": b.startup_ms,
            "restart_ms": restarted.startup_ms,
            "node_a_idle_rss_kib": rss,
            "fresh_management_round_trip_ms": management_ms,
            "coordinator_hello_round_trip_ms": queued["hello_ms"],
            "client_disconnect_ms": disconnect,
            "confirmed_upstream_cancellation_ms": cancellation,
        }
    finally:
        # Attempt every cleanup even if one child fails its deadline.
        failures = []
        for finish in [
            lambda: coordinator.close(verify=verified),
            *(worker.close for worker in reversed(workers)),
        ]:
            try:
                finish()
            except Exception as problem:
                failures.append(problem)
        if failures:
            raise ExceptionGroup("end-to-end demo cleanup failed", failures)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary_directory", type=Path)
    parser.add_argument("--repeat", type=int, default=1)
    args = parser.parse_args()
    require(1 <= args.repeat <= 20, "--repeat supports 1 through 20 isolated runs")
    binary = args.binary_directory.resolve() / (
        "menagerie-daemon.exe" if os.name == "nt" else "menagerie-daemon"
    )
    samples = []
    for _ in range(args.repeat):
        with tempfile.TemporaryDirectory(prefix="menagerie-node-demo-") as root:
            samples.append(run(binary, Path(root)))
    metrics = {}
    for key in samples[0]:
        values = [sample[key] for sample in samples if sample[key] is not None]
        if values:
            metrics[key] = [
                round(value, 3)
                for value in (min(values), statistics.median(values), max(values))
            ]
    print(
        json.dumps(
            {
                "samples": len(samples),
                "daemon_bytes": binary.stat().st_size,
                "min_median_max": metrics,
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    if sys.argv[1:] == ["--coordinator"]:
        coordination()
    else:
        main()
