"""Deterministic two-worker proof with one fake lifecycle owner per node.

The JSON file proves retained receipts, not transactional process supervision.
No production code, real registries, subprocesses or network clients are used.
"""

import copy
import json
import threading
import uuid

from .codec import (
    MAX_INTEGER,
    ProtocolError,
    canonical,
    decode,
    digest,
    require,
    validate,
)

TERMINAL = {"succeeded", "failed", "cancelled", "rejected"}
PERMISSION = {
    "deployment.launch": "deployment.manage",
    "deployment.stop": "deployment.manage",
    "deployment.apply": "deployment.manage",
    "engine.install": "provision.engine",
    "artifact.acquire": "provision.artifact",
    "serve": "inference.execute",
}
CAPABILITIES = sorted(
    {
        *PERMISSION.values(),
        "inventory.read",
        "status.read",
        "status.read_prior",
        "operation.cancel",
    }
)


def ident():
    return uuid.uuid4().hex


def reference(node_id, kind="deployment", object_id="pool"):
    return {"node_id": node_id, "kind": kind, "id": object_id}


def object_key(ref):
    return ref["kind"] + ":" + ref["id"]


class Clock:
    """Independent monotonic clock; tests advance it without sleeping."""

    def __init__(self, now=0):
        self.now = now

    def advance(self, milliseconds):
        self.now += milliseconds


