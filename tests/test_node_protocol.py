"""Shared local/remote conformance; all engines, clocks and state are synthetic."""

import copy
import json
from concurrent.futures import ThreadPoolExecutor

import pytest
from node_protocol.codec import (
    FIXTURES,
    MAX_INTEGER,
    ProtocolError,
    canonical,
    decode,
    digest,
    validate,
)
from node_protocol.simulator import (
    CAPABILITIES,
    Clock,
    ContactLost,
    Fleet,
    InventoryView,
    Liveness,
    LocalAdapter,
    Node,
    RemoteAdapter,
    StreamWindow,
    reference,
)


def error(code):
    return pytest.raises(ProtocolError, match=f"^{code}$")


@pytest.fixture(params=[LocalAdapter, RemoteAdapter], ids=["colocated", "remote"])
def workers(request, tmp_path):
    nodes, adapters = [], []
    for label in ("a", "b"):
        node = Node(
            tmp_path / label, "node-" + label, Clock(700000 if label == "a" else 13)
        )
        node.enroll()
        adapter = request.param(node)
        adapter.connect()
        nodes.append(node)
        adapters.append(adapter)
    return nodes, adapters


def effect(node, kind="deployment.launch", revision=1, **extra):
    target_kind, object_id = {
        "serve": ("instance", "model"),
        "engine.install": ("engine", "build"),
        "artifact.acquire": ("artifact", "weights"),
    }.get(kind, ("deployment", "pool"))
    return {
        "kind": kind,
        "target": reference(node.node_id, target_kind, object_id),
        "expected_revision": revision,
        **extra,
    }


def launch(node, adapter, operation_id="launch"):
    command = adapter.reviewed(effect(node))
    return adapter.command(command, operation_id), command


def serve(node, adapter, operation_id="serve", **extra):
    return adapter.command(
        effect(
            node,
            "serve",
            request_id="request-" + operation_id,
            input="Synthetic",
            lease_ms=1000,
        ),
        operation_id,
        **extra,
    )


def test_golden_codec_and_digest():
    golden = json.loads((FIXTURES / "golden.json").read_text(encoding="utf-8"))
    for message in golden:
        assert decode(canonical(message)) == message
    assert digest(golden[4]["operation"]) == (
        "3bb32f53ad9f1fc17b9c897a5bc61f2ef3d430e3108a6d3d69b57ed759b794d4"
    )
    reversed_keys = dict(reversed(list(golden[4]["operation"].items())))
    assert digest(reversed_keys) == digest(golden[4]["operation"])


def test_response_messages_are_not_accepted_as_commands(workers):
    nodes, adapters = workers
    golden = json.loads((FIXTURES / "golden.json").read_text(encoding="utf-8"))
    for message in golden:
        if message["type"] in {
            "welcome",
            "result",
            "inventory",
            "capabilities",
            "heartbeat",
            "stream",
            "error",
        }:
            with error("invalid_message"):
                adapters[0].exchange(message)
    assert not nodes[0].state["jobs"]


@pytest.mark.parametrize(
    "raw",
    [
        b'{"type":"hello","type":"command"}',
        b'{"type":"hello","node_id":"node-a","versions":[],"required_features":[],"shell":"x"}',
        b"[]",
        b"NaN",
        b"1.2",
        b"\xff",
        b'{"a":' + b"[" * 1200,
        b" " * 65537,
    ],
)
def test_invalid_wire_input(raw):
    with error("invalid_message"):
        decode(raw)


def test_strict_nested_types_and_stream_shape():
    golden = json.loads((FIXTURES / "golden.json").read_text(encoding="utf-8"))
    command = golden[4]
    mutations = []
    for value in (-1, MAX_INTEGER + 1, True, 0.5):
        candidate = copy.deepcopy(command)
        candidate["operation"]["expected_revision"] = value
        mutations.append(candidate)
    candidate = copy.deepcopy(command)
    candidate["operation"]["remote_path"] = "/synthetic/forbidden"
    mutations.append(candidate)
    mutations += [
        {"type": "stream", "request_id": "r", "sequence": 0},
        {
            "type": "stream",
            "request_id": "r",
            "sequence": 0,
            "data": "x",
            "terminal": "failed",
        },
        {"type": "stream", "request_id": "r", "sequence": 0, "data": "é" * 9000},
    ]
    for mutation in mutations:
        with error("invalid_message"):
            validate(mutation)


