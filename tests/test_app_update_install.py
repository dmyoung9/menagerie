import asyncio
import hashlib
import subprocess
from pathlib import Path

import httpx
import pytest

from controlplane import app_update_install as impl
from controlplane.store import Store

INSTALLED_PREVIEW = "3.5.0-beta4"
NEW = "3.5.0"
PREVIOUS = "a" * 64
CANDIDATE = "b" * 64


def release_assets(version=NEW):
    assets = {
        impl._bundle(version): b"synthetic bundle",
        "install.sh": b"synthetic installer",
    }
    return assets | {
        impl.MANIFEST: "".join(
            hashlib.sha256(data).hexdigest() + "  " + name + "\n"
            for name, data in assets.items()
        ).encode(),
        impl.ATTESTATION: b"synthetic attestation fixture",
    }


def test_windows_verifier_uses_bundled_binary_not_path(tmp_path, monkeypatch):
    app = tmp_path / "installed"
    app.mkdir()
    monkeypatch.setattr(impl.sys, "platform", "win32")
    monkeypatch.setattr(impl.sys, "frozen", True, raising=False)
    monkeypatch.setattr(impl.sys, "executable", str(app / "Menagerie.exe"))
    monkeypatch.setattr(impl.shutil, "which", lambda _: pytest.fail("Used PATH"))
    with pytest.raises(impl.UpdateError, match="missing or invalid"):
        impl._windows_verifier()
    verifier = app / "gh.exe"
    verifier.write_bytes(b"synthetic packaged verifier")
    assert impl._verification_command(
        tmp_path, NEW, executable=impl._windows_verifier()
    )[0] == str(verifier)
    monkeypatch.setenv("GH_TOKEN", "not-for-the-verifier")
    monkeypatch.setenv("HTTPS_PROXY", "not-for-the-verifier")
    environment = impl._verification_env(tmp_path)
    assert environment["GH_CONFIG_DIR"] == str(tmp_path)
    assert not {"GH_TOKEN", "HTTPS_PROXY", "GH_HOST"}.intersection(environment)


def test_windows_manifest_selects_exact_version_and_platform(tmp_path):
    installer = f"menagerie-{NEW}-windows-x64-setup.exe"
    manifest = tmp_path / impl.MANIFEST
    unrelated = (
        f"{'b' * 64}  {impl._bundle(NEW)}\n"
        f"{'b' * 64}  menagerie-3.5.0-beta4-windows-x64-setup.exe\n"
    )
    exact = f"{'a' * 64}  {installer}\n"
    manifest.write_text(unrelated + exact, encoding="ascii")
    assert impl._manifest_digests(tmp_path, NEW, install_method="native-windows") == {
        installer: "a" * 64
    }

    for invalid in (unrelated, exact + exact, f"invalid  {installer}\n"):
        manifest.write_text(invalid, encoding="ascii")
        with pytest.raises(impl.UpdateError):
            impl._manifest_digests(tmp_path, NEW, install_method="native-windows")


def release_mock(monkeypatch, assets, calls):
    monkeypatch.setattr(impl, "VERSION", INSTALLED_PREVIEW)
    client = httpx.AsyncClient

    def respond(request):
        assert request.url.host == "github.com"
        assert request.url.path.startswith(f"/{impl.REPO}/releases/download/v{NEW}/")
        assert "authorization" not in request.headers
        name = request.url.path.rsplit("/", 1)[1]
        calls.append(name)
        return httpx.Response(200, content=assets[name])

    monkeypatch.setattr(
        impl.httpx,
        "AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(respond), **kw),
    )
    monkeypatch.setattr(impl, "managed_prefix", lambda: Path("/unused"))
    monkeypatch.setattr(impl.shutil, "which", lambda _: "/usr/bin/gh")