class Node:
    versions = {"1.0": {"core"}, "1.1": {"core", "provisioning"}}

    def __init__(self, root, node_id, clock=None):
        root.mkdir(parents=True, exist_ok=True)
        self.path = root / "synthetic-node.json"
        self.clock = clock or Clock()
        self.lock = threading.RLock()
        self.sessions = {}
        self.plans = {}
        self.timers = {}
        self.heartbeat_sequence = 0
        self.capability_sequence = 0
        self.safeguard = True
        if self.path.exists():
            state = json.loads(self.path.read_text(encoding="utf-8"))
            require(state["layout"] in (0, 1), "incompatible")
            require(state["node_id"] == node_id, "identity_mismatch")
            # Layout 0 is the synthetic predecessor, not any Menagerie registry.
            state["layout"] = 1
            self.state = state
            self._increment("boot")
            for job in state["jobs"].values():
                if job["result"]["state"] in {"queued", "running", "stopping"}:
                    job["result"]["state"] = "uncertain"
        else:
            self.state = {
                "layout": 1,
                "node_id": node_id,
                "boot": 1,
                "generation": 0,
                "inventory_revision": 1,
                "grant": None,
                "jobs": {},
                "allocations": {},
                "request_ids": {},
                "admissions": 0,
                "rows": {
                    "deployment:pool": {
                        "ref": reference(node_id),
                        "revision": 1,
                        "deleted": False,
                        "configuration_digest": "a" * 64,
                    },
                    "instance:model": {
                        "ref": reference(node_id, "instance", "model"),
                        "revision": 1,
                        "deleted": False,
                    },
                },
            }
        self._save()

    @property
    def node_id(self):
        return self.state["node_id"]

    def _increment(self, key, container=None):
        container = self.state if container is None else container
        require(container[key] < MAX_INTEGER, "overloaded")
        container[key] += 1

    def _save(self):
        temporary = self.path.with_suffix(".tmp")
        temporary.write_bytes(canonical(self.state))
        temporary.replace(self.path)

    def enroll(
        self, principal="fleet", fleet="fleet-a", capabilities=None, objects=None
    ):
        """Stand-in for explicit local approval; never a wire operation."""
        with self.lock:
            old = self.state["grant"]
            require(old is None or old["fleet"] == fleet, "forbidden")
            require(old is None, "generation_conflict")
            self._increment("generation")
            self.state["grant"] = {
                "principal": principal,
                "fleet": fleet,
                "capabilities": CAPABILITIES if capabilities is None else capabilities,
                "objects": sorted(self.state["rows"]) if objects is None else objects,
            }
            self._save()

    def revoke(self):
        with self.lock:
            self._increment("generation")
            self.state["grant"] = None
            self.sessions.clear()
            self.plans.clear()
            for job in self.state["jobs"].values():
                if job["operation"]["kind"] == "serve":
                    if job["result"]["state"] == "running":
                        job["result"]["state"] = "stopping"
            self._save()

    def _grant(self, principal):
        grant = self.state["grant"]
        require(grant is not None, "revoked")
        require(principal == grant["principal"], "forbidden")
        return grant

    def _scope(self, principal, ref, permission):
        grant = self._grant(principal)
        require(ref["node_id"] == self.node_id, "identity_mismatch")
        require(permission in grant["capabilities"], "forbidden")
        require(object_key(ref) in grant["objects"], "forbidden")

    def _context(self, principal, context):
        self._grant(principal)
        require(context["node_id"] == self.node_id, "identity_mismatch")
        require(context["enrollment_generation"] == self.state["generation"], "revoked")
        require(self.sessions.get(principal) == context, "stale_session")

    def _hello(self, principal, message):
        grant = self._grant(principal)
        require(message["node_id"] == self.node_id, "identity_mismatch")
        common = set(message["versions"]) & self.versions.keys()
        require(bool(common), "incompatible")
        version = max(common, key=lambda v: tuple(map(int, v.split("."))))
        features = self.versions[version]
        require(set(message["required_features"]) <= features, "incompatible")
        context = {
            "version": version,
            "node_id": self.node_id,
            "session_id": ident(),
            "boot_generation": self.state["boot"],
            "enrollment_generation": self.state["generation"],
        }
        self.sessions[principal] = context
        return {
            "type": "welcome",
            "context": context,
            "inventory_revision": self.state["inventory_revision"],
            "grant_digest": digest(grant),
            "features": sorted(features),
        }

    def dispatch(self, principal, message):
        """The single application-service boundary used by both adapters."""
        with self.lock:
            validate(message)
            require(len(canonical(message)) <= 65536, "invalid_message")
            require(
                message["type"]
                in {
                    "hello",
                    "command",
                    "inventory.get",
                    "capabilities.get",
                    "heartbeat.get",
                    "status",
                    "cancel",
                    "renew",
                },
                "invalid_message",
            )
            if message["type"] == "hello":
                response = self._hello(principal, message)
            else:
                self._context(principal, message["context"])
                kind = message["type"]
                if kind == "command":
                    before = copy.deepcopy((self.state, self.plans, self.timers))
                    try:
                        response = self._command(principal, message)
                    except ProtocolError as exc:
                        self.state, self.plans, self.timers = before
                        operation_id = message["operation_id"]
                        effect = self._effect(message["operation"])
                        # Only authenticated, scoped rejections can consume an ID.
                        # An outsider cannot poison another principal's ledger.
                        self._scope(
                            principal, effect["target"], PERMISSION[effect["kind"]]
                        )
                        if operation_id not in self.state["jobs"]:
                            self.state["jobs"][operation_id] = {
                                "principal": principal,
                                "generation": self.state["generation"],
                                "digest": digest(message["operation"]),
                                "operation": copy.deepcopy(message["operation"]),
                                "result": {
                                    "type": "result",
                                    "operation_id": operation_id,
                                    "job_id": ident(),
                                    "state": "rejected",
                                    "target": effect["target"],
                                    "error_code": exc.code,
                                },
                            }
                            self._save()
                        raise
                elif kind == "inventory.get":
                    grant = self._grant(principal)
                    require("inventory.read" in grant["capabilities"], "forbidden")
                    response = {
                        "type": "inventory",
                        "node_id": self.node_id,
                        "enrollment_generation": self.state["generation"],
                        "grant_digest": digest(grant),
                        "revision": self.state["inventory_revision"],
                        "rows": [
                            row
                            for key, row in sorted(self.state["rows"].items())
                            if key in grant["objects"]
                        ],
                    }
                elif kind == "capabilities.get":
                    grant = self._grant(principal)
                    require("inventory.read" in grant["capabilities"], "forbidden")
                    require(self.capability_sequence < MAX_INTEGER, "overloaded")
                    self.capability_sequence += 1
                    response = {
                        "type": "capabilities",
                        "context": message["context"],
                        "grant_digest": digest(grant),
                        "sequence": self.capability_sequence,
                        "findings": [
                            {
                                "target": row["ref"],
                                "capability": "text_generation",
                                "status": "unknown",
                                "source": "unavailable",
                            }
                            for key, row in sorted(self.state["rows"].items())
                            if key in grant["objects"]
                            and row["ref"]["kind"] == "instance"
                            and not row["deleted"]
                        ],
                    }
                elif kind == "heartbeat.get":
                    require(self.heartbeat_sequence < MAX_INTEGER, "overloaded")
                    self.heartbeat_sequence += 1
                    response = {
                        "type": "heartbeat",
                        "context": message["context"],
                        "sequence": self.heartbeat_sequence,
                    }
                else:
                    require(kind in {"status", "cancel", "renew"}, "invalid_message")
                    require("operation_id" in message, "invalid_message")
                    job = self._job(principal, message["operation_id"], kind)
                    if kind == "cancel":
                        if job["result"]["state"] in {"queued", "running"}:
                            job["result"]["state"] = "stopping"
                            self._save()
                    elif kind == "renew":
                        require(job["operation"]["kind"] == "serve", "unsupported")
                        require(
                            job["result"]["state"] == "running", "deadline_exceeded"
                        )
                        timer = self.timers[message["operation_id"]]
                        require(
                            self.clock.now < min(timer["end"], timer["lease"]),
                            "deadline_exceeded",
                        )
                        require(
                            message["sequence"] > timer["sequence"], "invalid_message"
                        )
                        timer["sequence"] = message["sequence"]
                        timer["lease"] = self.clock.now + message["lease_ms"]
                    response = job["result"]
            validate(response)
            require(len(canonical(response)) <= 65536, "overloaded")
            return copy.deepcopy(response)

    def _job(self, principal, operation_id, query):
        job = self.state["jobs"].get(operation_id)
        # Check scope before exposing either the result or its expiry.
        require(job is not None, "not_found")
        permission = {
            "status": "status.read",
            "cancel": "operation.cancel",
            "renew": "inference.execute",
        }[query]
        self._scope(principal, job["result"]["target"], permission)
        if job["generation"] != self.state["generation"]:
            require(query == "status", "generation_conflict")
            require(
                "status.read_prior" in self._grant(principal)["capabilities"],
                "forbidden",
            )
        require(not job.get("expired"), "operation_expired")
        return job

    def _effect(self, operation):
        return operation["effect"] if operation["kind"] == "review" else operation

    def _preconditions(self, principal, effect, version):
        kind, ref = effect["kind"], effect["target"]
        self._scope(principal, ref, PERMISSION[kind])
        expected_kind = (
            "instance"
            if kind == "serve"
            else "engine"
            if kind == "engine.install"
            else "artifact"
            if kind == "artifact.acquire"
            else "deployment"
        )
        require(ref["kind"] == expected_kind, "invalid_message")
        if kind in {"engine.install", "artifact.acquire"}:
            require(version == "1.1", "unsupported")
            manifest = effect["manifest"]
            require(manifest["source_id"] == "approved-source", "forbidden")
            require(manifest["storage_handle"] == "managed-cache", "forbidden")
        row = self.state["rows"].get(object_key(ref))
        require(row is None or not row["deleted"], "deleted")
        revision = row["revision"] if row else 0
        require(effect["expected_revision"] == revision, "revision_conflict")
        if row is not None and kind in {"engine.install", "artifact.acquire"}:
            require(
                row.get("manifest_digest") == effect["manifest"]["sha256"],
                "duplicate_conflict",
            )
        if kind not in {"engine.install", "artifact.acquire"}:
            require(row is not None, "not_found")

    def _command(self, principal, message):
        operation = message["operation"]
        effect = self._effect(operation)
        operation_id = message["operation_id"]
        generation = self.state["generation"]
        # Authenticate scope even on duplicates; retained data is not a grant.
        self._scope(principal, effect["target"], PERMISSION[effect["kind"]])
        existing = self.state["jobs"].get(operation_id)
        if existing:
            require(
                (existing["principal"], existing["generation"])
                == (principal, generation),
                "generation_conflict",
            )
            require(existing["digest"] == digest(operation), "duplicate_conflict")
            require(not existing.get("expired"), "operation_expired")
            if existing["result"]["state"] == "rejected":
                raise ProtocolError(existing["result"]["error_code"])
            return existing["result"]
        require(message["budget_ms"] > 0, "deadline_exceeded")
        self._preconditions(principal, effect, message["context"]["version"])
        kind = effect["kind"]
        key = object_key(effect["target"])
        response = {
            "type": "result",
            "operation_id": operation_id,
            "job_id": ident(),
            "state": "succeeded",
            "target": effect["target"],
        }
        if operation["kind"] == "review":
            require(kind != "serve" and "plan_token" not in effect, "invalid_message")
            token = ident()
            self.plans[token] = {
                "principal": principal,
                "generation": generation,
                "digest": digest(effect),
                "expiry": self.clock.now + 30000,
            }
            response["plan_token"] = token
        else:
            if kind != "serve":
                plan = self.plans.get(effect.get("plan_token"))
                bare = {k: v for k, v in effect.items() if k != "plan_token"}
                require(
                    plan is not None
                    and plan["principal"] == principal
                    and plan["generation"] == generation
                    and plan["digest"] == digest(bare)
                    and self.clock.now < plan["expiry"],
                    "invalid_plan",
                )
            if kind == "deployment.launch":
                require(key not in self.state["allocations"], "already_running")
                require(self.safeguard, "overloaded")
                self._increment("admissions")
                self.state["allocations"][key] = operation_id
                response["state"] = "running"
            elif kind == "serve":
                require("deployment:pool" in self.state["allocations"], "not_found")
                require(
                    effect["request_id"] not in self.state["request_ids"],
                    "duplicate_conflict",
                )
                self.state["request_ids"][effect["request_id"]] = operation_id
                response["state"] = "running"
            elif kind == "deployment.stop":
                self._local_stop()
            else:
                require(key not in self.state["allocations"], "already_running")
                row = self.state["rows"].get(key)
                if row is None:
                    row = {"ref": effect["target"], "revision": 0, "deleted": False}
                    self.state["rows"][key] = row
                self._increment("revision", row)
                if kind == "deployment.apply":
                    row["configuration_digest"] = effect["configuration_digest"]
                else:
                    row["manifest_digest"] = effect["manifest"]["sha256"]
                    response["progress"] = {
                        "completed": ["verify", "register"],
                        "unfinished": [],
                        "retained": [effect["target"]],
                    }
                self._increment("inventory_revision")
        self.state["jobs"][operation_id] = {
            "principal": principal,
            "generation": generation,
            "digest": digest(operation),
            "operation": copy.deepcopy(operation),
            "result": response,
        }
        if response["state"] == "running":
            self.timers[operation_id] = {
                "end": self.clock.now + message["budget_ms"],
                "lease": self.clock.now + effect.get("lease_ms", message["budget_ms"]),
                "sequence": 0,
            }
        self._save()
        return response

    def tick(self):
        with self.lock:
            for operation_id, timer in self.timers.items():
                job = self.state["jobs"][operation_id]
                if job["result"]["state"] == "running":
                    if self.clock.now >= min(timer["end"], timer["lease"]):
                        job["result"]["state"] = "stopping"
            self._save()

    def finish(self, operation_id, state="succeeded"):
        """Fake engine evidence, including a completion/cancellation race."""
        with self.lock:
            require(state in TERMINAL | {"uncertain"}, "invalid_message")
            job = self.state["jobs"][operation_id]
            if job["result"]["state"] in TERMINAL:
                return
            job["result"]["state"] = state
            if state in {"cancelled", "failed"}:
                key = object_key(job["result"]["target"])
                if self.state["allocations"].get(key) == operation_id:
                    del self.state["allocations"][key]
            self._save()

    def expire(self, operation_id):
        with self.lock:
            job = self.state["jobs"][operation_id]
            require(job["result"]["state"] in TERMINAL, "invalid_message")
            job["expired"] = True
            self._save()

    def local_edit(self, deleted=False):
        """Explicit local owner edit while the coordinator is disconnected."""
        with self.lock:
            require(
                "deployment:pool" not in self.state["allocations"], "already_running"
            )
            row = self.state["rows"]["deployment:pool"]
            require(not row["deleted"], "deleted")
            self._increment("revision", row)
            self._increment("inventory_revision")
            row["deleted"] = deleted
            row["configuration_digest"] = "b" * 64
            self._save()

    def _local_stop(self):
        self.state["allocations"].clear()
        for job in self.state["jobs"].values():
            if job["operation"]["kind"] in {"serve", "deployment.launch"}:
                if job["result"]["state"] not in TERMINAL:
                    job["result"]["state"] = "failed"

    def local_stop(self):
        with self.lock:
            self._local_stop()
            self._save()

    def stream(self, operation_id, sequence=0):
        job = self.state["jobs"][operation_id]
        require(job["operation"]["kind"] == "serve", "unsupported")
        result = {
            "type": "stream",
            "request_id": job["operation"]["request_id"],
            "sequence": sequence,
        }
        state = job["result"]["state"]
        require(state == "running" or state in TERMINAL | {"uncertain"}, "unsupported")
        result.update(
            {"data": "synthetic"} if state == "running" else {"terminal": state}
        )
        validate(result)
        return result


