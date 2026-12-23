import asyncio
import contextlib
import json
import os
import re
import secrets
import sqlite3
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal, get_args
from urllib.parse import urlsplit

import httpx
from fastapi import (
    FastAPI,
    HTTPException,
    Query,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.responses import (
    FileResponse,
    JSONResponse,
    PlainTextResponse,
    StreamingResponse,
)
from fastapi.staticfiles import StaticFiles
from starlette.background import BackgroundTask
from starlette.requests import ClientDisconnect

from . import (
    activity_history,
    adapters,
    deployment_sets,
    event_origins,
    host,
    lifecycle,
    model_library,
    model_removal,
    model_setup,
    model_storage,
    model_updates,
    native_picker,
    pool_edit,
    runtime_protocol,
    storage_usage,
    templates,
)
from . import apply_ops as aops
from . import queued_apply as qa
from .app_update_install import UpdateError, UpdateInstaller
from .app_update_routes import can_update, create_update_install_router
from .app_updates import AppUpdates, UpdatePreferences, _authorized_local
from .benchmark_api import mount_benchmarks
from .catalog import apply_reasoning, export_config, normalize
from .dashboard_reads import DashboardReads
from .jobs import DownloadAdmissionBusy, Jobs
from .manager import ACTIVE, Conflict, Manager, redact
from .schema import (
    PROFILE_FIELDS,
    CapabilityPreview,
    Deployment,
    DeploymentAppearance,
    DeploymentSet,
    ModelDownload,
    MovePoolMember,
    ResourcePreview,
    Runtime,
    Settings,
    profile_view,
)
from .slug import resolve_alias, slug
from .store import Store, encode, identity, uid
from .system_operations import CoordinatedRestart
from .update_coordinator import CoordinatedUpdate
from .update_supervisor import result as restart_result
from .version import VERSION

ROOT = Path(__file__).resolve().parent.parent

# A pool save replaces the whole shared configuration. Every field must be
# present so that an omitted device/port can never be mistaken for "unchanged".
POOL_FIELDS = frozenset(
    set(DeploymentSet.model_fields)
    - {"id", "member_ids", "members", "router_swap_limit"}
)


def explicit_nulls(model):
    """Fields the client sent as null, restricted to genuinely nullable ones.

    ``model_dump(exclude_none=True)`` cannot express "clear this setting", so
    nested editors record presence separately from the merged row.
    """
    return {
        name
        for name in model.model_fields_set
        if getattr(model, name) is None
        and type(None) in get_args(type(model).model_fields[name].annotation)
    }


def host_view(manager, sample_seconds):
    # Registry supervision errors are reported separately. Display the last
    # GPU reading on probe failure, but never give that reading a fresh clock
    # or feed it back to admission/pressure policy.
    host = manager.host | {
        "os_family": {"linux": "Linux", "win32": "Windows", "darwin": "macOS"}.get(
            sys.platform
        ),
    }
    gpu_stale = False
    if host.get("gpu_inventory_valid") is False and manager.last_gpu_snapshot:
        last_ts, last_gpus = manager.last_gpu_snapshot
        if last_gpus:
            host["gpus"] = last_gpus
            host["gpu_sample_ts"] = last_ts
            gpu_stale = True
    if gpu_stale:
        host["gpu_stale"] = True
    if manager.hardware_probe_error:
        host["errors"] = [*host.get("errors", []), manager.hardware_probe_error]
    ts = host.get("ts")
    if not ts:
        return host | {"age_seconds": None, "stale": True}
    age = max(0.0, time.time() - float(ts))
    return host | {
        "age_seconds": round(age, 1),
        "stale": (
            manager.hardware_probe_error is not None
            or age > max(10, 2 * float(sample_seconds))
        ),
    }


def measured_token_rate(value):
    if type(value) in (int, float) and 0 <= value <= sys.float_info.max:
        return value
    return None


def measured_token_count(value):
    if type(value) is int and 0 <= value <= 2**31 - 1:
        return value
    return None


def capture_request_counts(record, usage, final_timings=None):
    if isinstance(usage, dict):
        for field, key in (
            ("prompt_tokens", "prompt_tokens"),
            ("output_tokens", "completion_tokens"),
        ):
            count = measured_token_count(usage.get(key))
            if count is not None:
                record[field] = count

    timings = final_timings if isinstance(final_timings, dict) else {}
    # llama.cpp splits its prompt count into evaluated and reused tokens.
    processed = measured_token_count(timings.get("prompt_n"))
    reused = measured_token_count(timings.get("cache_n"))
    if record["prompt_tokens"] is None and processed is not None and reused is not None:
        record["prompt_tokens"] = measured_token_count(processed + reused)

    details = usage.get("prompt_tokens_details") if isinstance(usage, dict) else None
    reported = (
        measured_token_count(details.get("cached_tokens"))
        if isinstance(details, dict)
        else None
    )
    total = record["prompt_tokens"]
    if total is not None:
        # Standard usage wins over native timings. Keep a prior count when
        # later stream chunks omit usage, but never keep an inconsistent count.
        record["cached_prompt_tokens"] = next(
            (
                count
                for count in (reported, reused, record.get("cached_prompt_tokens"))
                if count is not None and count <= total
            ),
            None,
        )

    if record["output_tokens"] is None:
        record["output_tokens"] = measured_token_count(timings.get("predicted_n"))


def capture_request_timings(record, timings):
    if isinstance(timings, dict):
        for field, key in (
            ("prefill_tok_s", "prompt_per_second"),
            ("generation_tok_s", "predicted_per_second"),
        ):
            rate = measured_token_rate(timings.get(key))
            if rate is not None:
                record[field] = rate

        counts = draft_counts(timings)
        if counts:
            record.update(counts)


def draft_counts(data):
    draft = data.get("draft_n")
    accepted = data.get("draft_n_accepted")
    if (
        type(draft) is int
        and type(accepted) is int
        and 0 <= accepted <= draft <= 2**31 - 1
        and draft > 0
    ):
        return {"draft_n": draft, "draft_n_accepted": accepted}
    return {}


def latest_request_throughput(store, deployment_id=None):
    """Return only recent, measured timings; do not expose the request log."""
    cutoff = time.time() - 86400
    with store.connect() as c:
        if deployment_id is None:
            rows = c.execute(
                """SELECT ts, deployment_id, data FROM requests
                   WHERE ts >= ? ORDER BY ts DESC LIMIT 300""",
                (cutoff,),
            )
        else:
            rows = c.execute(
                """SELECT ts, deployment_id, data FROM requests
                   WHERE deployment_id = ? AND ts >= ? ORDER BY ts DESC LIMIT 300""",
                (deployment_id, cutoff),
            )
        for row in rows:
            data = json.loads(row["data"])
            if data.get("error") is not None:
                continue
            prefill = measured_token_rate(data.get("prefill_tok_s"))
            generation = measured_token_rate(data.get("generation_tok_s"))
            if prefill is not None or generation is not None:
                return {
                    "ts": row["ts"],
                    "deployment_id": row["deployment_id"],
                    "prefill_tok_s": prefill,
                    "generation_tok_s": generation,
                    **draft_counts(data),
                }
    return None


def create_app(
    state=None,
    dashboard_address=None,
    gateway_port=8001,
    *,
    handoff=None,
    boot_check=False,
):
    store = Store(host.state_path(state))
    manager = Manager(store)
    gateway_url = f"http://127.0.0.1:{gateway_port}/v1"
    jobs = Jobs(manager)
    updates = AppUpdates(store.root)
    update_installer = UpdateInstaller(store.root)
    csrf = secrets.token_urlsafe(32)
    picker_lock = asyncio.Lock()
    runtime_schema_tasks = {}
    current_stream_timings = {}

    @asynccontextmanager
    async def lifespan(app):
        os.umask(0o077)
        await manager.start()
        for job in store.list("job"):
            if job["state"] in {"RUNNING", "QUEUED", "STOPPING"}:
                store.put(
                    "job",
                    job
                    | {
                        "state": "FAILED",
                        "error": "Daemon interrupted this job; retry explicitly",
                    },
                    historical=False,
                )
        metadata = getattr(app.state, "instance_metadata", None)
        instance_file = store.root / "instance.json"
        orderly_exit = False
        try:
            await jobs.recover_downloaded_models()
            try:
                await asyncio.to_thread(model_library.sync, store)
            except (OSError, RuntimeError, ValueError):
                store.event("model_library_unavailable", {})
            if metadata:
                temporary = instance_file.with_suffix(".tmp")
                temporary.write_text(json.dumps(metadata), encoding="utf-8")
                temporary.replace(instance_file)

            async def reclaim_interrupted_downloads():
                result = await asyncio.to_thread(storage_usage.reclaim_partials, store)
                if result and result["removed"]:
                    await asyncio.to_thread(store.event, "storage_cleanup", result)

            if not boot_check:
                manager.spawn(reclaim_interrupted_downloads())
            updates.start()
            # Boot-check candidates are real server runs; record them only once
            # their lifespan is ready, not when a process is merely launched.
            store.daemon_ready()
            yield
            orderly_exit = True
        finally:
            auxiliary_closed = False
            try:
                await coordinated_restart.close()
                await update_installer.close()
                await updates.close()
                for task in runtime_schema_tasks.values():
                    task.cancel()
                await asyncio.gather(
                    *runtime_schema_tasks.values(), return_exceptions=True
                )
                auxiliary_closed = True
            finally:
                await manager.close(
                    record_stop=orderly_exit and auxiliary_closed,
                    before_release=(
                        (lambda: instance_file.unlink(missing_ok=True))
                        if metadata
                        else None
                    ),
                )

    app = FastAPI(title="Menagerie Control Plane", version=VERSION, lifespan=lifespan)
    app.state.manager, app.state.store = manager, store
    app.state.boot_id = secrets.token_urlsafe(18)
    app.state.app_updates = updates
    app.state.update_installer = update_installer
    coordinated_update = CoordinatedUpdate(
        app, update_installer, store, manager, jobs, handoff
    )
    coordinated_restart = CoordinatedRestart(
        app, store, manager, jobs, coordinated_update
    )
    app.state.coordinated_restart = coordinated_restart
    app.include_router(
        create_update_install_router(
            coordinated_update,
            lambda: updates.snapshot(local=True),
            UpdateError,
            dashboard_address,
        )
    )

    reads = DashboardReads()

    def deployment_snapshot():
        # Both views must agree on membership and pending edits. A deferred
        # read transaction pins one WAL snapshot without reserving a writer.
        with store.connect() as c:
            c.execute("BEGIN")
            units = deployment_sets.units(store, connection=c)
            proposals = {row["id"]: row for row in store.list("desired", c)}
            appearances = {
                row["id"]: row for row in store.list("deployment_appearance", c)
            }
        return units, proposals, appearances

    def deployment_rows(snapshot=None, settings=None, totals=None):
        units, proposals, appearances = snapshot or deployment_snapshot()
        if settings is None:
            settings = manager.settings()
        if totals is None:
            totals = store.request_totals()
        result = []
        startup_targets = manager.router_start_targets.copy()
        for unit in units:
            target = startup_targets.get(unit["id"])
            proposed = model_setup.proposed_members(proposals.get(unit["id"]))
            state = deployment_sets.state(unit)
            for d in unit["members"]:
                appearance = appearances.get(d["id"], {})
                published = deployment_sets.member_visible(
                    d, unit, settings, unit_state=state
                )
                result.append(
                    model_setup.project_member(d, proposed.get(d["id"]))
                    | {
                        "icon": appearance.get("icon"),
                        "icon_color": appearance.get("icon_color"),
                        "appearance_revision": appearance.get("revision", 0),
                        "unit_id": unit["id"],
                        "unit_name": unit["name"],
                        "engine_pool": bool(unit.get("engine_pool")),
                        "router_start_target": None
                        if target is None
                        else target == d["id"],
                        "inflight": manager.inflight.get(d["id"], 0),
                        "historical_requests": totals.get(d["id"], 0),
                        "member_availability": not unit["multi_model"]
                        or bool(unit.get("engine_pool")),
                        "draining": bool(
                            manager.draining.get(unit["id"])
                            or d["id"] in manager.member_unloading
                        ),
                        "lifecycle": lifecycle.describe(d, settings)
                        | {"serving": published},
                    }
                )
        return result

    def serving_rows(snapshot=None, settings=None, totals=None):
        units, proposals, appearances = snapshot or deployment_snapshot()
        if settings is None:
            settings = manager.settings()
        if totals is None:
            totals = store.request_totals()
        rows = []
        startup_targets = manager.router_start_targets.copy()
        for unit in units:
            row = deployment_sets.describe(unit, settings, manager.inflight, totals) | {
                "draining": bool(manager.draining.get(unit["id"]))
            }
            if (target := startup_targets.get(unit["id"])) is not None:
                row["members"] = [
                    member | {"router_start_target": member["id"] == target}
                    for member in row["members"]
                ]
            proposal = proposals.get(unit["id"])
            if proposal:
                pool = next(
                    r["data"] for r in proposal["rows"] if r["kind"] == "deployment_set"
                )
                proposed_members = model_setup.proposed_members(proposal)
                row["changes_pending"] = True
                row["members"] = [
                    m | {"changes_pending": True} if m["id"] in proposed_members else m
                    for m in row["members"]
                ]
                row["proposed_configuration"] = {
                    k: v
                    for k, v in pool.items()
                    if k in DeploymentSet.model_fields and k != "member_ids"
                } | {
                    "members": [
                        {
                            k: v
                            for k, v in r["data"].items()
                            if k in Deployment.model_fields
                        }
                        for r in proposal["rows"]
                        if r["kind"] == "deployment"
                    ]
                }
            row["members"] = [
                member
                | {
                    "icon": appearances.get(member["id"], {}).get("icon"),
                    "icon_color": appearances.get(member["id"], {}).get("icon_color"),
                    "appearance_revision": appearances.get(member["id"], {}).get(
                        "revision", 0
                    ),
                }
                for member in row["members"]
            ]
            # A standalone serving row also presents the single member's name.
            if not unit["multi_model"]:
                row["icon"] = row["members"][0]["icon"]
                row["icon_color"] = row["members"][0]["icon_color"]
                row["appearance_revision"] = row["members"][0]["appearance_revision"]
            rows.append(row)
        return rows

    def record_deployment_created(saved, resource, c):
        store.event(
            "deployment_created",
            {"name": saved["name"], "resource": resource},
            saved["id"],
            c,
        )

    def record_member_edit(previous, saved, c):
        # The API can persist an unchanged body or a new volatile revision.
        # Only a real change to the committed configuration belongs here.
        if any(
            previous.get(key) != saved.get(key)
            for key in Deployment.model_fields
            if key not in {"id", "pool", "pool_id"}
        ):
            store.event(
                "deployment_configuration",
                {"name": saved["name"], "resource": "deployment"},
                saved["id"],
                c,
            )

    def save_set(data, expected=None, c=None):
        if data.get("id") and model_setup.desired(store, data["id"]):
            raise Conflict(
                "Apply or discard pending model changes before editing the shared runtime"
            )
        # Caller owns the admission lock and the registry transaction.
        previous = next(
            (u for u in store.list("deployment_set", c) if u["id"] == data.get("id")),
            None,
        )
        if previous:
            data = previous | data
        if not data.get("engine_pool"):
            raise ValueError("Only native router pools are supported")
        ident = data.get("id") or uid()
        data["id"] = ident
        data.setdefault("gpu", None)
        if data.get("engine_pool"):
            if (
                not data.get("runtime_id")
                or data.get("port") is None
                or data.get("port") in {8001, 8017}
            ):
                raise ValueError(
                    "A runtime pool requires a runtime installation and a single "
                    "serving port (ports 8001 and 8017 are reserved for Menagerie)"
                )
        if any(d["id"] == ident for d in store.list("deployment", c)):
            raise Conflict("Deployment ID is already used by a model member")
        affected = set(data["member_ids"]) | set(
            previous["member_ids"] if previous else []
        )
        members = [store.get("deployment", i, c) for i in affected]
        from . import runtime_pool

        errors = runtime_pool.validate(
            data
            | {"members": [store.get("deployment", i, c) for i in data["member_ids"]]},
            store,
        )
        if errors:
            raise ValueError("; ".join(errors))
        if any(
            d["state"] in ACTIVE or manager.inflight.get(d["id"], 0) for d in members
        ):
            raise Conflict(
                "Unload all affected models before changing deployment membership or policy"
            )
        for other in store.list("deployment_set", c):
            if other["id"] != ident and set(other["member_ids"]) & set(
                data["member_ids"]
            ):
                raise Conflict("A model can belong to only one deployment")
        saved = store.put("deployment_set", data, expected, c=c)
        for i in data["member_ids"]:
            d = store.get("deployment", i, c)
            mirrored = d | {
                k: saved[k]
                for k in deployment_sets.POLICY_KEYS
                if k != "enabled" or not saved.get("engine_pool")
            }
            # Only write a member that actually changed: adding or editing a
            # sibling must not churn every member's revision.
            if mirrored != d:
                store.put("deployment", mirrored, c=c)
        if previous is None:
            record_deployment_created(saved, "pool", c)
        else:
            store.event(
                "deployment_configuration",
                {
                    "name": saved["name"],
                    "resource": "pool",
                    "members": saved["member_ids"],
                },
                ident,
                c,
            )
        return saved

    @app.exception_handler(KeyError)
    async def missing(request, exc):
        return JSONResponse({"error": str(exc)}, status_code=404)

    @app.exception_handler(ValueError)
    async def invalid(request, exc):
        return JSONResponse(
            {"error": str(exc)}, status_code=409 if isinstance(exc, Conflict) else 400
        )

    @app.exception_handler(DownloadAdmissionBusy)
    async def download_admission_busy(request, exc):
        return JSONResponse(
            {"detail": "The database is busy. No download was started. Try again."},
            status_code=503,
            headers={"Retry-After": "1"},
        )

    @app.middleware("http")
    async def boundary(request, call_next):
        host = request.url.hostname
        allowed_hosts = {
            "127.0.0.1",
            "localhost",
            "openchamber-preview.localhost",
            "testserver",
        }
        if dashboard_address:
            allowed_hosts.add(dashboard_address)
        if host not in allowed_hosts:
            return JSONResponse({"error": "Configured dashboard host required"}, 403)
        # Trust the accepted socket, never Host/Forwarded headers, for isolation.
        local_address = (request.scope.get("server") or (None, None))[0]
        if dashboard_address and local_address == dashboard_address:
            path = request.url.path
            if path == "/models" or path == "/v1" or path.startswith("/v1/"):
                return JSONResponse(
                    {"error": "Inference API is available on loopback only"}, 403
                )
        origin = request.headers.get("origin")
        if origin and urlsplit(origin).netloc != request.headers.get("host"):
            return JSONResponse({"error": "Same-origin requests required"}, 403)
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            if request.url.path.startswith("/api/"):
                if not secrets.compare_digest(
                    request.headers.get("x-menagerie-token", ""), csrf
                ):
                    return JSONResponse(
                        {"error": "Current dashboard token required"}, 403
                    )
            try:
                length = int(request.headers.get("content-length", "0"))
            except ValueError:
                return JSONResponse({"error": "Invalid content length"}, 400)
            if length > 16 * 1024 * 1024:
                return JSONResponse({"error": "Request body exceeds 16 MiB"}, 413)
            if request.headers.get("transfer-encoding"):
                return JSONResponse(
                    {
                        "error": "Content-Length required; chunked request bodies are not accepted"
                    },
                    411,
                )
        guarded = request.method not in {
            "GET",
            "HEAD",
            "OPTIONS",
        } or request.url.path.startswith("/v1/")
        if guarded and coordinated_restart.draining:
            return JSONResponse(
                {"error": "Menagerie is draining active work for a restart."},
                503,
                headers={"Retry-After": "3"},
            )
        if guarded and (
            coordinated_update.draining
            or (
                boot_check
                and request.url.path != "/api/daemon/shutdown"
                and restart_result(store.root).get("state") == "restarting"
            )
        ):
            return JSONResponse({"error": "Menagerie is restarting to update"}, 503)
        if guarded:
            coordinated_update.admitted += 1
        try:
            response = await call_next(request)
        finally:
            if guarded:
                coordinated_update.admitted -= 1
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    mount_benchmarks(app, manager)

    @app.post("/api/resources/preview")
    async def resource_preview(body: ResourcePreview):
        from .resources import preview

        return preview(manager, [d.model_dump() for d in body.members])

    def active_throughput_samples():
        now = time.time()

        def fresh(sample):
            ident = sample["deployment_id"]
            return 0 <= now - sample["ts"] <= 5 and manager.inflight.get(ident, 0)

        streams = [s for s in current_stream_timings.values() if fresh(s)]
        slots = [s for s in manager.slot_throughput.values() if fresh(s)]
        return (
            [s for s in streams if (s["generation_tok_s"] or 0) > 0],
            slots,
            streams,
        )

    def active_request_throughput(deployment_id):
        for samples in active_throughput_samples():
            matching = [s for s in samples if s["deployment_id"] == deployment_id]
            if matching:
                return max(matching, key=lambda sample: sample["ts"])
        return None

    def load_status():
        try:
            settings = manager.settings()
        except Exception:
            settings = Settings().model_dump()
        throughput = None
        with contextlib.suppress(sqlite3.Error, ValueError):
            throughput = latest_request_throughput(store)
        snapshot = deployment_snapshot()
        totals = store.request_totals()
        return (
            settings,
            throughput,
            deployment_rows(snapshot, settings, totals),
            serving_rows(snapshot, settings, totals),
        )

    def update_snapshot(request):
        result = updates.snapshot(local=_authorized_local(request))
        return result | {
            "can_update": handoff is not None
            and (
                result["installed"]["method"] == "managed-linux"
                or (
                    result["installed"]["method"] == "native-windows"
                    and getattr(handoff, "supports_update", lambda: False)()
                )
            )
            and can_update(request, dashboard_address),
        }

    @app.get("/api/app-updates")
    async def app_updates(request: Request):
        return update_snapshot(request)

    @app.post("/api/app-updates/check")
    async def check_app_updates(request: Request):
        updates.request_check()
        return update_snapshot(request)

    @app.post("/api/app-updates/preferences")
    async def app_update_preferences(request: Request, preferences: UpdatePreferences):
        try:
            await updates.set_preferences(preferences)
        except OSError:
            raise HTTPException(503, "Could not save update preferences") from None
        return update_snapshot(request)

    @app.get("/api/status")
    async def status(response: Response):
        state, stale = await reads.get("status", load_status)
        settings, throughput, deployed, serving = state
        if stale:
            response.headers["X-Menagerie-Stale"] = "1"
        ranked_samples = active_throughput_samples()
        live_by_model = {}
        for samples in ranked_samples:
            for sample in sorted(samples, key=lambda s: s["ts"], reverse=True):
                live_by_model.setdefault(sample["deployment_id"], sample)
        update = updates.snapshot()
        release = update["latest"] if update["status"] == "update_available" else None
        return {
            "latest_request_throughput": throughput,
            "current_request_throughput": next(iter(live_by_model.values()), None),
            "model_request_throughput": [
                reading | {"trend": manager.decode_trends.recent(ident)}
                for ident, reading in live_by_model.items()
            ],
            "model_request_queue": dict(manager.waiting_by_model),
            "version": VERSION,
            "app_update": update["status"],
            "app_update_release": (
                {"version": release["version"], "prerelease": release["prerelease"]}
                if release
                else None
            ),
            "instance_id": getattr(app.state, "instance_metadata", {}).get(
                "instance_id"
            ),
            "csrf_token": csrf,
            "host": host_view(manager, settings.get("sample_seconds", 2))
            | ({"stale": True} if stale else {}),
            "collector": manager.collector,
            "deployments": deployed,
            "serving_deployments": serving,
            "queue": manager.waiting,
            "settings": settings,
            "gateway": "/v1",
            "gateway_url": gateway_url,
            "state_path": str(store.root),
        }

    def system_dashboard(request: Request) -> bool:
        # Use the accepted socket, not the browser's Host header. The explicitly
        # enabled private-LAN dashboard shares the local dashboard's controls.
        address = (request.scope.get("server") or (None, None))[0]
        return address in {"127.0.0.1", "testserver"} or (
            dashboard_address is not None and address == dashboard_address
        )

    @app.get("/api/system")
    async def system_status(request: Request):
        dashboard = system_dashboard(request)
        supported = dashboard and callable(getattr(app.state, "request_restart", None))
        state = {
            "boot_id": app.state.boot_id,
            "restart_supported": supported,
            "logs_supported": dashboard
            and getattr(app.state, "system_log", None) is not None,
            "restart_state": coordinated_restart.state,
            "restart_error": coordinated_restart.error,
        }
        if not supported:
            state["restart_reason"] = (
                "This launcher does not support a graceful restart."
            )
        return state

    @app.post("/api/system/restart", status_code=202)
    async def system_restart(request: Request):
        if not system_dashboard(request):
            raise HTTPException(403, "Configured dashboard listener required")
        coordinated_restart.begin()
        return {"state": "draining", "boot_id": app.state.boot_id}

    @app.get("/api/system/logs")
    async def system_logs(request: Request):
        if not system_dashboard(request):
            raise HTTPException(403, "Configured dashboard listener required")
        log = getattr(app.state, "system_log", None)
        if log is None:
            raise HTTPException(409, "This launcher does not capture server logs")
        return {"text": log.text()}

    @app.post("/api/daemon/shutdown")
    async def shutdown(request: Request):
        # A private-LAN dashboard must not stop the local desktop application.
        local = (request.scope.get("server") or (None, None))[0]
        if local not in {"127.0.0.1", "testserver"}:
            raise HTTPException(403, "Daemon shutdown is loopback-only")
        callback = getattr(app.state, "request_shutdown", None)
        if callback is None:
            raise HTTPException(409, "This server does not support launcher shutdown")
        manager.stopping = True

        async def after_response():
            # Let Windows flush the response before Uvicorn closes listeners.
            await asyncio.sleep(0.1)
            callback()

        return JSONResponse(
            {"stopping": True}, background=BackgroundTask(after_response)
        )

    @app.get("/health")
    async def health():
        return {
            "ok": True,
            "service": "menagerie",
            "active": [
                d["id"] for d in store.list("deployment") if d["state"] == "READY"
            ],
            "inflight": manager.inflight,
        }

    def _template_public(asset):
        """Stable, content-free wire shape for a stored template asset.

        ``revision`` is the store's row revision, so the publisher's commit is
        ``source_revision`` (as on artifacts). Fields added after rows were
        first stored are normalized to null so clients keep a strict contract."""
        row = {
            key: asset.get(key)
            for key in (
                "id",
                "kind",
                "artifact_id",
                "name",
                "repo",
                "source_revision",
                "file_path",
                "relative_path",
                "sha256",
                "size_bytes",
                "error",
            )
        }
        if asset.get("status") is not None:
            row["status"] = asset["status"]
        return row

    def _model_rows():
        """Artifacts with their content-stripped template assets.

        The dashboard reads models from the registry, while API clients use
        /api/models; both must carry the templates the pickers select from."""
        from .companions import file_type

        by_artifact = {}
        for asset in templates.list_template_assets(store):
            by_artifact.setdefault(asset.get("artifact_id"), []).append(
                _template_public(asset)
            )
        acquired = store.list("downloaded_file")
        by_revision = {}
        weight_names = {}
        for file in acquired:
            by_revision.setdefault(
                (file.get("repo"), file.get("source_revision")), []
            ).append(file)
            owner = file.get("registered_artifact_id")
            name = file.get("name")
            if (
                owner
                and isinstance(name, str)
                and not name.startswith("/")
                and not any(part in {"", ".", ".."} for part in name.split("/"))
                and "\\" not in name
                and name.lower().endswith((".gguf", ".safetensors"))
                and file.get("role") not in {"projector", "draft-head"}
            ):
                weight_names.setdefault(
                    (owner, file.get("repo"), file.get("source_revision")), set()
                ).add(name)

        def project_model(row):
            names = weight_names.get(
                (row["id"], row.get("repo"), row.get("source_revision")), set()
            )
            revision = (row.get("repo"), row.get("source_revision"))
            companions = model_storage.companion_rows(
                row, by_revision.get(revision, [])
            )
            metadata = row.get("metadata") or {}
            if not metadata.get("projector"):
                projector = model_storage.detected_projector(row, companions, names)
                if projector:
                    metadata = metadata | {"projector": projector}
            return row | {
                "metadata": metadata,
                "quantization_label": file_type(metadata)
                if row.get("format") == "gguf"
                else None,
                "weight_files": sorted(names),
                "companion_files": [
                    {
                        "id": file["id"],
                        "role": file.get("role") or "projector",
                        "name": file["name"],
                        "size_bytes": file.get("size_bytes"),
                        "status": (
                            "missing"
                            if file.get("status") == "downloaded"
                            and not (
                                file.get("local_path")
                                and Path(file["local_path"]).is_file()
                            )
                            else file.get("status", "not_downloaded")
                        ),
                    }
                    for file in companions
                ],
                "templates": by_artifact.get(row["id"], []),
            }

        return [project_model(row) for row in store.list("artifact")]

    kinds = {
        "models": "artifact",
        "runtimes": "runtime",
        "deployments": "deployment",
        "jobs": "job",
        "deployment_sets": "deployment_set",
        # Per-file repository acquisition (Stage 3). Distinct from "models"
        # (deployable artifacts): partial files and companions remain inventory;
        # complete models are also registered as artifacts.
        "downloaded_files": "downloaded_file",
    }

    def load_registry(kind):
        if kind not in kinds:
            raise HTTPException(404)
        if kind == "deployments":
            return deployment_rows()
        if kind == "runtimes":
            return [
                r
                | {
                    "capabilities": r.get("capabilities", {})
                    | {"schema": adapters.option_schema(r)}
                }
                for r in store.list("runtime")
            ]
        if kind == "models":
            from .capabilities import inspect

            return [
                r | {"discovered_capabilities": inspect(r.get("metadata", {}))}
                for r in _model_rows()
            ]
        return store.list(kinds[kind])

    @app.get("/api/registry/{kind}")
    async def registry(kind: str, response: Response):
        if kind not in kinds:
            raise HTTPException(404)
        data, stale = await reads.get("registry:" + kind, lambda: load_registry(kind))
        if stale:
            response.headers["X-Menagerie-Stale"] = "1"
        return jobs.dashboard_jobs(data, stale) if kind == "jobs" else data

    @app.get("/api/models")
    async def models():
        return await asyncio.to_thread(_model_rows)

    @app.post("/api/capabilities/preview")
    async def capability_preview(body: CapabilityPreview):
        from .capabilities import effective

        profile = dict(body.configuration)
        artifact = store.get("artifact", profile["artifact_id"])
        runtime = store.get("runtime", profile["runtime_id"])
        selection = templates.effective_selection(
            {"template_override": body.template_override}, artifact, store
        )
        asset = selection.get("asset")
        observed = None
        if body.deployment_id:
            deployment = store.get("deployment", body.deployment_id)
            saved = deployment.get("profile_snapshot", {})
            execution_keys = ("artifact_id", "runtime_id", "config", "raw_args")
            if (
                all(saved.get(key) == profile.get(key) for key in execution_keys)
                and deployment.get("template_override") == body.template_override
            ):
                observed = runtime_protocol.observation(store, deployment)
        return effective(
            artifact,
            runtime,
            profile,
            template=asset["content"] if asset else None,
            template_source="user"
            if asset and asset.get("kind") == "custom"
            else "tokenizer",
            observation=observed,
        )

    @app.get("/api/models/{ident}/templates")
    async def model_templates(ident: str):
        return [
            _template_public(t) for t in templates.list_template_assets(store, ident)
        ]

    @app.get("/api/templates/{ident}")
    async def template_detail(ident: str):
        asset = store.get("template", ident)
        return asset

    @app.post("/api/templates")
    async def create_template(request: Request):
        body = await request.json()
        artifact_id = body.get("artifact_id")
        content = body.get("content")
        if not isinstance(content, str) or not content.strip():
            raise ValueError("Custom template content is required")
        if len(content.encode("utf-8")) > templates.TEMPLATE_MAX_SIZE:
            raise ValueError("Template exceeds the 4 MiB limit")
        base = None
        if body.get("base_asset_id"):
            base = store.get("template", body["base_asset_id"])
            if base.get("kind") != "embedded":
                raise ValueError(
                    "A custom template must be copied from an existing template"
                )
        asset = {
            "id": uid(),
            "kind": "custom",
            "artifact_id": artifact_id,
            "name": (base["name"] + " (custom)") if base else "custom",
            "repo": base.get("repo") if base else None,
            "revision": base.get("revision") if base else None,
            "file_path": str(templates.write_custom_template(store, content)),
            "relative_path": "custom.jinja",
            "sha256": templates.sha256_text(content),
            "size_bytes": len(content.encode("utf-8")),
            "content": content,
            "status": "available",
            "error": None,
        }
        return store.put("template", asset)

    @app.put("/api/templates/{ident}")
    async def update_template(ident: str, request: Request):
        asset = store.get("template", ident)
        if asset.get("kind") != "custom":
            raise Conflict("Only custom templates can be edited")
        body = await request.json()
        content = body.get("content")
        if not isinstance(content, str) or not content.strip():
            raise ValueError("Template content is required")
        if len(content.encode("utf-8")) > templates.TEMPLATE_MAX_SIZE:
            raise ValueError("Template exceeds the 4 MiB limit")
        updated = {
            **asset,
            "content": content,
            "sha256": templates.sha256_text(content),
            "size_bytes": len(content.encode("utf-8")),
            "file_path": str(templates.write_custom_template(store, content)),
            "status": "available",
            "error": None,
        }
        return store.put("template", updated)

    @app.post("/api/templates/{ident}/delete")
    async def delete_template(ident: str):
        asset = store.get("template", ident)
        if asset.get("kind") != "custom":
            raise Conflict("Published and embedded templates cannot be deleted")
        path = Path(asset["file_path"]) if asset.get("file_path") else None
        removed = False
        if path:
            try:
                path.unlink()
                removed = True
            except OSError:
                pass
        with store.transaction() as c:
            c.execute("DELETE FROM objects WHERE kind='template' AND id=?", (ident,))
            store.event(
                "delete",
                {"kind": "template", "id": ident, "disk_files_removed": removed},
                c=c,
            )
        return {"deleted": ident, "disk_files_removed": removed}

    @app.post("/api/models/{ident}/refresh-templates")
    async def refresh_templates_endpoint(ident: str):
        return jobs.submit(
            "Refresh chat templates",
            lambda j: jobs.refresh_templates(ident),
            model_id=ident,
        )

    @app.post("/api/models/{ident}/template-default")
    async def set_template_default(ident: str, request: Request):
        body = await request.json()
        source = body.get("source")
        asset_id = body.get("asset_id")
        if source not in templates.TEMPLATE_SOURCES:
            raise ValueError(
                "Model template default source must be automatic, embedded, "
                "published, or custom"
            )
        async with manager.lock:
            with store.transaction() as c:
                artifact = store.get("artifact", ident, c)
                if source == "automatic":
                    selection = {"source": "automatic", "asset_id": None}
                else:
                    if not isinstance(asset_id, str) or not asset_id:
                        raise ValueError("A named template requires its asset id")
                    asset = next(
                        (
                            t
                            for t in store.list("template", c)
                            if t.get("id") == asset_id
                        ),
                        None,
                    )
                    if asset is None:
                        raise ValueError(
                            "Model template default references a missing template"
                        )
                    if asset.get("artifact_id") not in (None, ident):
                        raise ValueError(
                            "Model template default must belong to this model"
                        )
                    selection = {"source": source, "asset_id": asset_id}
                artifact["template_default"] = selection
                saved = store.put("artifact", artifact, c=c)
        return {
            **saved,
            "templates": [
                _template_public(t)
                for t in templates.list_template_assets(store, ident)
            ],
        }

    @app.get("/api/engines/catalog")
    async def engine_catalog():
        from .engine_catalog import sources

        return sources()

    @app.get("/api/engines/releases")
    async def engine_releases():
        from .managed_engines import catalog

        return await catalog(manager.client, store)

    @app.post("/api/engines/install")
    async def engine_install(request: Request):
        from .managed_engines import check_dependents, install, matching_install

        body = await request.json()
        recipe = store.get("engine_recipe", body["recipe_id"])
        replace_id = body.get("replace_engine_id")
        old = matching_install(store, recipe, replace_id)
        if old and old["managed"]["recipe_id"] != recipe["id"]:
            check_dependents(manager, old["id"])
        # The receipt identifies the exact build, even after navigation or a
        # lost response. A retry must not start a second active install.
        active = next(
            (
                row
                for row in store.list("job")
                if row.get("engine_recipe_id") == recipe["id"]
                and row["state"] in {"QUEUED", "RUNNING", "STOPPING"}
            ),
            None,
        )
        if active:
            return active
        return jobs.submit(
            f"{'Update' if replace_id else 'Install'} {recipe.get('source_name') or recipe['engine']} {recipe['version']}",
            lambda ident: (
                install(jobs, ident, recipe["id"], replace_id=replace_id)
                if replace_id
                else install(jobs, ident, recipe["id"])
            ),
            operation="engine-install",
            engine_recipe_id=recipe["id"],
        )

    @app.get("/api/models/{ident}/engine-recommendation")
    async def engine_recommendation(ident: str):
        from .engine_catalog import recommend

        return recommend(store.get("artifact", ident))

    @app.get("/api/deployments")
    async def deployments():
        return await asyncio.to_thread(deployment_rows)

    @app.get("/api/deployments/alias/suggest")
    async def suggest_alias(
        name: str = Query(..., min_length=1), exclude: str | None = None
    ):
        """Deterministic API-identifier preview for a display name.

        Reads the current deployment aliases server-side so the returned
        value is the one that would be stored. The slug is a pure function
        of the name: same name and registry always yield the same identifier.
        """
        rows = store.list("deployment") + [
            r["data"]
            for snap in store.list("desired")
            for r in snap["rows"]
            if r["kind"] == "deployment"
        ]
        taken = {d["alias"] for d in rows if d["id"] != exclude}
        alias = resolve_alias(name, taken)
        return {
            "alias": alias,
            "base": slug(name),
            "mode": "generated",
        }

    @app.get("/api/serving-deployments")
    async def serving_deployments():
        return await asyncio.to_thread(serving_rows)

    @app.post("/api/deployment-sets")
    async def save_deployment_set(body: DeploymentSet, expected: int | None = None):
        missing = sorted(POOL_FIELDS - body.model_fields_set)
        if missing:
            raise ValueError(
                "Send the complete pool configuration; missing: "
                + ", ".join(missing)
                + ". A pool save replaces every shared field, so an omitted field cannot mean unchanged."
            )
        async with manager.lock:
            with store.transaction() as c:
                data = body.model_dump(exclude={"members"})
                if "router_swap_limit" not in body.model_fields_set:
                    # Older clients must not unset a saved native swap limit.
                    data.pop("router_swap_limit", None)
                drafts = (
                    [m.model_dump(exclude_none=True) for m in body.members]
                    if body.members is not None
                    else None
                )
                cleared = (
                    [explicit_nulls(m) for m in body.members]
                    if body.members is not None
                    else []
                )
                previous_pool = (
                    store.get("deployment_set", data["id"], c)
                    if data.get("id")
                    else None
                )
                if previous_pool and (
                    model_setup.desired(store, previous_pool["id"])
                    or any(
                        m["state"] in ACTIVE
                        for m in manager.unit(previous_pool["id"])["members"]
                    )
                ):
                    if expected != previous_pool["revision"]:
                        raise Conflict(
                            "Revision changed; review changes before applying"
                        )
                    operation = aops.find_op(store, previous_pool["id"])
                    if operation and operation.state in qa.ApplyState.IN_FLIGHT:
                        raise Conflict(
                            "Cancel the scheduled application before editing pool settings"
                        )
                    member_ids = (
                        [m.get("id") for m in drafts]
                        if drafts is not None
                        else data["member_ids"]
                    )
                    if member_ids != previous_pool["member_ids"]:
                        raise Conflict("Unload the pool before changing membership")
                    if not data.get("engine_pool"):
                        raise ValueError("Only native router pools are supported")
                    proposed = previous_pool | data | {"member_ids": member_ids}
                    members = (
                        drafts
                        if drafts is not None
                        else [store.get("deployment", i, c) for i in member_ids]
                    )
                    rows = [{"kind": "deployment_set", "data": proposed}]
                    for index, member in enumerate(members):
                        member = member | {
                            k: proposed[k]
                            for k in deployment_sets.POLICY_KEYS
                            if k != "enabled"
                        }
                        prepared = save_member(
                            member,
                            c=c,
                            owner_id=proposed["id"],
                            prepare=True,
                            pool_settings=proposed,
                            cleared=cleared[index] if drafts is not None else (),
                        )
                        rows.append({"kind": "deployment", "data": prepared})
                    snap = {"id": proposed["id"], "rows": rows}
                    model_setup.validate_snapshot(store, snap)
                    store.put("desired", snap, c=c)
                    aops.save_op(
                        store,
                        qa.create_op(
                            proposed["id"],
                            model_setup.fingerprint(snap),
                            aops.current_applied_rev(store, proposed["id"]) or "",
                            time.time(),
                        ),
                        c=c,
                    )
                    return proposed | {"changes_pending": True}
                removed = set()
                if drafts is not None:
                    if data["member_ids"]:
                        raise ValueError("Provide model configurations, not member IDs")
                    previous = (
                        store.get("deployment_set", data["id"], c)
                        if data.get("id")
                        else None
                    )
                    owned = set(previous["member_ids"] if previous else [])
                    ids = [m["id"] for m in drafts if m.get("id")]
                    if len(ids) != len(set(ids)) or any(i not in owned for i in ids):
                        raise Conflict(
                            "Existing members must belong to this deployment; copy their configuration to reuse a model"
                        )
                    affected = [store.get("deployment", i, c) for i in owned]
                    if any(
                        d["state"] in ACTIVE or manager.inflight.get(d["id"], 0)
                        for d in affected
                    ):
                        raise Conflict(
                            "Unload the deployment before editing its models"
                        )
                    data["member_ids"] = []
                    for index, draft in enumerate(drafts):
                        draft.update(
                            {
                                k: data[k]
                                for k in deployment_sets.POLICY_KEYS
                                if k != "enabled"
                            }
                        )
                        member = save_member(
                            draft,
                            c=c,
                            owner_id=data.get("id"),
                            pool_settings=data if data.get("engine_pool") else None,
                            cleared=cleared[index],
                        )
                        data["member_ids"].append(member["id"])
                    removed = owned - set(data["member_ids"])
                saved = save_set(data, expected, c)
                for ident in removed:
                    # Members are never orphaned into standalone deployments:
                    # removing one from the pool drops its deployment record.
                    # Model files stay on disk.
                    member = store.get("deployment", ident, c)
                    store.delete("deployment", ident, c)
                    store.event(
                        "deployment_removed",
                        {"name": member["name"], "pool": saved["name"]},
                        ident,
                        c,
                    )
                return saved

    @app.post("/api/serving-deployments/{ident}/validate")
    async def validate_serving(ident: str):
        return manager.plan([ident])

    @app.post("/api/serving-deployments/{ident}/start")
    async def start_serving(ident: str, request: Request):
        body = await request.json()
        if not body.get("plan_token"):
            raise Conflict("Review the launch plan first")
        unit = manager.unit(ident)
        return jobs.submit(
            "Load " + unit["name"],
            lambda job: manager.activate(
                [ident], body.get("override", False), token=body["plan_token"]
            ),
            deployment_id=ident,
            operation="load",
        )

    @app.post("/api/serving-deployments/{ident}/stop")
    async def stop_serving(ident: str, request: Request):
        cancel = (await request.json()).get("cancel_requests", False)
        if not isinstance(cancel, bool):
            raise ValueError("cancel_requests must be true or false")
        unit = manager.unit(ident)
        return jobs.submit(
            "Unload " + unit["name"],
            lambda job: manager.stop(
                ident,
                cancel_requests=cancel,
                progress=lambda text: jobs.progress(job, text),
            ),
            deployment_id=ident,
            operation="unload",
        )

    @app.post("/api/serving-deployments/{ident}/enabled")
    async def enable_serving(ident: str, request: Request):
        enabled = (await request.json()).get("enabled")
        if not isinstance(enabled, bool):
            raise ValueError("enabled must be true or false")
        async with manager.lock:
            unit = manager.unit(ident)
            if any(d["state"] in ACTIVE for d in unit["members"]) or manager.unit_busy(
                unit
            ):
                raise Conflict(
                    "Unload the deployment before changing client availability"
                )
            with store.transaction() as c:
                if unit["multi_model"]:
                    stored = store.get("deployment_set", unit["id"], c)
                    store.put("deployment_set", stored | {"enabled": enabled}, c=c)
                for i in unit["member_ids"]:
                    store.put(
                        "deployment",
                        store.get("deployment", i, c) | {"enabled": enabled},
                        c=c,
                    )
                store.event(
                    "deployment",
                    {"enabled": enabled, "name": unit["name"]},
                    unit["id"],
                    c,
                )
            return deployment_sets.describe(
                manager.unit(ident), manager.settings(), manager.inflight
            )

    @app.post("/api/deployment-sets/{ident}/members/{member_id}/move")
    async def move_member(ident: str, member_id: str, body: MovePoolMember):
        """Move one model without replacing its identifier, profile or history."""
        if ident == body.destination_id:
            raise ValueError("Choose a different destination pool")
        async with manager.lock:
            source = manager.unit(ident)
            target = manager.unit(body.destination_id)
            if (
                not all(
                    unit.get("engine_pool") and unit.get("multi_model")
                    for unit in (source, target)
                )
                or source["id"] != ident
                or target["id"] != body.destination_id
            ):
                raise Conflict("The source and destination must be native router pools")
            if (
                source["revision"] != body.source_revision
                or target["revision"] != body.destination_revision
            ):
                raise Conflict("Pool configuration changed; review the move again")
            if member_id not in source["member_ids"]:
                raise Conflict("The model is no longer in the source pool")
            if source["enabled"] != target["enabled"]:
                raise Conflict("The pools must have the same client availability")
            for unit in (source, target):
                if model_setup.desired(store, unit["id"]):
                    raise Conflict(
                        "Apply or discard pending changes in both pools first"
                    )
                if (
                    unit["id"] in manager.apply_holds
                    or manager.unit_busy(unit)
                    or any(d["state"] in ACTIVE for d in unit["members"])
                ):
                    raise Conflict("Unload both pools before moving the model")
            member = next(d for d in source["members"] if d["id"] == member_id)
            issues = pool_edit.eligible_for_pool(member, target, store)
            if (member["runtime_id"], member["gpu"]) != (
                target["runtime_id"],
                target.get("gpu"),
            ):
                issues.append(
                    "The model and destination must use the same engine and device"
                )
            if issues:
                raise Conflict("; ".join(issues))
            with store.transaction() as c:
                old = store.get("deployment_set", ident, c)
                destination = store.get("deployment_set", body.destination_id, c)
                old["member_ids"] = [i for i in old["member_ids"] if i != member_id]
                destination["member_ids"] = [*destination["member_ids"], member_id]
                if body.router_swap_limit is not None:
                    destination["router_swap_limit"] = body.router_swap_limit
                # Saving the destination now sees a single owner, in the same
                # transaction. An error restores both memberships.
                store.put("deployment_set", old, expected=body.source_revision, c=c)
                saved = save_set(destination, expected=body.destination_revision, c=c)
                store.event(
                    "deployment_member_moved",
                    {
                        "source": ident,
                        "destination": saved["id"],
                        "member_id": member_id,
                    },
                    member_id,
                    c,
                )
            return deployment_sets.describe(
                manager.unit(target["id"]), manager.settings(), manager.inflight
            )

    @app.post("/api/deployment-sets/{ident}/members/{member_id}/remove")
    async def remove_member(ident: str, member_id: str, expected: int):
        async with manager.lock:
            unit = manager.unit(ident)
            if unit["id"] != ident or unit["revision"] != expected:
                raise Conflict("Deployment changed; refresh before removing a model")
            if member_id not in unit["member_ids"]:
                raise Conflict("Model is not a member of this pool")
            if model_setup.desired(store, unit["id"]):
                raise Conflict(
                    "Apply or discard the pending pool changes before removing a model"
                )
            if manager.unit_busy(unit) or any(
                d["state"] in ACTIVE for d in unit["members"]
            ):
                raise Conflict("Unload the pool before removing a model")
            with store.transaction() as c:
                member = store.get("deployment", member_id, c)
                stored = store.get("deployment_set", unit["id"], c)
                store.put(
                    "deployment_set",
                    stored
                    | {
                        "member_ids": [
                            i for i in stored["member_ids"] if i != member_id
                        ]
                    },
                    expected=unit["revision"],
                    c=c,
                )
                # The member's deployment record is dropped only; its model files
                # and the pool's runtime installation stay put.
                store.delete("deployment", member_id, c)
                store.event(
                    "deployment_removed",
                    {"name": member["name"], "pool": unit["name"]},
                    member_id,
                    c,
                )
            return deployment_sets.describe(
                manager.unit(ident), manager.settings(), manager.inflight
            )

    @app.post("/api/deployment-sets/{ident}/delete")
    async def delete_pool(ident: str, expected: int):
        async with manager.lock:
            unit = manager.unit(ident)
            if unit["id"] != ident or unit["revision"] != expected:
                raise Conflict("Deployment changed; refresh before deleting the pool")
            if model_setup.desired(store, unit["id"]):
                raise Conflict(
                    "Apply or discard the pending pool changes before deleting it"
                )
            if manager.unit_busy(unit) or any(
                d["state"] in ACTIVE for d in unit["members"]
            ):
                raise Conflict("Unload the pool before deleting it")
            with store.transaction() as c:
                members = [store.get("deployment", i, c) for i in unit["member_ids"]]
                # Model files and the runtime installation are the owner's
                # property, not the pool's; deleting a pool drops only the
                # deployment records and the pool itself.
                for member in members:
                    store.delete("deployment", member["id"], c)
                store.delete("deployment_set", ident, c)
                store.event(
                    "pool_deleted",
                    {
                        "name": unit["name"],
                        "members": [m["name"] for m in members],
                        "member_ids": [m["id"] for m in members],
                    },
                    ident,
                    c,
                )
            return {"deleted": unit["name"], "members": [m["name"] for m in members]}

    @app.post("/api/models/local/pick")
    async def pick_local_model(
        request: Request, kind: Literal["file", "directory", "model"]
    ):
        # This opens GUI on the daemon host. Token and same-origin middleware
        # still apply; the peer, listener, Host, and browser Origin must also
        # describe a direct local dashboard request, not the LAN listener.
        server, port = request.scope.get("server") or (None, None)
        peer = request.client
        origin = request.headers.get("origin")
        page = urlsplit(origin or "")
        if (
            server not in {"127.0.0.1", "::1"}
            or not peer
            or peer.host not in {"127.0.0.1", "::1"}
            or request.url.hostname not in {"localhost", "127.0.0.1", "::1"}
            or (request.url.port or 80) != port
            or page.scheme != "http"
            or page.netloc != request.headers.get("host")
            or any(
                header.startswith("x-forwarded-") or header == "forwarded"
                for header in request.headers
            )
        ):
            raise HTTPException(403, "The system picker requires the local dashboard")
        if picker_lock.locked():
            raise HTTPException(
                409, "Close the open system picker before opening another"
            )

        async with picker_lock:
            try:
                # Consume the small POST body before waiting for disconnect;
                # only this task reads ASGI receive while the picker is open.
                await request.body()
            except ClientDisconnect:
                return {"path": None}
            initial = None
            if kind == "model":
                initial = store.root / "models"
                initial.mkdir(mode=0o700, exist_ok=True)
            monitor = asyncio.create_task(request.receive())
            picker = asyncio.create_task(
                native_picker.choose_model_path(kind, initial)
                if initial is not None
                else native_picker.choose_model_path(kind)
            )
            try:
                done, _ = await asyncio.wait(
                    {picker, monitor}, return_when=asyncio.FIRST_COMPLETED
                )
                if monitor in done:
                    # The body was consumed, so the next ASGI event is the
                    # browser closing/aborting the request.
                    monitor.result()
                    return {"path": None}
                return {"path": picker.result()}
            except native_picker.PickerUnavailable as exc:
                raise HTTPException(503, str(exc)) from exc
            finally:
                monitor.cancel()
                if not picker.done():
                    picker.cancel()
                await asyncio.gather(monitor, picker, return_exceptions=True)

    @app.post("/api/models/local")
    async def add_local_model(request: Request):
        body = await request.json()

        async def work(ident):
            jobs.progress(ident, "Reading model metadata")
            loop = asyncio.get_running_loop()
            started = time.monotonic()
            last = started

            def report(done, total):
                nonlocal last
                now = time.monotonic()
                # A local disk can read many chunks between dashboard updates.
                # Keep store writes bounded and emit the first and last sample.
                if done != 0 and done != total and now - last < 0.35:
                    return
                last = now
                elapsed = now - started
                loop.call_soon_threadsafe(
                    jobs.progress,
                    ident,
                    "Fingerprinting model files",
                    {
                        "done_bytes": done,
                        "total_bytes": total,
                        "rate_bytes_per_second": done / elapsed
                        if done and elapsed
                        else None,
                    },
                )

            artifact = await asyncio.to_thread(
                adapters.inspect_artifact, body["path"], True, report
            )
            jobs.progress(ident, "Registering model")

            artifact.update(
                id="artifact-"
                + (artifact["sha256"] or identity(artifact["local_path"]))[:20],
                source="local",
            )
            templates.ensure_defaults(artifact)
            templates.create_template_assets(
                store, artifact["id"], templates.collect_template_drafts(artifact, {})
            )
            existing = next(
                (
                    a
                    for a in store.list("artifact")
                    if a.get("sha256")
                    and a["sha256"] == artifact["sha256"]
                    or a["local_path"] == artifact["local_path"]
                ),
                None,
            )
            return existing or store.put("artifact", artifact)

        return jobs.submit("Add local model", work, operation="local-model")

    @app.post("/api/runtimes")
    async def runtime(body: Runtime):
        data = body.model_dump(exclude_none=True)
        if data["execution_kind"] == "native":
            data["executable"] = str(Path(data["executable"]).expanduser().resolve())
        if data.get("id") and any(
            d["state"] in ACTIVE and d["profile_snapshot"]["runtime_id"] == data["id"]
            for d in store.list("deployment")
        ):
            raise Conflict("Cannot change a runtime used by an active deployment")
        data["capabilities"] = await adapters.probe(data)
        if data.get("id"):
            try:
                previous = store.get("runtime", data["id"])
            except KeyError:
                previous = None
            keys = ("engine", "execution_kind", "executable", "env", "command_template")
            if previous and (
                any(previous.get(k) != data.get(k) for k in keys)
                or previous["capabilities"].get("sha256")
                != data["capabilities"].get("sha256")
            ):
                raise Conflict(
                    "Runtime installations are version-specific. Clone/register a new installation instead of changing its executable or launch identity."
                )
            if previous and previous.get("managed"):
                data["managed"] = previous["managed"]
        return store.put("runtime", data)

    @app.get("/api/runtimes/{ident}/capabilities")
    async def capabilities(ident: str):
        runtime = store.get("runtime", ident)
        fingerprint = adapters.executable_fingerprint(runtime)
        key = (ident, runtime["revision"], fingerprint)
        for previous in list(runtime_schema_tasks):
            if previous[0] == ident and previous != key:
                task = runtime_schema_tasks.pop(previous)
                task.cancel()
        if key not in runtime_schema_tasks:
            runtime_schema_tasks[key] = asyncio.create_task(
                adapters.configuration_schema(runtime)
            )
        try:
            schema = await asyncio.shield(runtime_schema_tasks[key])
        except Exception:
            runtime_schema_tasks.pop(key, None)
            raise
        return runtime["capabilities"] | {
            "schema": schema,
            "features": runtime_protocol.features(
                runtime, runtime["capabilities"].get("flags", [])
            ),
        }

    @app.post("/api/deployments")
    async def deployment(body: Deployment, expected: int | None = None):
        async with manager.lock:
            with store.transaction() as c:
                data = body.model_dump(exclude_none=True)
                if "template_override" in body.model_fields_set:
                    data["template_override"] = body.template_override
                pool_id = data.pop("pool_id", None)
                data.pop("pool", None)
                creating = not data.get("id")
                if creating:
                    # A model is always a pool member: the pool owns the shared
                    # runtime, device and serving port. There are no standalone
                    # deployments, so a new member must name its pool.
                    if not pool_id:
                        raise Conflict(
                            "Models belong to a runtime pool; target one with pool_id"
                        )
                    pool = store.get("deployment_set", pool_id, c)
                    if not pool.get("engine_pool"):
                        raise Conflict("Models can only join a runtime pool")
                    data.update(
                        runtime_id=pool["runtime_id"],
                        gpu=pool.get("gpu"),
                        port=None,
                    )
                saved = save_member(
                    data, expected, c, owner_id=pool_id, record_edit=True
                )
                if creating and pool_id:
                    pool = store.get("deployment_set", pool_id, c)
                    save_set(
                        pool | {"member_ids": [*pool["member_ids"], saved["id"]]},
                        pool["revision"],
                        c=c,
                    )
                    return store.get("deployment", saved["id"], c)
                owner = deployment_sets.unit_for(store, saved["id"])
                if owner and owner["multi_model"]:
                    store.put(
                        "deployment_set",
                        store.get("deployment_set", owner["id"], c),
                        c=c,
                    )
                return saved

    def save_member(
        data,
        expected=None,
        c=None,
        owner_id=None,
        prepare=False,
        pool_settings=None,
        cleared=(),
        record_edit=False,
    ):
        data.setdefault("gpu", None)
        all_d = store.list("deployment", c)
        desired_members = [
            r["data"]
            for snap in store.list("desired", c)
            for r in snap["rows"]
            if r["kind"] == "deployment"
        ]
        previous = next((d for d in all_d if d["id"] == data.get("id")), None)
        owner = deployment_sets.unit_for(store, data["id"]) if data.get("id") else None
        if (
            not prepare
            and owner
            and model_setup.desired(store, model_setup.unit_id(store, data["id"]))
        ):
            raise Conflict(
                "Apply or discard pending changes before using advanced editing"
            )
        if owner and owner["multi_model"]:
            if not prepare and any(m["state"] in ACTIVE for m in owner["members"]):
                raise Conflict("Unload the whole deployment before editing a model")
            if owner["id"] != owner_id and any(
                data[k] != owner[k] for k in deployment_sets.POLICY_KEYS
            ):
                raise Conflict(
                    "Edit the deployment's shared policy instead of an individual model"
                )
        if (
            not prepare
            and previous
            and (previous["state"] in ACTIVE or manager.inflight.get(previous["id"], 0))
        ):
            raise Conflict("Stop this deployment before changing its configuration")
        if previous is not None:
            # The body wins and the registry fills the gaps, so an edit never
            # drops fields it did not touch. Explicit nulls are applied after
            # the merge because they are deliberately absent from the dump.
            data = previous | data
            data.update({key: None for key in cleared})
        settings = pool_settings or (
            owner if owner and owner.get("engine_pool") else None
        )
        if settings:
            # The pool owns the member's engine, device and serving port.
            data = {
                **data,
                "runtime_id": settings["runtime_id"],
                "gpu": settings.get("gpu"),
                "port": None,
            }
        # Identifier mode: in "generated" the API ID follows the display name and
        # is regenerated outright (no compatibility alias) when the name changes;
        # in "custom" the ID is user-controlled and stable across renames.
        if (
            data.get("identifier_mode") == "generated"
            and previous is not None
            and (previous.get("name") != data.get("name"))
        ):
            taken = {
                d["alias"]
                for d in all_d + desired_members
                if d.get("id") != data.get("id")
            }
            generated = resolve_alias(data["name"], taken)
            if prepare and data["alias"] != generated:
                raise Conflict(
                    "The generated API model ID changed; review the name and identifier again"
                )
            data["alias"] = generated
        if data.get("port") in {8001, 8017}:
            raise ValueError("Ports 8001 and 8017 are reserved for Menagerie")
        if any(
            d["id"] != data.get("id")
            and (
                d["alias"] == data["alias"]
                or (
                    data["port"] is not None
                    and d["port"] is not None
                    and d["port"] == data["port"]
                )
            )
            for d in all_d + desired_members
        ):
            raise Conflict("Alias and port must be unique")
        # The deployment is its own profile: five fields, no shared entity.
        if not data.get("artifact_id") or not data.get("runtime_id"):
            raise ValueError("Deployment requires artifact_id and runtime_id")
        artifact = store.get("artifact", data["artifact_id"], c)
        runtime = store.get("runtime", data["runtime_id"], c)
        errors = adapters.validate_profile(profile_view(data), artifact, runtime)
        if errors:
            raise ValueError("; ".join(errors))
        data["catalog"] = normalize(
            profile_view(data) | {"name": data["name"]}, data["alias"]
        )
        snapshot = profile_view(data)
        override = data.get("template_override")
        if override:
            if not isinstance(override, dict) or not override.get("source"):
                raise ValueError("Template override must name a source")
            if override.get("source") not in ("embedded", "published", "custom"):
                raise ValueError(
                    "Template override must be embedded, published, or custom"
                )
            asset = next(
                (
                    t
                    for t in store.list("template", c)
                    if t.get("id") == override.get("asset_id")
                ),
                None,
            )
            if asset is None:
                raise ValueError("Template override references a missing template")
            snapshot_artifact = snapshot.get("artifact_id")
            if snapshot_artifact and asset.get("artifact_id") not in (
                None,
                snapshot_artifact,
            ):
                raise ValueError(
                    "Template override must belong to the deployment's model"
                )
        data.update(state="STOPPED", profile_snapshot=snapshot, reservation_active=0)
        if prepare:
            data.setdefault("id", uid())
            data["revision"] = previous["revision"] if previous else 0
            return data
        saved = store.put("deployment", data, expected, c=c)
        if previous is None:
            record_deployment_created(saved, "deployment", c)
        elif record_edit:
            record_member_edit(previous, saved, c)
        return saved

    @app.post("/api/model-setups")
    async def model_setup_save(body: Deployment, expected: int | None = None):
        return await save_model_setup(body, expected)

    async def save_model_setup(body: Deployment, expected=None, *, imported_id=None):
        async with manager.lock:
            data = body.model_dump(exclude_none=True)
            if imported_id:
                existing = next(
                    (d for d in store.list("deployment") if d["id"] == imported_id),
                    None,
                )
                if existing:
                    return model_setup.projection(store, existing)
                names = store.list("deployment") + [
                    row["data"]
                    for snapshot in store.list("desired")
                    for row in snapshot["rows"]
                    if row["kind"] == "deployment"
                ]
                data["alias"] = resolve_alias(
                    data["name"], {row["alias"] for row in names}
                )
                occupied = {
                    row.get("port")
                    for kind in ("deployment", "deployment_set")
                    for row in store.list(kind)
                }
                port = next((p for p in range(8120, 65536) if p not in occupied), None)
                if port is None:
                    raise Conflict("There are no free pool ports")
                data["pool"]["port"] = port
            if "template_override" in body.model_fields_set:
                data["template_override"] = body.template_override
            pool_id = data.pop("pool_id", None)
            pool_spec = data.pop("pool", None)
            previous = store.get("deployment", data["id"]) if data.get("id") else None
            if previous and (expected is None or previous["revision"] != expected):
                raise Conflict("Revision changed; review changes before saving")
            if previous is not None and (pool_id is not None or pool_spec is not None):
                raise ValueError("Pool targeting is only for new members")
            owner = (
                manager.unit(model_setup.unit_id(store, previous["id"]))
                if previous
                else None
            )
            if owner:
                op = aops.find_op(store, owner["id"])
                if op and op.state in qa.ApplyState.IN_FLIGHT:
                    raise Conflict(
                        "A change is already being applied; cancel it before editing"
                    )
                if not aops.load_applied(store, owner["id"]):
                    aops.record_applied(store, owner)
            with store.transaction() as c:
                # Resolve the member's pool: a member edit inherits the set it
                # already belongs to; a new member targets an explicit pool,
                # or an inline spec that creates the pool atomically with it;
                # nothing else makes a member pooled.
                pool_id_for_member = None
                if previous is not None:
                    pool_id_for_member = owner["id"] if owner["multi_model"] else None
                elif pool_spec is not None:
                    pool_id_for_member = save_set(
                        {
                            "id": uid(),
                            "name": pool_spec["name"],
                            "engine_pool": True,
                            "runtime_id": pool_spec["runtime_id"],
                            "gpu": pool_spec.get("gpu"),
                            "port": pool_spec["port"],
                            "max_loaded": pool_spec.get("max_loaded", 4),
                            "member_ids": [],
                            "enabled": True,
                            "residency": pool_spec.get("residency", "on-demand"),
                            "priority": pool_spec.get("priority", 50),
                            "idle_timeout": pool_spec.get("idle_timeout", 300),
                            "allow_eviction": pool_spec.get("allow_eviction", False),
                            "queue_timeout": pool_spec.get("queue_timeout", 300),
                        },
                        c=c,
                    )["id"]
                elif pool_id is not None:
                    pool_id_for_member = pool_id
                else:
                    raise Conflict(
                        "Models belong to a runtime pool; choose one with pool_id or pool"
                    )
                if pool_id_for_member is not None and not data.get("id"):
                    pool = store.get("deployment_set", pool_id_for_member, c)
                    if not pool.get("engine_pool"):
                        raise Conflict("Models can only be added to a runtime pool")
                    data["runtime_id"] = pool["runtime_id"]
                    data["gpu"] = pool["gpu"]
                    data["port"] = None
                if imported_id:
                    data["id"] = imported_id
                prepared = save_member(
                    data, c=c, owner_id=pool_id_for_member, prepare=True
                )
                pool = (
                    store.get("deployment_set", pool_id_for_member, c)
                    if pool_id_for_member
                    else None
                )
                pool_unit = (
                    deployment_sets.unit_for(store, pool_id_for_member)
                    if pool_id_for_member
                    else None
                )
                if pool is not None and previous is None:
                    if pool.get("engine_pool") and pool_edit.eligible_for_pool(
                        prepared, pool, store
                    ):
                        raise Conflict(
                            "This setup is incompatible with its pool; choose compatible engine, device and settings"
                        )
                    if any(
                        prepared[k] != pool[k]
                        for k in deployment_sets.POLICY_KEYS
                        if k != "enabled"
                    ):
                        raise Conflict(
                            "Shared policy belongs to the pool; edit it from the pool"
                        )
                key = pool["id"] if pool else prepared["id"]
                pending_snapshot = model_setup.desired(store, key)
                needs_apply = bool(
                    pending_snapshot
                    or pool_unit is not None
                    and any(m["state"] in ACTIVE for m in pool_unit["members"])
                )
                if needs_apply:
                    if previous is None:
                        raise Conflict("Unload the pool before adding a model")
                    op = aops.find_op(store, key)
                    if op and op.state in qa.ApplyState.IN_FLIGHT:
                        raise Conflict(
                            "A change is already being applied; cancel it before editing"
                        )
                    snap = pending_snapshot or model_setup.snapshot(store, pool_unit)
                    snap["rows"] = [
                        r
                        for r in snap["rows"]
                        if not (
                            r["kind"] == "deployment"
                            and r["data"]["id"] == prepared["id"]
                        )
                    ]
                    snap["rows"].append({"kind": "deployment", "data": prepared})
                    model_setup.validate_snapshot(store, snap)
                    saved = store.put("deployment", previous, expected=expected, c=c)
                    store.put("desired", snap, c=c)
                    op = qa.create_op(
                        key,
                        model_setup.fingerprint(snap),
                        aops.current_applied_rev(store, key) or "",
                        time.time(),
                    )
                    aops.save_op(store, op, c=c)
                else:
                    saved = store.put("deployment", prepared, expected=expected, c=c)
                    # A completed shared import already records its own origin
                    # against this member; don't create a duplicate timeline row.
                    if previous is None and not imported_id:
                        record_deployment_created(saved, "deployment", c)
                    elif previous is not None:
                        record_member_edit(previous, saved, c)
                    if pool:
                        if saved["id"] not in pool["member_ids"]:
                            pool["member_ids"].append(saved["id"])
                        store.put("deployment_set", pool, c=c)
            return model_setup.projection(store, saved)

    @app.post("/api/shared-deployments/files")
    async def shared_deployment_files(request: Request):
        from . import shared_deployment

        raw = await request.body()
        if len(raw) > 8192:
            raise HTTPException(413, "Shared deployment is too large")
        try:
            ref = shared_deployment.validate(json.loads(raw))["model"]
            manifest = await jobs.manifest(
                ref["repo"], ref["revision"], verify_local=True
            )
            _, files, roles = shared_deployment.file_plan(ref, manifest)
        except (UnicodeError, ValueError) as exc:
            raise HTTPException(409, str(exc)) from exc
        return [
            {
                "name": file["name"],
                "size": file.get("size"),
                "installed": file["status"] == "downloaded",
                "available_locally": bool(file.get("available_locally")),
                "role": roles.get(file["name"], "weights"),
            }
            for file in files
        ]

    @app.post("/api/shared-deployments/import", status_code=202)
    async def shared_deployment_import(request: Request):
        from . import shared_deployment

        raw = await request.body()
        if len(raw) > 8192:
            raise HTTPException(413, "Shared deployment is too large")
        try:
            share = shared_deployment.validate(json.loads(raw))
        except (UnicodeError, ValueError) as exc:
            raise HTTPException(400, str(exc)) from exc
        ident = "shared-" + identity(share)[:32]
        existing = next((d for d in store.list("deployment") if d["id"] == ident), None)
        for previous in store.list("job"):
            if (
                previous.get("operation") == "shared_deployment_import"
                and previous.get("deployment_id") == ident
                and (
                    previous["state"] in {"QUEUED", "RUNNING"}
                    or previous["state"] == "SUCCEEDED"
                    and existing is not None
                )
            ):
                return previous

        async def work(job_id):
            # If the daemon was interrupted after the atomic save but before
            # marking success, retry returns the existing deployment unchanged.
            saved = next(
                (d for d in store.list("deployment") if d["id"] == ident), None
            )
            if saved is not None:
                return {"deployment_id": ident}
            artifact, runtime, config = await shared_deployment.acquire(
                jobs, job_id, share
            )
            jobs.import_step(job_id, "Saving the deployment")
            policy = {**share["policy"], "residency": "on-demand"}
            body = Deployment.model_validate(
                {
                    "name": share["name"],
                    "alias": "shared-import",
                    "artifact_id": artifact["id"],
                    "runtime_id": runtime["id"],
                    "identifier_mode": "generated",
                    "runtime_assignment": "automatic",
                    "gpu": None,
                    "port": None,
                    "config": config,
                    "raw_args": [],
                    "catalog": share.get("catalog", {}),
                    "enabled": True,
                    **policy,
                    "pool": {
                        "name": share["name"] + " runtime",
                        "runtime_id": runtime["id"],
                        "gpu": None,
                        "port": 8120,
                        **policy,
                    },
                }
            )
            await save_model_setup(body, imported_id=ident)
            return {"deployment_id": ident}

        # These admission checks and the persisted queued insert do not yield,
        # so identical submissions can't enqueue two active imports.
        return jobs.submit(
            "Import deployment: " + share["name"],
            work,
            operation="shared_deployment_import",
            repo=share["model"]["repo"],
            deployment_id=ident,
        )

    @app.post("/api/deployments/{ident}/validate")
    async def validate(ident: str):
        return manager.plan([ident])

    @app.post("/api/deployments/{ident}/start")
    async def start(ident: str, request: Request):
        body = await request.json()
        return jobs.submit(
            "Start deployment",
            lambda job: manager.activate(
                [ident], body.get("override", False), token=body.get("plan_token")
            ),
        )

    @app.post("/api/deployments/{ident}/load-model")
    async def load_model(ident: str, body: dict):
        if not body.get("plan_token"):
            raise Conflict("Review the launch plan before loading")
        return jobs.submit(
            "Load model",
            lambda job: manager.load_model(
                ident,
                body["plan_token"],
                step=lambda message: jobs.model_load_step(job, ident, message),
            ),
            deployment_id=ident,
            operation="load",
        )

    @app.post("/api/deployments/{ident}/unload-model")
    async def unload_model(ident: str):
        member = store.get("deployment", ident)
        if not manager.unit(ident).get("engine_pool"):
            raise Conflict(
                "This engine cannot unload models separately from its runtime"
            )
        for existing in reversed(store.list("job")):
            if (
                existing.get("deployment_id") == ident
                and existing.get("operation") == "model-unload"
                and existing["state"] in {"QUEUED", "RUNNING"}
            ):
                return existing
        return jobs.submit(
            "Unload model: " + member["name"],
            lambda job: manager.unload_model(
                ident, progress=lambda text: jobs.progress(job, text)
            ),
            deployment_id=ident,
            operation="model-unload",
        )

    @app.post("/api/deployments/{ident}/stop")
    async def stop(ident: str, request: Request):
        cancel = (await request.json()).get("cancel_requests", False)
        if not isinstance(cancel, bool):
            raise ValueError("cancel_requests must be true or false")
        return jobs.submit(
            "Stop deployment",
            lambda job: manager.stop(
                ident,
                cancel_requests=cancel,
                progress=lambda text: jobs.progress(job, text),
            ),
        )

    @app.post("/api/deployments/{ident}/appearance")
    async def save_deployment_appearance(ident: str, body: DeploymentAppearance):
        # Display metadata is independent of desired/applied configuration. It
        # can change while loaded or while a runtime change awaits review.
        async with manager.lock:
            with store.transaction() as c:
                store.get("deployment", ident, c)
                return store.put(
                    "deployment_appearance",
                    {
                        "id": ident,
                        "icon": body.icon,
                        "icon_color": body.icon_color if body.icon else None,
                    },
                    expected=body.revision,
                    c=c,
                )

    @app.post("/api/deployments/{ident}/enabled")
    async def set_deployed(ident: str, request: Request):
        body = await request.json()
        enabled = body.get("enabled")
        if not isinstance(enabled, bool):
            raise ValueError("enabled must be true or false")
        async with manager.lock:
            d = store.get("deployment", ident)
            unit = manager.unit(ident)
            if model_setup.desired(store, model_setup.unit_id(store, ident)):
                raise Conflict(
                    "Apply or discard pending changes before changing availability"
                )
            if unit["multi_model"] and not unit.get("engine_pool"):
                raise Conflict("Change client availability on the whole deployment")
            if d["enabled"] != enabled:
                store.put("deployment", d | {"enabled": enabled}, historical=False)
                store.event(
                    "deployment", {"alias": d["alias"], "enabled": enabled}, ident
                )
            return store.get("deployment", ident)

    # ---- Stage 4: desired/applied split + explicit queued-apply ----

    @app.get("/api/deployments/{ident}/pending")
    async def pending_status(ident: str):
        """Report a saved proposal separately from the authoritative configuration."""
        key = model_setup.unit_id(store, ident)
        desired = model_setup.desired(store, key)
        unit = (
            deployment_sets.unit_for(model_setup.PreviewStore(store, desired), key)
            if desired
            else manager.unit(ident)
        )
        status = aops.pending(store, unit)
        return {
            "unit_id": unit["id"],
            "unit_name": unit.get("name"),
            "multi_model": bool(unit.get("multi_model")),
            "op": aops.op_public(status["op"]) if status["op"] is not None else None,
            "desired_rev": model_setup.fingerprint(desired)
            if desired
            else status["desired_rev"],
            "applied_rev": status["applied_rev"],
            "pending": bool(desired),
            "scope_fingerprint": aops.scope_fingerprint(unit),
            "affected_ids": list(unit.get("member_ids", [])),
            "affected": [m.get("name") for m in unit.get("members", [])],
            "loaded": any(m["state"] in ACTIVE for m in manager.unit(key)["members"]),
            "inflight": sum(
                manager.inflight.get(i, 0) for i in manager.unit(key)["member_ids"]
            ),
        }

    @app.get("/api/deployments/{ident}/action-scope")
    async def action_scope_view(ident: str, action: str, member_id: str | None = None):
        """The honest scope of an action on this deployment's pool: does it act
        on just this model or on the whole pool? The UI labels the action with
        the returned ``scope_label`` so a pool stop is never presented as a
        per-model unload."""
        unit = manager.unit(ident)
        return pool_edit.action_scope(action, unit, store, member_id)

    @app.get("/api/deployments/{ident}/eligibility")
    async def pool_eligibility(ident: str):
        """Can this deployment's configuration join its pool? Returns the hard
        errors only; the UI must present them and let the user choose a
        compatible pool or reconfigure. Nothing is auto-changed to fit."""
        unit = manager.unit(ident)
        if not unit.get("multi_model"):
            return {"eligible": True, "errors": []}
        d = store.get("deployment", ident)
        errors = sorted(pool_edit.eligible_for_pool(d, unit, store))
        return {"eligible": not errors, "errors": errors}

    @app.get("/api/deployments/{ident}/eviction-candidates")
    async def eviction_candidates_view(ident: str):
        """Idle models that may be unloaded so *this* model can load. Policy-
        gated (consent + non-pinned + priority) and always ``requires_consent``;
        the unit being loaded is never a candidate."""
        unit = manager.unit(ident)
        units = deployment_sets.units(store)
        candidates = pool_edit.eviction_candidates(
            units,
            selected_ids=[unit["id"]],
            inflight=manager.inflight,
            last_use=manager.last_use,
            now=time.monotonic(),
        )
        return {"candidates": candidates, "count": len(candidates)}

    @app.post("/api/deployments/{ident}/request-apply")
    async def request_apply_endpoint(ident: str, body: dict):
        """Queue a *reviewed* apply. The UI sends the ``token`` and the
        ``scope_fingerprint`` it captured when reviewing. The job revalidates
        (scope + launch plan) immediately before applying, so stale consent is
        never used. Returns the queued op plus a job id for progress polling."""
        token = body.get("token")
        scope = body.get("scope_fingerprint")
        mode = body.get("mode", "idle")
        if mode not in {"apply", "reload", "idle", "now"}:
            raise ValueError("Unknown configuration application mode")
        if mode == "now" and body.get("confirm_interrupt") is not True:
            raise Conflict(
                "Confirm interruption of active requests before reloading now"
            )
        if not token or not scope:
            raise ValueError(
                "Queuing an apply requires a reviewed token and scope fingerprint."
            )
        key = model_setup.unit_id(store, ident)
        if model_setup.desired(store, key):
            async with manager.lock:
                reviewed = model_setup.plan(manager, ident)
                if (
                    token != reviewed["plan_token"]
                    or scope != reviewed["scope_fingerprint"]
                ):
                    raise Conflict("The affected configuration changed; review again")
                if reviewed["errors"]:
                    raise Conflict("; ".join(reviewed["errors"]))
                if mode == "apply" and reviewed["loaded"]:
                    raise Conflict("Pool is loaded; review a reload before applying")
                if mode == "reload" and reviewed["inflight"]:
                    raise Conflict(
                        "Pool is serving requests; choose When Idle or Reload Now"
                    )
                op = aops.find_op(store, key)
                if op.state in qa.ApplyState.IN_FLIGHT:
                    raise Conflict("An apply is already queued")
                op = qa.create_op(
                    key,
                    model_setup.fingerprint(model_setup.desired(store, key)),
                    op.applied_rev,
                    time.time(),
                )
                aops.save_op(store, qa.request_apply(op, time.time(), token, scope))
                job = jobs.submit(
                    "Apply changes when idle",
                    lambda job: manager.apply_desired(
                        key, lambda text: jobs.progress(job, text), mode=mode
                    ),
                    deployment_id=key,
                    operation="apply",
                )
                return {
                    "op": aops.op_public(aops.find_op(store, key)),
                    "job_id": job["id"],
                }
        raise Conflict("Nothing pending to apply for this pool")

    @app.post("/api/deployments/{ident}/cancel")
    async def cancel_apply_endpoint(ident: str):
        """Cancel the queued apply before it begins. The saved change remains
        pending for a fresh review."""
        async with manager.lock:
            op = aops.cancel(store, model_setup.unit_id(store, ident))
            manager.request_changed.set()
        return {"op": aops.op_public(op)}

    @app.post("/api/deployments/{ident}/review-apply")
    async def review_apply(ident: str):
        async with manager.lock:
            return model_setup.plan(manager, ident)

    @app.post("/api/deployments/{ident}/discard")
    async def discard_endpoint(ident: str):
        """Discard pending changes: restore the last *applied* configuration and
        clear the operation. Returns the restored applied revision, or null when
        the unit was never activated (nothing to restore)."""
        async with manager.lock:
            key = model_setup.unit_id(store, ident)
            unit = manager.unit(key)
            op = aops.find_op(store, key)
            if op and op.state in qa.ApplyState.IN_FLIGHT:
                raise Conflict("Cancel the scheduled apply before discarding changes")
            snap = model_setup.desired(store, key)
            if snap:
                with store.transaction() as c:
                    store.delete("desired", key, c)
                    store.delete("queued_apply", key, c)
                restored = aops.current_applied_rev(store, key)
            else:
                restored = None
        return {"restored": restored, "scope_fingerprint": aops.scope_fingerprint(unit)}

    @app.get("/api/deployments/{ident}/logs")
    async def logs(ident: str, session_id: str | None = None):
        d = store.get("deployment", ident)
        path = Path(d.get("log_path", str(store.root / "missing")))
        if not path.is_file():
            return {"text": "No runtime log yet"}
        session = store.get("session", session_id) if session_id else None
        if session and session.get("deployment_id") != ident:
            raise ValueError("Run does not belong to this deployment")
        chunks = []
        for candidate in (path.with_suffix(".previous.log"), path):
            if not candidate.is_file():
                continue
            with candidate.open("rb") as f:
                f.seek(max(0, candidate.stat().st_size - 65536))
                chunks.extend(f.read().decode(errors="replace").splitlines())
        if session:
            selected = []
            for line in chunks:
                try:
                    ts = float(line.partition(" ")[0])
                except ValueError:
                    continue
                if session["started_at"] <= ts and (
                    session.get("ended_at") is None or ts <= session["ended_at"]
                ):
                    selected.append(line)
            chunks = selected
        return {"text": "\n".join(chunks)[-65536:] or "—"}

    @app.get("/api/deployments/{ident}/performance")
    async def performance(ident: str, hours: int = 24):
        from .resource_history import performance_samples

        return performance_samples(store, ident, max(1, min(hours, 2160)))

    def throughput_snapshot(ident, last):
        now = time.time()
        return {
            "inflight": manager.inflight.get(ident, 0),
            "current": active_request_throughput(ident),
            "last": last,
            "sampled_at": now,
            "trend": manager.decode_trends.recent(ident, now),
        }

    @app.get("/api/deployments/{ident}/throughput/current")
    async def deployment_throughput_current(ident: str):
        store.get("deployment", ident)
        return throughput_snapshot(ident, latest_request_throughput(store, ident))

    @app.get("/api/deployments/{ident}/live")
    async def deployment_live(ident: str, request: Request):
        await asyncio.to_thread(store.get, "deployment", ident)

        def sample_observation():
            row = store.get("deployment", ident)
            observation = runtime_protocol.observation(store, row) or {}
            return {
                "residency": observation.get("residency"),
                "expert_activity": observation.get("expert_activity"),
            }

        async def generate():
            with manager.live_feed.subscribe(ident) as sub:
                if sub is None:
                    yield "retry: 4000\n\n"
                    return
                # These are replaceable snapshots. Reconnect always begins
                # with current state; no replay cache and no user text.
                sub.notify("observation")
                sub.notify("completion")
                previous = None
                last_sent = 0.0
                last = initial_observation = None
                while not manager.stopping and not await request.is_disconnected():
                    try:
                        await asyncio.wait_for(sub.wake.wait(), timeout=2)
                    except TimeoutError:
                        pass
                    await asyncio.sleep(max(0, 0.25 - (time.monotonic() - last_sent)))
                    dirty = sub.drain()
                    try:
                        if "completion" in dirty:
                            last = await asyncio.to_thread(
                                latest_request_throughput, store, ident
                            )
                        if "observation" in dirty:
                            initial_observation = await asyncio.to_thread(
                                sample_observation
                            )
                    except (KeyError, sqlite3.Error):
                        # The polling fallback owns retry and stale display.
                        return
                    snapshot = throughput_snapshot(ident, last)
                    observation = manager.live_feed.latest_observation(
                        ident, initial_observation
                    )
                    if observation:
                        sample = observation["expert_activity"]
                        began = manager.request_started_at.get(ident)
                        observation = observation | {
                            "expert_live": bool(
                                sample
                                and began is not None
                                and sample["captured_at"] >= began
                            )
                        }
                    meaningful = (
                        snapshot["inflight"],
                        snapshot["current"],
                        last,
                        snapshot["trend"],
                        observation,
                        bool(
                            observation
                            and observation["expert_activity"]
                            and snapshot["sampled_at"]
                            - observation["expert_activity"]["captured_at"]
                            < 5
                        ),
                    )
                    if meaningful != previous:
                        previous = meaningful
                        last_sent = time.monotonic()
                        yield (
                            "event: deployment-live\ndata: "
                            + encode(
                                {
                                    "deployment_id": ident,
                                    "throughput": snapshot,
                                    "observation": observation,
                                }
                            )
                            + "\n\n"
                        )
                    else:
                        yield "event: heartbeat\ndata: {}\n\n"

        return StreamingResponse(
            generate(),
            media_type="text/event-stream",
            headers={"X-Accel-Buffering": "no", "Cache-Control": "no-store"},
        )

    @app.get("/api/deployments/{ident}/throughput")
    async def throughput(ident: str, hours: int = 24):
        store.get("deployment", ident)
        cutoff = time.time() - max(1, min(hours, 2160)) * 3600
        with store.connect() as c:
            rows = c.execute(
                """SELECT ts,
                          CASE WHEN json_type(data, '$.prefill_tok_s') IN ('integer', 'real')
                               THEN json_extract(data, '$.prefill_tok_s') END AS prefill,
                          CASE WHEN json_type(data, '$.generation_tok_s') IN ('integer', 'real')
                               THEN json_extract(data, '$.generation_tok_s') END AS generation
                   FROM requests
                   WHERE deployment_id=? AND ts>=? AND json_extract(data, '$.error') IS NULL
                     AND (json_type(data, '$.prefill_tok_s') IN ('integer', 'real')
                       OR json_type(data, '$.generation_tok_s') IN ('integer', 'real'))
                   ORDER BY ts DESC LIMIT 300""",
                (ident, cutoff),
            ).fetchall()
        return [
            {
                "ts": row["ts"],
                "prefill_tok_s": measured_token_rate(row["prefill"]),
                "generation_tok_s": measured_token_rate(row["generation"]),
            }
            for row in reversed(rows)
        ]

    @app.get("/api/events")
    async def events(after: int = 0):
        return await asyncio.to_thread(store.events, after)

    @app.get("/api/events/history")
    async def events_history(
        before: str | None = Query(None, max_length=256),
        limit: int = Query(60, ge=1, le=100),
        deployment_id: str | None = Query(None, max_length=128),
        event: int | None = Query(None, gt=0, le=activity_history.MAX_SEQ),
        request: str | None = Query(None, max_length=128),
    ):
        try:
            cursor = activity_history.decode_cursor(before)
        except (ValueError, OverflowError):
            raise HTTPException(422, "Invalid history cursor") from None
        ids = manager.unit(deployment_id)["member_ids"] if deployment_id else None
        return await asyncio.to_thread(
            activity_history.page, store, cursor, limit, ids, event, request
        )

    @app.get("/api/events/origins")
    async def event_origin_lookup(
        seq: list[int] = Query(default=[], max_length=event_origins.MAX_ORIGIN_LOOKUPS),
    ):
        if any(not 0 < value <= event_origins.MAX_EVENT_SEQ for value in seq):
            raise HTTPException(
                422, "Event sequences must be positive integers in range"
            )
        return {"origins": await asyncio.to_thread(event_origins.lookup, store, seq)}

    @app.get("/api/events/stream")
    async def stream_events(request: Request, after: int = 0, recent: bool = False):
        try:
            after = max(after, int(request.headers.get("last-event-id", "0")))
        except ValueError:
            pass

        async def generate():
            cursor = None if recent and after == 0 else after
            pending = None

            def history_batch(start):
                if start is None:
                    start = store.recent_event_cursor()
                return start, store.events(start)

            try:
                while not manager.stopping and not await request.is_disconnected():
                    sample_seconds = manager.sample_interval
                    yield f"event: telemetry\ndata: {encode(host_view(manager, sample_seconds))}\n\n"
                    if pending is None:
                        pending = asyncio.create_task(
                            asyncio.to_thread(history_batch, cursor)
                        )
                    if not pending.done():
                        await asyncio.wait(
                            (pending,), timeout=min(0.05, sample_seconds)
                        )
                    if pending.done():
                        try:
                            cursor, batch = pending.result()
                        except Exception:
                            # Retry the same cursor after a registry failure.
                            pass
                        else:
                            for event in batch:
                                cursor = event["seq"]
                                yield f"id: {cursor}\nevent: operation\ndata: {encode(event)}\n\n"
                        pending = None
                    await asyncio.sleep(float(sample_seconds))
            finally:
                if pending is not None:
                    pending.cancel()
                    await asyncio.gather(pending, return_exceptions=True)

        return StreamingResponse(
            generate(),
            media_type="text/event-stream",
            headers={"X-Accel-Buffering": "no"},
        )

    @app.get("/api/history/sessions")
    async def sessions():
        return sorted(
            store.list("session"), key=lambda x: x["started_at"], reverse=True
        )

    @app.get("/api/deployments/{ident}/effective-settings")
    async def effective_settings(ident: str):
        from .effective_settings import context_for

        deployment = store.get("deployment", ident)
        profile = deployment["profile_snapshot"]
        runtime = store.get("runtime", profile["runtime_id"])
        artifact = store.get("artifact", profile["artifact_id"])
        context = await asyncio.to_thread(
            context_for, store, deployment, runtime, artifact, manager.host
        )
        return {"revision": deployment["revision"], "context": context}

    @app.get("/api/history/resources")
    async def resource_history(artifact_id: str | None = None):
        from .resource_history import summaries

        return summaries(store, manager.settings(), artifact_id)

    @app.post("/api/history/sessions/{ident}/restore")
    async def restore(ident: str):
        session = store.get("session", ident)
        saved = session["deployment_snapshot"]
        snapshot = {k: saved["profile_snapshot"][k] for k in PROFILE_FIELDS}
        with store.transaction() as c:
            for kind, key, snapshot_key in (
                ("artifact", "artifact_id", "artifact_identity"),
                ("runtime", "runtime_id", "runtime_identity"),
            ):
                saved_identity = session[snapshot_key]
                try:
                    current = store.get(kind, saved_identity["id"], c)
                except KeyError:
                    current = None
                if current is None:
                    current = store.put(kind, saved_identity, c=c)
                elif (
                    kind == "runtime"
                    and current.get("capabilities", {}).get("sha256")
                    != saved_identity.get("capabilities", {}).get("sha256")
                ) or (
                    kind == "artifact"
                    and current.get("sha256") != saved_identity.get("sha256")
                ):
                    current = store.put(kind, saved_identity | {"id": uid()}, c=c)
                snapshot[key] = current["id"]
            restored = {
                key: saved[key] for key in Deployment.model_fields if key in saved
            }
            restored.update(
                **{k: snapshot[k] for k in PROFILE_FIELDS},
                id=uid(),
                name=saved["name"] + " (restored)",
                profile_snapshot=snapshot,
                alias=saved["alias"][:140] + "-" + uid()[:8],
                enabled=False,
                state="STOPPED",
                reservation_active=0,
            )
            used_ports = {d.get("port") for d in store.list("deployment_set", c)} | {
                8001,
                8017,
            }
            pool_port = next(
                port for port in range(8120, 65536) if port not in used_ports
            )
            restored["port"] = None
            # A restored model is still a pool member: it is grouped with a set
            # rather than left as a standalone deployment.
            member = store.put("deployment", restored, c=c)
            record_deployment_created(member, "deployment", c)
            value = DeploymentSet(
                name=saved["name"] + " pool",
                engine_pool=True,
                runtime_id=snapshot["runtime_id"],
                gpu=restored.get("gpu"),
                port=pool_port,
                member_ids=[member["id"]],
                residency=restored.get("residency") or "on-demand",
                priority=restored.get("priority", 50),
                idle_timeout=restored.get("idle_timeout", 300),
                allow_eviction=restored.get("allow_eviction", False),
                queue_timeout=restored.get("queue_timeout", 300),
                enabled=False,
            ).model_dump(exclude_none=True)
            save_set(value | {"restored_from_session": ident}, c=c)
            return store.get("deployment", member["id"], c)

    @app.get("/api/history/activations")
    async def activations():
        return sorted(
            store.list("activation"), key=lambda x: x["started_at"], reverse=True
        )

    @app.post("/api/history/activations/{ident}/restore")
    async def restore_activation(ident: str):
        saved = store.get("activation", ident)
        async with manager.lock:
            ports = {d.get("port") for d in store.list("deployment_set")} | {8001, 8017}
            suffix = uid()[:6]
            deployments = []
            with store.transaction() as c:
                for snapshot in saved["deployments"]:
                    d = {
                        k: v
                        for k, v in snapshot.items()
                        if k in Deployment.model_fields
                    }
                    name = snapshot["name"] + " (restored)"
                    snapshot_ = {
                        k: snapshot["profile_snapshot"][k] for k in PROFILE_FIELDS
                    }
                    for kind, key, snapshot_key in (
                        ("artifact", "artifact_id", "artifact_identity"),
                        ("runtime", "runtime_id", "runtime_identity"),
                    ):
                        saved_identity = snapshot[snapshot_key]
                        try:
                            current = store.get(kind, saved_identity["id"], c)
                        except KeyError:
                            current = None
                        if current is None:
                            current = store.put(kind, saved_identity, c=c)
                        elif (
                            kind == "runtime"
                            and current.get("capabilities", {}).get("sha256")
                            != saved_identity.get("capabilities", {}).get("sha256")
                        ) or (
                            kind == "artifact"
                            and current.get("sha256") != saved_identity.get("sha256")
                        ):
                            current = store.put(
                                kind, saved_identity | {"id": uid()}, c=c
                            )
                        snapshot_[key] = current["id"]
                    snapshot_["catalog"] = normalize(snapshot_ | {"name": name})
                    snapshot_["catalog"]["catalog_id"] += "-" + suffix
                    d.update(
                        id=uid(),
                        name=name,
                        **{k: snapshot_[k] for k in PROFILE_FIELDS},
                        profile_snapshot=snapshot_,
                        alias=d["alias"] + "-" + suffix,
                        enabled=False,
                        state="STOPPED",
                        reservation_active=0,
                    )
                    d["port"] = None
                    member = store.put("deployment", d, c=c)
                    record_deployment_created(member, "deployment", c)
                    deployments.append(member["id"])
                policy = saved.get(
                    "deployment_policy",
                    {
                        "residency": "pinned",
                        "priority": 50,
                        "idle_timeout": 0,
                        "allow_eviction": False,
                        "queue_timeout": 300,
                    },
                )
                value = DeploymentSet(
                    name="Restored " + (saved.get("deployment_name") or ident[:8]),
                    member_ids=deployments,
                    engine_pool=True,
                    runtime_id=store.get("deployment", deployments[0], c)["runtime_id"],
                    gpu=store.get("deployment", deployments[0], c).get("gpu"),
                    max_loaded=(saved.get("pool_configuration") or {}).get("max_loaded")
                    or 4,
                    port=next(port for port in range(8110, 65536) if port not in ports),
                    **(
                        {
                            k: v
                            for k, v in policy.items()
                            if k in DeploymentSet.model_fields
                        }
                        | {"enabled": False}
                    ),
                ).model_dump(exclude_none=True)
                return save_set(value | {"restored_from_activation": ident}, c=c)

    @app.get("/api/history/metrics")
    async def metric_history(hours: int = 24):
        hours = max(1, min(hours, 2160))
        with store.connect() as c:
            rows = c.execute(
                "SELECT data FROM samples WHERE ts IN (SELECT min(ts) FROM samples WHERE ts>? GROUP BY CAST(ts/? AS INTEGER)) ORDER BY ts",
                (time.time() - hours * 3600, max(2, hours * 3600 // 500)),
            ).fetchall()
        return [json.loads(r[0]) for r in rows]

    @app.post("/api/history/purge")
    async def purge_history(request: Request):
        body = await request.json()
        days = body.get("older_than_days")
        if (
            type(days) is not int
            or not 1 <= days <= 365
            or body.get("confirm") is not True
        ):
            raise ValueError(
                "Confirm a telemetry purge threshold between 1 and 365 days"
            )
        cutoff = time.time() - days * 86400
        with store.transaction() as c:
            samples = c.execute("DELETE FROM samples WHERE ts<?", (cutoff,)).rowcount
            requests = c.execute("DELETE FROM requests WHERE ts<?", (cutoff,)).rowcount
            store.event(
                "purge",
                {"older_than_days": days, "samples": samples, "requests": requests},
                c=c,
            )
        return {
            "samples_removed": samples,
            "requests_removed": requests,
            "configuration_and_sessions_preserved": True,
        }

    @app.get("/api/history/requests")
    async def requests(
        deployment_id: str | None = None,
        limit: int = Query(300, ge=1, le=300),
        after_ts: float | None = Query(None, ge=0, allow_inf_nan=False),
        after_id: str = Query("", max_length=128),
    ):
        ids = manager.unit(deployment_id)["member_ids"] if deployment_id else []
        if deployment_id and not ids:
            return []

        def load():
            clauses, args = [], []
            if ids:
                clauses.append("deployment_id IN (" + ",".join("?" for _ in ids) + ")")
                args.extend(ids)
            if after_ts is not None:
                clauses.append("(ts,id) > (?,?)")
                args.extend([after_ts, after_id])
            order = "ts,id" if after_ts is not None else "ts DESC,id DESC"
            with store.connect() as connection:
                return [
                    dict(row) | {"data": json.loads(row["data"])}
                    for row in connection.execute(
                        "SELECT * FROM requests "
                        + ("WHERE " + " AND ".join(clauses) + " " if clauses else "")
                        + f"ORDER BY {order} LIMIT ?",
                        [*args, limit],
                    )
                ]

        return await asyncio.to_thread(load)

    def check_model_storage_jobs(repo=None, ident=None):
        if any(
            job.get("state") in {"QUEUED", "RUNNING", "STOPPING"}
            and (
                not repo
                or not job.get("repo")
                or job["repo"] == repo
                or (
                    ident
                    and ident in (job.get("model_id"), job.get("restore_artifact_id"))
                )
            )
            for job in store.list("job")
        ):
            raise Conflict(
                "A download or import may still use these files. Try again after it finishes."
            )

    def check_model_storage_in_use(ident):
        if any(
            d.get("profile_snapshot", {}).get("artifact_id") == ident
            and (d["state"] in ACTIVE or manager.inflight.get(d["id"]))
            for d in store.list("deployment")
        ):
            raise Conflict(
                "Unload the deployment using these weights before removing them."
            )
        current_ids = {d["id"] for d in store.list("deployment")}
        current_units = current_ids | {d["id"] for d in store.list("deployment_set")}
        if any(
            r.get("data", {}).get("artifact_id") == ident
            and store.get("deployment", r["id"])["state"] in ACTIVE
            for applied in store.list("applied")
            if applied["id"] in current_units
            for r in applied.get("rows", [])
            if r.get("id") in current_ids
        ):
            raise Conflict(
                "A running deployment still uses this model in its applied settings."
            )

    async def clear_managed_weights(ident, artifact, token):
        check_model_storage_jobs(artifact.get("repo"), ident)
        check_model_storage_in_use(ident)
        try:
            result = await asyncio.to_thread(
                model_storage.remove, store, artifact, token
            )
        except (OSError, RuntimeError) as exc:
            raise Conflict(
                "The model files are busy or changed. Review them again."
            ) from exc
        try:
            await asyncio.to_thread(model_library.sync, store, artifact_id=ident)
        except (OSError, RuntimeError, ValueError):
            store.event("model_library_unavailable", {})
        store.event("model_storage_removed", {"artifact_id": ident, **result})
        return result

    def library_file_plan(artifact):
        repo, revision = artifact.get("repo"), artifact.get("source_revision")
        companions = [
            row
            for row in model_storage.companion_rows(
                artifact, store.list("downloaded_file")
            )
            if row.get("status") == "downloaded"
        ]
        shared_repo = any(
            row["id"] != artifact["id"]
            and row.get("repo") == repo
            and row.get("source_revision") == revision
            for row in store.list("artifact")
        )
        chosen = [
            "weights",
            *(
                []
                if shared_repo or len(companions) >= 128
                else [r["id"] for r in companions]
            ),
        ]
        plan, _ = model_storage.batch_plan(store, artifact, chosen)
        if not any(row["id"] == "weights" for row in plan["allowed"]):
            reason = next(
                row["reason"] for row in plan["blocked"] if row["id"] == "weights"
            )
            raise ValueError(reason)
        kept = [row["name"] for row in plan["blocked"]]
        if len(chosen) == 1:
            kept = [row["name"] for row in companions]
        return {
            "bytes": sum(row["bytes"] for row in plan["allowed"]),
            "token": plan["token"],
            "remove": [
                row["name"] for row in plan["allowed"] if row["id"] != "weights"
            ],
            "keep": kept,
        }, chosen

    @app.get("/api/models/{ident}/library-removal")
    async def preview_model_library_removal(ident: str):
        async with manager.lock:
            review = model_removal.preview(manager, ident)
            artifact = store.get("artifact", ident)
            if artifact.get("source") != "huggingface":
                return review | {
                    "files": None,
                    "files_reason": "Menagerie does not own these files.",
                }
            try:
                check_model_storage_jobs(artifact.get("repo"), ident)
                check_model_storage_in_use(ident)
                files, _ = await asyncio.to_thread(library_file_plan, artifact)
            except ValueError as exc:
                return review | {"files": None, "files_reason": str(exc)}
            except (OSError, RuntimeError):
                return review | {
                    "files": None,
                    "files_reason": "Menagerie could not verify these downloaded files.",
                }
            return review | {"files": files}

    @app.post("/api/models/{ident}/library-removal")
    async def remove_model_from_library(
        ident: str,
        token: str = Query(..., pattern=r"^[0-9a-f]{64}$"),
        file_token: str | None = Query(None, pattern=r"^[0-9a-f]{64}$"),
    ):
        async with manager.lock:
            if not file_token:
                return model_removal.remove(manager, ident, token)
            review = model_removal.preview(manager, ident)
            if token != review["token"]:
                raise Conflict(
                    "The model or its deployments changed. Review removal again."
                )
            if review["blockers"]:
                raise Conflict(" ".join(review["blockers"]))
            artifact = store.get("artifact", ident)
            check_model_storage_jobs(artifact.get("repo"), ident)
            check_model_storage_in_use(ident)
            try:
                files, chosen = await asyncio.to_thread(library_file_plan, artifact)
                if file_token != files["token"]:
                    raise Conflict("The file list changed. Review removal again.")
                result = await asyncio.to_thread(
                    model_storage.batch_remove, store, artifact, chosen, file_token
                )
            except (OSError, RuntimeError) as exc:
                raise Conflict(
                    "The files are busy or changed. Review them again."
                ) from exc
            try:
                await asyncio.to_thread(model_library.sync, store, artifact_id=ident)
            except (OSError, RuntimeError, ValueError):
                store.event("model_library_unavailable", {})
            store.event("model_storage_removed", {"artifact_id": ident, **result})
            if result["skipped"]:
                raise Conflict(
                    "Some files could not be removed. The model and deployments were kept."
                )
            return model_removal.remove(
                manager,
                ident,
                token,
                before_files_revision=artifact["revision"],
                removed_bytes=result["bytes"],
            )

    def delete_model_file_plan(artifact, view):
        if artifact.get("source") != "huggingface":
            return {"files": [], "kept": [], "bytes": 0, "selected": [], "token": None}
        repo, revision = artifact.get("repo"), artifact.get("source_revision")
        companions = [
            row
            for row in model_storage.deletion_companion_rows(
                artifact, view.list("downloaded_file")
            )
            if row.get("status") == "downloaded"
        ]
        shared_repo = any(
            row["id"] != artifact["id"]
            and row.get("repo") == repo
            and row.get("source_revision") == revision
            for row in view.list("artifact")
        )
        selected = ["weights", *[row["id"] for row in companions if not shared_repo]]
        if len(selected) > 128:
            raise Conflict("Too many files in this download to verify.")
        reviewed, changes = model_storage.batch_plan(view, artifact, selected)
        weights = next(
            (entry for entry in reviewed["blocked"] if entry["id"] == "weights"), None
        )
        if weights and weights["reason"] != "No downloaded weights remain to remove.":
            raise Conflict(weights["reason"])
        if weights:
            selected.remove("weights")
            if selected:
                reviewed, changes = model_storage.batch_plan(view, artifact, selected)
            else:
                reviewed, changes = {"blocked": [], "token": None}, []
        return {
            "files": [
                row["name"]
                for _, rows, files in changes
                for row in rows
                if files and Path(row["local_path"]).is_file()
            ],
            "kept": [row["name"] for row in companions]
            if shared_repo
            else [entry["name"] for entry in reviewed["blocked"]],
            "bytes": sum(f.reclaim for _, _, files in changes for f in files),
            "selected": selected if changes else [],
            "token": reviewed["token"],
        }

    def deletion_review(ident, *, allow_stop=True):
        library = model_removal.preview(manager, ident, allow_stop=allow_stop)
        artifact = store.get("artifact", ident)
        deleting = {row["id"] for row in library["deployments"]}
        view = model_storage.DeletingModel(store, deleting, ident)
        # A different deployment can still have this model loaded from an old
        # applied configuration. Never remove its files under it.
        live = {
            row["id"] for row in store.list("deployment") if row["state"] in ACTIVE
        } - deleting
        if any(
            row.get("id") in live and row.get("data", {}).get("artifact_id") == ident
            for applied in store.list("applied")
            for row in applied.get("rows", [])
        ):
            library["blockers"].append(
                "A different running deployment is using these files."
            )
        files = {"files": [], "kept": [], "bytes": 0, "selected": [], "token": None}
        if not library["blockers"]:
            try:
                check_model_storage_jobs(artifact.get("repo"), ident)
                files = delete_model_file_plan(artifact, view)
            except ValueError as exc:
                library["blockers"].append(str(exc))
            except (OSError, RuntimeError):
                library["blockers"].append("Could not verify the downloaded files.")
        impact = {
            **library,
            **files,
            "external_files": artifact.get("source") != "huggingface",
            "file_token": files["token"],
            "token": identity([library, files]),
        }
        return impact, artifact, view

    @app.get("/api/models/{ident}/deletion")
    async def review_model_deletion(ident: str):
        async with manager.lock:
            impact, _, _ = await asyncio.to_thread(deletion_review, ident)
            return impact

    @app.post("/api/models/{ident}/deletion")
    async def delete_model_and_downloads(
        ident: str, token: str = Query(..., pattern=r"^[0-9a-f]{64}$")
    ):
        async with manager.lock:
            impact, artifact, view = await asyncio.to_thread(deletion_review, ident)
            if token != impact["token"]:
                raise Conflict("This model changed. Open Delete again.")
            if impact["blockers"]:
                raise Conflict(" ".join(impact["blockers"]))
            for unit in impact["will_stop"]:
                await manager._stop_unit_locked(unit["member_id"], "Deleting model")
            current, current_artifact, view = await asyncio.to_thread(
                deletion_review, ident, allow_stop=False
            )
            if current["blockers"]:
                raise Conflict(" ".join(current["blockers"]))
            if (
                any(
                    current[key] != impact[key]
                    for key in (
                        "files",
                        "kept",
                        "deployments",
                        "bytes",
                        "selected",
                        "file_token",
                    )
                )
                or current_artifact["revision"] != artifact["revision"]
            ):
                raise Conflict("This model changed. Open Delete again.")
            library = model_removal.preview(manager, ident)
            weights = "weights" in current["selected"]
            result = {"bytes": 0, "skipped": 0}
            if current["selected"]:
                # The already-confirmed file list must still match under the
                # same operation lock before any unlink.
                try:
                    result = await asyncio.to_thread(
                        model_storage.batch_remove,
                        view,
                        artifact,
                        current["selected"],
                        current["file_token"],
                    )
                except (OSError, ValueError, RuntimeError) as exc:
                    raise Conflict(
                        "Could not delete the downloaded files. Open Delete again."
                    ) from exc
                if result["skipped"]:
                    raise Conflict(
                        "Some files could not be deleted. Open Delete again to retry."
                    )
                store.event("model_storage_removed", {"artifact_id": ident, **result})
            deletion = model_removal.remove(
                manager,
                ident,
                library["token"],
                before_files_revision=artifact["revision"] if weights else None,
                removed_bytes=result["bytes"],
                preserve_downloads=bool(current["kept"])
                or artifact.get("source") != "huggingface",
            )
            try:
                await asyncio.to_thread(model_library.sync, store, artifact_id=ident)
            except (OSError, RuntimeError, ValueError):
                store.event("model_library_unavailable", {})
            return deletion | {
                "removed_bytes": result["bytes"],
                "kept": current["kept"],
            }

    @app.post("/api/registry/{kind}/{ident}/delete")
    async def delete_record(kind: str, ident: str, remove_files: bool = False):
        if kind not in {"models", "runtimes", "deployments"}:
            raise HTTPException(404)
        async with manager.lock:
            row = store.get(kinds[kind], ident)
            deployments = store.list("deployment")
            if kind == "deployments":
                if model_setup.desired(store, model_setup.unit_id(store, ident)):
                    raise Conflict(
                        "Apply or discard pending changes before removing this model"
                    )
                if manager.unit(ident)["multi_model"]:
                    raise Conflict(
                        "Separate this model from its deployment before removing it"
                    )
                if row["state"] in ACTIVE:
                    raise Conflict("Unload the deployment first")
            if kind in {"models", "runtimes"}:
                key = {
                    "models": "artifact_id",
                    "runtimes": "runtime_id",
                }[kind]
                if any(d["profile_snapshot"].get(key) == ident for d in deployments):
                    raise Conflict("Deployment snapshots still reference this record")
                if kind == "runtimes" and any(
                    pool.get("runtime_id") == ident
                    for pool in store.list("deployment_set")
                ):
                    raise Conflict("Runtime pools still reference this record")
                if any(
                    entry["data"].get(key) == ident
                    for snap in store.list("desired")
                    for entry in snap["rows"]
                ):
                    raise Conflict(
                        "Scheduled configuration still references this record"
                    )
                if kind == "models":
                    # Template assets belong to the model; remove the custom
                    # template files they own and the rows themselves so a
                    # deleted model does not leave orphaned templates behind.
                    orphaned = [
                        t
                        for t in store.list("template")
                        if t.get("artifact_id") == ident
                    ]
                    for t in orphaned:
                        if t.get("kind") == "custom" and t.get("file_path"):
                            path = Path(t["file_path"])
                            if path.is_file() and path.is_relative_to(store.root):
                                path.unlink()
                    if orphaned:
                        with store.transaction() as c:
                            c.executemany(
                                "DELETE FROM objects WHERE kind=? AND id=?",
                                [("template", t["id"]) for t in orphaned],
                            )
            if remove_files:
                if kind != "runtimes":
                    raise ValueError(
                        "File removal is only supported for managed engines"
                    )
                from .managed_engines import remove

                remove(store, row)
            with store.transaction() as c:
                c.execute(
                    "DELETE FROM objects WHERE kind=? AND id=?", (kinds[kind], ident)
                )
                store.event(
                    "delete",
                    {
                        "kind": kind,
                        "id": ident,
                        "disk_files_preserved": not remove_files,
                    },
                    c=c,
                )
            return {"deleted": ident, "disk_files_preserved": not remove_files}

    @app.post("/api/models/{ident}/storage/file-removal")
    async def preview_file_removal(ident: str, selected: list[str]):
        artifact = store.get("artifact", ident)
        plan, _ = await asyncio.to_thread(
            model_storage.batch_plan, store, artifact, selected
        )
        return plan

    @app.post("/api/models/{ident}/storage/remove-files")
    async def remove_model_files(
        ident: str,
        selected: list[str],
        token: str = Query(..., pattern=r"^[0-9a-f]{64}$"),
    ):
        async with manager.lock:
            artifact = store.get("artifact", ident)
            check_model_storage_jobs(artifact.get("repo"), ident)
            if "weights" in selected:
                check_model_storage_in_use(ident)
            try:
                result = await asyncio.to_thread(
                    model_storage.batch_remove,
                    store,
                    artifact,
                    selected,
                    token,
                )
            except (OSError, RuntimeError) as exc:
                raise Conflict(
                    "The files are busy or changed. Review them again."
                ) from exc
            try:
                await asyncio.to_thread(model_library.sync, store, artifact_id=ident)
            except (OSError, RuntimeError, ValueError):
                store.event("model_library_unavailable", {})
            store.event("model_storage_removed", {"artifact_id": ident, **result})
            return result

    @app.get("/api/models/{ident}/storage/removal")
    async def model_storage_plan(ident: str):
        artifact = store.get("artifact", ident)
        try:
            plan, _, _ = await asyncio.to_thread(model_storage.plan, store, artifact)
        except (OSError, RuntimeError, ValueError) as exc:
            return {
                "available": False,
                "reason": str(exc)
                if isinstance(exc, ValueError)
                else "Managed file state could not be verified.",
            }
        return {"available": True, "plan": plan}

    @app.post("/api/models/{ident}/storage/remove")
    async def remove_model_storage(
        ident: str, token: str = Query(..., pattern=r"^[0-9a-f]{64}$")
    ):
        async with manager.lock:
            return await clear_managed_weights(
                ident, store.get("artifact", ident), token
            )

    @app.post("/api/models/{ident}/storage/restore")
    async def restore_model_storage(ident: str):
        artifact = store.get("artifact", ident)
        if not artifact.get("storage_missing"):
            raise Conflict("This model does not need its files restored.")
        for job in store.list("job"):
            if job.get("restore_artifact_id") == ident and job.get("state") in {
                "QUEUED",
                "RUNNING",
                "STOPPING",
            }:
                return job
        return jobs.submit(
            f"Re-download {artifact['name']}",
            lambda job: model_storage.restore(jobs, job, artifact),
            operation="download_files",
            restore_artifact_id=ident,
            repo=artifact.get("repo"),
        )

    async def storage_model_impact(ident):
        try:
            artifact = store.get("artifact", ident)
        except KeyError:
            artifact = model_storage.detached_artifact(store, ident)
            detached = True
        else:
            detached = False
        files, _, _ = await asyncio.to_thread(
            model_storage.plan, store, artifact, detached=detached
        )
        related = [
            d
            for d in store.list("deployment")
            if (d.get("profile_snapshot") or {}).get("artifact_id") == ident
        ]
        repo = artifact.get("repo")
        check_model_storage_jobs(repo, ident)
        related_ids = {d["id"] for d in related}
        current_ids = {d["id"] for d in store.list("deployment")}
        active_owners = {
            unit["id"]
            for unit in deployment_sets.units(store)
            if any(member["state"] in ACTIVE for member in unit["members"])
        } | {
            ident
            for ident, proc in manager.processes.items()
            if proc.returncode is None
        }
        if any(
            row.get("id") not in related_ids
            and row.get("data", {}).get("artifact_id") == ident
            # A running runtime may have a removed member in its loaded config.
            # A stopped runtime's old snapshot cannot pin a deleted member.
            and (row.get("id") in current_ids or applied["id"] in active_owners)
            for applied in store.list("applied")
            for row in applied.get("rows", [])
        ):
            raise Conflict("A current deployment still uses these files.")
        if detached and related:
            raise Conflict("A deployment still uses these files.")
        units = {}
        for row in related:
            unit = manager.unit(row["id"])
            if any(member["state"] in ACTIVE for member in unit["members"]):
                if len(unit["member_ids"]) != 1 or manager.unit_busy(unit):
                    raise Conflict(
                        f"“{row['name']}” is in a running shared runtime or serving requests. "
                        "Stop the runtime when it is idle, then try again. Nothing was removed."
                    )
                if row["state"] not in {"READY", "DEGRADED"}:
                    raise Conflict("This deployment is still changing state.")
                units[unit["id"]] = row
        guard = storage_usage.impact_token(
            files["token"],
            [(d["id"], d["revision"]) for d in related],
            [(d["id"], d["revision"]) for d in units.values()],
        )
        return artifact, files, related, units, guard, detached

    @app.get("/api/storage/models/{ident}/removal")
    async def storage_model_review(ident: str):
        async with manager.lock:
            _, files, related, units, guard, _ = await storage_model_impact(ident)
            return {
                "token": guard,
                "bytes": files["bytes"],
                "deployments": [d["name"] for d in related],
                "will_stop": [d["name"] for d in units.values()],
            }

    @app.post("/api/storage/models/{ident}/remove")
    async def storage_remove_model(
        ident: str,
        token: str = Query(..., pattern=r"^[0-9a-f]{64}$"),
        delete_deployments: bool = False,
        delete_model: bool = False,
    ):
        async with manager.lock:
            artifact, files, _, units, guard, detached = await storage_model_impact(
                ident
            )
            if token != guard:
                raise Conflict(
                    "The storage or deployment state changed. Review removal again."
                )
            for row in units.values():
                await manager._stop_unit_locked(row["id"], "Removing model files")
            cleanup = (
                model_removal.preview(manager, ident)
                if (delete_deployments or delete_model) and not detached
                else None
            )
            if cleanup and cleanup["blockers"]:
                raise Conflict(" ".join(cleanup["blockers"]))
            try:
                result = await asyncio.to_thread(
                    model_storage.remove,
                    store,
                    artifact,
                    files["token"],
                    detached=detached,
                )
            except (OSError, RuntimeError) as exc:
                raise Conflict(
                    "The model files are busy or changed. Review them again."
                ) from exc
            if not detached:
                try:
                    await asyncio.to_thread(
                        model_library.sync, store, artifact_id=ident
                    )
                except (OSError, RuntimeError, ValueError):
                    store.event("model_library_unavailable", {})
            if cleanup and not result["skipped"]:
                deleted = model_removal.remove(
                    manager,
                    ident,
                    cleanup["token"],
                    before_files_revision=artifact["revision"],
                    removed_bytes=result["bytes"],
                    keep_model=not delete_model,
                )
                result["deployments_removed"] = deleted["deployments_removed"]
                result["model_removed"] = bool(deleted["deleted"])
            store.event("model_storage_removed", {"artifact_id": ident, **result})
            return result

    @app.get("/api/storage/companions/{ident}/removal")
    async def storage_companion_review(ident: str):
        async with manager.lock:
            subject = model_storage.standalone_companion(store, ident)
            plan, _ = await asyncio.to_thread(
                model_storage.batch_plan, store, subject, [ident]
            )
            return plan

    @app.post("/api/storage/companions/{ident}/remove")
    async def storage_remove_companion(
        ident: str, token: str = Query(..., pattern=r"^[0-9a-f]{64}$")
    ):
        async with manager.lock:
            subject = model_storage.standalone_companion(store, ident)
            check_model_storage_jobs(subject.get("repo"))
            try:
                result = await asyncio.to_thread(
                    model_storage.batch_remove, store, subject, [ident], token
                )
            except (OSError, RuntimeError, ValueError) as exc:
                raise Conflict(
                    "The file is busy or changed. Review removal again."
                ) from exc
            store.event("model_storage_removed", {"file_id": ident, **result})
            return result

    @app.get("/api/storage/cached-files/{ident}/deletion")
    async def review_cached_file(ident: str):
        from . import cache_storage

        async with manager.lock:
            plan, _ = await asyncio.to_thread(cache_storage.review, store, ident)
        return plan

    @app.post("/api/storage/cached-files/{ident}/deletion")
    async def delete_cached_file(
        ident: str, token: str = Query(..., pattern=r"^[0-9a-f]{64}$")
    ):
        from . import cache_storage

        async with manager.lock:
            try:
                result = await asyncio.to_thread(
                    cache_storage.remove, store, ident, token
                )
            except (OSError, RuntimeError) as exc:
                raise Conflict(
                    "Could not delete the cached file. Refresh Storage."
                ) from exc
            store.event("model_storage_removed", {"file_id": ident, **result})
            return result

    async def model_cleanup_plan():
        inventory = await storage()
        targets, blocked = [], []
        for row in inventory["items"]:
            kind, label = row["kind"], row["label"]
            ident = row.get("model_id")
            try:
                if kind in {"weights", "retained-weights"} and ident:
                    review = (
                        await review_model_deletion(ident)
                        if kind == "weights"
                        else await storage_model_review(ident)
                    )
                    if review.get("blockers"):
                        raise Conflict(" ".join(review["blockers"]))
                    if review["will_stop"]:
                        raise Conflict(
                            "Stop the listed deployment before bulk cleanup."
                        )
                    if kind == "weights":
                        async with manager.lock:
                            library = model_removal.preview(manager, ident)
                        if library["blockers"]:
                            raise Conflict(" ".join(library["blockers"]))
                    targets.append(
                        {
                            "type": "weights",
                            "id": ident,
                            "label": label,
                            "token": review["token"],
                            "bytes": review["bytes"],
                            "deployments": [
                                value["name"] if isinstance(value, dict) else value
                                for value in review["deployments"]
                            ],
                            "registered": kind == "weights",
                            "covers": [
                                {
                                    "repo": store.get("artifact", ident).get("repo"),
                                    "file": name,
                                }
                                for name in review.get("files", [])
                            ],
                        }
                    )
                elif kind == "companion" and (file_id := row.get("file_id")):
                    review = await storage_companion_review(file_id)
                    check_model_storage_jobs(
                        model_storage.standalone_companion(store, file_id).get("repo")
                    )
                    if not review["allowed"]:
                        raise Conflict(review["blocked"][0]["reason"])
                    targets.append(
                        {
                            "type": "companion",
                            "repo": model_storage.standalone_companion(
                                store, file_id
                            ).get("repo"),
                            "id": file_id,
                            "label": label,
                            "token": review["token"],
                            "bytes": review["allowed"][0]["bytes"],
                            "deployments": [],
                        }
                    )
                elif kind == "cached-file" and (file_id := row.get("file_id")):
                    review = await review_cached_file(file_id)
                    targets.append(
                        {
                            "type": "cached",
                            "id": file_id,
                            "label": label,
                            "token": review["token"],
                            "bytes": review["bytes"],
                            "deployments": [],
                        }
                    )
                elif row["category"] == "models" and kind != "partial":
                    blocked.append(
                        {
                            "label": label,
                            "reason": "No verified, individually removable download.",
                        }
                    )
            except (KeyError, ValueError, OSError, RuntimeError) as exc:
                blocked.append(
                    {
                        "label": label,
                        "reason": str(exc)
                        if isinstance(exc, ValueError)
                        else "Could not verify this download.",
                    }
                )
        represented = {
            row.get("model_id")
            for row in inventory["items"]
            if row["kind"] == "weights"
        }
        for model in store.list("artifact"):
            if not model.get("storage_missing") or model["id"] in represented:
                continue
            ident, label = model["id"], model["name"]
            try:
                async with manager.lock:
                    review = model_removal.preview(manager, ident)
                    if review["blockers"]:
                        raise Conflict(" ".join(review["blockers"]))
                    _, root = model_storage._root(store, model)
                    pointers = model_storage._pointers(
                        root, model, model_storage._rows(store, model)
                    )
                    for pointer in pointers.values():
                        try:
                            pointer.stat()
                        except FileNotFoundError:
                            continue
                        raise Conflict(
                            "Some files remain outside the verified removal list."
                        )
            except (ValueError, OSError, KeyError, RuntimeError) as exc:
                blocked.append(
                    {
                        "label": label,
                        "reason": str(exc)
                        if isinstance(exc, ValueError)
                        else "Could not verify the missing files.",
                    }
                )
                continue
            targets.append(
                {
                    "type": "missing",
                    "id": ident,
                    "label": label,
                    "token": review["token"],
                    "bytes": 0,
                    "deployments": [d["name"] for d in review["deployments"]],
                }
            )
        # Review a bounded set. A large library can repeat the same flow.
        covered = {
            (row["repo"], row["file"])
            for target in targets
            for row in target.pop("covers", [])
        }
        targets = [
            row
            for row in targets
            if row["type"] != "companion"
            or (row.get("repo"), row["label"]) not in covered
        ]
        targets.sort(key=lambda row: (row["type"], row["id"]))
        for row in targets[128:]:
            blocked.append(
                {"label": row["label"], "reason": "Review again after the first batch."}
            )
        targets = targets[:128]
        return {"targets": targets, "blocked": blocked, "token": identity(targets)}

    @app.get("/api/storage/model-cleanup")
    async def review_model_cleanup():
        return await model_cleanup_plan()

    @app.post("/api/storage/model-cleanup")
    async def remove_model_cleanup(
        selected: list[str], token: str = Query(..., pattern=r"^[0-9a-f]{64}$")
    ):
        plan = await model_cleanup_plan()
        if token != plan["token"]:
            raise Conflict(
                "The cleanup list changed. Review it again before removing anything."
            )
        selected_ids = set(selected)
        if not selected_ids or not selected_ids <= {
            row["id"] for row in plan["targets"]
        }:
            raise ValueError("Select the downloads you want to delete.")
        removed, freed, errors = 0, 0, []
        for row in plan["targets"]:
            ident = row["id"]
            if ident not in selected_ids:
                continue
            try:
                if row["type"] == "missing":
                    await remove_model_from_library(
                        ident, row["token"], file_token=None
                    )
                    result = {"bytes": 0, "skipped": 0}
                elif row["type"] == "cached":
                    result = await delete_cached_file(ident, row["token"])
                elif row["type"] == "companion":
                    result = await storage_remove_companion(ident, row["token"])
                elif row["registered"]:
                    deleted = await delete_model_and_downloads(ident, row["token"])
                    result = {"bytes": deleted["removed_bytes"], "skipped": 0}
                else:
                    result = await storage_remove_model(
                        ident,
                        row["token"],
                        delete_model=row["registered"],
                    )
                freed += result["bytes"]
                if result["skipped"]:
                    errors.append(
                        {
                            "label": row["label"],
                            "reason": "Some files were busy or changed.",
                        }
                    )
                else:
                    removed += 1
            except (KeyError, ValueError, OSError, RuntimeError) as exc:
                errors.append(
                    {
                        "label": row["label"],
                        "reason": str(exc)
                        if isinstance(exc, ValueError)
                        else "Could not verify this download.",
                    }
                )
        return {"removed": removed, "bytes": freed, "errors": errors}

    @app.get("/api/storage")
    async def storage():
        # No periodic scans: calculate once on entry or explicit refresh.
        from .storage_details import Inventory

        def inventory():
            return storage_usage.overview(store.root, inventory=Inventory(store))

        return await asyncio.to_thread(inventory)

    @app.get("/api/storage/partial-downloads")
    async def partial_storage_plan():
        def plan_storage():
            return storage_usage.partial_plan(
                store.root, storage_usage.references(store)
            )[0]

        plan = await asyncio.to_thread(plan_storage)
        return plan

    @app.post("/api/storage/partial-downloads/clear")
    async def clear_partial_storage(
        token: str = Query(..., pattern=r"^[0-9a-f]{64}$"),
    ):
        async with manager.lock:
            if any(
                job.get("state") in {"QUEUED", "RUNNING", "STOPPING"}
                for job in store.list("job")
            ):
                raise Conflict(
                    "Wait for active operations to finish before clearing storage"
                )

            def clear_storage():
                return storage_usage.clear_partials(
                    store.root, token, storage_usage.references(store)
                )

            result = await asyncio.to_thread(clear_storage)
            if result["removed"]:
                store.event("storage_cleanup", result)
            return result

    @app.post("/api/settings")
    async def settings(body: Settings):
        return store.put("settings", body.model_dump() | {"id": "host"})

    @app.post("/api/backup")
    async def backup():
        return {"path": str(await asyncio.to_thread(store.backup))}

    @app.get("/api/catalog/hf")
    async def hf_search(
        q: str = Query("", max_length=512),
        sort: Literal[
            "trending_score", "downloads", "last_modified"
        ] = "trending_score",
        format: Literal["gguf", "safetensors"] | None = None,
        offset: int = Query(0, ge=0, le=240),
        limit: int = Query(30, ge=1, le=60),
    ):
        return await jobs.hf_search(
            q, sort=sort, file_format=format, offset=offset, limit=limit
        )

    @app.get("/api/models/{ident}/upstream-update")
    async def check_model_update(
        ident: str, response: Response, compare_main: bool = False
    ):
        response.headers["Cache-Control"] = "no-store"

        def compare():
            artifact = store.get("artifact", ident)
            acquired = store.list("downloaded_file")
            return model_updates.check(
                artifact,
                acquired,
                compare_main=compare_main,
                deployments=store.list("deployment"),
            )

        return await asyncio.to_thread(compare)

    @app.post("/api/models/{ident}/inspect")
    async def inspect_model(ident: str):
        artifact = store.get("artifact", ident)

        async def action(job):
            jobs.progress(job, "Inspecting local metadata; weights stay in place")
            inspected = await asyncio.to_thread(
                adapters.inspect_artifact, artifact["local_path"]
            )
            metadata = {
                k: v for k, v in inspected["metadata"].items() if k != "file_sha256"
            }
            if artifact.get("repo") and artifact.get("source_revision"):
                upstream = await jobs.hf_files(
                    artifact["repo"], artifact["source_revision"]
                )
                metadata["discovery"] = upstream["capabilities"]
            current = store.get("artifact", ident)
            return store.put(
                "artifact",
                current | {"metadata": current.get("metadata", {}) | metadata},
            )

        return jobs.submit("Inspect model capabilities", action)

    @app.get("/api/catalog/hf/files")
    async def hf_files(repo: str, revision: str = "main"):
        return await jobs.hf_files(repo, revision)

    @app.get("/api/catalog/observed-fit")
    async def catalog_observed_fit(
        repo: str,
        revision: str = Query(pattern=r"^[0-9a-f]{40}$"),
        sha256: str = Query(pattern=r"^[0-9a-f]{64}$"),
        context: int = Query(ge=1024, le=1048576),
    ):
        from .resource_history import discover_fit_evidence

        return await asyncio.to_thread(
            discover_fit_evidence,
            store,
            manager.settings(),
            manager.host,
            repo,
            revision,
            sha256,
            context,
        )

    @app.get("/api/catalog/hf/revisions")
    async def hf_revisions(repo: str):
        return await jobs.hf_revisions(repo)

    @app.get("/api/catalog/hf/quantizations")
    async def hf_quantizations(repo: str):
        return await jobs.hf_quantizations(repo)

    @app.get("/api/catalog/hf/readme")
    async def hf_readme(repo: str, revision: str = "main"):
        """README of the pinned revision. Returns the raw text so the client
        can parse it with its own deterministic renderer; the client caches
        the parse keyed on revision so unrelated polling does not remount the
        article.
        """
        return {
            "repo": repo,
            "revision": revision,
            "content": await jobs.hf_readme(repo, revision),
        }

    async def submit_model_download(repo, filename, selection, **context):
        return await jobs.submit_download(
            f"Download {repo} · {filename}",
            lambda job: jobs.download(
                job,
                repo,
                selection["source_revision"],
                filename,
                selection.get("projector"),
                **{
                    key: selection[key]
                    for key in ("draft", "upstream_ref")
                    if selection.get(key)
                },
            ),
            operation="download",
            repo=repo,
            filename=filename,
            download_selection=selection,
            **context,
        )

    @app.post("/api/downloads")
    async def download(body: ModelDownload):
        selection = {"source_revision": body.revision}
        if ref := model_updates.branch(body.upstream_ref):
            selection["upstream_ref"] = ref
        if body.projector:
            selection["projector"] = body.projector
        if body.draft:
            selection["draft"] = body.draft
        return await submit_model_download(body.repo, body.filename, selection)

    @app.post("/api/downloads/{ident}/stop")
    async def stop_download(ident: str):
        try:
            return await jobs.cancel_download(ident)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc

    @app.post("/api/downloads/{ident}/retry")
    async def retry_download(ident: str):
        original = await asyncio.to_thread(store.get, "job", ident)
        selection = original.get("download_selection") or {}
        if (
            original.get("operation") != "download"
            or original["state"] not in {"FAILED", "CANCELLED"}
            or not original.get("repo")
            or not original.get("filename")
            or not re.fullmatch(
                r"[a-f0-9]{40}", str(selection.get("source_revision", ""))
            )
        ):
            raise HTTPException(409, "This download cannot be retried from history")
        return await submit_model_download(
            original["repo"], original["filename"], selection, retry_of=ident
        )

    @app.post("/api/downloads/manifest")
    async def downloads_manifest(request: Request):
        """Repository file manifest with local acquisition status. POST (not GET)
        so the selection is a JSON list of group ids — group ids may carry
        arbitrary characters. Returns the resolved revision, the file list and
        groups with per-file local status, and (given ``selected``) the required,
        pending and retry-target sets. A stale selection for the resolved
        revision is a 409 conflict (revision safety)."""
        body = await request.json()
        try:
            return await jobs.manifest(
                body["repo"],
                body.get("revision", "main"),
                bundle_map=body.get("bundle_map"),
                selected=body.get("selected"),
                verify_local=body.get("verify_local") is True,
            )
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc

    @app.post("/api/downloads/files")
    async def downloads_files(request: Request):
        """Independent acquisition: download the selected groups' required files
        into the per-file inventory (DownloadedFile records) without creating a
        deployable artifact. Partial success; re-running re-acquires only
        failed/missing files."""
        body = await request.json()
        selected = body.get("selected") or []
        if not selected:
            raise HTTPException(400, "Select at least one file or bundle to download")
        if not re.fullmatch(r"[a-f0-9]{40}", str(body.get("revision", ""))):
            raise HTTPException(
                400,
                "revision must be the resolved 40-character sha from /api/downloads/manifest",
            )
        upstream_ref = model_updates.branch(body.get("upstream_ref"))
        return await jobs.submit_download(
            "Download files from " + body["repo"],
            lambda job: jobs.download_files(
                job,
                body["repo"],
                body["revision"],
                selected,
                bundle_map=body.get("bundle_map"),
                verify_local=body.get("verify_local") is True,
                **({"upstream_ref": upstream_ref} if upstream_ref else {}),
            ),
            operation="download_files",
            repo=body["repo"],
            revision=body.get("revision"),
            selected=selected,
        )

    @app.post("/api/runtimes/install/preview")
    async def install_preview(request: Request):
        return jobs.install_plan(await request.json())

    @app.post("/api/runtimes/install")
    async def install(request: Request):
        body = await request.json()
        if not body.get("trust"):
            raise ValueError("Explicit source trust required")
        return jobs.submit(
            "Build runtime",
            lambda job: jobs.install(job, body, body["token"]),
            operation="engine-install",
        )

    @app.post("/api/runtimes/pull")
    async def pull_image(request: Request):
        body = Runtime.model_validate(await request.json()).model_dump(
            exclude_none=True
        )
        if (
            body["execution_kind"] not in {"docker", "podman"}
            or not body["trust"]
            or "@sha256:" not in body["executable"]
        ):
            raise ValueError("Trusted digest-pinned OCI image required")

        async def action(job):
            await adapters.command(
                [body["execution_kind"], "pull", body["executable"]], timeout=3600
            )
            body["capabilities"] = await adapters.probe(body)
            return store.put("runtime", body)

        return jobs.submit("Pull runtime image", action, operation="engine-pull")

    def catalog_rows():
        rows = []
        settings = manager.settings()
        artifacts = {artifact["id"]: artifact for artifact in store.list("artifact")}
        for d in store.list("deployment"):
            unit = manager.unit(d["id"])
            if not deployment_sets.member_visible(d, unit, settings):
                continue
            # While a rename (or other change) is pending the runtime still
            # executes the applied configuration; advertise the served ID, not
            # the desired one, so no client ever requests an unserved ID.
            served_alias = aops.effective_alias(store, unit, d["id"])
            catalog = normalize(d, served_alias)
            catalog["catalog_id"] = served_alias
            catalog["model"]["name"] = d["name"]
            artifact = artifacts.get(d["profile_snapshot"]["artifact_id"], {})
            metadata = artifact.get("metadata", {})
            arch = metadata.get("general.architecture")
            native_d1 = metadata.get(f"{arch}.decision.type") in (
                "lfm3-d1",
                "lfm3-d1-omni",
            )
            details = (runtime_protocol.observation(store, d) or {}).get(
                "capabilities", {}
            )
            decision_only = (
                details.get("decisions") is True and details.get("output_text") is False
            ) or (native_d1 and details.get("output_text") is not True)
            rows.append(
                {
                    "id": served_alias,
                    "object": "model",
                    "created": 0,
                    "owned_by": "menagerie",
                    **(
                        {"architecture": {"output_modalities": ["decisions"]}}
                        if decision_only
                        else {}
                    ),
                    "menagerie": {
                        "catalog": catalog,
                        "deployment_id": d["id"],
                        "state": d["state"],
                        "residency": d["residency"],
                    },
                }
            )
        return rows

    @app.post("/api/integration/opencode/export")
    async def export_opencode():
        path = export_config(store.root, catalog_rows(), gateway_url)
        return {
            "path": str(path),
            "note": "Managed fragment only; unrelated client settings are never overwritten. Dynamic-discovery clients read /v1/models automatically.",
        }

    @app.get("/v1/models")
    @app.get("/models")
    async def served_models():
        rows = catalog_rows()
        export_config(store.root, rows, gateway_url)
        return {"object": "list", "data": rows}

    @app.get("/api/integration/opencode")
    async def opencode():
        return {
            "catalog": [
                row
                for row in catalog_rows()
                if row.get("architecture", {}).get("output_modalities") != ["decisions"]
            ],
            "endpoint": gateway_url,
            "discovery": "Capability metadata is included in /v1/models. Refresh behavior depends on the client.",
            "reload_note": "Generated config may require client reload; dynamic discovery refreshes separately.",
        }

    @app.get("/metrics")
    async def metrics():
        lines = [
            "# TYPE menagerie_gateway_waiting gauge",
            f"menagerie_gateway_waiting {manager.waiting}",
        ]
        for gpu in manager.host.get("gpus", []):
            for key in (
                "used_mib",
                "free_mib",
                "utilization",
                "temperature",
                "power_w",
            ):
                if gpu[key] is not None:
                    lines.append(
                        f'menagerie_gpu_{key}{{gpu="{gpu["index"]}"}} {gpu[key]}'
                    )
        for d in store.list("deployment"):
            lines.append(
                f'menagerie_deployment_ready{{deployment="{d["id"]}"}} {int(d["state"] == "READY")}'
            )
            lines.append(
                f'menagerie_deployment_requests_active{{deployment="{d["id"]}"}} {manager.inflight.get(d["id"], 0)}'
            )
        return PlainTextResponse("\n".join(lines) + "\n")

    @app.post("/v1/systemone")
    async def decision(request: Request):
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"error": "Provide a valid JSON body."}, 400)
        if not isinstance(body, dict) or not isinstance(body.get("questions"), dict):
            return JSONResponse(
                {"error": "Provide a model ID and a questions object."}, 400
            )
        if not isinstance(body.get("model"), str) or not body["model"]:
            return JSONResponse(
                {"error": "Provide the published decision model ID."}, 400
            )
        try:
            deployment = await manager.acquire(body["model"])
        except KeyError:
            return JSONResponse({"error": "Unknown or disabled model ID."}, 404)
        except (Conflict, TimeoutError) as exc:
            return JSONResponse(
                {"error": str(exc) or "Model load queue timed out"}, 503
            )
        try:
            runtime = store.get("runtime", deployment["profile_snapshot"]["runtime_id"])
            if runtime["engine"] != "llama.cpp":
                return JSONResponse(
                    {"error": "This runtime is not supported for System One."}, 501
                )
            port = manager.runtime_port(deployment)
            upstream = await manager.client.post(
                f"http://127.0.0.1:{port}/v1/systemone",
                json=body | {"model": deployment["alias"]},
            )
            return JSONResponse(upstream.json(), status_code=upstream.status_code)
        except (httpx.HTTPError, ValueError):
            return JSONResponse(
                {"error": "Decision runtime did not return a JSON response."}, 502
            )
        finally:
            manager.release(deployment)

    @app.websocket("/v1/realtime")
    async def realtime(socket: WebSocket):
        if coordinated_restart.draining:
            await socket.close(code=1012, reason="Menagerie is restarting")
            return
        if coordinated_update.draining or (
            boot_check and restart_result(store.root).get("state") == "restarting"
        ):
            await socket.close(code=1012, reason="Menagerie is restarting to update")
            return
        # Starlette HTTP middleware does not run for WebSocket connections.
        # Keep this as loopback-only as the inference gateway is on the LAN.
        address = (socket.scope.get("server") or (None, None))[0]
        client = socket.client
        origin = socket.headers.get("origin")
        if (
            address not in {"127.0.0.1", "::1"}
            or not client
            or client.host not in {"127.0.0.1", "::1"}
        ):
            await socket.close(code=1008, reason="Loopback inference only")
            return
        if origin and (
            urlsplit(origin).scheme not in {"http", "https"}
            or urlsplit(origin).netloc != socket.headers.get("host")
        ):
            await socket.close(code=1008, reason="Same-origin connection required")
            return
        alias = socket.query_params.get("model")
        intent = socket.query_params.get("intent")
        if not alias or intent not in {None, "transcription"}:
            await socket.close(
                code=1008, reason="Provide a model ID and optional transcription intent"
            )
            return
        from urllib.parse import urlencode

        from websockets.asyncio.client import connect
        from websockets.exceptions import WebSocketException

        await socket.accept()
        deployment = None
        try:
            if coordinated_restart.draining:
                await socket.close(code=1012, reason="Menagerie is restarting")
                return
            deployment = await manager.acquire(alias)
            runtime = store.get("runtime", deployment["profile_snapshot"]["runtime_id"])
            if runtime["engine"] != "llama.cpp":
                await socket.close(
                    code=1003, reason="Realtime requires a compatible llama.cpp runtime"
                )
                return
            port = manager.runtime_port(deployment)
            args = {"model": deployment["alias"]}
            if intent:
                args["intent"] = intent
            async with connect(
                f"ws://127.0.0.1:{port}/v1/realtime?{urlencode(args)}",
                proxy=None,
                open_timeout=45,
                close_timeout=2,
                max_size=2**21,
                max_queue=8,
            ) as upstream:

                async def forward():
                    while True:
                        message = await socket.receive()
                        if message["type"] == "websocket.disconnect":
                            return
                        value = message.get("text")
                        if not isinstance(value, str) or len(value.encode()) > 2**21:
                            await socket.close(
                                code=1009, reason="Use bounded JSON audio events"
                            )
                            return
                        await upstream.send(value)

                async def receive():
                    async for event in upstream:
                        if isinstance(event, str):
                            await socket.send_text(event)

                tasks = {asyncio.create_task(forward()), asyncio.create_task(receive())}
                try:
                    done, _ = await asyncio.wait(
                        tasks, return_when=asyncio.FIRST_COMPLETED
                    )
                    for task in done:
                        task.result()
                finally:
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
            with contextlib.suppress(RuntimeError, WebSocketDisconnect):
                await socket.close()
        except KeyError:
            with contextlib.suppress(RuntimeError, WebSocketDisconnect):
                await socket.close(code=1008, reason="Unknown or disabled model ID")
        except (Conflict, OSError, TimeoutError, WebSocketException):
            with contextlib.suppress(RuntimeError, WebSocketDisconnect):
                await socket.close(code=1013, reason="Realtime runtime unavailable")
        except WebSocketDisconnect:
            pass
        finally:
            if deployment is not None:
                manager.release(deployment)

    @app.post("/v1/chat/completions")
    async def completion(request: Request):
        body = await request.json()
        correlation = uid()
        started = time.monotonic()
        # Validate explicit modes and deployment-default effects before any load.
        if isinstance(body, dict):
            model = body.get("model")
            candidate = next(
                (
                    d
                    for d in store.list("deployment")
                    if d.get("enabled")
                    and aops.effective_alias(store, manager.unit(d["id"]), d["id"])
                    == model
                ),
                None,
            )
            if candidate:
                try:
                    apply_reasoning(body, candidate["profile_snapshot"])
                except ValueError as exc:
                    # Invalid selectors must not trigger an expensive on-demand load.
                    return JSONResponse(
                        {
                            "error": {
                                "message": str(exc),
                                "type": "invalid_request_error",
                            }
                        },
                        400,
                    )
        try:
            d = await manager.acquire(body.get("model", ""))
        except KeyError:
            return JSONResponse(
                {
                    "error": {
                        "message": "Unknown or disabled model alias",
                        "type": "model_not_found",
                        "correlation_id": correlation,
                    }
                },
                404,
            )
        except (Conflict, TimeoutError) as exc:
            return JSONResponse(
                {
                    "error": {
                        "message": str(exc) or "Model load queue timed out",
                        "type": "deployment_unavailable",
                        "retry_after": 5,
                        "correlation_id": correlation,
                    }
                },
                429 if "queue is full" in str(exc) else 503,
                headers={"Retry-After": "5"},
            )
        record = {
            "model_alias": d["alias"],
            "correlation_id": correlation,
            "error": None,
            "ttft": None,
            "prompt_tokens": None,
            "cached_prompt_tokens": None,
            "output_tokens": None,
        }

        finished = False

        def finish(error=None):
            nonlocal finished
            if finished:
                return
            finished = True
            current_stream_timings.pop(correlation, None)
            manager.release(d)
            record.update(latency=time.monotonic() - started, error=error)
            with store.connect() as c:
                c.execute(
                    "INSERT INTO requests VALUES(?,?,?,?)",
                    (correlation, time.time(), d["id"], encode(record)),
                )
                c.execute(
                    "INSERT INTO request_totals VALUES(?,1) "
                    "ON CONFLICT(deployment_id) DO UPDATE SET completed=completed+1",
                    (d["id"],),
                )
            if d.get("session_id"):
                with store.transaction() as c:
                    session = store.get("session", d["session_id"], c)
                    session["request_count"] = session.get("request_count", 0) + 1
                    session["error_count"] = session.get("error_count", 0) + int(
                        error is not None
                    )
                    session["output_tokens"] = session.get("output_tokens", 0) + (
                        record["output_tokens"] or 0
                    )
                    session["total_request_seconds"] = (
                        session.get("total_request_seconds", 0) + record["latency"]
                    )
                    store.put("session", session, historical=False, c=c)

            manager.live_feed.notify(d["id"], "completion")

        try:
            body = apply_reasoning(body, d["profile_snapshot"])
        except ValueError as exc:
            finish("invalid_reasoning_option")
            return JSONResponse(
                {"error": {"message": str(exc), "type": "invalid_request_error"}}, 400
            )
        body["model"] = d["alias"]
        add_stream_timings = (
            bool(body.get("stream"))
            and "timings_per_token" not in body
            and manager.unit(d["id"]).get("engine_pool")
        )
        if add_stream_timings:
            body["timings_per_token"] = True
        sending = asyncio.create_task(
            manager.client.send(
                manager.client.build_request(
                    "POST",
                    f"http://127.0.0.1:{manager.runtime_port(d)}/v1/chat/completions",
                    json=body,
                    headers={"X-Request-ID": correlation},
                ),
                stream=True,
            )
        )
        try:
            while not sending.done():
                await asyncio.wait({sending}, timeout=0.25)
                if await request.is_disconnected():
                    sending.cancel()
                    await asyncio.gather(sending, return_exceptions=True)
                    if not sending.cancelled() and sending.exception() is None:
                        await sending.result().aclose()
                    finish("client_cancelled")
                    return JSONResponse(
                        {"error": {"message": "Client disconnected"}}, 499
                    )
            upstream = await sending
        except asyncio.CancelledError:
            sending.cancel()
            await asyncio.gather(sending, return_exceptions=True)
            finish("client_cancelled")
            raise
        except httpx.HTTPError as exc:
            finish(redact(str(exc)))
            return JSONResponse(
                {
                    "error": {
                        "message": "Upstream unavailable",
                        "correlation_id": correlation,
                    }
                },
                502,
            )
        if upstream.status_code != 200:
            try:
                raw = await upstream.aread()
            finally:
                try:
                    await upstream.aclose()
                finally:
                    finish(f"Upstream HTTP {upstream.status_code}")
            return PlainTextResponse(
                raw,
                status_code=upstream.status_code,
                media_type="application/json",
                headers={"X-Request-ID": correlation},
            )
        if not body.get("stream"):
            try:
                data = json.loads(await upstream.aread())
                capture_request_counts(record, data.get("usage"), data.get("timings"))
                capture_request_timings(record, data.get("timings"))
                finish()
                return JSONResponse(
                    data,
                    headers={
                        "X-Request-ID": correlation,
                        "X-Menagerie-Deployment": d["id"],
                    },
                )
            except BaseException as exc:
                finish(type(exc).__name__)
                raise
            finally:
                await upstream.aclose()

        async def relay():
            error = None
            pending = b""
            passthrough_line = False
            try:
                async for chunk in upstream.aiter_bytes():
                    if passthrough_line:
                        line, sep, chunk = chunk.partition(b"\n")
                        yield line + sep
                        if not sep:
                            continue
                        passthrough_line = False
                    pending += chunk
                    while b"\n" in pending:
                        line, pending = pending.split(b"\n", 1)
                        if line.startswith(b"data:") and line[5:].strip() != b"[DONE]":
                            try:
                                item = json.loads(line[5:])
                                choices = item.get("choices", [])
                                for choice in choices:
                                    delta = choice.get("delta", {})
                                    if (
                                        any(
                                            delta.get(k)
                                            for k in (
                                                "content",
                                                "reasoning_content",
                                                "tool_calls",
                                            )
                                        )
                                        and record["ttft"] is None
                                    ):
                                        record["ttft"] = time.monotonic() - started
                                timings = item.get("timings")
                                intermediate = bool(choices) and all(
                                    choice.get("finish_reason") is None
                                    for choice in choices
                                )
                                capture_request_counts(
                                    record,
                                    item.get("usage"),
                                    None if intermediate else timings,
                                )
                                if not add_stream_timings or not intermediate:
                                    capture_request_timings(record, timings)
                                if intermediate and isinstance(timings, dict):
                                    generation = measured_token_rate(
                                        timings.get("predicted_per_second")
                                    )
                                    prefill = measured_token_rate(
                                        timings.get("prompt_per_second")
                                    )
                                    if generation is not None or prefill is not None:
                                        sample_ts = time.time()
                                        current_stream_timings[correlation] = {
                                            "ts": sample_ts,
                                            "deployment_id": d["id"],
                                            "generation_tok_s": generation,
                                            "prefill_tok_s": prefill,
                                        }
                                        manager.decode_trends.add(
                                            d["id"], sample_ts, generation, "stream"
                                        )
                                        manager.live_feed.notify(d["id"])
                                    if add_stream_timings:
                                        item.pop("timings")
                                        line = (
                                            b"data: "
                                            + encode(item).encode()
                                            + (b"\r" if line.endswith(b"\r") else b"")
                                        )
                            except ValueError:
                                pass
                        if add_stream_timings:
                            yield line + b"\n"
                    if len(pending) > 1024 * 1024:
                        if add_stream_timings:
                            yield pending
                            passthrough_line = True
                        pending = b""
                    if not add_stream_timings:
                        yield chunk
                if add_stream_timings and pending:
                    yield pending
            except asyncio.CancelledError:
                error = "client_cancelled"
                raise
            except Exception as exc:
                error = redact(str(exc))
                raise
            finally:
                try:
                    await upstream.aclose()
                finally:
                    finish(error)

        return StreamingResponse(
            relay(),
            media_type="text/event-stream",
            headers={
                "X-Request-ID": correlation,
                "X-Menagerie-Deployment": d["id"],
                "X-Accel-Buffering": "no",
            },
        )

    dist = Path(__file__).resolve().parent / "static"
    if not dist.exists():
        dist = ROOT / "frontend/dist"
    if dist.exists():
        app.mount("/assets", StaticFiles(directory=dist / "assets"), name="assets")

        @app.get("/favicon.svg")
        async def favicon():
            return FileResponse(dist / "favicon.svg", media_type="image/svg+xml")

        @app.get("/logo.png")
        async def logo():
            return FileResponse(dist / "logo.png", media_type="image/png")

        @app.get("/logo-mono.png")
        async def logo_mono():
            return FileResponse(dist / "logo-mono.png", media_type="image/png")

        @app.get("/")
        async def index():
            return FileResponse(
                dist / "index.html", headers={"Cache-Control": "no-store"}
            )
    else:

        @app.get("/")
        async def missing_dashboard():
            return JSONResponse(
                {
                    "error": "Dashboard assets missing. Build frontend with npm ci && npm run build, or install a Menagerie wheel."
                },
                status_code=503,
            )

    return app