@pytest.mark.parametrize("failure", ["none", "missing-verifier", "signature", "digest"])
async def test_windows_verified_download_does_not_execute_setup(
    tmp_path, monkeypatch, failure
):
    name = f"menagerie-{NEW}-windows-x64-setup.exe"
    payload = b"synthetic setup"
    assets = {
        name: b"changed" if failure == "digest" else payload,
        impl.MANIFEST: f"{hashlib.sha256(payload).hexdigest()}  {name}\n".encode(),
        impl.ATTESTATION: b"synthetic attestation",
    }
    calls = []
    release_mock(monkeypatch, assets, calls)
    bundled_verifier = str(tmp_path / "bundled" / "gh.exe")

    def verify(directory, version, *, executable):
        assert directory == tmp_path
        assert version == NEW
        assert executable == bundled_verifier
        assert calls == [impl.MANIFEST, impl.ATTESTATION]
        if failure == "signature":
            raise impl.UpdateError("No verified provenance.")

    monkeypatch.setattr(impl, "_verify_provenance", verify)
    args = (tmp_path, NEW, "native-windows")
    kwargs = {"verifier": None if failure == "missing-verifier" else bundled_verifier}
    if failure == "none":
        await impl._download_release(*args, **kwargs)
        assert (tmp_path / name).read_bytes() == payload
    else:
        with pytest.raises(impl.UpdateError):
            await impl._download_release(*args, **kwargs)
    if failure == "missing-verifier":
        assert not calls
    elif failure == "signature":
        assert calls == [impl.MANIFEST, impl.ATTESTATION]
    else:
        assert calls == [impl.MANIFEST, impl.ATTESTATION, name]


@pytest.mark.parametrize("failure", ["none", "signature", "digest"])
async def test_stage_release_then_restore_ready_after_restart(
    tmp_path, monkeypatch, failure
):
    assets = release_assets()
    calls = []
    if failure == "digest":
        assets[impl._bundle(NEW)] = b"corrupt"
    release_mock(monkeypatch, assets, calls)

    async def verify(directory, version):
        assert (directory / impl.MANIFEST).read_bytes() == assets[impl.MANIFEST]
        assert version == NEW
        assert calls == [impl.MANIFEST, impl.ATTESTATION]
        if failure == "signature":
            raise impl.UpdateError("No verified provenance.")

    monkeypatch.setattr(impl, "_verify_provenance_async", verify)
    installer = impl.UpdateInstaller(tmp_path)
    current = await installer.start(
        NEW, approved_release=NEW, install_method="managed-linux"
    )
    assert current["state"] == "downloading"
    await installer.task
    result = installer.snapshot()
    if failure != "none":
        assert result["state"] == "failed"
        assert not (tmp_path / "app-updates" / NEW).exists()
        return
    assert result["state"] == "ready"
    assert (
        result["bytes_received"]
        == result["bytes_total"]
        == len(assets[impl._bundle(NEW)])
    )
    assert impl.UpdateInstaller(tmp_path).snapshot()["version"] == NEW
    assert (tmp_path / "app-updates" / NEW / impl._bundle(NEW)).read_bytes() == assets[
        impl._bundle(NEW)
    ]


async def test_cancel_before_task_executes_releases_lock(tmp_path, monkeypatch):
    release_mock(monkeypatch, release_assets(), [])
    installer = impl.UpdateInstaller(tmp_path)
    await installer.start(NEW, approved_release=NEW, install_method="managed-linux")
    assert (await installer.cancel())["state"] == "cancelled"
    with impl.host.lock_file(tmp_path / "app-updates" / impl.STAGE_LOCK):
        assert not (tmp_path / "app-updates" / NEW).exists()


async def test_outbound_redirect_and_large_content_fail_closed(tmp_path):
    target = tmp_path / "asset"

    def bad_redirect(_request):
        return httpx.Response(
            302, headers={"Location": "https://example.com/not-github"}
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(bad_redirect)) as client:
        with pytest.raises(impl.UpdateError, match="outside official"):
            await impl._download(client, "https://github.com/ok", target, 10)

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: httpx.Response(200, content=b"too big"))
    ) as client:
        with pytest.raises(impl.UpdateError, match="permitted size"):
            await impl._download(client, "https://github.com/ok", target, 5)

    assert not target.exists()


@pytest.mark.parametrize("installed", ["container", "unmanaged"])
async def test_external_install_never_stages(tmp_path, installed):
    installer = impl.UpdateInstaller(tmp_path)
    with pytest.raises(impl.UpdateError, match="official installer"):
        await installer.start(NEW, approved_release=NEW, install_method=installed)
    assert not (tmp_path / "app-updates").exists()