class ContactLost(Exception):
    """No authoritative acknowledgement; caller must query the original ID."""


class LocalAdapter:
    def __init__(self, node, principal="fleet"):
        self.node, self.principal = node, principal
        self.context = None

    def exchange(self, message):
        return self.node.dispatch(self.principal, copy.deepcopy(message))

    def connect(self, versions=("1.1", "1.0"), features=("core",), node_id=None):
        welcome = self.exchange(
            {
                "type": "hello",
                "node_id": node_id or self.node.node_id,
                "versions": list(versions),
                "required_features": list(features),
            }
        )
        self.context = welcome["context"]
        return welcome

    def command(self, operation, operation_id=None, budget_ms=10000):
        return self.exchange(
            {
                "type": "command",
                "context": self.context,
                "operation_id": operation_id or ident(),
                "correlation_id": "correlation",
                "budget_ms": budget_ms,
                "operation": operation,
            }
        )

    def query(self, kind, operation_id=None, **extra):
        message = {
            "type": kind,
            "context": self.context,
            "correlation_id": "correlation",
            **extra,
        }
        if operation_id is not None:
            message["operation_id"] = operation_id
        return self.exchange(message)

    def reviewed(self, effect):
        result = self.command({"kind": "review", "effect": effect})
        return {**effect, "plan_token": result["plan_token"]}


