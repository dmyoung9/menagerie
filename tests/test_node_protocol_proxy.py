"""Actual TLS/HTTP and WSS probes, not installed-proxy or production TLS proof."""

import copy
import ssl

import httpx
import pytest
from node_protocol.codec import ProtocolError, canonical, decode
from node_protocol.proxy import (
    AUTHORIZATION,
    EXCHANGE,
    STREAM,
    grpc_h2_probe,
    proxy_profile,
    tls_contexts,
)
from node_protocol.simulator import LocalAdapter, Node, StreamWindow, reference
from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect


@pytest.fixture
def profile(tmp_path):
    contexts = tls_contexts(tmp_path)
    if contexts is None:
        pytest.skip("TLS proxy proof requires the openssl executable")
    node = Node(tmp_path / "worker", "node-a")
    node.enroll()
    with proxy_profile(node, contexts[0]) as port:
        yield node, port, contexts[1]


def hello():
    return {
        "type": "hello",
        "node_id": "node-a",
        "versions": ["1.1", "1.0"],
        "required_features": ["core"],
    }


def command(context, operation, operation_id):
    return {
        "type": "command",
        "context": context,
        "operation": operation,
        "operation_id": operation_id,
        "correlation_id": "trace",
        "budget_ms": 10000,
    }


def launch_messages(context):
    effect = {
        "kind": "deployment.launch",
        "target": reference("node-a"),
        "expected_revision": 1,
    }
    return effect, command(context, {"kind": "review", "effect": effect}, "review")


def test_https_exchange_through_tls_proxy(profile):
    node, port, client_context = profile
    with httpx.Client(
        base_url=f"https://127.0.0.1:{port}",
        verify=client_context,
        trust_env=False,
        headers={"Authorization": AUTHORIZATION.decode()},
        timeout=30,
    ) as client:

        def send(message):
            response = client.post(EXCHANGE, content=canonical(message))
            assert response.status_code == 200
            return decode(response.content)

        context = send(hello())["context"]
        effect, review = launch_messages(context)
        token = send(review)["plan_token"]
        launch = command(context, {**effect, "plan_token": token}, "launch")
        receipt = send(launch)
        assert receipt["state"] == "running"
        assert send(launch) == receipt
        local = LocalAdapter(node)
        local.context = context
        assert local.query("status", "launch") == receipt
        assert node.state["admissions"] == 1
        malformed = copy.deepcopy(launch)
        malformed["operation"]["shell"] = "forbidden"
        assert send(malformed)["code"] == "invalid_message"


def test_wss_control_stream_and_cancel_through_tls_proxy(profile):
    node, port, client_context = profile
    with connect(
        f"wss://127.0.0.1:{port}{STREAM}",
        ssl=client_context,
        proxy=None,
        additional_headers={"Authorization": AUTHORIZATION.decode()},
        open_timeout=3,
        close_timeout=3,
        max_size=65536,
    ) as channel:

        def send(message):
            channel.send(canonical(message))
            return decode(channel.recv(timeout=30))

        context = send(hello())["context"]
        effect, review = launch_messages(context)
        token = send(review)["plan_token"]
        assert (
            send(command(context, {**effect, "plan_token": token}, "launch"))["state"]
            == "running"
        )
        serving = {
            "kind": "serve",
            "target": reference("node-a", "instance", "model"),
            "expected_revision": 1,
            "request_id": "request-a",
            "input": "Synthetic",
            "lease_ms": 1000,
        }
        assert send(command(context, serving, "serve"))["state"] == "running"
        window = StreamWindow("request-a")
        window.receive(decode(channel.recv(timeout=3)))
        assert window.pending == ["synthetic"]
        query = {
            "type": "cancel",
            "context": context,
            "operation_id": "serve",
            "correlation_id": "trace",
        }
        assert send(query)["state"] == "stopping"
        node.finish("serve", "cancelled")
        assert send({**query, "type": "status"})["state"] == "cancelled"
        window.receive(decode(channel.recv(timeout=3)))
        assert window.terminal == "cancelled"
        assert node.state["allocations"]


def test_native_grpc_requires_h2_not_available_in_profile(profile):
    node, port, client_context = profile
    with pytest.raises(ProtocolError, match="^incompatible$"):
        grpc_h2_probe(port, client_context)
    assert not node.state["jobs"]
    assert node.state["admissions"] == 0


def test_proxy_does_not_bypass_channel_authority(profile):
    node, port, client_context = profile
    with httpx.Client(verify=client_context, trust_env=False, timeout=3) as client:
        response = client.post(
            f"https://127.0.0.1:{port}{EXCHANGE}", content=canonical(hello())
        )
        assert response.status_code == 403
    with pytest.raises(InvalidStatus):
        with connect(
            f"wss://127.0.0.1:{port}{STREAM}",
            ssl=client_context,
            proxy=None,
            open_timeout=3,
        ):
            pytest.fail("unauthorized WebSocket was accepted")
    assert not node.sessions
    assert not node.state["jobs"]


def test_tls_untrusted_certificate_fails_before_negotiation(profile):
    node, port, _ = profile
    with httpx.Client(
        verify=ssl.create_default_context(), trust_env=False, timeout=3
    ) as client:
        with pytest.raises(httpx.ConnectError):
            client.post(
                f"https://127.0.0.1:{port}{EXCHANGE}", content=canonical(hello())
            )
    assert not node.sessions
