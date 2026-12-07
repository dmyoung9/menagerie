import asyncio
from types import SimpleNamespace

import httpx
import pytest

from controlplane import native_picker
from controlplane.api import create_app


async def test_local_picker_requires_direct_dashboard_and_current_token(
    tmp_path, monkeypatch
):
    calls = []
    target = str(tmp_path / "Éxample weights.gguf")

    async def pick(kind):
        calls.append(kind)
        return target if kind == "file" else None

    monkeypatch.setattr(native_picker, "choose_model_path", pick)
    app = create_app(tmp_path / "state", dashboard_address="192.168.2.10")
    local = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=local
    ) as client:
        token = (await client.get("/api/status")).json()["csrf_token"]
        headers = {"X-Menagerie-Token": token, "Origin": local}
        endpoint = "/api/models/local/pick?kind="
        assert (await client.post(endpoint + "file", json={})).status_code == 403
        assert (
            await client.post(
                endpoint + "file", json={}, headers={"X-Menagerie-Token": token}
            )
        ).status_code == 403
        assert (
            await client.post(
                endpoint + "file",
                json={},
                headers=headers | {"X-Forwarded-Host": "127.0.0.1"},
            )
        ).status_code == 403
        assert (
            await client.post(endpoint + "other", json={}, headers=headers)
        ).status_code == 422
        assert (
            await client.post(endpoint + "file", json={}, headers=headers)
        ).json() == {"path": target}
        assert (
            await client.post(endpoint + "directory", json={}, headers=headers)
        ).json() == {"path": None}
        assert not app.state.store.list("job")
        assert not app.state.store.list("artifact")

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, client=("192.168.2.30", 43210)),
        base_url=local,
    ) as client:
        assert (
            await client.post(endpoint + "file", json={}, headers=headers)
        ).status_code == 403
    lan = "http://192.168.2.10:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=lan
    ) as client:
        # A loopback-looking Host and Origin cannot override a LAN listener.
        assert (
            await client.post(
                endpoint + "file",
                json={},
                headers=headers | {"Host": "127.0.0.1:8017"},
            )
        ).status_code == 403
    assert calls == ["file", "directory"]


async def test_only_one_picker_at_a_time(tmp_path, monkeypatch):
    started, release = asyncio.Event(), asyncio.Event()

    async def pick(kind):
        started.set()
        await release.wait()

    monkeypatch.setattr(native_picker, "choose_model_path", pick)
    app = create_app(tmp_path)
    address = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=address
    ) as client:
        headers = {
            "X-Menagerie-Token": (await client.get("/api/status")).json()["csrf_token"],
            "Origin": address,
        }
        endpoint = "/api/models/local/pick?kind=file"
        first = asyncio.create_task(client.post(endpoint, headers=headers, json={}))
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            assert (
                await client.post(endpoint, headers=headers, json={})
            ).status_code == 409
        finally:
            release.set()
            await first


async def test_picker_preserves_unicode_and_spaces_and_validates_file_kind(
    tmp_path, monkeypatch
):
    file = tmp_path / "Example ë weights.GGUF"
    file.touch()
    monkeypatch.setattr(native_picker, "picker_command", lambda kind: ["example"])

    async def communicate():
        return (str(file) + "\n").encode(), None

    async def launch(*args, **kwargs):
        return SimpleNamespace(communicate=communicate, returncode=0)

    if native_picker.os.name == "nt":
        pytest.skip("Linux chooser output protocol")
    monkeypatch.setattr(native_picker.asyncio, "create_subprocess_exec", launch)
    assert await native_picker.choose_model_path("file") == str(file)
    with pytest.raises(native_picker.PickerUnavailable, match="Choose a Safetensors"):
        await native_picker.choose_model_path("directory")


async def test_browser_disconnect_cancels_picker_and_releases_lock(
    tmp_path, monkeypatch
):
    started, disconnect, cleaned = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def pick(kind):
        if kind == "directory":
            return None
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cleaned.set()

    monkeypatch.setattr(native_picker, "choose_model_path", pick)
    app = create_app(tmp_path)
    local = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=local
    ) as client:
        token = (await client.get("/api/status")).json()["csrf_token"]
        body_sent = False

        async def receive():
            nonlocal body_sent
            if not body_sent:
                body_sent = True
                return {"type": "http.request", "body": b"{}", "more_body": False}
            await disconnect.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            pass

        target = "/api/models/local/pick"
        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": target,
            "raw_path": target.encode(),
            "root_path": "",
            "query_string": b"kind=file",
            "client": ("127.0.0.1", 45201),
            "server": ("127.0.0.1", 8017),
            "headers": [
                (b"host", b"127.0.0.1:8017"),
                (b"origin", local.encode()),
                (b"content-length", b"2"),
                (b"x-menagerie-token", token.encode()),
            ],
        }
        async with asyncio.timeout(3):
            task = asyncio.create_task(app(scope, receive, send))
            try:
                await started.wait()
                disconnect.set()
                await cleaned.wait()
                await task
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        result = await client.post(
            target + "?kind=directory",
            headers={"Origin": local, "X-Menagerie-Token": token},
            json={},
        )
        assert result.json() == {"path": None}