class RemoteAdapter(LocalAdapter):
    """A simulated link, with independent partition and lost-ACK controls."""

    def __init__(self, node, principal="fleet"):
        super().__init__(node, principal)
        self.partitioned = False
        self.drop_ack = False

    def exchange(self, message):
        if self.partitioned:
            raise ContactLost()
        try:
            result = self.node.dispatch(self.principal, decode(canonical(message)))
        except ProtocolError as error:
            wire = decode(
                canonical(
                    {
                        "type": "error",
                        "code": error.code,
                        "correlation_id": message.get("correlation_id", "negotiation"),
                    }
                )
            )
            raise ProtocolError(wire["code"]) from None
        if self.drop_ack:
            self.drop_ack = False
            raise ContactLost()
        return decode(canonical(result))


class InventoryView:
    def __init__(self, welcome):
        self.node_id = welcome["context"]["node_id"]
        self.generation = welcome["context"]["enrollment_generation"]
        self.grant_digest = welcome["grant_digest"]
        self.snapshot = None

    def accept(self, snapshot):
        validate(snapshot)
        require(snapshot["node_id"] == self.node_id, "identity_mismatch")
        require(
            (snapshot["enrollment_generation"], snapshot["grant_digest"])
            == (self.generation, self.grant_digest),
            "revoked",
        )
        keys = [object_key(row["ref"]) for row in snapshot["rows"]]
        require(len(keys) == len(set(keys)), "invalid_message")
        require(
            all(row["ref"]["node_id"] == self.node_id for row in snapshot["rows"]),
            "identity_mismatch",
        )
        if self.snapshot:
            if snapshot["revision"] < self.snapshot["revision"]:
                return False
            if snapshot["revision"] == self.snapshot["revision"]:
                require(snapshot == self.snapshot, "invalid_message")
                return False
        self.snapshot = copy.deepcopy(snapshot)
        return True


