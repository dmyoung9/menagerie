"""Native installed-installer checks. Explicit local artifacts, fake worker only."""

import argparse
import hashlib
import json
import os
import re
import socket
import struct
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

import psutil

from scripts.check_support import isolated_environment


def require_disposable_account():
    import winreg

    key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{B420E046-AF92-4534-B165-059AD27C3E42}_is1"
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        for view in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
            try:
                existing = winreg.OpenKey(hive, key, 0, winreg.KEY_READ | view)
            except FileNotFoundError:
                continue
            else:
                existing.Close()
                raise RuntimeError(
                    "An existing Menagerie installation is registered. Use a fresh disposable Windows account; this check will not replace it."
                )


def protocol_registration():
    import winreg

    key = r"Software\Classes\menagerie"
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as protocol:
            marker, marker_type = winreg.QueryValueEx(protocol, "URL Protocol")
            with winreg.OpenKey(protocol, r"shell\open\command") as cmd:
                command, command_type = winreg.QueryValueEx(cmd, "")
    except FileNotFoundError:
        return None
    assert marker == "" and marker_type == winreg.REG_SZ
    assert command_type == winreg.REG_SZ
    return command


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def check(installer, worker, baseline=None):
    if os.name != "nt":
        raise RuntimeError("This check requires native Windows")
    require_disposable_account()
    with tempfile.TemporaryDirectory(
        prefix="menagerie-windows-", ignore_cleanup_errors=True
    ) as temporary:
        root = Path(temporary)
        app = root / "Programs space \u00e9/Menagerie"
        state = root / "state \u96ea"
        env = isolated_environment(root / "environment")
        # The application must not find Python/Node/Git/uv through PATH.
        env["PATH"] = str(Path(os.environ["SystemRoot"]) / "System32")
        env["MENAGERIE_STATE"] = str(state)
        port, gateway = free_port(), free_port()
        while gateway == port:
            gateway = free_port()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def execute(argv, success=True):
            started = time.time()
            offsets = {
                log: log.stat().st_size if log.exists() else 0
                for log in (state / "daemon.log", state / "launcher.log")
            }
            result = subprocess.run(
                [str(a) for a in argv],
                cwd=root,
                env=env,
                capture_output=True,
                timeout=120,
            )
            if str(argv[0]).lower().endswith("setup.exe") or Path(
                argv[0]
            ).name.lower().startswith("unins"):
                # Inno's final self-removal helper can briefly outlive the
                # original uninstaller. Wait only for helpers in our temp root.
                for process in psutil.process_iter(["exe", "create_time"]):
                    try:
                        executable = process.info["exe"]
                        if (
                            executable
                            and process.info["create_time"] >= started
                            and Path(executable).is_relative_to(Path(env["TEMP"]))
                        ):
                            process.wait(timeout=30)
                    except (psutil.NoSuchProcess, psutil.AccessDenied):
                        pass
            if success:
                if result.returncode:
                    categories = []
                    for log, offset in offsets.items():
                        if log.is_file():
                            text = log.read_bytes()[offset:][-8192:].decode(
                                "utf-8", errors="replace"
                            )
                            for line in text.splitlines():
                                if line.startswith("Menagerie:") or re.match(
                                    r"^[A-Za-z]+Error:", line
                                ):
                                    categories.append(
                                        re.sub(
                                            r"[A-Za-z]:[\\/][^\r\n]+",
                                            "[path withheld]",
                                            line,
                                        )[:300]
                                    )
                    raise AssertionError(
                        f"Installed command failed ({result.returncode}); categories: {categories[-5:]}; raw diagnostics withheld"
                    )
            return result

        def install(path, *, register_protocol=None):
            execute(
                [
                    path,
                    "/VERYSILENT",
                    "/SUPPRESSMSGBOXES",
                    "/NORESTART",
                    "/SP-",
                    f"/DIR={app}",
                    *(
                        [
                            "/MERGETASKS=protocol"
                            if register_protocol
                            else "/MERGETASKS=!protocol"
                        ]
                        if register_protocol is not None
                        else []
                    ),
                ]
            )
            assert (app / "Menagerie.exe").is_file()
            assert (app / "menagerie-cli.exe").is_file()

        def launch(action="open"):
            return [
                app / "Menagerie.exe",
                action,
                "--no-browser",
                "--port",
                str(port),
                "--gateway-port",
                str(gateway),
            ]

        def request(path, body=None, target=None):
            headers = {"Content-Type": "application/json"}
            if body is not None:
                headers["X-Menagerie-Token"] = request("/api/status")["csrf_token"]
            req = urllib.request.Request(
                f"http://127.0.0.1:{target or port}{path}",
                data=json.dumps(body).encode() if body is not None else None,
                headers=headers,
            )
            with opener.open(req, timeout=30) as response:
                raw = response.read()
                return (
                    json.loads(raw)
                    if response.headers.get_content_type() == "application/json"
                    else raw
                )

        def wait_dead(pid):
            for _ in range(100):
                if not psutil.pid_exists(pid):
                    return
                time.sleep(0.1)
            raise AssertionError("Owned fake worker survived shutdown")

        installed = False
        try:
            install(baseline or installer)
            registered_command = f'"{app / "Menagerie.exe"}" open-link -- "%1"'
            if baseline is None:
                assert protocol_registration() == registered_command
            old_build = (app / "build.json").read_bytes()
            assert b"gh version " in execute([app / "gh.exe", "--version"]).stdout
            installed = True
            assert (
                b"Menagerie" in execute([app / "menagerie-cli.exe", "--version"]).stdout
            )
            # A bound unrelated listener must not be reused or killed.
            with socket.socket() as occupied:
                occupied.bind(("127.0.0.1", gateway))
                occupied.listen()
                assert execute(launch(), success=False).returncode != 0
            execute(launch())
            first = request("/api/status")["instance_id"]
            duplicates = [
                subprocess.Popen([str(a) for a in launch()], cwd=root, env=env)
                for _ in range(2)
            ]
            assert all(p.wait(timeout=60) == 0 for p in duplicates)
            assert request("/api/status")["instance_id"] == first
            retained_engine = state / "engines/retained-fixture/keep.bin"
            retained_engine.parent.mkdir(parents=True)
            retained_engine.write_bytes(b"synthetic retained engine data")
            html = request("/").decode()
            asset = re.search(r'src="(/assets/[^\"]+\.js)"', html)
            assert asset and len(request(asset[1])) > 100
            assert request("/v1/models", target=gateway)["data"] == []
            model = root / "models space \u00e9/fixture.gguf"
            model.parent.mkdir()
            model.write_bytes(b"GGUF" + struct.pack("<IQQ", 3, 0, 0))
            job = request("/api/models/local", {"path": str(model)})
            for _ in range(100):
                try:
                    completed = next(
                        j for j in request("/api/registry/jobs") if j["id"] == job["id"]
                    )
                except urllib.error.HTTPError as exc:
                    # The first read can time out while SQLite is busy, before
                    # there is a cached job snapshot. Retry this read within
                    # the existing bounded acceptance loop, never the import.
                    if exc.code != 503:
                        raise
                    with exc:
                        if json.load(exc).get("detail") != (
                            "Dashboard storage is busy; retry shortly"
                        ):
                            raise
                    time.sleep(0.1)
                    continue
                if completed["state"] == "SUCCEEDED":
                    break
                assert completed["state"] != "FAILED", "Synthetic model import failed"
                time.sleep(0.1)
            else:
                raise AssertionError("Synthetic model import timed out")
            artifact = completed["result"]
            assert Path(artifact["local_path"]).samefile(model)
            # Runtime registration probes the real frozen fake worker executable.
            runtime = request(
                "/api/runtimes",
                {
                    "name": "Synthetic native worker",
                    "engine": "llama.cpp",
                    "execution_kind": "native",
                    "executable": str(worker),
                    "trust": True,
                },
            )
            # Models live in a runtime pool: the pool owns the runtime
            # installation, device and serving port; the member targets it.
            pool = request(
                "/api/deployment-sets",
                {
                    "name": "Synthetic fixture pool",
                    "engine_pool": True,
                    "runtime_id": runtime["id"],
                    "gpu": None,
                    "port": free_port(),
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
            deployment = request(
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
            ident = deployment["id"]
            validation = request(f"/api/serving-deployments/{ident}/validate", {})
            assert not validation["errors"], "Synthetic CPU worker plan was rejected"
            loading = request(
                f"/api/serving-deployments/{ident}/start",
                {"plan_token": validation["plan_token"]},
            )
            for _ in range(100):
                loading_state = next(
                    j for j in request("/api/registry/jobs") if j["id"] == loading["id"]
                )
                if loading_state["state"] == "FAILED":
                    detail = re.sub(
                        r"[A-Za-z]:[\\/][^\r\n]+",
                        "[path withheld]",
                        loading_state.get("error", ""),
                    )[:300]
                    raise AssertionError(f"Synthetic worker launch failed: {detail}")
                rows = request("/api/status")["deployments"]
                row = next(d for d in rows if d["id"] == ident)
                if row["state"] == "READY":
                    break
                assert row["state"] not in {"FAILED", "ERROR"}, (
                    "Fake runtime launch failed"
                )
                time.sleep(0.2)
            else:
                raise AssertionError("Fake runtime readiness timed out")
            parent = row["pid"]
            reply = request(
                "/v1/chat/completions",
                {
                    "model": "fixture",
                    "messages": [{"role": "user", "content": "synthetic"}],
                },
                gateway,
            )
            assert reply["choices"][0]["message"]["content"] == "fixture response"
            streamed = request(
                "/v1/chat/completions",
                {
                    "model": "fixture",
                    "messages": [{"role": "user", "content": "synthetic"}],
                    "stream": True,
                },
                gateway,
            )
            assert b"[DONE]" in streamed
            cancel = urllib.request.Request(
                f"http://127.0.0.1:{gateway}/v1/chat/completions",
                data=json.dumps(
                    {
                        "model": "fixture",
                        "messages": [
                            {"role": "user", "content": "synthetic cancellation"}
                        ],
                        "stream": True,
                    }
                ).encode(),
                headers={"Content-Type": "application/json"},
            )
            with opener.open(cancel, timeout=30) as response:
                assert response.readline().startswith(b"data:")
            for _ in range(100):
                if not any(request("/health")["inflight"].values()):
                    break
                time.sleep(0.1)
            else:
                raise AssertionError(
                    "Disconnected fake stream retained an in-flight request"
                )
            # Authenticated, loopback shutdown runs Manager.close; an engine
            # pool is a single router process with no spawned children.
            execute(launch("stop"))
            wait_dead(parent)
            assert model.exists()
            before = hashlib.sha256(model.read_bytes()).hexdigest()
            execute(launch())
            assert request("/api/status")["instance_id"] != first
            assert any(d["id"] == ident for d in request("/api/status")["deployments"])
            request("/api/settings", {"retention_days": 13})
            registry = state / "registry.sqlite3"
            before_upgrade = request("/api/status")
            assert Path(before_upgrade["state_path"]).samefile(state)
            assert before_upgrade["settings"]["retention_days"] == 13
            registry_identity = registry.stat().st_ino
            # Upgrade while running, then reopen with the same saved registry.
            # This exercises the installer directly, not the dashboard updater.
            install(installer, register_protocol=True)
            assert protocol_registration() == registered_command
            if baseline:
                assert (app / "build.json").read_bytes() != old_build, (
                    "Upgrade did not replace the baseline payload"
                )
            execute(launch())
            after_upgrade = request("/api/status")
            assert after_upgrade["instance_id"] != before_upgrade["instance_id"]
            assert (
                after_upgrade["version"]
                == json.loads((app / "build.json").read_text(encoding="utf-8"))[
                    "version"
                ]
            )
            assert Path(after_upgrade["state_path"]).samefile(state)
            assert registry.stat().st_ino == registry_identity
            assert after_upgrade["settings"]["retention_days"] == 13
            assert any(d["id"] == ident for d in after_upgrade["deployments"])
            linked_instance = after_upgrade["instance_id"]
            for uri in (
                "menagerie://open/models/repo/Example/Model?view=about",
                "menagerie://open/share?deployment=eyJ2IjoxfQ",
            ):
                execute([app / "Menagerie.exe", "--no-browser", "open-link", "--", uri])
                assert request("/api/status")["instance_id"] == linked_instance
            # Turning off the task removes our association; upgrades remember it.
            install(installer, register_protocol=False)
            assert protocol_registration() is None
            install(installer)
            assert protocol_registration() is None
            install(installer, register_protocol=True)
            assert protocol_registration() == registered_command
            execute(launch())
            assert any(d["id"] == ident for d in request("/api/status")["deployments"])
            assert any(
                m["id"] == artifact["id"] and m["local_path"] == artifact["local_path"]
                for m in request("/api/models")
            )
            assert hashlib.sha256(model.read_bytes()).hexdigest() == before
            assert request("/health", target=gateway)["ok"]
            assert request("/api/app-updates")["can_update"]
            assert (
                b"usage:"
                in execute([app / "menagerie-update-helper.exe", "--help"]).stdout
            )
            # Exercise the actual Windows directory swap and Inno setup, then
            # force a probe failure inside this disposable native smoke test.
            # The public dashboard and signer are not bypassed in shipped code.
            from controlplane.app_update_install import UpdateError
            from controlplane.windows_update import recovery_paths, replace_application

            execute(launch("stop"))
            before_rollback = (app / "Menagerie.exe").stat().st_ino

            def reject_candidate():
                assert (app / "Menagerie.exe").is_file()
                raise UpdateError("Deliberate native smoke-test health failure")

            assert not replace_application(
                app, lambda: install(installer), reject_candidate, lambda: True
            )
            _, rejected = recovery_paths(app)
            assert (rejected / "Menagerie.exe").is_file()
            assert (app / "Menagerie.exe").stat().st_ino == before_rollback
            execute(launch())
            recovered = request("/api/status")
            assert recovered["settings"]["retention_days"] == 13
            assert any(d["id"] == ident for d in recovered["deployments"])
            assert registry.stat().st_ino == registry_identity
            assert hashlib.sha256(model.read_bytes()).hexdigest() == before
            assert request("/health", target=gateway)["ok"]
            execute(
                [app / "unins000.exe", "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]
            )
            installed = False
            assert protocol_registration() is None
            assert (state / "registry.sqlite3").is_file()
            assert retained_engine.read_bytes() == b"synthetic retained engine data"
            assert hashlib.sha256(model.read_bytes()).hexdigest() == before
            install(installer)
            installed = True
            execute(launch())
            assert any(d["id"] == ident for d in request("/api/status")["deployments"])
            assert any(
                m["id"] == artifact["id"] and m["local_path"] == artifact["local_path"]
                for m in request("/api/models")
            )
            execute(launch("stop"))
            from scripts.windows_uninstall_checks import check_removal_options

            check_removal_options(
                app, state, root, env, lambda: install(installer), execute
            )
            print(
                "PASS: native installer, isolated launch/duplicate/conflict, bundled dashboard, fake inference/streaming, single-process shutdown, restart/upgrade/uninstall/reinstall preservation"
            )
        finally:
            if installed and (app / "Menagerie.exe").exists():
                execute(launch("stop"), success=False)
                execute(
                    [
                        app / "unins000.exe",
                        "/VERYSILENT",
                        "/SUPPRESSMSGBOXES",
                        "/NORESTART",
                    ],
                    success=False,
                )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--installer", type=Path, required=True)
    parser.add_argument("--baseline", type=Path)
    parser.add_argument("--worker", type=Path, required=True)
    args = parser.parse_args()
    check(
        args.installer.resolve(),
        args.worker.resolve(),
        args.baseline.resolve() if args.baseline else None,
    )