async def test_cancelling_native_picker_kills_and_reaps_its_child(monkeypatch):
    monkeypatch.setattr(native_picker, "picker_command", lambda kind: ["example"])
    launched = asyncio.Event()
    actions = []

    class Child:
        returncode = None

        async def communicate(self):
            launched.set()
            await asyncio.Event().wait()

        def kill(self):
            actions.append("kill")

        async def wait(self):
            actions.append("wait")
            self.returncode = -1

    async def launch(*args, **kwargs):
        return Child()

    monkeypatch.setattr(native_picker.asyncio, "create_subprocess_exec", launch)
    task = asyncio.create_task(native_picker.choose_model_path("file"))
    await asyncio.wait_for(launched.wait(), timeout=2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert actions == ["kill", "wait"]


async def test_single_picker_gets_model_root_and_does_not_import(tmp_path, monkeypatch):
    path = tmp_path / "model snapshot"
    expected_root = tmp_path / "state" / "models"

    async def pick(kind, initial):
        assert kind == "model"
        assert initial == expected_root
        assert initial.is_dir()
        return str(path)

    monkeypatch.setattr(native_picker, "choose_model_path", pick)
    app = create_app(tmp_path / "state")
    local = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=local
    ) as client:
        token = (await client.get("/api/status")).json()["csrf_token"]
        response = await client.post(
            "/api/models/local/pick?kind=model",
            headers={"Origin": local, "X-Menagerie-Token": token},
            json={},
        )
        assert response.json() == {"path": str(path)}
        assert not app.state.store.list("job")
        assert not app.state.store.list("artifact")


def test_one_model_picker_normalizes_safetensors_weights_and_config(tmp_path):
    gguf = tmp_path / "éxample model.GGUF"
    gguf.touch()
    assert native_picker._model_selection(gguf) == gguf
    snapshot = tmp_path / "model snapshot"
    snapshot.mkdir()
    config = snapshot / "config.json"
    config.write_text("{}")
    with pytest.raises(native_picker.PickerUnavailable):
        native_picker._model_selection(config)
    shard = snapshot / "model-00001-of-00100.safetensors"
    shard.touch()
    assert native_picker._model_selection(config) == snapshot
    assert native_picker._model_selection(shard) == snapshot
    assert native_picker._model_selection(snapshot) == snapshot


@pytest.mark.parametrize("kind", ["model", "companion", "executable"])
async def test_picker_uses_desktop_portal_with_starting_folder(
    tmp_path, monkeypatch, kind
):
    if (
        not native_picker.sys.platform.startswith("linux")
        or not native_picker.Path("/usr/bin/python3").is_file()
    ):
        pytest.skip("Linux system Python required")
    monkeypatch.setenv("DBUS_SESSION_BUS_ADDRESS", "test")
    path = tmp_path / "Example.GGUF"
    path.touch(mode=0o755)

    async def run(command, initial=None, portal=False):
        import json

        assert portal and command[-2:] == [native_picker._TITLES[kind], str(tmp_path)]
        return 0, json.dumps(str(path)).encode()

    monkeypatch.setattr(native_picker, "_run_picker", run)
    assert await native_picker.choose_model_path(kind, tmp_path) == str(path)


async def test_companion_and_native_executable_use_existing_picker_boundary(
    tmp_path, monkeypatch
):
    calls = []

    async def pick(kind, initial):
        calls.append((kind, initial))
        return str(tmp_path / kind)

    monkeypatch.setattr(native_picker, "choose_model_path", pick)
    app = create_app(tmp_path / "state")
    gguf_dir = tmp_path / "weights"
    gguf_dir.mkdir()
    gguf = gguf_dir / "example.gguf"
    gguf.touch()
    snapshot = tmp_path / "snapshot"
    snapshot.mkdir()
    for ident, path in {
        "gguf": gguf,
        "snapshot": snapshot,
        "missing": gguf_dir / "missing.gguf",
    }.items():
        app.state.store.put("artifact", {"id": ident, "local_path": str(path)})
    local = "http://127.0.0.1:8017"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=local
    ) as client:
        token = (await client.get("/api/status")).json()["csrf_token"]
        headers = {"X-Menagerie-Token": token, "Origin": local}
        for kind, model_id in (
            ("companion", "gguf"),
            ("companion", "snapshot"),
            ("companion", "missing"),
            ("companion", "unknown"),
            ("companion", None),
            ("executable", "gguf"),
        ):
            endpoint = f"/api/models/local/pick?kind={kind}"
            if model_id:
                endpoint += f"&model_id={model_id}"
            assert (await client.post(endpoint, json={})).status_code == 403
            assert (await client.post(endpoint, headers=headers, json={})).json() == {
                "path": str(tmp_path / kind)
            }
        assert not app.state.store.list("job")
        assert not app.state.store.list("runtime")
    assert calls == [
        ("companion", gguf_dir),
        ("companion", snapshot),
        ("companion", app.state.store.root / "models"),
        ("companion", app.state.store.root / "models"),
        ("companion", app.state.store.root / "models"),
        ("executable", app.state.store.root / "engines"),
    ]
    assert (app.state.store.root / "engines").is_dir()


def test_picker_accepts_only_expected_companion_or_executable(tmp_path):
    companion = tmp_path / "Vídeö projector.GGUF"
    executable = tmp_path / (
        "Llama server.EXE" if native_picker.os.name == "nt" else "llama server"
    )
    companion.touch()
    executable.touch(mode=0o755)
    assert native_picker._valid_selection(companion, "companion")
    assert not native_picker._valid_selection(executable, "companion")
    assert native_picker._valid_selection(executable, "executable")
    assert not native_picker._valid_selection(companion, "executable")
    assert not native_picker._valid_selection(tmp_path, "executable")