class Fleet:
    def __init__(self):
        self.workers = {}

    def attach(self, adapter):
        node_id = adapter.context["node_id"]
        require(node_id not in self.workers, "identity_mismatch")
        self.workers[node_id] = adapter

    def this_machine(self, node_id):
        return self.workers[node_id]


class StreamWindow:
    """Consumer cursor and bounded unacknowledged data, independent of control."""

    def __init__(self, request_id):
        self.request_id = request_id
        self.sequence = 0
        self.pending = []
        self.terminal = None

    def receive(self, frame):
        validate(frame)
        require(frame["request_id"] == self.request_id, "identity_mismatch")
        require(frame["sequence"] == self.sequence, "invalid_message")
        require(self.terminal is None, "invalid_message")
        if "data" in frame:
            require(len(self.pending) < 32, "overloaded")
            self.pending.append(frame["data"])
        else:
            require(frame["terminal"] in TERMINAL | {"uncertain"}, "invalid_message")
            self.terminal = frame["terminal"]
        self.sequence += 1

    def acknowledge(self):
        self.pending.clear()


class Liveness:
    def __init__(self, context, clock):
        self.context = context
        self.clock = clock
        self.last = None
        self.sequence = 0

    def observe(self, heartbeat):
        validate(heartbeat)
        require(heartbeat["context"] == self.context, "stale_session")
        if heartbeat["sequence"] > self.sequence:
            self.sequence = heartbeat["sequence"]
            self.last = self.clock.now

    @property
    def stale(self):
        return self.last is None or self.clock.now - self.last >= 15000