def test_single_admission_and_conflicting_duplicate(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    command = adapter.reviewed(effect(node))
    with ThreadPoolExecutor(max_workers=4) as pool:
        receipts = list(pool.map(lambda _: adapter.command(command, "same"), range(16)))
    assert all(receipt == receipts[0] for receipt in receipts)
    assert node.state["admissions"] == 1
    assert nodes[1].state["admissions"] == 0
    changed = {**command, "expected_revision": 2}
    with error("duplicate_conflict"):
        adapter.command(changed, "same")
    with error("already_running"):
        adapter.command(command, "different")
    assert len(node.state["allocations"]) == 1


def test_adapter_paths_share_one_lifecycle_owner(workers):
    nodes, adapters = workers
    node, original = nodes[0], adapters[0]
    command = original.reviewed(effect(node))
    other = (
        RemoteAdapter(node) if type(original) is LocalAdapter else LocalAdapter(node)
    )
    # Two transport deliveries of the same logical authenticated session.
    other.context = copy.deepcopy(original.context)
    original.command(command, "shared")
    assert other.command(command, "shared")["operation_id"] == "shared"
    assert node.state["admissions"] == 1


def test_two_workers_and_this_machine_are_isolated(workers):
    nodes, adapters = workers
    fleet = Fleet()
    for adapter in adapters:
        fleet.attach(adapter)
    assert fleet.this_machine("node-a") is adapters[0]
    launch(nodes[0], fleet.this_machine("node-a"))
    assert not nodes[1].state["allocations"]
    with error("identity_mismatch"):
        adapters[0].command(effect(nodes[1]))
    launch(nodes[1], adapters[1])
    assert [node.state["admissions"] for node in nodes] == [1, 1]
    with error("identity_mismatch"):
        fleet.attach(adapters[0])


def test_scope_does_not_expand_from_inventory_to_management(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    launch(node, adapter)
    node.revoke()
    node.enroll(
        capabilities=["inventory.read", "status.read"], objects=["instance:model"]
    )
    adapter.connect()
    inventory = adapter.query("inventory.get")
    assert [row["ref"]["kind"] for row in inventory["rows"]] == ["instance"]
    with error("forbidden"):
        adapter.command(effect(node))
    with error("forbidden"):
        adapter.query("status", "launch")
    with error("forbidden"):
        adapter.query("cancel", "launch")
    assert node.state["admissions"] == 1


def test_pinned_identity_and_authenticated_principal(workers):
    nodes, adapters = workers
    with error("identity_mismatch"):
        adapters[0].connect(node_id="impostor")
    with error("forbidden"):
        LocalAdapter(nodes[0], "other-principal").connect()
    old = copy.deepcopy(adapters[0].context)
    adapters[0].connect()
    message = {
        "type": "heartbeat.get",
        "context": old,
        "correlation_id": "old",
    }
    with error("stale_session"):
        adapters[0].exchange(message)


def test_older_protocol_and_incompatible_peer(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    assert adapter.connect(versions=("1.0",))["context"]["version"] == "1.0"
    launch(node, adapter)
    for versions, features in [(("2.0",), ("core",)), (("1.0",), ("provisioning",))]:
        with error("incompatible"):
            adapter.connect(versions=versions, features=features)
    assert node.state["admissions"] == 1
    assert nodes[1].state["admissions"] == 0


@pytest.mark.parametrize("kind", ["artifact.acquire", "engine.install"])
def test_typed_provisioning_is_negotiated_reviewed_and_scoped(workers, kind):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    node.revoke()
    node.enroll(objects=["artifact:weights", "engine:build", "deployment:pool"])
    adapter.connect(versions=("1.0",))
    proposal = effect(
        node,
        kind,
        revision=0,
        manifest={
            "source_id": "approved-source",
            "sha256": "c" * 64,
            "storage_handle": "managed-cache",
        },
    )
    with error("unsupported"):
        adapter.reviewed(proposal)
    adapter.connect()
    with error("invalid_plan"):
        adapter.command(proposal)
    for field, value in [
        ("source_id", "not-approved"),
        ("storage_handle", "arbitrary"),
    ]:
        changed = copy.deepcopy(proposal)
        changed["manifest"][field] = value
        with error("forbidden"):
            adapter.reviewed(changed)
    reviewed = adapter.reviewed(proposal)
    result = adapter.command(reviewed)
    assert result["state"] == "succeeded"
    assert result["progress"]["retained"] == [proposal["target"]]
    replacement = copy.deepcopy(proposal)
    replacement["expected_revision"] = 1
    replacement["manifest"]["sha256"] = "d" * 64
    with error("duplicate_conflict"):
        adapter.reviewed(replacement)
    assert (
        node.state["rows"][kind.split(".")[0] + ":" + proposal["target"]["id"]][
            "revision"
        ]
        == 1
    )
    assert not nodes[1].state["allocations"]


def test_review_binding_expiry_budget_and_measured_safeguard(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    command = adapter.reviewed(effect(node))
    with error("invalid_plan"):
        adapter.command({**command, "kind": "deployment.stop"})
    with error("deadline_exceeded"):
        adapter.command(command, budget_ms=0)
    node.safeguard = False
    with error("overloaded"):
        adapter.command(command)
    node.safeguard = True
    node.clock.advance(30000)
    with error("invalid_plan"):
        adapter.command(command)
    assert node.state["admissions"] == 0
    assert not node.state["allocations"]


def test_offline_edit_conflicts_and_rebase_requires_new_review(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    command = adapter.reviewed(
        effect(node, "deployment.apply", configuration_digest="c" * 64)
    )
    old_context = copy.deepcopy(adapter.context)
    node.local_edit()
    adapter.connect()
    with error("revision_conflict"):
        adapter.command(command, "offline-edit")
    with error("stale_session"):
        adapter.exchange(
            {
                "type": "inventory.get",
                "context": old_context,
                "correlation_id": "old",
            }
        )
    rebased = {**command, "expected_revision": 2}
    with error("invalid_plan"):
        adapter.command(rebased)
    rebased.pop("plan_token")
    assert adapter.command(adapter.reviewed(rebased))["state"] == "succeeded"
    assert node.state["rows"]["deployment:pool"]["revision"] == 3
    assert nodes[1].state["rows"]["deployment:pool"]["revision"] == 1


def test_reordered_inventory_tombstones_and_duplicate_object_ids(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    view = InventoryView(adapter.connect())
    first = adapter.query("inventory.get")
    assert view.accept(first)
    node.local_edit(deleted=True)
    deleted = adapter.query("inventory.get")
    assert view.accept(deleted)
    assert not view.accept(first)
    assert view.snapshot["rows"][0]["deleted"]
    conflict = copy.deepcopy(deleted)
    conflict["rows"][0]["deleted"] = False
    with error("invalid_message"):
        view.accept(conflict)
    repeated = copy.deepcopy(deleted)
    repeated["rows"].append(repeated["rows"][0])
    with error("invalid_message"):
        view.accept(repeated)
    with error("deleted"):
        adapter.reviewed(effect(node, revision=2))
    with error("deleted"):
        node.local_edit()


def test_reenrollment_fences_ambiguous_old_operations(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    receipt, command = launch(node, adapter)
    previous = copy.deepcopy(adapter.context)
    old_view = InventoryView(adapter.connect())
    old_inventory = adapter.query("inventory.get")
    node.revoke()
    with error("revoked"):
        adapter.query("status", "launch")
    node.enroll()
    welcome = adapter.connect()
    assert (
        welcome["context"]["enrollment_generation"] > previous["enrollment_generation"]
    )
    assert adapter.query("status", "launch") == receipt
    with error("generation_conflict"):
        adapter.command(command, "launch")
    with error("generation_conflict"):
        adapter.query("cancel", "launch")
    with error("revoked"):
        InventoryView(welcome).accept(old_inventory)
    with error("revoked"):
        old_view.accept(adapter.query("inventory.get"))
    assert node.state["admissions"] == 1
    assert node.state["allocations"]
    node.revoke()
    node.enroll(capabilities=[c for c in CAPABILITIES if c != "status.read_prior"])
    adapter.connect()
    with error("forbidden"):
        adapter.query("status", "launch")


def test_second_fleet_requires_explicit_detach(workers):
    nodes, _ = workers
    with error("forbidden"):
        nodes[0].enroll(fleet="other-fleet")
    nodes[0].revoke()
    nodes[0].enroll(fleet="other-fleet")
    assert nodes[0].state["grant"]["fleet"] == "other-fleet"
    assert nodes[0].node_id == "node-a"


def test_expired_result_never_turns_into_fresh_execution(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    _, command = launch(node, adapter)
    node.finish("launch")
    node.expire("launch")
    with error("operation_expired"):
        adapter.query("status", "launch")
    with error("operation_expired"):
        adapter.command(command, "launch")
    assert node.state["admissions"] == 1


def test_lost_receipt_is_resolved_not_relaunched(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    _, command = launch(node, adapter)
    # Discard the caller's first receipt, then reconnect with a fresh session.
    adapter.connect()
    status = adapter.query("status", "launch")
    assert adapter.command(command, "launch") == status
    assert status["state"] == "running"
    assert node.state["admissions"] == 1


def test_remote_partition_and_lost_ack(tmp_path):
    node = Node(tmp_path / "remote", "node-a")
    node.enroll()
    adapter = RemoteAdapter(node)
    adapter.connect()
    command = adapter.reviewed(effect(node))
    adapter.partitioned = True
    with pytest.raises(ContactLost):
        adapter.command(command, "launch")
    assert node.state["admissions"] == 0
    node.local_edit()
    adapter.partitioned = False
    adapter.connect()
    with error("revision_conflict"):
        adapter.command(command, "launch")
    command = adapter.reviewed(effect(node, revision=2))
    adapter.drop_ack = True
    with pytest.raises(ContactLost):
        adapter.command(command, "launch-new")
    adapter.connect()
    assert adapter.query("status", "launch-new")["state"] == "running"
    assert adapter.command(command, "launch-new")["operation_id"] == "launch-new"
    assert node.state["admissions"] == 1


def test_request_cancellation_and_completion_race(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    launch(node, adapter)
    serve(node, adapter)
    assert adapter.query("cancel", "serve")["state"] == "stopping"
    node.finish("serve", "cancelled")
    assert adapter.query("status", "serve")["state"] == "cancelled"
    assert node.stream("serve")["terminal"] == "cancelled"
    assert node.state["allocations"]
    node.finish("launch")
    assert adapter.query("cancel", "launch")["state"] == "succeeded"
    assert node.state["allocations"]
    serve(node, adapter, "race")
    adapter.query("cancel", "race")
    node.finish("race")
    assert adapter.query("status", "race")["state"] == "succeeded"
    node.finish("race", "cancelled")
    assert adapter.query("status", "race")["state"] == "succeeded"


def test_launch_cancel_cleans_only_its_allocation(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    launch(node, adapter)
    launch(nodes[1], adapters[1])
    assert adapter.query("cancel", "launch")["state"] == "stopping"
    node.finish("launch", "cancelled")
    assert not node.state["allocations"]
    assert nodes[1].state["allocations"]


def test_lease_renewal_and_total_deadline_need_no_wall_clock(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    launch(node, adapter)
    serve(node, adapter, budget_ms=2500)
    node.clock.advance(800)
    adapter.query("renew", "serve", sequence=1, lease_ms=1000)
    with error("invalid_message"):
        adapter.query("renew", "serve", sequence=1, lease_ms=5000)
    node.clock.advance(800)
    adapter.query("renew", "serve", sequence=2, lease_ms=5000)
    node.clock.advance(900)
    node.tick()
    assert adapter.query("status", "serve")["state"] == "stopping"
    with error("deadline_exceeded"):
        adapter.query("renew", "serve", sequence=3, lease_ms=5000)
    assert node.state["allocations"]
    assert nodes[1].clock.now == 13


def test_partition_heartbeat_does_not_renew_request(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    launch(node, adapter)
    node.finish("launch")
    serve(node, adapter)
    before = adapter.query("heartbeat.get")["sequence"]
    node.clock.advance(1000)
    assert adapter.query("heartbeat.get")["sequence"] > before
    node.tick()
    assert adapter.query("status", "serve")["state"] == "stopping"
    node.finish("serve", "uncertain")
    assert node.stream("serve")["terminal"] == "uncertain"
    assert node.state["allocations"]


def test_revoke_cancels_delegated_request_not_committed_pool(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    launch(node, adapter)
    node.finish("launch")
    serve(node, adapter)
    node.revoke()
    assert node.state["jobs"]["serve"]["result"]["state"] == "stopping"
    assert node.state["allocations"]
    with error("revoked"):
        adapter.query("renew", "serve", sequence=1, lease_ms=1000)
    node.finish("serve", "cancelled")
    assert node.state["allocations"]


def test_upstream_failure_and_local_stop_do_not_replay(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    launch(node, adapter)
    serve(node, adapter)
    node.finish("serve", "failed")
    assert node.stream("serve")["terminal"] == "failed"
    duplicate = effect(
        node, "serve", request_id="request-serve", input="Synthetic", lease_ms=1000
    )
    with error("duplicate_conflict"):
        adapter.command(duplicate, "replacement")
    serve(node, adapter, "second")
    node.local_stop()
    assert node.stream("second")["terminal"] == "failed"
    assert not node.state["allocations"]
    assert nodes[1].state["admissions"] == 0


def test_stream_cursor_bounds_leave_cancellation_available(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    launch(node, adapter)
    serve(node, adapter)
    window = StreamWindow("request-serve")
    for sequence in range(32):
        window.receive(node.stream("serve", sequence))
    with error("overloaded"):
        window.receive(node.stream("serve", 32))
    assert adapter.query("cancel", "serve")["state"] == "stopping"
    node.finish("serve", "cancelled")
    window.receive(node.stream("serve", 32))
    assert window.terminal == "cancelled"
    with error("invalid_message"):
        window.receive(node.stream("serve", 33))
    with error("invalid_message"):
        StreamWindow("request-serve").receive(node.stream("serve", 1))


def test_restart_and_synthetic_layout_migration_preserve_fences(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    _, command = launch(node, adapter)
    original = copy.deepcopy(node.state)
    persisted = json.loads(node.path.read_text(encoding="utf-8"))
    persisted["layout"] = 0
    node.path.write_bytes(canonical(persisted))
    restarted = Node(node.path.parent, node.node_id, Clock(0))
    restored = type(adapter)(restarted)
    welcome = restored.connect()
    assert welcome["context"]["boot_generation"] == original["boot"] + 1
    assert welcome["context"]["enrollment_generation"] == original["generation"]
    assert restored.query("status", "launch")["state"] == "uncertain"
    assert restored.command(command, "launch")["state"] == "uncertain"
    assert restarted.state["admissions"] == 1
    assert restarted.state["rows"] == original["rows"]
    assert restarted.state["allocations"] == original["allocations"]
    restarted.finish("launch")
    assert restored.query("status", "launch")["state"] == "succeeded"
    persisted = json.loads(node.path.read_text(encoding="utf-8"))
    persisted["layout"] = 99
    node.path.write_bytes(canonical(persisted))
    before = node.path.read_bytes()
    with error("incompatible"):
        Node(node.path.parent, node.node_id)
    assert node.path.read_bytes() == before


def test_counter_overflow_rejects_without_partial_commit(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    node.state["inventory_revision"] = MAX_INTEGER
    command = adapter.reviewed(
        effect(
            node,
            "deployment.apply",
            configuration_digest="c" * 64,
        )
    )
    before = copy.deepcopy(node.state)
    with error("overloaded"):
        adapter.command(command)
    assert node.state["rows"] == before["rows"]
    assert node.state["inventory_revision"] == before["inventory_revision"]
    assert node.state["admissions"] == before["admissions"]
    assert not node.state["allocations"]


def test_rejection_is_durable_and_cannot_be_repurposed(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    command = adapter.reviewed(effect(node))
    stale = {**command, "expected_revision": 99}
    with error("revision_conflict"):
        adapter.command(stale, "rejected")
    assert adapter.query("status", "rejected")["state"] == "rejected"
    with error("revision_conflict"):
        adapter.command(stale, "rejected")
    with error("duplicate_conflict"):
        adapter.command(command, "rejected")
    assert node.state["admissions"] == 0


def test_heartbeat_liveness_uses_receivers_monotonic_clock(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    launch(node, adapter)
    receiver_clock = Clock(11)
    liveness = Liveness(adapter.context, receiver_clock)
    assert liveness.stale
    heartbeat = adapter.query("heartbeat.get")
    liveness.observe(heartbeat)
    assert not liveness.stale
    receiver_clock.advance(15000)
    liveness.observe(heartbeat)
    assert liveness.stale
    liveness.observe(adapter.query("heartbeat.get"))
    assert not liveness.stale
    assert node.state["allocations"]
    assert node.clock.now == 700000


def test_capability_observations_are_scoped_and_not_configuration(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    before = adapter.query("inventory.get")
    findings = adapter.query("capabilities.get")
    assert findings["findings"] == [
        {
            "target": reference(node.node_id, "instance", "model"),
            "capability": "text_generation",
            "status": "unknown",
            "source": "unavailable",
        }
    ]
    assert adapter.query("capabilities.get")["sequence"] > findings["sequence"]
    assert adapter.query("inventory.get") == before
    launch(node, adapter)
    assert node.state["admissions"] == 1
    node.revoke()
    node.enroll(objects=["deployment:pool"])
    adapter.connect()
    assert adapter.query("capabilities.get")["findings"] == []
    assert nodes[1].state["admissions"] == 0


def test_loaded_apply_requires_stop_and_fresh_review(workers):
    nodes, adapters = workers
    node, adapter = nodes[0], adapters[0]
    launch(node, adapter)
    serve(node, adapter)
    proposal = effect(node, "deployment.apply", configuration_digest="c" * 64)
    with error("already_running"):
        adapter.command(adapter.reviewed(proposal))
    stop = adapter.reviewed(effect(node, "deployment.stop"))
    assert adapter.command(stop)["state"] == "succeeded"
    assert not node.state["allocations"]
    assert node.stream("serve")["terminal"] == "failed"
    assert adapter.command(adapter.reviewed(proposal))["state"] == "succeeded"
    assert node.state["rows"]["deployment:pool"]["revision"] == 2