def test_attestation_is_pinned_to_workflow_tag_and_numeric_repo(tmp_path, monkeypatch):
    monkeypatch.setattr(impl.shutil, "which", lambda _: "/usr/bin/gh")
    monkeypatch.setenv("GH_TOKEN", "synthetic-credential-must-not-be-forwarded")

    def run(argv, **kw):
        assert "GH_TOKEN" not in kw["env"]
        assert "--deny-self-hosted-runners" in argv
        assert argv[argv.index("--source-ref") + 1] == "refs/tags/v3.5.0"
        assert argv[argv.index("--cert-identity") + 1] == (
            f"https://github.com/{impl.REPO}/.github/workflows/release.yml@refs/tags/v3.5.0"
        )
        assert argv[argv.index("--repo") + 1] == impl.REPO
        assert argv[argv.index("--bundle") + 1].endswith(impl.ATTESTATION)
        return subprocess.CompletedProcess(argv, 0, impl.REPOSITORY_ID + "\n", "")

    monkeypatch.setattr(impl.subprocess, "run", run)
    impl._verify_provenance(tmp_path, NEW)
    monkeypatch.setattr(impl, "REPOSITORY_ID", "0")
    # Fixture still returns the original verified repository.
    monkeypatch.setattr(
        impl.subprocess,
        "run",
        lambda argv, **_: subprocess.CompletedProcess(argv, 0, "123\n", ""),
    )
    with pytest.raises(impl.UpdateError, match="could not be verified"):
        impl._verify_provenance(tmp_path, NEW)


def stops_running(tmp_path, monkeypatch):
    monkeypatch.setattr(impl, "VERSION", INSTALLED_PREVIEW)
    prefix = tmp_path / "app"
    prefix.mkdir(mode=0o700)
    for name in (PREVIOUS, CANDIDATE):
        release = prefix / "releases" / name
        release.mkdir(parents=True, mode=0o700)
        (release / "bin").mkdir(mode=0o700)
        (release / "bin/python").touch(mode=0o600)
        (release / ".complete").touch(mode=0o600)
    old = prefix / "releases" / PREVIOUS
    new = prefix / "releases" / CANDIDATE
    (prefix / "current").symlink_to(old)
    state = tmp_path / "state"
    store = Store(state)
    (state / "models").mkdir()
    (state / "models/weights.gguf").write_bytes(b"retained")
    staged = impl._stage_root(state) / NEW
    staged.mkdir(mode=0o700)
    for name, data in release_assets().items():
        item = staged / name
        item.write_bytes(data)
        item.chmod(0o600)

    monkeypatch.setattr(impl, "managed_prefix", lambda: prefix)
    monkeypatch.setattr(impl, "_verify_provenance", lambda *_: None)
    monkeypatch.setattr(impl, "_prepare", lambda *_: new)
    return prefix, state, store, old, new


def test_apply_refuses_active_daemon_or_no_explicit_confirmation(tmp_path, monkeypatch):
    prefix, state, _, old, _ = stops_running(tmp_path, monkeypatch)
    with pytest.raises(impl.UpdateError, match="Pass --confirm"):
        impl.apply_update(state=state, version=NEW)
    (state / "daemon.lock").touch(mode=0o600)
    with impl.host.lock_file(state / "daemon.lock"):
        with pytest.raises(impl.UpdateError, match="Let work finish"):
            impl.apply_update(state=state, version=NEW, confirm=True)
    assert (prefix / "current").resolve() == old


def test_apply_and_rollback_switch_only_approved_version_and_preserve_registry(
    tmp_path, monkeypatch
):
    prefix, state, store, old, new = stops_running(tmp_path, monkeypatch)
    store.put("test", {"id": "keep", "value": 42})
    checked = []

    def probe(candidate, state_root, backup, version):
        assert state_root == state
        assert backup.is_file() and Store(backup.parent).root != state
        checked.append((candidate, version))

    monkeypatch.setattr(impl, "_probe", probe)
    assert impl.apply_update(state=state, version=NEW, confirm=True) == {
        "version": NEW,
        "state_preserved": True,
        "restart_required": True,
    }
    assert (prefix / "current").resolve() == new
    assert (prefix / "previous").resolve() == old
    monkeypatch.setattr(impl, "_run", lambda *_, **__: INSTALLED_PREVIEW + "\n")
    impl.apply_update(state=state, version=None, confirm=True, rollback=True)
    assert (prefix / "current").resolve() == old
    assert (prefix / "previous").resolve() == new
    assert checked == [
        (new, NEW),
        (prefix / "current", NEW),
        (old, INSTALLED_PREVIEW),
        (prefix / "current", INSTALLED_PREVIEW),
    ]
    assert store.get("test", "keep")["value"] == 42
    assert (state / "models/weights.gguf").read_bytes() == b"retained"


