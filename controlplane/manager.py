import asyncio
import contextlib
import json
import logging
import math
import re
import shutil
import socket
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import psutil

from . import (
    adapters,
    deployment_sets,
    expert_activity,
    host,
    memory_placement,
    processes,
    resource_history,
    resources,
    runtime_protocol,
    telemetry,
    templates,
    throughput,
)
from .live_feed import LiveFeed
from .schema import Settings
from .store import encode, identity, uid

logger = logging.getLogger("menagerie")

ACTIVE = {"QUEUED", "STARTING", "LOADING", "READY", "DEGRADED", "STOPPING"}
TRANSITIONS = {
    "DRAFT": {"VALIDATING", "STOPPED"},
    "STOPPED": {"VALIDATING"},
    "FAILED": {"VALIDATING", "STOPPED"},
    "ERROR": {"VALIDATING", "STOPPED"},
    "VALIDATING": {"QUEUED", "FAILED", "STOPPED"},
    "QUEUED": {"STARTING", "FAILED", "STOPPING"},
    "STARTING": {"LOADING", "FAILED", "STOPPING"},
    "LOADING": {"READY", "FAILED", "STOPPING"},
    "READY": {"DEGRADED", "STOPPING", "FAILED"},
    "DEGRADED": {"READY", "STOPPING", "FAILED"},
    "STOPPING": {"STOPPED", "FAILED"},
}


class Conflict(ValueError):
    pass


def redact(text):
    text = re.sub(
        r"(?i)(bearer\s+|(?:api[_-]?key|token|authorization)[=:]\s*)[^\s,;]+",
        r"\1[REDACTED]",
        text,
    )
    return re.sub(r"\bhf_[a-zA-Z0-9]+\b", "[REDACTED]", text)