def test_failed_candidate_preflight_does_not_switch_current(tmp_path, monkeypatch):
    prefix, state, _, old, _ = stops_running(tmp_path, monkeypatch)

    def fail(*_):
        raise impl.UpdateError("Gateway refused fixture candidate")

    monkeypatch.setattr(impl, "_probe", fail)
    with pytest.raises(impl.UpdateError, match="Gateway refused"):
        impl.apply_update(state=state, version=NEW, confirm=True)
    assert (prefix / "current").resolve() == old
    assert not (prefix / "previous").exists()


def test_probe_reads_actual_health_status_and_gateway_without_server(
    tmp_path, monkeypatch
):
    registry = tmp_path / "probe"
    store = Store(registry)
    store.put("test", {"id": "synthetic", "value": 2})
    original = tmp_path / "state"
    Store(original)
    import sys

    monkeypatch.setattr(
        sys, "argv", [repr(impl.PROBE), str(registry), str(original), impl.VERSION]
    )
    exec(impl.PROBE, {})


async def test_download_timeout_preserves_other_tasks_and_requires_a_retry(
    tmp_path, monkeypatch
):
    assets = release_assets()
    calls = []
    release_mock(monkeypatch, assets, calls)

    async def verify(*_):
        pass

    monkeypatch.setattr(impl, "_verify_provenance_async", verify)
    original = impl._download
    reached = asyncio.Event()

    async def hang(client, url, target, max_bytes, progress=None, *, reserve=0):
        if url.endswith(impl._bundle(NEW)):
            reached.set()
            await asyncio.Future()
        return await original(client, url, target, max_bytes, progress, reserve=reserve)

    monkeypatch.setattr(impl, "_download", hang)
    installer = impl.UpdateInstaller(tmp_path)
    await installer.start(NEW, approved_release=NEW, install_method="managed-linux")
    await asyncio.wait_for(reached.wait(), timeout=3)
    assert installer.snapshot()["state"] == "downloading"
    await installer.close()
    assert installer.snapshot()["state"] == "cancelled"
    assert not (tmp_path / "app-updates" / NEW).exists()


async def test_disk_reserve_blocks_download_before_writing(tmp_path, monkeypatch):
    from types import SimpleNamespace

    monkeypatch.setattr(impl.shutil, "disk_usage", lambda _: SimpleNamespace(free=10))
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: httpx.Response(200, content=b"bundle"))
    ) as client:
        with pytest.raises(impl.UpdateError, match="Not enough disk space"):
            await impl._download(
                client, "https://github.com/test", tmp_path / "asset", 100, reserve=10
            )
    assert not (tmp_path / "asset").exists()


def test_failed_current_rename_restores_previous_target(tmp_path, monkeypatch):
    prefix, state, _, old, candidate = stops_running(tmp_path, monkeypatch)
    existing_previous = prefix / "releases" / ("c" * 64)
    existing_previous.mkdir(mode=0o700)
    (existing_previous / "bin").mkdir(mode=0o700)
    (existing_previous / "bin/python").touch()
    (existing_previous / ".complete").touch()
    (prefix / "previous").symlink_to(existing_previous)
    real_replace = Path.replace

    def fail(source, target):
        if Path(target) == prefix / "current":
            raise OSError("fixture failed current rename")
        return real_replace(source, target)

    monkeypatch.setattr(Path, "replace", fail)
    monkeypatch.setattr(impl, "_probe", lambda *_: None)
    with pytest.raises(impl.UpdateError, match="could not safely"):
        impl.apply_update(state=state, version=NEW, confirm=True)
    assert (prefix / "current").resolve() == old
    assert (prefix / "previous").resolve() == existing_previous
    assert candidate.exists()


def test_failed_post_switch_gateway_probe_rolls_back(tmp_path, monkeypatch):
    prefix, state, store, old, new = stops_running(tmp_path, monkeypatch)
    store.put("test", {"id": "keep", "value": 2})
    calls = 0

    def probe(candidate, *_):
        nonlocal calls
        calls += 1
        if calls == 2:
            assert candidate == prefix / "current"
            assert candidate.resolve() == new
            raise impl.UpdateError("Selected version did not pass its gateway probe")

    monkeypatch.setattr(impl, "_probe", probe)
    with pytest.raises(impl.UpdateError, match="did not pass"):
        impl.apply_update(state=state, version=NEW, confirm=True)
    assert calls == 2
    assert (prefix / "current").resolve() == old
    assert not (prefix / "previous").exists()
    assert store.get("test", "keep")["value"] == 2