class Manager:
    def __init__(self, store):
        self.store = store
        self.lock = asyncio.Lock()
        self.processes = {}
        self.inflight = {}
        self.request_sequence = 0
        self.request_started_at = {}
        self.worker_placements = {}
        self.expert_reports = {}
        self.sample_interval = 2
        self.slot_samples = {}
        self.slot_throughput = {}
        self.decode_trends = throughput.DecodeTrends()
        self.live_feed = LiveFeed()
        self.draining = {}
        self.member_unloading: set[str] = set()
        self.apply_holds = set()
        self._review_active_ports: dict[str, int] | None = None
        self.waiting = 0
        self.waiting_by_model: dict[str, int] = {}
        self.router_start_targets: dict[str, str] = {}
        self.last_use = {}
        self.tasks = set()
        self.host = {"gpus": [], "errors": ["Collecting hardware baseline"]}
        self.last_gpu_snapshot = None
        self.hardware_probe_error = None
        self.gpu_indices = {}
        # Registry and runtime work use the default worker pool. Dedicated,
        # single-worker probes preserve cadence and psutil CPU sample identity.
        self.hardware_worker = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="menagerie-hardware"
        )
        self.gpu_process_worker = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="menagerie-gpu-processes"
        )
        self.client = httpx.AsyncClient(
            trust_env=False,
            timeout=httpx.Timeout(1800, connect=5),
            limits=httpx.Limits(max_connections=128),
        )
        self.stopping = False
        self.file_lock = None
        self.loop_task = None
        self.was_pressure = False
        self.verified_artifacts = {}
        self.request_changed = asyncio.Event()
        self.collector = {
            "consecutive_errors": 0,
            "last_error": None,
            "last_error_at": None,
        }

    def unit(self, ident):
        unit = deployment_sets.unit_for(self.store, ident)
        if unit is None:
            raise KeyError(f"Unknown deployment: {ident}")
        return unit

    def runtime_port(self, deployment):
        unit = self.unit(deployment["id"])
        return unit["port"] if unit.get("engine_pool") else deployment["port"]

    def unit_busy(self, unit):
        return any(self.inflight.get(i, 0) for i in unit["member_ids"])

    async def wait_for_requests(self):
        # Call only after releasing the admission lock: an in-flight model may
        # need to call another member before its own request can finish.
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(self.request_changed.wait(), 1)

    def unit_gpu_memory(self, unit):
        gpus = self.host.get("gpus", [])
        freed = {}
        for d in unit["members"]:
            if d["state"] in ACTIVE:
                metrics = self.host.get("deployments", {}).get(d["id"], {})
                by_device = metrics.get("gpu_by_device_mib")
                if by_device is None and len(gpus) == 1:
                    by_device = {str(gpus[0]["index"]): metrics.get("gpu_mib")}
                for index, measured in (by_device or {}).items():
                    if measured is not None:
                        gpu_index = int(index)
                        freed[gpu_index] = freed.get(gpu_index, 0) + measured
        return freed

    def automatic_stops(self, ids):
        selected = deployment_sets.expand(self.store, ids)
        if not selected:
            return []
        priority = min(self.unit(i)["priority"] for i in selected)
        new = [
            d
            for i in selected
            if (d := self.store.get("deployment", i))["state"] not in ACTIVE
        ]
        headroom = self.settings()["gpu_headroom_mib"]
        gpus = self.host.get("gpus", [])
        deficits = {}
        for gpu in gpus:
            pending = [
                d
                for d in new
                if d["gpu"] in (None, gpu["index"])
                and str(d["profile_snapshot"]["config"].get("gpu-layers", "all")) != "0"
            ]
            if not pending or gpu.get("free_mib") is None:
                continue
            # Missing model estimates must not hide a measured reserve deficit.
            needed = sum(self.estimate(d)["peak_mib"] or 0 for d in pending)
            deficits[gpu["index"]] = max(0, needed + headroom - gpu["free_mib"])
        if not any(deficits.values()):
            return []
        candidates = [
            u
            for u in deployment_sets.units(self.store)
            if not set(u["member_ids"]) & set(selected)
            and u["residency"] != "pinned"
            and u["allow_eviction"]
            and u["priority"] <= priority
            and any(d["state"] in ACTIVE for d in u["members"])
        ]
        candidates.sort(
            key=lambda u: (self.unit_busy(u), u["priority"], self.unit_last_use(u))
        )
        stops = []
        for unit in candidates:
            freed = self.unit_gpu_memory(unit)
            if any(
                deficits.get(gpu, 0) > 0 and amount > 0 for gpu, amount in freed.items()
            ):
                stops.extend(unit["member_ids"])
                for gpu, amount in freed.items():
                    deficits[gpu] = max(0, deficits.get(gpu, 0) - amount)
        return stops

    def plan(self, ids):
        return self.validate(ids, self.automatic_stops(ids))

    async def apply_desired(self, ident, progress, mode="idle"):
        from . import apply_ops, model_setup
        from . import queued_apply as qa

        held = False
        rollback = qa.ApplyState.ROLLODBACK_UNKNOWN
        rollback_note = ""
        try:
            while True:
                async with self.lock:
                    op = apply_ops.find_op(self.store, ident)
                    if not op or op.state != qa.ApplyState.QUEUED:
                        raise Conflict("Scheduled apply was cancelled")
                    if time.time() >= op.drain_deadline:
                        apply_ops.expire(self.store, ident)
                        raise Conflict(
                            "Timed out waiting for active requests; changes remain pending"
                        )
                    plan = model_setup.plan(self, ident)
                    if (
                        plan["plan_token"] != op.token
                        or plan["scope_fingerprint"] != op.scope_fingerprint
                    ):
                        raise Conflict(
                            "The affected configuration changed; review again"
                        )
                    if plan["errors"]:
                        raise Conflict("; ".join(plan["errors"]))
                    self.apply_holds.add(ident)
                    held = True
                    unit = self.unit(ident)
                    if mode == "reload" and self.unit_busy(unit):
                        raise Conflict(
                            "Pool started serving requests; choose When Idle or confirm Reload Now"
                        )
                    loaded = any(m["state"] in ACTIVE for m in unit["members"])
                    if mode == "apply" and loaded:
                        raise Conflict(
                            "Pool is now loaded; review a reload before applying"
                        )
                    if (mode == "now" or not self.unit_busy(unit)) and not any(
                        self.inflight.get(i, 0) for i in plan["stops"]
                    ):
                        apply_ops.save_op(
                            self.store, op._move_to(qa.ApplyState.APPLYING)
                        )
                        progress("Applying changes…")
                        snap = model_setup.desired(self.store, ident)
                        original = model_setup.snapshot(self.store, unit)
                        self.store.put("apply_recovery", original)
                        try:
                            await self._stop_unit_locked(
                                ident,
                                "Reviewed configuration update",
                                force=mode == "now",
                            )
                            with self.store.transaction() as c:
                                model_setup.install(self.store, snap, c)
                            self.apply_holds.discard(ident)
                            updated = self.unit(ident)
                            if (
                                loaded
                                and updated["enabled"]
                                and any(m["enabled"] for m in updated["members"])
                            ):
                                await self._activate_locked(
                                    updated["member_ids"],
                                    authorized_stops=plan["stops"],
                                )
                                if not all(
                                    m["state"] == "READY"
                                    for m in self.unit(ident)["members"]
                                ):
                                    raise Conflict("Runtime did not become ready")
                        except BaseException:
                            await self._stop_unit_locked(
                                ident, "Failed apply cleanup", force=mode == "now"
                            )
                            with self.store.transaction() as c:
                                model_setup.install(self.store, original, c)
                            self.store.delete("apply_recovery", ident)
                            rollback_note = (
                                " Previous configuration restored; runtime is stopped."
                            )
                            if (
                                any(m["state"] in ACTIVE for m in unit["members"])
                                and not self.stopping
                            ):
                                try:
                                    self.apply_holds.discard(ident)
                                    await self._activate_locked(
                                        unit["member_ids"], authorized_stops=[]
                                    )
                                    rollback = qa.ApplyState.ROLLODBACK_SUCCEEDED
                                    rollback_note = " Previous runtime configuration restored; model caches may need reloading."
                                except Exception as restore_error:
                                    rollback_note += (
                                        " Restoration could not start: "
                                        + redact(str(restore_error))
                                    )
                            raise
                        with self.store.transaction() as c:
                            self.store.delete("apply_recovery", ident, c)
                            self.store.delete("desired", ident, c)
                            apply_ops.record_applied(self.store, self.unit(ident), c=c)
                        return {"state": "applied"}
                    progress("Waiting for active requests to finish…")
                    self.request_changed.clear()
                try:
                    await asyncio.wait_for(
                        self.request_changed.wait(),
                        max(0.01, op.drain_deadline - time.time()),
                    )
                except TimeoutError:
                    continue
        except BaseException as exc:
            op = apply_ops.find_op(self.store, ident)
            if op and op.state in qa.ApplyState.IN_FLIGHT:
                apply_ops.complete_apply(
                    self.store,
                    self.unit(ident),
                    error=(redact(str(exc)) or "Application interrupted")
                    + rollback_note,
                )
                apply_ops.save_op(
                    self.store,
                    apply_ops.find_op(self.store, ident)._with(rolled_back=rollback),
                )
            raise
        finally:
            if held:
                self.apply_holds.discard(ident)
                self.request_changed.set()

    def unit_last_use(self, unit):
        return max(
            self.last_use.setdefault(i, time.monotonic()) for i in unit["member_ids"]
        )

    async def _stop_unit_locked(self, ident, reason, force=False):
        unit = self.unit(ident)
        if self.unit_busy(unit) and not force:
            raise Conflict(
                "Deployment has active requests; let them finish before unloading"
            )
        for i in reversed(unit["member_ids"]):
            await self._stop(i, reason, force=force)

    def settings(self):
        try:
            return Settings.model_validate(
                {
                    k: v
                    for k, v in self.store.get("settings", "host").items()
                    if k not in {"id", "revision"}
                }
            ).model_dump()
        except KeyError:
            return Settings().model_dump()

    def spawn(self, coro):
        task = asyncio.create_task(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    def transition(self, ident, state, reason=None, **extra):
        from .activity import operation_id

        with self.store.transaction() as c:
            d = self.store.get("deployment", ident, c)
            if state != d["state"] and state not in TRANSITIONS.get(d["state"], set()):
                raise Conflict(f"Invalid transition {d['state']} → {state}")
            old = d["state"]
            correlation = operation_id.get() or (
                uid()
                if (
                    state in {"VALIDATING", "STOPPING"}
                    and state != old
                    or old in {"READY", "DEGRADED"}
                    and state in {"READY", "DEGRADED", "FAILED"}
                    and state != old
                )
                else d.get("operation_id") or uid()
            )
            d.update(
                extra,
                state=state,
                state_since=time.time(),
                failure_reason=reason,
                operation_id=correlation,
            )
            self.store.put("deployment", d, historical=False, c=c)
            self.store.event(
                "state",
                {
                    "from": old,
                    "to": state,
                    "reason": reason,
                    "operation_id": correlation,
                    "session_id": d.get("session_id"),
                    "name": d["name"],
                },
                ident,
                c,
            )
        self.live_feed.observe(ident, time.monotonic())
        if state == "READY":
            # The runtime has now picked up the stored configuration. Record
            # it as the *applied* reference so any pending desired/applied
            # delta is resolved (the running process matches the current
            # config). Best-effort: it must never block a lifecycle transition.
            try:
                from .apply_ops import record_applied

                unit = deployment_sets.unit_for(self.store, ident)
                from .model_setup import desired

                if not desired(self.store, unit["id"]) and all(
                    m["state"] == "READY" for m in unit["members"]
                ):
                    record_applied(self.store, unit)
            except Exception:
                pass
        return d

    def owned(self, d):
        return processes.owned(d)

    async def start(self):
        self.file_lock = host.lock_file(self.store.root / "daemon.lock")
        await self.collect_hardware()
        # Recover from an interrupted previous run: every in-flight queued
        # apply becomes FAILED (never Applied) and must be re-reviewed.
        from .apply_ops import reconcile_all

        reconcile_all(self.store)
        for record in self.store.list("downloaded_file"):
            if record.get("status") == "downloading":
                self.store.put(
                    "downloaded_file",
                    record
                    | {
                        "status": "failed",
                        "error": "Daemon restarted during download; retry to resume cached bytes",
                    },
                )
        from . import model_setup

        for recovery in self.store.list("apply_recovery"):
            await self._stop_unit_locked(
                recovery["id"], "Interrupted configuration apply", force=True
            )
            with self.store.transaction() as c:
                model_setup.install(self.store, recovery, c)
                self.store.delete("apply_recovery", recovery["id"], c)
        for d in self.store.list("deployment"):
            if d["state"] in ACTIVE | {"VALIDATING"}:
                if self.owned(d) and d["state"] in {"READY", "DEGRADED"}:
                    ready = await self.ready(d)
                    self.transition(
                        d["id"],
                        "READY" if ready else "DEGRADED",
                        None if ready else "Reconciled process is not ready",
                    )
                else:
                    runtime = self.store.get(
                        "runtime", d["profile_snapshot"]["runtime_id"]
                    )
                    if self.owned(d) or runtime["execution_kind"] != "native":
                        await self._terminate(d)
                    self.transition(
                        d["id"],
                        "FAILED",
                        "Daemon interrupted; incomplete launch not replayed",
                        reservation_active=0,
                        pid=None,
                    )
                    self.finish_session(d, "interrupted")
        self.loop_task = asyncio.create_task(self.monitor())
        resume = [
            i
            for unit in deployment_sets.units(self.store)
            if unit["residency"] == "pinned"
            and any(d.get("resume_on_boot") for d in unit["members"])
            and any(d["state"] not in ACTIVE for d in unit["members"])
            for i in unit["member_ids"]
        ]
        if resume:

            async def restore_pinned():
                try:
                    await self.activate(resume)
                except Exception as exc:
                    self.store.event(
                        "recovery_required",
                        {"error": redact(str(exc)), "deployments": resume},
                    )

            self.spawn(restore_pinned())

    async def close(self, *, record_stop=False, before_release=None):
        self.stopping = True
        try:
            if self.loop_task:
                self.loop_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await self.loop_task
            for task in list(self.tasks):
                task.cancel()
            if self.tasks:
                await asyncio.gather(*self.tasks, return_exceptions=True)
            # Graceful daemon stop owns its children. Unclean restarts reconcile by PID identity.
            async with self.lock:
                for d in self.store.list("deployment"):
                    if d["state"] in ACTIVE:
                        resume = d["residency"] == "pinned" and d["state"] in {
                            "READY",
                            "DEGRADED",
                        }
                        await self._stop(d["id"], "Daemon shutdown", force=True)
                        if resume:
                            saved = self.store.get("deployment", d["id"])
                            self.store.put(
                                "deployment",
                                saved | {"resume_on_boot": True},
                                historical=False,
                            )
            await self.client.aclose()
            if before_release:
                before_release()
            # Keep the instance lock until this durable
            # record is committed, so the next ready row cannot overtake it.
            if record_stop and self.file_lock:
                self.store.daemon_stopped()
        finally:
            self.hardware_worker.shutdown(wait=False, cancel_futures=True)
            self.gpu_process_worker.shutdown(wait=False, cancel_futures=True)
            if self.file_lock:
                self.file_lock.close()
                self.file_lock = None

    def estimate(self, d):
        p = d["profile_snapshot"]
        a = self.store.get("artifact", p["artifact_id"])
        runtime = self.store.get("runtime", p["runtime_id"])
        fingerprint = resources.profile_hash(p, a, runtime, d.get("gpu", 0))
        measured = [
            s
            for s in resource_history.retained(self.store, self.settings())
            if resources.run_profile_hash(s) == fingerprint
            and not s.get("pool_aggregate")
        ]
        result = resources.estimate(a, p["config"], measured)
        observation = adapters.runtime_protocol.observation(self.store, d) or {}
        memory = observation.get("memory") or {}
        stage = "effective" if memory.get("effective") else "min"
        native = memory.get(stage)
        if result["basis"] != "observed" and native and native.get("devices"):
            devices = native["devices"]
            if all(
                all(type(device.get(k)) is int for k in ("model", "context", "compute"))
                for device in devices
            ):
                result.update(
                    peak_mib=sum(
                        sum(device[k] for k in ("model", "context", "compute"))
                        for device in devices
                        if device["kind"] == "device"
                    )
                    / 1048576,
                    ram_mib=sum(
                        sum(device[k] for k in ("model", "context", "compute"))
                        for device in devices
                        if device["kind"] == "host"
                    )
                    / 1048576
                    if any(device["kind"] == "host" for device in devices)
                    else None,
                    basis="engine",
                    components=None,
                    provenance=f"Runtime {stage} allocation report in bytes; not a process peak or fit guarantee. Projectors may be omitted.",
                )
        return result | {"profile_hash": fingerprint}

    def _active_serving_ports(self):
        ports = {}
        for unit in deployment_sets.units(self.store):
            pooled = unit.get("engine_pool")
            for member in unit["members"]:
                if member["state"] not in ACTIVE:
                    continue
                owner = unit if pooled else member
                if (port := owner.get("port")) is not None:
                    ports[owner["id"]] = port
        return ports

    def validate(self, ids, authorized_stops=None):
        duplicates = len(set(ids)) != len(ids)
        ids = deployment_sets.expand(self.store, ids)
        authorized_stops = deployment_sets.expand(self.store, authorized_stops or [])
        errors, warnings, estimates = [], [], {}
        all_d = self.store.list("deployment")
        selected = [self.store.get("deployment", i) for i in ids]
        from . import runtime_pool

        for unit in deployment_sets.units(self.store):
            if set(unit["member_ids"]) & set(ids):
                errors.extend(runtime_pool.validate(unit, self.store))
        if duplicates:
            errors.append("Duplicate models in deployment")
        if set(ids) & set(authorized_stops):
            errors.append("A deployment cannot be started and stopped in the same plan")
        for i in authorized_stops:
            self.store.get("deployment", i)
            if self.inflight.get(i, 0):
                warnings.append(
                    f"{self.store.get('deployment', i)['name']}: waiting for active requests to finish"
                )
        aliases = [d["alias"] for d in all_d]
        # A serving port may belong to only one unit; pooled members share the
        # pool's port, so track it per unit and probe it once. A port that is
        # already served by the unit's own process is never re-probed.
        port_owner = {}
        checked_ports = set()
        active_ports = self._review_active_ports
        if active_ports is None:
            active_ports = self._active_serving_ports()
        for d in selected:
            unit = self.unit(d["id"])
            if not d["enabled"] and not unit.get("engine_pool"):
                errors.append(f"{d['alias']} is disabled")
            port = self.runtime_port(d)
            if aliases.count(d["alias"]) > 1:
                errors.append(f"Duplicate alias: {d['alias']}")
            if port is not None:
                if port in port_owner and port_owner[port] != unit["id"]:
                    errors.append(
                        f"Duplicate port {port}: two units claim the same serving port"
                    )
                else:
                    port_owner.setdefault(port, unit["id"])
            p = d["profile_snapshot"]
            a, r = (
                self.store.get("artifact", p["artifact_id"]),
                self.store.get("runtime", p["runtime_id"]),
            )
            selection = templates.effective_selection(d, a, self.store)
            errors += [
                f"{d['alias']}: {e}"
                for e in adapters.validate_profile(p, a, r, selection)
            ]
            if a.get("storage_missing"):
                errors.append(f"Re-download model files from Models: {a['name']}")
            elif not Path(a["local_path"]).exists():
                errors.append(f"Missing artifact: {a['name']}")
            elif shards := (a.get("metadata", {}).get("shards") or []):
                if len(shards) < 2 or any(
                    not Path(s["path"]).is_file()
                    or Path(s["path"]).stat().st_size != s["size"]
                    for s in shards
                ):
                    errors.append(
                        f"Artifact shard set changed: {a['name']}; re-import before launch"
                    )
            elif (
                Path(a["local_path"]).is_file()
                and Path(a["local_path"]).stat().st_size != a["size_bytes"]
            ):
                errors.append(
                    f"Artifact size changed: {a['name']}; re-import before launch"
                )
            for key in (
                "mmproj",
                "spec-draft-model",
                "model-draft",
                "chat-template-file",
            ):
                if (
                    p["config"].get(key)
                    and not Path(p["config"][key]).expanduser().is_file()
                ):
                    errors.append(f"Missing auxiliary artifact for {d['alias']}: {key}")
            owner = unit if unit.get("engine_pool") else d
            if (
                port is not None
                and port not in checked_ports
                and active_ports.get(owner["id"]) != port
            ):
                checked_ports.add(port)
                with socket.socket() as sock:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    try:
                        sock.bind(("127.0.0.1", port))
                    except OSError:
                        errors.append(f"Port {port} is already occupied")
            est = self.estimate(d)
            estimates[d["id"]] = est
        settings = self.settings()
        if shutil.disk_usage(self.store.root).free < 128 * 1024 * 1024:
            errors.append(
                "Insufficient registry/log disk capacity (128 MiB reserve required)"
            )
        for gpu in self.host.get("gpus", []):
            new = [
                d
                for d in selected
                if d["gpu"] in (None, gpu["index"]) and d["state"] not in ACTIVE
            ]
            needed = sum(estimates[d["id"]]["peak_mib"] or 0 for d in new)
            if (
                gpu.get("free_mib") is not None
                and needed > gpu["free_mib"] - settings["gpu_headroom_mib"]
                and not authorized_stops
            ):
                warnings.append(
                    f"GPU {gpu['index']}: {(needed - gpu['free_mib'] + settings['gpu_headroom_mib']) / 1024:.1f} GiB over budget"
                )
            if (
                gpu.get("free_mib") is not None
                and gpu["free_mib"] < settings["gpu_headroom_mib"]
                and not authorized_stops
            ):
                errors.append("GPU below desktop headroom gate")
                protected = [
                    unit["name"]
                    for unit in deployment_sets.units(self.store)
                    if not set(unit["member_ids"]) & set(ids)
                    and any(d["state"] in ACTIVE for d in unit["members"])
                    and not self.unit_busy(unit)
                    and (not unit["allow_eviction"] or unit["residency"] == "pinned")
                    and self.unit_gpu_memory(unit).get(gpu["index"], 0) > 0
                ]
                if protected:
                    names = ", ".join(protected)
                    errors.append(
                        f"GPU {gpu['index']} has idle deployments protected from automatic unloading: "
                        f"{names}. Unload them manually to free memory or review their residency policy."
                    )
        if any(
            str(d["profile_snapshot"]["config"].get("gpu-layers", "all")) != "0"
            and d["gpu"] is not None
            and d["gpu"] not in [g["index"] for g in self.host.get("gpus", [])]
            for d in selected
        ):
            warnings.append(
                "Selected GPU telemetry unavailable; memory accounting is unavailable"
            )
        if (
            self.host.get("ram_available_mib") is not None
            and self.host["ram_available_mib"] < settings["ram_headroom_mib"]
        ):
            errors.append("Host below RAM headroom gate")
        ram = [
            estimates[d["id"]]["ram_mib"] for d in selected if d["state"] not in ACTIVE
        ]
        if (
            all(v is not None for v in ram)
            and self.host.get("ram_available_mib") is not None
        ):
            over = (
                sum(ram) - self.host["ram_available_mib"] + settings["ram_headroom_mib"]
            )
            if over > 0:
                warnings.append(f"System RAM: {over / 1024:.1f} GiB over budget")
        plan = {
            "deployments": [
                {
                    "id": d["id"],
                    "profile": identity(d["profile_snapshot"]),
                    "revision": d["revision"],
                }
                for d in selected
            ],
            "authorized_stops": [
                {"id": i, "revision": self.store.get("deployment", i)["revision"]}
                for i in authorized_stops
            ],
            "units": [
                {"id": u["id"], "revision": u["revision"]}
                for u in deployment_sets.units(self.store)
                if set(u["member_ids"]) & set(ids + authorized_stops)
            ],
        }
        return {
            "errors": errors,
            "warnings": warnings,
            "estimates": estimates,
            "resources": resources.preview(
                self,
                [
                    {
                        "name": d["name"],
                        "gpu": d["gpu"],
                        "configuration": d["profile_snapshot"],
                    }
                    for d in selected
                    if d["state"] not in ACTIVE
                ],
            ),
            "stops": authorized_stops,
            "plan_token": identity(plan),
            "impact": "Stops lose KV caches. Failed replacement launches attempt to restore stopped deployments.",
        }

    async def activate(
        self,
        ids,
        override=False,
        authorized_stops=None,
        token=None,
        *,
        model_target=None,
        load_step=None,
    ):
        if not ids or len(set(ids)) != len(ids):
            raise Conflict("Select distinct models or deployments to load")
        timeout = max(self.unit(i)["queue_timeout"] for i in ids)
        try:
            async with asyncio.timeout(timeout):
                while True:
                    async with self.lock:
                        expanded = deployment_sets.expand(self.store, ids)
                        stops = (
                            self.automatic_stops(expanded)
                            if authorized_stops is None
                            else deployment_sets.expand(self.store, authorized_stops)
                        )
                        if not any(self.inflight.get(i, 0) for i in stops):
                            return await self._activate_locked(
                                expanded,
                                override,
                                stops,
                                token,
                                model_target=model_target,
                                load_step=load_step,
                            )
                        self.request_changed.clear()
                    await self.wait_for_requests()
        except TimeoutError as exc:
            raise Conflict(
                "Timed out waiting for deployment capacity or active requests"
            ) from exc

    async def load_model(self, ident, token, step=None):
        """Explicit residency request; router readiness alone is not completion."""
        if not self.store.get("deployment", ident)["enabled"]:
            raise Conflict("Make this model available before loading")
        async with self.lock:
            if ident in self.member_unloading:
                raise Conflict("Model is unloading; retry after it finishes")
        await self.activate([ident], token=token, model_target=ident, load_step=step)
        async with self.lock:
            if ident in self.member_unloading:
                raise Conflict("Model is unloading; retry after it finishes")
            unit = self.unit(ident)
            if unit["id"] in self.apply_holds or self.draining.get(unit["id"]):
                raise Conflict("Runtime is changing; review again")
            d = self.store.get("deployment", ident)
            self.inflight[ident] = self.inflight.get(ident, 0) + 1
            self.live_feed.notify(ident, "activity")
        try:
            async with asyncio.timeout(unit["queue_timeout"]):
                if unit.get("engine_pool"):
                    if step:
                        step("Loading model weights")
                    response = await self.client.post(
                        f"http://127.0.0.1:{self.runtime_port(d)}/models/load",
                        json={"model": d["alias"]},
                        timeout=unit["queue_timeout"],
                    )
                    response.raise_for_status()
                while True:
                    ready = await self.ready(d)
                    observation = adapters.runtime_protocol.observation(self.store, d)
                    if ready and (observation or {}).get("residency") == "resident":
                        if step and unit.get("engine_pool"):
                            step("Model loaded")
                        return {"model_id": ident, "residency": "resident"}
                    if ready and not unit.get("engine_pool") and observation is None:
                        return {"model_id": ident, "residency": "resident"}
                    await asyncio.sleep(0.25)
        finally:
            async with self.lock:
                self.inflight[ident] = max(0, self.inflight.get(ident, 1) - 1)
                self.live_feed.notify(ident, "activity")
                self.request_changed.set()

    async def unload_model(self, ident, progress=None):
        """Evict one model through the router; keep the runtime and catalog."""
        async with self.lock:
            unit = self.unit(ident)
            if not unit.get("engine_pool"):
                raise Conflict(
                    "This engine cannot unload models separately from its runtime"
                )
            key = unit["id"]
            if (
                ident in self.member_unloading
                or key in self.apply_holds
                or self.draining.get(key)
                or self.stopping
            ):
                raise Conflict("The model or its runtime is already changing")
            d = self.store.get("deployment", ident)
            if d["state"] != "READY":
                raise Conflict("Start the runtime before unloading a model")
            self.member_unloading.add(ident)
            self.live_feed.notify(ident, "activity")
        try:
            async with asyncio.timeout(unit["queue_timeout"]):
                while True:
                    async with self.lock:
                        current = self.store.get("deployment", ident)
                        if (
                            current["state"] != "READY"
                            or current.get("session_id") != d.get("session_id")
                            or self.unit(ident)["id"] != key
                            or self.stopping
                            or key in self.apply_holds
                            or self.draining.get(key)
                        ):
                            raise Conflict(
                                "The runtime changed before unloading the model"
                            )
                        if not self.inflight.get(ident):
                            # Reserve an operation slot so an idle-only runtime
                            # stop or configuration change cannot race eviction.
                            self.inflight[ident] = 1
                            break
                        self.request_changed.clear()
                    if progress:
                        progress("Waiting for this model's active requests")
                    await self.wait_for_requests()
                try:
                    if progress:
                        progress("Unloading model weights")
                    member = current | {
                        "alias": self._applied_alias(current) or current["alias"]
                    }
                    if await self._model_unloaded(member):
                        return {"model_id": ident, "residency": "unloaded"}
                    try:
                        response = await self.client.post(
                            f"http://127.0.0.1:{unit['port']}/models/unload",
                            json={"model": member["alias"]},
                            timeout=unit["queue_timeout"],
                        )
                        response.raise_for_status()
                    except httpx.HTTPError as exc:
                        raise Conflict(
                            "The engine could not unload this model. The runtime was not stopped."
                        ) from exc
                    while not await self._model_unloaded(member):
                        observed = self.store.get("deployment", ident)
                        if observed["state"] != "READY" or observed.get(
                            "session_id"
                        ) != d.get("session_id"):
                            raise Conflict(
                                "The runtime changed while unloading the model"
                            )
                        await asyncio.sleep(0.25)
                    return {"model_id": ident, "residency": "unloaded"}
                finally:
                    async with self.lock:
                        self.inflight[ident] = max(0, self.inflight.get(ident, 1) - 1)
        except TimeoutError as exc:
            raise Conflict("Timed out waiting for this model to unload") from exc
        finally:
            async with self.lock:
                self.member_unloading.discard(ident)
                self.live_feed.notify(ident, "activity")
                self.request_changed.set()

    async def _model_unloaded(self, member):
        if not await self.ready(member):
            return False
        facts = adapters.runtime_protocol.observation(self.store, member) or {}
        return facts.get("residency") == "unloaded"

    async def _activate_locked(
        self,
        ids,
        override=False,
        authorized_stops=None,
        token=None,
        *,
        model_target=None,
        load_step=None,
    ):
        # Every caller owns self.lock, including request admission. No request
        # can slip between selecting victims and reserving its member slot.
        if self.stopping:
            raise Conflict("Daemon is shutting down")
        if any(
            self.draining.get(self.unit(ident)["id"])
            or self.unit(ident)["id"] in self.apply_holds
            for ident in ids
        ):
            raise Conflict("Deployment is unloading; retry after it finishes")
        check = self.validate(ids, authorized_stops)
        if token and token != check["plan_token"]:
            raise Conflict("Launch plan changed; validate again")
        if check["errors"]:
            raise Conflict("; ".join(check["errors"]))
        if any(self.inflight.get(i, 0) for i in authorized_stops or []):
            raise Conflict("Deployment has active requests")
        # An empty pool has nothing to start and nothing to stop.
        if not ids:
            return {"started": [], "stopped": []}
        stopped, started = [], []
        unit = self.unit(ids[0])

        def _member(ident):
            d = self.store.get("deployment", ident)
            p = d["profile_snapshot"]
            return {
                **d,
                "artifact_identity": self.store.get("artifact", p["artifact_id"]),
                "runtime_identity": self.store.get("runtime", p["runtime_id"]),
            }

        activation = self.store.put(
            "activation",
            {
                "id": uid(),
                "deployment_id": unit["id"],
                "deployment_name": unit["name"],
                "deployment_policy": {k: unit[k] for k in deployment_sets.POLICY_KEYS},
                "pool_configuration": {
                    k: unit.get(k)
                    for k in ("engine_pool", "runtime_id", "gpu", "max_loaded")
                },
                "started_at": time.time(),
                "deployments": [_member(i) for i in ids],
                "authorized_stops": authorized_stops or [],
                "plan": check,
                "state": "STARTING",
            },
        )
        from .activity import operation_id

        operation_token = operation_id.set(operation_id.get() or activation["id"])
        track_target = unit.get("engine_pool") and model_target in unit["member_ids"]
        if track_target:
            self.router_start_targets[unit["id"]] = model_target
        try:
            for i in authorized_stops or []:
                d = self.store.get("deployment", i)
                if d["state"] in ACTIVE:
                    stopped.append(i)
                    await self._stop(i, "Authorized deployment switch")
            if stopped:
                from .activity import pressure_conditions

                # The launch safety gate must not reject the next runtime on
                # the same measurements that prompted an authorized unload.
                # The host monitor may not have sampled since then.
                settings = self.settings()
                if pressure_conditions(self.host, settings):
                    sample, indices = await self.read_hardware()
                    if sample["ts"] >= self.host.get("ts", 0):
                        fresh = {gpu["index"]: gpu for gpu in sample.get("gpus", [])}
                        old = {gpu["index"]: gpu for gpu in self.host.get("gpus", [])}
                        # Retain a known reading when the refreshed device
                        # is missing or could not report free memory.
                        sample["gpus"] = [
                            {
                                **old.get(index, {}),
                                **{
                                    key: value
                                    for key, value in fresh.get(index, {}).items()
                                    if value is not None
                                },
                            }
                            for index in sorted(old.keys() | fresh.keys())
                        ]
                        self.publish_hardware(sample, indices)
            # Commit lifecycle ownership before any launch side effect; no memory reservation.
            with self.store.transaction() as c:
                for i in ids:
                    d = self.store.get("deployment", i, c)
                    if d["state"] == "READY":
                        continue
                    if d["state"] in ACTIVE:
                        raise Conflict(f"{d['alias']} is already transitioning")
                    self.store.event(
                        "state",
                        {
                            "from": d["state"],
                            "to": "VALIDATING",
                            "operation_id": operation_id.get(),
                            "name": d["name"],
                        },
                        i,
                        c,
                    )
                    d.update(
                        state="QUEUED",
                        session_id=None,
                        failure_reason=None,
                        operation_id=operation_id.get(),
                    )
                    self.store.put("deployment", d, historical=False, c=c)
                    self.store.event(
                        "state",
                        {
                            "from": "VALIDATING",
                            "to": "QUEUED",
                            "operation_id": operation_id.get(),
                            "name": d["name"],
                        },
                        i,
                        c,
                    )
                    started.append(i)
            if load_step and unit.get("engine_pool") and started:
                load_step("Starting shared runtime")
            for i in started:
                await self._start(i, activation["id"])
        except BaseException as exc:
            self.store.put(
                "activation",
                activation
                | {
                    "state": "FAILED",
                    "error": redact(str(exc)),
                    "ended_at": time.time(),
                },
                historical=False,
            )
            for i in reversed(started):
                await self._stop(i, "Launch rollback", force=True)
                self.finish_session(
                    self.store.get("deployment", i), "failed", redact(str(exc))
                )
                self.transition(i, "VALIDATING")
                self.transition(i, "FAILED", redact(str(exc)))
            for i in stopped:
                try:
                    await self._stop(i, "Restoration cleanup", force=True)
                    self.transition(i, "VALIDATING")
                    self.transition(
                        i,
                        "QUEUED",
                        session_id=None,
                    )
                    await self._start(i)
                except Exception as restore_error:
                    await self._stop(i, "Restoration failed", force=True)
                    self.store.event(
                        "recovery_required", {"error": redact(str(restore_error))}, i
                    )
            raise
        finally:
            if track_target:
                self.router_start_targets.pop(unit["id"], None)
            operation_id.reset(operation_token)
        self.store.put(
            "activation",
            activation | {"state": "SUCCEEDED", "ended_at": time.time()},
            historical=False,
        )
        return {"started": started, "stopped": stopped}

    async def _start(self, ident, activation_id=None):
        d = self.store.get("deployment", ident)
        p = d["profile_snapshot"]
        a, r = (
            self.store.get("artifact", p["artifact_id"]),
            self.store.get("runtime", p["runtime_id"]),
        )
        folder = self.store.root / "deployments" / ident
        folder.mkdir(parents=True, exist_ok=True)
        spec = adapters.launch_spec(d, p, a, r, folder, self.store)
        unit = self.unit(ident)
        pool_owner = (
            unit["members"][0] if unit.get("engine_pool") and unit["members"] else None
        )
        if pool_owner:
            from . import runtime_pool

            errors = runtime_pool.validate(unit, self.store)
            if errors:
                raise Conflict("; ".join(errors))
            spec = runtime_pool.launch_spec(
                unit, self.store, spec, self.settings(), ident
            )
        artifact_path = Path(a["local_path"])
        if a.get("sha256") and artifact_path.is_file():
            stat = artifact_path.stat()
            signature = (
                str(artifact_path),
                stat.st_dev,
                stat.st_ino,
                stat.st_size,
                stat.st_mtime_ns,
                stat.st_ctime_ns,
            )
            digest = self.verified_artifacts.get(signature)
            if digest is None:
                digest = await asyncio.to_thread(adapters.file_hash, artifact_path)
                self.verified_artifacts[signature] = digest
            if digest != a["sha256"]:
                raise Conflict(
                    "Model artifact checksum changed; preserved profile cannot launch different weights"
                )
        # Refuse executable drift after capability discovery.
        if r["execution_kind"] == "native" and r["capabilities"].get("sha256"):
            if (
                await asyncio.to_thread(adapters.file_hash, r["executable"])
                != r["capabilities"]["sha256"]
            ):
                raise Conflict(
                    "Runtime binary changed; register/re-probe it before launch"
                )
        session = self.store.put(
            "session",
            {
                "id": uid(),
                "activation_id": activation_id,
                "deployment_id": ident,
                "deployment_snapshot": d,
                "profile_hash": resources.profile_hash(p, a, r, d["gpu"]),
                "runtime_identity": r,
                "artifact_identity": a,
                "argv": spec["argv"],
                "started_at": time.time(),
                "ended_at": None,
                "outcome": "running",
                "pool_aggregate": bool(pool_owner),
            },
        )
        self.transition(
            ident,
            "STARTING",
            session_id=session["id"],
            log_path=str(
                (
                    self.store.root / "deployments" / pool_owner["id"]
                    if pool_owner
                    else folder
                )
                / "runtime.log"
            ),
            runtime_observation=None,
        )
        if pool_owner and ident != pool_owner["id"]:
            owner = self.store.get("deployment", pool_owner["id"])
            if not self.owned(owner):
                raise Conflict("Runtime pool process is not owned")
            self.transition(
                ident, "LOADING", pid=owner["pid"], pid_started=owner["pid_started"]
            )
            if not await self.ready(self.store.get("deployment", ident)):
                raise Conflict("Runtime pool did not publish its configured model")
            self.transition(ident, "READY", resume_on_boot=False)
            self.last_use[ident] = time.monotonic()
            return
        proc = await processes.spawn(
            *spec["argv"],
            cwd=folder,
            env=spec["env"],
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        self.processes[ident] = proc
        self.transition(
            ident,
            "LOADING",
            pid=proc.pid,
            pid_started=psutil.Process(proc.pid).create_time(),
        )
        log_task = self.spawn(self.capture_log(ident, proc, folder / "runtime.log"))
        deadline = time.monotonic() + d["queue_timeout"]
        while time.monotonic() < deadline:
            if proc.returncode is not None:
                if log_task:
                    with contextlib.suppress(asyncio.TimeoutError):
                        await asyncio.wait_for(asyncio.shield(log_task), 1)
                raise RuntimeError(
                    self.engine_failure(
                        d | {"session_id": session["id"]}, proc.returncode
                    )
                )
            settings = self.settings()
            gpus = [
                g
                for g in self.host.get("gpus", [])
                if d.get("gpu") is None or g["index"] == d["gpu"]
            ]
            from .activity import condition_text, pressure_conditions

            conditions = pressure_conditions(self.host | {"gpus": gpus}, settings)
            if conditions:
                raise RuntimeError(
                    "Launch aborted: " + "; ".join(map(condition_text, conditions))
                )
            if await self.ready(d):
                self.last_use[ident] = time.monotonic()
                extra = {}
                if r["execution_kind"] != "native":
                    info = await self.container_info(d, r)
                    extra = {
                        "container_id": info["Id"],
                        "runtime_pid": info["State"]["Pid"],
                    }
                self.transition(
                    ident, "READY", resume_on_boot=d["residency"] == "pinned", **extra
                )
                return
            await asyncio.sleep(0.5)
        raise RuntimeError("Model readiness timed out")

    async def _push_expert_samples(self, owner, reports, port, targets, wake):
        """Validate incoming reports against current native identity, without disk writes."""
        while True:
            await wake.wait()
            wake.clear()
            viewers = [
                (ident, alias, expected)
                for ident, alias, expected in targets
                if self.live_feed.watching(ident) and self.inflight.get(ident)
            ]
            if viewers:
                began = time.monotonic()
                try:
                    response = await self.client.get(
                        f"http://127.0.0.1:{port}/models", timeout=0.5
                    )
                    response.raise_for_status()
                    native = {m["id"]: m for m in response.json()["data"]}
                    for ident, alias, expected in viewers:
                        if self.expert_reports.get(
                            owner
                        ) is not reports or not self.inflight.get(ident):
                            continue
                        model = native.get(alias, {})
                        residency = model.get("status", {}).get("value")
                        worker = memory_placement.prism_worker_port(model)
                        sample = reports.for_model(
                            alias,
                            worker,
                            resident=residency == "loaded",
                            observed=began,
                        )
                        started_at = self.request_started_at.get(ident)
                        if (
                            expert_activity.matches(sample, expected)
                            and started_at is not None
                            and sample["captured_at"] >= started_at
                        ):
                            self.live_feed.observe(ident, began, "resident", sample)
                except (
                    httpx.HTTPError,
                    ValueError,
                    TypeError,
                    KeyError,
                    AttributeError,
                ):
                    # Report-driven validation is best effort; normal readiness
                    # polling remains the source of record and recovers on error.
                    pass
                # One coalesced read per router at most every 600 ms, only
                # after a verified report and while someone is watching.
                await asyncio.sleep(0.6)

    async def capture_log(self, ident, proc, path):
        # Bound both disk and line buffers. Do not persist prompts or credential values deliberately.
        lines = expert_activity.RuntimeLines()
        placement = memory_placement.PrismPlacement()
        reports = expert_activity.WorkerReports()
        self.worker_placements[ident] = placement
        self.expert_reports[ident] = reports
        targets = []
        probe = None
        wake = asyncio.Event()
        try:
            unit = self.unit(ident)
            if unit.get("engine_pool"):
                runtime = self.store.get("runtime", unit["runtime_id"])
                caps = runtime.get("capabilities", {})
                if caps.get("mechanisms", {}).get("expert_activity"):
                    for member in unit["members"]:
                        profile = member["profile_snapshot"]
                        if profile["config"].get(expert_activity.OPTION) is True:
                            artifact = self.store.get(
                                "artifact", profile["artifact_id"]
                            )
                            expected = expert_activity.layout(
                                artifact, caps.get("flags", [])
                            )
                            if expected:
                                targets.append(
                                    (member["id"], member["alias"], expected)
                                )
                    if targets:
                        probe = self.spawn(
                            self._push_expert_samples(
                                ident, reports, unit["port"], targets, wake
                            )
                        )
        except (KeyError, TypeError, ValueError):
            # The log still drains even if no fast-path target is available.
            pass

        def record(line):
            line = redact(line.decode(errors="replace"))
            previous = reports.serial
            if reports.feed(line):
                if probe is not None and reports.serial != previous:
                    wake.set()
                return
            placement.feed(line)
            self.write_log(path, line)

        try:
            while chunk := await proc.stdout.read(8192):
                for line in lines.feed(chunk):
                    record(line)
            for line in lines.finish():
                record(line)
        finally:
            if self.worker_placements.get(ident) is placement:
                self.worker_placements.pop(ident, None)
            if self.expert_reports.get(ident) is reports:
                self.expert_reports.pop(ident, None)
                for deployment, _, _ in targets:
                    self.live_feed.observe(deployment, time.monotonic())
            if probe is not None:
                probe.cancel()

    def write_log(self, path, line):
        if path.exists() and path.stat().st_size > 4 * 1024 * 1024:
            path.replace(path.with_suffix(".previous.log"))
        with path.open("a", encoding="utf-8") as f:
            f.write(f"{time.time():.3f} {line}\n")

    def engine_failure(self, d, returncode=None):
        unit = self.unit(d["id"])
        owner = unit["member_ids"][0] if unit.get("engine_pool") else d["id"]
        path = self.store.root / "deployments" / owner / "runtime.log"
        tail = ""
        with contextlib.suppress(OSError):
            with path.open("rb") as stream:
                stream.seek(max(0, path.stat().st_size - 4096))
                tail = redact(stream.read().decode(errors="replace").strip())
        if d.get("session_id"):
            started_at = self.store.get("session", d["session_id"])["started_at"]
            current = []
            for line in tail.splitlines():
                with contextlib.suppress(ValueError):
                    if float(line.partition(" ")[0]) >= started_at - 0.001:
                        current.append(line)
            tail = "\n".join(current)
        status = (
            processes.exit_reason(returncode)
            if returncode is not None
            else "(exit status unavailable)"
        )
        return f"Runtime exited {status}" + (
            f"\n{tail}" if tail else "; no engine output captured"
        )

    async def ready(self, d):
        read_started = time.monotonic()
        try:
            port = self.runtime_port(d)
            response = await self.client.get(
                f"http://127.0.0.1:{port}/health", timeout=2
            )
            if response.status_code != 200:
                return False
            runtime = self.store.get("runtime", d["profile_snapshot"]["runtime_id"])
            protocol = adapters.runtime_protocol.PROTOCOLS[runtime["engine"]]
            observation = None
            unit = self.unit(d["id"])
            if unit.get("engine_pool"):
                from . import runtime_pool

                response = await self.client.get(
                    f"http://127.0.0.1:{port}/models", timeout=2
                )
                response.raise_for_status()
                model = next(
                    (
                        m
                        for m in response.json().get("data", [])
                        if m.get("id") == d["alias"]
                    ),
                    None,
                )
                if model is None:
                    return False
                state = model.get("status", {}).get("value")
                observation = {
                    "residency": {
                        "loaded": "resident",
                        "sleeping": "sleeping",
                        "unloaded": "unloaded",
                        "loading": "loading",
                    }.get(state, "unknown"),
                    "memory": runtime_pool.memory_facts(model.get("memory")),
                    "capabilities": runtime_protocol.media_capabilities(
                        model.get("architecture"), resident=state == "loaded"
                    ),
                    "source": "runtime /models",
                    "observed_at": time.time(),
                }
                port_number = memory_placement.prism_worker_port(model)
                reports = self.expert_reports.get(unit["member_ids"][0])
                if (
                    reports is not None
                    and runtime.get("capabilities", {})
                    .get("mechanisms", {})
                    .get("expert_activity")
                    and d["profile_snapshot"]["config"].get(expert_activity.OPTION)
                    is True
                ):
                    activity = reports.for_model(
                        d["alias"],
                        port_number,
                        resident=state == "loaded",
                        observed=read_started,
                    )
                    if activity:
                        artifact = self.store.get(
                            "artifact", d["profile_snapshot"]["artifact_id"]
                        )
                        expected = expert_activity.layout(
                            artifact, runtime.get("capabilities", {}).get("flags", [])
                        )
                        if expert_activity.matches(activity, expected):
                            observation["expert_activity"] = activity
                placement = self.worker_placements.get(unit["member_ids"][0])
                if placement is not None and observation["residency"] == "resident":
                    if port_number in placement.loaded:
                        observation["placement"] = placement.loaded[port_number]
            elif protocol.properties_path:
                props = await self.client.get(
                    f"http://127.0.0.1:{port}{protocol.properties_path}", timeout=2
                )
                if props.status_code == 200:
                    observation = adapters.runtime_observation(props.json())
            if observation is not None:
                saved = self.store.get("deployment", d["id"])
                self.store.put(
                    "runtime_observation",
                    {
                        "id": d["id"],
                        "session_id": saved.get("session_id"),
                        "facts": observation,
                    },
                    historical=False,
                )
                self.live_feed.observe(
                    d["id"],
                    read_started,
                    observation.get("residency"),
                    observation.get("expert_activity"),
                )
                if saved.get("session_id"):
                    session = self.store.get("session", saved["session_id"])
                    previous = session.get("worker_buffers")
                    if observation.get("residency") == "resident":
                        hardware = (
                            resource_history.fit_hardware(self.host)
                            if runtime.get("capabilities", {}).get("sha256")
                            else None
                        )
                        context = resource_history.observed_context(observation)
                        if (
                            session.get("worker_fit_hardware") != hardware
                            or session.get("worker_fit_context") != context
                        ):
                            previous = None
                        worker_buffers = resource_history.retain_worker_buffers(
                            previous, observation
                        )
                        if worker_buffers is not None:
                            session.update(
                                worker_buffers=worker_buffers,
                                worker_fit_hardware=hardware,
                                worker_fit_context=context,
                            )
                    self.store.put(
                        "session",
                        session
                        | {
                            "runtime_observation": {
                                key: value
                                for key, value in observation.items()
                                if key != "expert_activity"
                            }
                        },
                        historical=False,
                    )
                if (
                    self.unit(d["id"]).get("engine_pool")
                    or observation.get("residency") == "sleeping"
                ):
                    return True
            models = await self.client.get(
                f"http://127.0.0.1:{port}/v1/models", timeout=2
            )
            return models.status_code == 200 and any(
                x.get("id") == d["alias"] for x in models.json().get("data", [])
            )
        except (httpx.HTTPError, ValueError, TypeError, KeyError):
            return False

    async def container_info(self, d, runtime):
        info = json.loads(
            await adapters.command(
                [runtime["execution_kind"], "inspect", "menagerie-" + d["id"]],
                timeout=5,
            )
        )[0]
        expected = str(self.store.root / "deployments" / d["id"])
        if info.get("Config", {}).get("Labels", {}).get("menagerie.owner") != expected:
            raise Conflict("Container ownership label mismatch; refusing to control it")
        return info

    async def _terminate(self, d):
        unit = self.unit(d["id"])
        process_id = d["id"]
        if unit.get("engine_pool"):
            if any(
                m["id"] != d["id"] and m["state"] in ACTIVE - {"QUEUED", "STARTING"}
                for m in unit["members"]
            ):
                return
            process_id = unit["members"][0]["id"]
        runtime = self.store.get("runtime", d["profile_snapshot"]["runtime_id"])
        if runtime["execution_kind"] != "native":
            try:
                await self.container_info(d, runtime)
                await adapters.command(
                    [
                        runtime["execution_kind"],
                        "stop",
                        "--time",
                        "20",
                        "menagerie-" + d["id"],
                    ],
                    timeout=30,
                )
            except Conflict:
                raise
            except ValueError as exc:
                if "No such" not in str(exc) and "no such" not in str(exc):
                    raise
        await processes.terminate(d)
        proc = self.processes.pop(process_id, None)
        if proc:
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(proc.wait(), 5)

    async def _stop(self, ident, reason, force=False):
        d = self.store.get("deployment", ident)
        if self.inflight.get(ident, 0) and not force:
            raise Conflict(
                "Deployment has active requests; let them finish before stopping"
            )
        if d["state"] not in ACTIVE:
            return
        self.transition(ident, "STOPPING", reason)
        await self._terminate(d)
        self.finish_session(d, "stopped", reason)
        self.transition(
            ident,
            "STOPPED",
            reason,
            pid=None,
            reservation_active=0,
            resume_on_boot=False,
            runtime_observation=None,
        )

    def finish_session(self, d, outcome, reason=None):
        if d.get("session_id"):
            session = self.store.get("session", d["session_id"])
            session.update(ended_at=time.time(), outcome=outcome, failure_reason=reason)
            self.store.put("session", session, historical=False)

    async def stop(self, ident, cancel_requests=False, progress=None):
        unit = self.unit(ident)
        key = unit["id"]
        async with self.lock:
            if self.draining.get(key) and not cancel_requests:
                raise Conflict(
                    "Unload is already waiting for active requests; cancel requests to unload immediately"
                )
            self.draining[key] = self.draining.get(key, 0) + 1
        try:
            async with asyncio.timeout(unit["queue_timeout"]):
                while True:
                    async with self.lock:
                        if cancel_requests or not self.unit_busy(self.unit(ident)):
                            if progress:
                                progress(
                                    "Cancelling active requests and unloading"
                                    if cancel_requests
                                    else "Unloading"
                                )
                            return await self._stop_unit_locked(
                                ident,
                                "Manual stop; active requests cancelled"
                                if cancel_requests
                                else "Manual stop",
                                force=cancel_requests,
                            )
                        if progress:
                            progress(
                                "Waiting for active requests to finish; sibling models remain available for dependent work"
                                if len(unit["member_ids"]) > 1
                                else "Waiting for active requests to finish; new requests are paused"
                            )
                        self.request_changed.clear()
                    await self.wait_for_requests()
        except TimeoutError as exc:
            raise Conflict("Timed out waiting for active requests to finish") from exc
        finally:
            async with self.lock:
                remaining = self.draining.get(key, 1) - 1
                if remaining:
                    self.draining[key] = remaining
                else:
                    self.draining.pop(key, None)
                self.request_changed.set()

    def _applied_alias(self, deployment: dict) -> str | None:
        """The alias the unit's applied snapshot is serving for this deployment,
        or ``None`` when there is no applied snapshot. Used so a gateway request
        carries the ID the client learned before a pending rename is applied."""
        try:
            snapshot = self.store.get("applied", self.unit(deployment["id"])["id"])
        except (KeyError, TypeError):
            return None
        for r in (snapshot or {}).get("rows", []):
            if r.get("id") == deployment["id"]:
                return r["data"].get("alias")
        return None

    async def acquire(self, alias):
        if self.waiting >= self.settings()["max_queue"]:
            raise Conflict("Gateway queue is full")
        d = next(
            (
                d
                for d in self.store.list("deployment")
                if d["enabled"] and d["alias"] == alias
            ),
            None,
        )
        if d is None:
            raise KeyError("Unknown or disabled model alias")
        self.waiting += 1
        try:
            async with asyncio.timeout(d["queue_timeout"]):
                while True:
                    async with self.lock:
                        unit = self.unit(d["id"])
                        d = self.store.get("deployment", d["id"])
                        if not d["enabled"] or d["alias"] != alias:
                            raise KeyError("Unknown or disabled model alias")
                        if d["id"] in self.member_unloading:
                            raise Conflict(
                                "Model is unloading; retry after it finishes"
                            )
                        held = unit["id"] in self.apply_holds
                        if held:
                            self.request_changed.clear()
                        # An active member may need a sibling to finish its request.
                        # Without causal request identities, blanket group draining
                        # would deadlock that work. Explicit cancellation stops all.
                        if (
                            self.draining.get(unit["id"])
                            and len(unit["member_ids"]) == 1
                        ):
                            raise Conflict(
                                "Deployment is unloading; retry after it finishes"
                            )
                        if not unit["enabled"] or not d["enabled"]:
                            raise KeyError("Unknown or disabled model alias")
                        if not held and not all(
                            m["state"] == "READY" for m in unit["members"]
                        ):
                            if unit["residency"] != "on-demand":
                                raise Conflict("Deployment is not ready")
                            victims = self.automatic_stops(unit["member_ids"])
                            if any(self.inflight.get(i, 0) for i in victims):
                                self.request_changed.clear()
                            else:
                                await self._activate_locked(
                                    unit["member_ids"],
                                    authorized_stops=victims,
                                    model_target=d["id"],
                                )
                                unit = self.unit(d["id"])
                        if not held and all(
                            m["state"] == "READY" for m in unit["members"]
                        ):
                            d = self.store.get("deployment", d["id"])
                            return self.reserve_request(d)
                    ident = d["id"]
                    self.waiting_by_model[ident] = (
                        self.waiting_by_model.get(ident, 0) + 1
                    )
                    try:
                        await self.wait_for_requests()
                    finally:
                        if self.waiting_by_model[ident] == 1:
                            self.waiting_by_model.pop(ident)
                        else:
                            self.waiting_by_model[ident] -= 1
        finally:
            self.waiting -= 1

    def reserve_request(self, d):
        """Shared gateway accounting; caller has validated admission under lock."""
        self.request_sequence += 1
        if not self.inflight.get(d["id"]):
            self.request_started_at[d["id"]] = time.time()
        self.inflight[d["id"]] = self.inflight.get(d["id"], 0) + 1
        self.live_feed.notify(d["id"], "activity")
        self.last_use[d["id"]] = time.monotonic()
        return d

    def release(self, d):
        self.inflight[d["id"]] = max(0, self.inflight.get(d["id"], 1) - 1)
        if not self.inflight[d["id"]]:
            self.request_started_at.pop(d["id"], None)
            self.slot_samples.pop(d["id"], None)
            self.slot_throughput.pop(d["id"], None)
            self.decode_trends.idle(d["id"])
        self.last_use[d["id"]] = time.monotonic()
        self.request_changed.set()
        self.live_feed.notify(d["id"], "activity")

    async def unload_idle(self):
        # Caller owns the admission lock. One timer and one busy check per unit.
        now = time.monotonic()
        for unit in deployment_sets.units(self.store):
            from .runtime_protocol import native_idle_sleep

            if unit.get("engine_pool") or not unit["members"]:
                continue
            member = unit["members"][0]
            runtime = self.store.get(
                "runtime", member["profile_snapshot"]["runtime_id"]
            )
            if not unit["multi_model"] and native_idle_sleep(member, runtime):
                continue
            if (
                unit["residency"] == "on-demand"
                and unit["idle_timeout"]
                and now - self.unit_last_use(unit) > unit["idle_timeout"]
                and not self.unit_busy(unit)
                and any(d["state"] in {"READY", "DEGRADED"} for d in unit["members"])
            ):
                await self._stop_unit_locked(unit["id"], "Idle unload")

    async def _note_collector_success(self):
        # A clean sample cycle closes out any prior failure run: clear the
        # in-memory error state so "healthy now" is distinguishable from
        # "was broken", and record recovery in the event log.
        if self.collector["consecutive_errors"]:
            try:
                await asyncio.to_thread(
                    self.store.event,
                    "collector_recovered",
                    {"last_error": self.collector["last_error"]},
                )
            except Exception:
                # The store may still be locked; the in-memory state below is
                # the source of truth for /api/status and the dashboard.
                pass
        self.collector.update(
            consecutive_errors=0,
            last_error=None,
            last_error_at=None,
        )

    async def _note_collector_failure(self, message):
        first = self.collector["consecutive_errors"] == 0
        self.collector.update(
            consecutive_errors=self.collector["consecutive_errors"] + 1,
            last_error=message,
            last_error_at=time.time(),
        )
        # Only persist the failure on the first iteration of a failure run, so
        # a persistently locked store does not flood the event log; on the
        # first failure the write itself may also fail, which is logged once.
        if first:
            try:
                await asyncio.to_thread(
                    self.store.event, "collector_error", {"error": message}
                )
            except Exception:
                logger.warning("collector failure could not be persisted: %s", message)

    async def sample_slot_throughput(self, live):
        """Read live token counters only for active, already-resident members."""
        candidates = []
        for d in live:
            if not self.inflight.get(d["id"]) or d["state"] != "READY":
                continue
            observation = runtime_protocol.observation(self.store, d) or {}
            if observation.get("residency") != "resident":
                continue
            unit = self.unit(d["id"])
            if unit.get("engine_pool"):
                candidates.append((d, unit["port"]))

        async def collect(d, port):
            ident = d["id"]
            previous = self.slot_samples.get(ident)
            counters = {}
            try:
                response = await self.client.get(
                    f"http://127.0.0.1:{port}/slots",
                    params={"model": d["alias"]},
                    timeout=0.75,
                )
                if response.status_code == 200:
                    counters = runtime_protocol.active_slot_tokens(response.json())
            except (httpx.HTTPError, ValueError):
                pass
            self.slot_throughput.pop(ident, None)
            if not counters or not self.inflight.get(ident):
                self.slot_samples.pop(ident, None)
                return
            now = time.monotonic()
            self.slot_samples[ident] = (d["session_id"], now, counters)
            if previous and previous[0] == d["session_id"]:
                rate = runtime_protocol.slot_token_rate(
                    previous[2], counters, now - previous[1]
                )
                if rate is not None:
                    self.slot_throughput[ident] = {
                        "ts": time.time(),
                        "deployment_id": ident,
                        "generation_tok_s": rate,
                        "prefill_tok_s": None,
                    }
                    self.decode_trends.add(
                        ident, self.slot_throughput[ident]["ts"], rate, "slots"
                    )
                    self.live_feed.notify(ident)

        active = {d["id"] for d, _ in candidates}
        for samples in (self.slot_samples, self.slot_throughput):
            for ident in samples.keys() - active:
                samples.pop(ident, None)
        await asyncio.gather(*(collect(d, port) for d, port in candidates))

    def _persist_host_sample(self, snapshot, settings, cleanup):
        with self.store.connect() as c:
            c.execute(
                "INSERT INTO samples VALUES(?,?)",
                (snapshot["ts"], encode(snapshot)),
            )
            if cleanup:
                resource_history.prune(self.store, settings, c)
                cutoff = time.time() - settings["retention_days"] * 86400
                # Preserve memory and thermal extremes, rather than an arbitrary first sample.
                c.execute(
                    """DELETE FROM samples WHERE ts<? AND ts NOT IN (
                  SELECT ts FROM (SELECT ts,
                    row_number() OVER(PARTITION BY CAST(ts/60 AS INTEGER) ORDER BY json_extract(data,'$.gpus[0].free_mib') ASC) AS memory_rank,
                    row_number() OVER(PARTITION BY CAST(ts/60 AS INTEGER) ORDER BY json_extract(data,'$.gpus[0].temperature') DESC) AS heat_rank
                    FROM samples WHERE ts<?) WHERE memory_rank=1 OR heat_rank=1)""",
                    (cutoff, cutoff),
                )
                c.execute(
                    "DELETE FROM samples WHERE ts<?",
                    (time.time() - settings["summary_days"] * 86400,),
                )
                c.execute(
                    "DELETE FROM requests WHERE ts<?",
                    (time.time() - settings["summary_days"] * 86400,),
                )
                quota = settings["history_quota_mib"] * 1048576
                for table in ("samples", "requests"):
                    size = c.execute(
                        f"SELECT coalesce(sum(length(data)),0) FROM {table}"
                    ).fetchone()[0]
                    if size > quota:
                        c.execute(
                            f"DELETE FROM {table} WHERE ts IN (SELECT ts FROM (SELECT ts,sum(length(data)) OVER(ORDER BY ts DESC) AS bytes FROM {table}) WHERE bytes>?)",
                            (quota,),
                        )

    def publish_host(self, updates):
        # Wall-clock revision is distinct from the age of each source reading.
        revision = max(time.time(), self.host.get("publication_ts", 0) + 0.000001)
        self.host = self.host | updates | {"publication_ts": revision}

    def publish_hardware(self, sample, indices=None):
        if sample.get("ts", 0) < self.host.get("ts", 0):
            return
        sample = sample.copy()
        if sample.get("gpu_inventory_valid", True):
            self.last_gpu_snapshot = (sample.get("ts"), sample["gpus"])
        if indices is not None:
            # A device inventory change invalidates previous PID attribution.
            # UUIDs never leave the collector.
            if indices != self.gpu_indices:
                self.gpu_indices = indices
                self.publish_host({"processes": [], "gpu_process_attribution": False})
            elif sample.get("gpu_inventory_valid", True):
                sample.pop("processes", None)
                sample.pop("gpu_process_attribution", None)
        self.publish_host(sample)

    async def read_hardware(self):
        return await asyncio.get_running_loop().run_in_executor(
            self.hardware_worker, telemetry.sample_hardware
        )

    async def collect_hardware(self):
        sample, indices = await self.read_hardware()
        self.publish_hardware(sample, indices)

    async def sample_hardware(self):
        while True:
            started = time.monotonic()
            try:
                await self.collect_hardware()
                self.hardware_probe_error = None
            except Exception as exc:
                self.hardware_probe_error = redact(str(exc))
            await asyncio.sleep(
                max(0, self.sample_interval - (time.monotonic() - started))
            )

    async def sample_gpu_processes(self):
        while True:
            started = time.monotonic()
            indices = self.gpu_indices
            if indices:
                try:
                    result = await asyncio.get_running_loop().run_in_executor(
                        self.gpu_process_worker, telemetry.sample_gpu_processes, indices
                    )
                    if indices is self.gpu_indices:
                        error = result.pop("gpu_process_error", None)
                        self.publish_host(
                            result
                            | {
                                "gpu_process_error": redact(error) if error else None,
                                "gpu_process_sample_ts": time.time(),
                            }
                        )
                except Exception:
                    self.publish_host({"gpu_process_attribution": False})
            await asyncio.sleep(
                max(0, self.sample_interval - (time.monotonic() - started))
            )

    async def monitor(self):
        observers = [
            asyncio.create_task(self.sample_hardware()),
            asyncio.create_task(self.sample_gpu_processes()),
        ]
        try:
            await self.supervise()
        finally:
            for observer in observers:
                observer.cancel()
            await asyncio.gather(*observers, return_exceptions=True)

    def supervision_units(self):
        with self.store.connect() as connection:
            connection.execute("BEGIN")
            return deployment_sets.units(self.store, connection=connection)

    def record_process_peaks(self, session_id, measured):
        with self.store.transaction() as connection:
            session = self.store.get("session", session_id, connection)
            if session.get("ended_at") is None:
                for field, measurement in measured:
                    if measurement is not None:
                        session[field] = max(session.get(field) or 0, measurement)
                self.store.put("session", session, historical=False, c=connection)
            return resources.run_profile_hash(session)

    async def supervise(self):
        last_cleanup = 0
        while not self.stopping:
            try:
                process_started = time.time()
                hardware = self.host
                deployments, runtime_metrics = {}, {}
                settings = await asyncio.to_thread(self.settings)
                self.sample_interval = settings["sample_seconds"]
                units = await asyncio.to_thread(self.supervision_units)
                by_model = {
                    member["id"]: unit for unit in units for member in unit["members"]
                }
                live = [member for unit in units for member in unit["members"]]
                for d in live:
                    if d["state"] not in ACTIVE:
                        continue
                    unit = by_model[d["id"]]
                    if d.get("pid") and (
                        not unit.get("engine_pool") or d["id"] == unit["member_ids"][0]
                    ):
                        data = await asyncio.to_thread(
                            telemetry.process_sample, d.get("runtime_pid") or d["pid"]
                        )
                        data["provenance"] = (
                            "container host PID"
                            if d.get("runtime_pid")
                            else "native process tree"
                        )
                        if unit.get("engine_pool"):
                            data["provenance"] = (
                                "runtime pool aggregate; not a per-model measurement"
                            )
                        data["gpu_mib"] = telemetry.gpu_process_usage(
                            hardware, data["pids"]
                        )
                        data["gpu_by_device_mib"] = {
                            str(g["index"]): telemetry.gpu_process_usage(
                                hardware, data["pids"], g["index"]
                            )
                            for g in hardware.get("gpus", [])
                        }
                        deployments[d["id"]] = data
                        if d.get("session_id"):
                            data["session_id"] = d["session_id"]
                            data["profile_hash"] = await asyncio.to_thread(
                                self.record_process_peaks,
                                d["session_id"],
                                (
                                    ("peak_gpu_mib", data["gpu_mib"]),
                                    ("peak_ram_mib", data["rss_mib"]),
                                ),
                            )
                    if d["state"] in {"READY", "DEGRADED"} and not self.lock.locked():
                        async with self.lock:
                            d = await asyncio.to_thread(
                                self.store.get, "deployment", d["id"]
                            )
                            if self.stopping:
                                return
                            if d["state"] not in {"READY", "DEGRADED"}:
                                continue
                            if not self.owned(d):
                                processes.release(d.get("pid"))
                                self.transition(
                                    d["id"],
                                    "FAILED",
                                    self.engine_failure(
                                        d,
                                        getattr(
                                            self.processes.get(d["id"]),
                                            "returncode",
                                            None,
                                        ),
                                    ),
                                    reservation_active=0,
                                    pid=None,
                                )
                                self.finish_session(d, "failed", self.engine_failure(d))
                                continue
                            ready = await self.ready(d)
                            if ready != (d["state"] == "READY"):
                                self.transition(
                                    d["id"],
                                    "READY" if ready else "DEGRADED",
                                    None if ready else "Readiness check failed",
                                )
                    if d["state"] == "READY" and not unit.get("engine_pool"):
                        try:
                            response = await self.client.get(
                                f"http://127.0.0.1:{d['port']}/metrics", timeout=2
                            )
                            if response.status_code == 200:
                                values = {}
                                for line in response.text.splitlines():
                                    if line and not line.startswith("#"):
                                        parts = line.split()
                                        if len(parts) >= 2:
                                            with contextlib.suppress(ValueError):
                                                value = float(parts[1])
                                                if math.isfinite(value):
                                                    values[parts[0]] = value
                                runtime_metrics[d["id"]] = values
                        except httpx.HTTPError:
                            pass
                self.publish_host(
                    {
                        "deployments": deployments,
                        "runtime_metrics": runtime_metrics,
                        "process_sample_ts": process_started,
                        "process_hardware_ts": hardware.get("ts"),
                        "process_gpu_totals": hardware.get("gpus", []),
                    }
                )
                await self.sample_slot_throughput(
                    await asyncio.to_thread(self.store.list, "deployment")
                )
                if (
                    any(d["state"] in {"READY", "DEGRADED"} for d in live)
                    and not self.lock.locked()
                ):
                    async with self.lock:
                        await self.unload_idle()
                # Admission is not physical isolation: alert on pressure, never silently evict pinned models.
                from .activity import pressure_conditions

                conditions = pressure_conditions(self.host, settings)
                pressure = bool(conditions)
                self.publish_host({"pressure": pressure})
                if pressure != self.was_pressure:
                    await asyncio.to_thread(
                        self.store.event,
                        "pressure",
                        {
                            "active": pressure,
                            "conditions": conditions,
                            "previous_conditions": getattr(self, "last_conditions", []),
                            "note": "Pinned deployments are never automatically evicted",
                        },
                    )
                    self.was_pressure = pressure
                self.last_conditions = conditions
                if (
                    pressure
                    and any(d["state"] in {"READY", "DEGRADED"} for d in live)
                    and not self.lock.locked()
                ):
                    async with self.lock:
                        candidates = [
                            u
                            for u in deployment_sets.units(self.store)
                            if any(
                                d["state"] in {"READY", "DEGRADED"}
                                for d in u["members"]
                            )
                            and u["residency"] == "evictable"
                            and u["allow_eviction"]
                            and not self.unit_busy(u)
                        ]
                        if candidates:
                            victim = min(
                                candidates,
                                key=lambda u: (u["priority"], self.unit_last_use(u)),
                            )
                            await self._stop_unit_locked(
                                victim["id"], "Authorized pressure eviction"
                            )
                cleanup = time.time() - last_cleanup > 60
                await asyncio.to_thread(
                    self._persist_host_sample, self.host.copy(), settings, cleanup
                )
                if cleanup:
                    last_cleanup = time.time()
                await self._note_collector_success()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                # A locked store must not end supervision: the failed write is
                # reported in memory even when its event cannot be persisted.
                await self._note_collector_failure(redact(str(exc)))
            await asyncio.sleep(self.sample_interval)
