"""Stage authenticated release assets and apply only from a stopped local install."""

import asyncio
import hashlib
import os
import platform
import re
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
from contextlib import closing
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import httpx

from . import host
from .version import VERSION

REPO = "dmyoung9/menagerie"
REPOSITORY_ID = "1433989691"
DOWNLOAD_BASE = f"https://github.com/{REPO}/releases/download"
DOWNLOAD_HOSTS = {
    "github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
}
BUNDLE_LIMIT = 128 * 1024 * 1024
WINDOWS_SETUP_LIMIT = 256 * 1024 * 1024
INSTALL_RESERVE = 512 * 1024 * 1024
MANIFEST = "SHA256SUMS"
ATTESTATION = "SHA256SUMS.sigstore.json"
STAGE_LOCK = ".stage.lock"
REGISTRY = "registry.sqlite3"


class UpdateError(ValueError):
    """Safe, concise update errors suitable for the Settings view."""


def release_order(version):
    match = re.fullmatch(
        r"(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(?:-beta([1-9][0-9]{0,5}))?",
        version,
    )
    if match is None:
        raise UpdateError("Use an official stable or numbered beta release.")
    a, b, c, beta = match.groups()
    return int(a), int(b), int(c), beta is None, int(beta or 0)


def require_upgrade(version):
    if release_order(version) <= release_order(VERSION):
        raise UpdateError("Updates must be newer than this installation.")


def _bundle(version):
    release_order(version)
    return f"menagerie-{version}-linux.tar.gz"


def _regular(path):
    return path.is_file() and not path.is_symlink()


def _owner_only(path, *, directory=False):
    try:
        st = path.lstat()
    except OSError:
        return False
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    return (
        kind(st.st_mode)
        and st.st_uid == os.getuid()
        and not st.st_mode & (stat.S_IWGRP | stat.S_IWOTH)
    )


def _release_target(path, prefix):
    if (
        path.parent != prefix / "releases"
        or re.fullmatch(r"[a-f0-9]{64}", path.name) is None
        or not _owner_only(path, directory=True)
        or not _regular(path / ".complete")
        or not (path / "bin/python").is_file()
    ):
        raise UpdateError("This is not a complete installer-owned release.")
    return path


def _pointer(prefix, name, *, required=True):
    pointer = prefix / name
    if not pointer.is_symlink():
        if not required and not pointer.exists():
            return None
        raise UpdateError("No complete installer-owned version is available.")
    path = Path(os.readlink(pointer))
    if not path.is_absolute():
        path = prefix / path
    return _release_target(path, prefix)


def managed_prefix():
    if (
        sys.platform != "linux"
        or not os.getuid()
        or platform.machine() not in {"x86_64", "aarch64"}
    ):
        raise UpdateError(
            "Managed updates require a supported user-space Linux install."
        )
    running = Path(sys.prefix).resolve()
    prefix = running.parent.parent
    if not all(
        _owner_only(p, directory=True) for p in (prefix, prefix / "releases")
    ) or not _owner_only(prefix / ".menagerie-installer"):
        raise UpdateError(
            "Use the update method for your externally managed installation."
        )
    if _pointer(prefix, "current") != running:
        raise UpdateError("Run the updater from the managed current version.")
    return prefix


def _safe_update_path(path, *, directory=False):
    if sys.platform == "win32":
        return _windows_plain_path(path, directory=directory)
    return _owner_only(path, directory=directory)


def _stage_root(state):
    directory = state / "app-updates"
    directory.mkdir(mode=0o700, exist_ok=True)
    if not _safe_update_path(directory, directory=True):
        raise UpdateError("App update storage is not in a user-owned directory.")
    return directory


def _lock(path):
    if not path.exists() and not path.is_symlink():
        try:
            path.touch(mode=0o600, exist_ok=False)
        except FileExistsError:
            pass
    if not _safe_update_path(path):
        raise UpdateError("The update lock is not owned by this installation.")
    return host.lock_file(path)


def _download_url(url):
    parts = urlsplit(url)
    if (
        parts.scheme != "https"
        or parts.hostname not in DOWNLOAD_HOSTS
        or parts.username is not None
        or parts.password is not None
        or parts.port not in (None, 443)
    ):
        raise UpdateError("Release download redirected outside official GitHub hosts.")
    return url


async def _download(client, url, target, max_bytes, progress=None, *, reserve=0):
    for _ in range(5):
        async with client.stream("GET", _download_url(url)) as reply:
            if reply.is_redirect and "location" in reply.headers:
                url = urljoin(url, reply.headers["location"])
                continue
            if reply.status_code != 200:
                raise UpdateError("A required release asset is not available.")
            raw_size = reply.headers.get("content-length")
            if raw_size is not None and (
                not raw_size.isascii() or not raw_size.isdecimal() or len(raw_size) > 10
            ):
                raise UpdateError("Invalid release download size.")
            length = int(raw_size) if raw_size is not None else None
            if length is not None and not 0 < length <= max_bytes:
                raise UpdateError("A release asset exceeds its permitted size.")
            if reserve and shutil.disk_usage(target.parent).free < reserve + (
                length or max_bytes
            ):
                raise UpdateError("Not enough disk space to stage the update.")
            count = 0
            with target.open("xb") as output:
                async for chunk in reply.aiter_bytes(256 * 1024):
                    count += len(chunk)
                    if count > max_bytes or (length and count > length):
                        raise UpdateError("A release asset exceeds its permitted size.")
                    await _finish_thread(output.write, chunk)
                    if progress:
                        progress(count, length)
            if count == 0 or (length is not None and count != length):
                raise UpdateError("A release asset was incomplete.")
            target.chmod(0o600)
            return
    raise UpdateError("Release download exceeded its redirect limit.")


def _windows_verifier():
    if sys.platform != "win32" or not getattr(sys, "frozen", False):
        raise UpdateError("Windows updates require the installed Menagerie app.")
    verifier = Path(sys.executable).parent / "gh.exe"
    if not _windows_plain_path(verifier, directory=False):
        raise UpdateError(
            "Menagerie's installed release verifier is missing or invalid."
        )
    return str(verifier)


def _windows_plain_path(path, *, directory):
    """Reject junctions/reparse points, not just POSIX-style symlinks."""
    try:
        metadata = path.lstat()
    except OSError:
        return False
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    return kind(metadata.st_mode) and not (
        getattr(metadata, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def _verification_command(directory, version, *, executable=None):
    gh = executable if executable is not None else shutil.which("gh")
    if not gh:
        raise UpdateError("Install a current GitHub CLI to verify release provenance.")
    ref = "refs/tags/v" + version
    return [
        gh,
        "attestation",
        "verify",
        str(directory / MANIFEST),
        "--bundle",
        str(directory / ATTESTATION),
        "--repo",
        REPO,
        "--source-ref",
        ref,
        "--cert-identity",
        f"https://github.com/{REPO}/.github/workflows/release.yml@{ref}",
        "--deny-self-hosted-runners",
        "--format",
        "json",
        "--jq",
        ".[].verificationResult.signature.certificate.sourceRepositoryIdentifier",
    ]


def _verification_env(config):
    # Never forward repository credentials or GitHub/attestation CLI overrides.
    if sys.platform == "win32":
        root = os.environ.get("SystemRoot", r"C:\Windows")
        return {
            "SystemRoot": root,
            "PATH": str(Path(root) / "System32"),
            "USERPROFILE": str(config),
            "HOME": str(config),
            "APPDATA": str(config),
            "LOCALAPPDATA": str(config),
            "TEMP": str(config),
            "TMP": str(config),
            "GH_CONFIG_DIR": str(config),
            "GH_PROMPT_DISABLED": "1",
            "GH_NO_UPDATE_NOTIFIER": "1",
        }
    return {
        "PATH": os.defpath + ":/usr/local/bin",
        "HOME": str(config),
        "GH_CONFIG_DIR": str(config),
        "XDG_CONFIG_HOME": str(config),
        "XDG_CACHE_HOME": str(config),
        "GH_PROMPT_DISABLED": "1",
        "LANG": "C.UTF-8",
    }


def _verify_provenance(directory, version, *, executable=None):
    with tempfile.TemporaryDirectory(prefix=".verify-", dir=directory.parent) as config:
        try:
            result = subprocess.run(
                _verification_command(directory, version, executable=executable),
                env=_verification_env(config),
                cwd=config,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=45,
                check=False,
                **(
                    {"creationflags": subprocess.CREATE_NO_WINDOW}
                    if sys.platform == "win32"
                    else {}
                ),
            )
        except (OSError, subprocess.SubprocessError):
            raise UpdateError(
                "The release provenance verifier could not run."
            ) from None
    _require_verified_repository(result.returncode, result.stdout)


def _require_verified_repository(returncode, stdout):
    if returncode or set(stdout.split()) != {REPOSITORY_ID}:
        raise UpdateError(
            "Release provenance could not be verified. Use the official manual update path."
        )


async def _verify_provenance_async(directory, version):
    with tempfile.TemporaryDirectory(prefix=".verify-", dir=directory.parent) as config:
        try:
            process = await asyncio.create_subprocess_exec(
                *_verification_command(directory, version),
                env=_verification_env(config),
                cwd=config,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
        except OSError:
            raise UpdateError(
                "The release provenance verifier could not run."
            ) from None
        try:
            output, _ = await asyncio.wait_for(process.communicate(), timeout=45)
        except (asyncio.CancelledError, TimeoutError) as error:
            if process.returncode is None:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
                await process.wait()
            if isinstance(error, TimeoutError):
                raise UpdateError(
                    "The release provenance verifier timed out."
                ) from None
            raise
        _require_verified_repository(
            process.returncode, output.decode("ascii", errors="replace")
        )


def _asset_limits(version, install_method):
    release_order(version)
    if install_method == "managed-linux":
        return {"install.sh": 1024 * 1024, _bundle(version): BUNDLE_LIMIT}
    if install_method == "native-windows":
        return {f"menagerie-{version}-windows-x64-setup.exe": WINDOWS_SETUP_LIMIT}
    raise UpdateError("This installation has no supported update artifact.")


def _manifest_digests(directory, version, *, install_method="managed-linux"):
    required = _asset_limits(version, install_method).keys()
    accepted = {}
    for line in (directory / MANIFEST).read_text(encoding="ascii").splitlines():
        checksum, _, name = line.partition("  ")
        if name not in required:
            continue
        if name in accepted or re.fullmatch(r"[a-f0-9]{64}", checksum) is None:
            raise UpdateError("The signed release checksum list is invalid.")
        accepted[name] = checksum
    if required != accepted.keys():
        raise UpdateError(
            "The signed release checksum list lacks a required update file."
        )
    return accepted


def _verify_files(directory, digests):
    for name, digest in digests.items():
        file = directory / name
        if not _owner_only(file) or file.stat().st_size > BUNDLE_LIMIT:
            raise UpdateError("A staged release file is missing or invalid.")
        with file.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise UpdateError(
                    "A download does not match the signed release checksum."
                )


def _staged(root, version):
    release_order(version)
    candidate = root / version
    if not _owner_only(candidate, directory=True):
        raise UpdateError("Download and verify this version with Menagerie first.")
    for name, maximum in ((MANIFEST, 64 * 1024), (ATTESTATION, 1024 * 1024)):
        path = candidate / name
        if not _owner_only(path) or not 0 < path.stat().st_size <= maximum:
            raise UpdateError(
                "The staged release provenance files are missing or invalid."
            )
    return candidate


async def _download_release(
    directory, version, install_method, verifier=None, progress=None
):
    limits = _asset_limits(version, install_method)
    if install_method == "native-windows" and verifier is None:
        raise UpdateError("The installed Windows release verifier is unavailable.")
    base = f"{DOWNLOAD_BASE}/v{version}"
    async with httpx.AsyncClient(
        timeout=20,
        follow_redirects=False,
        trust_env=False,
        headers={"Accept-Encoding": "identity"},
    ) as client:
        for name, limit in ((MANIFEST, 64 * 1024), (ATTESTATION, 1024 * 1024)):
            await _download(client, f"{base}/{name}", directory / name, limit)
        if progress:
            progress("verifying", None, None)
        if verifier is None:
            await _verify_provenance_async(directory, version)
        else:
            # The native Windows application can use a Selector event loop,
            # which has no asyncio subprocess support.
            await _finish_thread(
                lambda: _verify_provenance(directory, version, executable=verifier)
            )
        checksums = _manifest_digests(directory, version, install_method=install_method)
        if progress:
            progress("downloading", None, None)
        for name, limit in limits.items():
            primary = name != "install.sh"
            await _download(
                client,
                f"{base}/{name}",
                directory / name,
                limit,
                (lambda count, total: progress("downloading", count, total))
                if primary and progress
                else None,
                reserve=INSTALL_RESERVE if primary else 0,
            )
    if progress:
        progress("verifying", None, None)
    if install_method == "native-windows":
        await _finish_thread(_verify_windows_files, directory, checksums, limits)
    else:
        await _finish_thread(_verify_files, directory, checksums)


def _verify_windows_files(directory, checksums, limits):
    for name, digest in checksums.items():
        file = directory / name
        if not _windows_plain_path(file, directory=False) or not (
            0 < file.stat().st_size <= limits[name]
        ):
            raise UpdateError("The staged Windows installer is missing or invalid.")
        with file.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise UpdateError(
                    "A download does not match the signed release checksum."
                )


class UpdateInstaller:
    def __init__(self, state_root):
        self.root = Path(state_root)
        self.task = None
        self.data = {
            "state": "idle",
            "version": None,
            "bytes_received": 0,
            "bytes_total": None,
            "message": None,
        }
        # A completed stage survives a clean stop. Verify it again before apply.
        if sys.platform != "linux":
            return
        try:
            root = self.root / "app-updates"
            record = root / "ready"
            if (
                _owner_only(root, directory=True)
                and _owner_only(record)
                and record.stat().st_size <= 64
            ):
                version = record.read_text(encoding="ascii").strip()
                require_upgrade(version)
                _staged(root, version)
                self.data.update(state="ready", version=version)
        except (OSError, ValueError):
            pass

    def snapshot(self):
        return dict(self.data)

    async def start(self, version, *, approved_release, install_method):
        windows = install_method == "native-windows"
        if not windows and install_method != "managed-linux":
            raise UpdateError(
                "Use your platform's official installer or package manager."
            )
        if version != approved_release:
            raise UpdateError("Check for updates and review this version first.")
        require_upgrade(version)
        verifier = None
        if windows:
            from .windows_update import installed_root, validate_state

            validate_state(installed_root(), self.root)
            verifier = _windows_verifier()
        else:
            managed_prefix()
        if self.task is not None and not self.task.done():
            raise UpdateError("An update is already being staged.")
        if not windows and not shutil.which("gh"):
            raise UpdateError(
                "Install a current GitHub CLI to verify release provenance."
            )
        root = _stage_root(self.root)
        try:
            lock = _lock(root / STAGE_LOCK)
        except RuntimeError:
            raise UpdateError("Another update operation is active.") from None
        self.data.update(
            state="downloading",
            version=version,
            bytes_received=0,
            bytes_total=None,
            message=None,
        )
        self.task = asyncio.create_task(
            self._stage(root, version, install_method, verifier)
        )
        self.task.add_done_callback(lambda _: lock.close())
        return self.snapshot()

    async def cancel(self):
        if self.task is not None and not self.task.done():
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            if self.data["state"] in {"downloading", "verifying"}:
                self.data.update(
                    state="cancelled",
                    message="Staging cancelled. Nothing was installed.",
                )
        return self.snapshot()

    async def close(self):
        await self.cancel()

    def _progress(self, state, count, total):
        self.data["state"] = state
        if count is not None:
            self.data.update(bytes_received=count, bytes_total=total)

    async def _stage(self, root, version, install_method, verifier):
        try:
            async with asyncio.timeout(420):
                with tempfile.TemporaryDirectory(prefix=".staging-", dir=root) as work:
                    directory = Path(work)
                    await _download_release(
                        directory,
                        version,
                        install_method,
                        verifier=verifier,
                        progress=self._progress,
                    )
                    staged = root / version
                    if staged.exists() or staged.is_symlink():
                        if not _safe_update_path(staged, directory=True):
                            raise UpdateError(
                                "Existing staged update storage is invalid."
                            )
                        shutil.rmtree(staged)
                    directory.rename(staged)
                    if install_method == "managed-linux":
                        _write_ready(root, version)
            self.data.update(state="ready", message=None)
        except asyncio.CancelledError:
            self.data.update(
                state="cancelled", message="Staging cancelled. Nothing was installed."
            )
        except UpdateError as error:
            self.data.update(state="failed", message=str(error))
        except (OSError, ValueError, httpx.HTTPError, TimeoutError):
            self.data.update(
                state="failed",
                message="Could not stage the update. Nothing was installed.",
            )


async def _finish_thread(function, *args):
    """Let a bounded verifier/reader finish before deleting its private input files."""
    task = asyncio.create_task(asyncio.to_thread(function, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await asyncio.gather(task, return_exceptions=True)
        raise


def _write_ready(root, version):
    with tempfile.NamedTemporaryFile(mode="w", dir=root, delete=False) as stream:
        temp = Path(stream.name)
        stream.write(version + "\n")
    try:
        temp.replace(root / "ready")
    finally:
        temp.unlink(missing_ok=True)


def _copy_registry(state, target):
    source = state / REGISTRY
    if not _owner_only(source):
        raise UpdateError(
            "The registry is missing or is not owned by this installation."
        )
    # SQLite backup preserves a committed WAL snapshot. Don't copy the .sqlite
    # file directly or migrate/write to the live application's registry.
    with closing(sqlite3.connect(f"{source.as_uri()}?mode=ro", uri=True)) as live:
        with closing(sqlite3.connect(target)) as dest:
            live.backup(dest)
            if dest.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise UpdateError("The registry backup did not validate.")
    target.chmod(0o600)


def _child_env():
    keep = {"HOME", "PATH", "LANG", "LC_ALL", "XDG_DATA_HOME", "XDG_CACHE_HOME"}
    return {key: val for key, val in os.environ.items() if key in keep}


def _run(argv, *, env, timeout, capture=False):
    try:
        with subprocess.Popen(
            argv,
            env=env,
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            text=True,
        ) as process:
            try:
                stdout, _ = process.communicate(timeout=timeout)
            except BaseException:
                # Do not leave uv, curl, or another installer child running
                # after cancellation/timeout and after releasing the locks.
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.communicate()
                raise
            if process.returncode:
                raise subprocess.CalledProcessError(process.returncode, argv)
            return stdout
    except (OSError, subprocess.SubprocessError):
        raise UpdateError(
            "Update preparation or validation failed. No state was changed."
        ) from None


def _prepare(prefix, directory, state, version, bundle_digest):
    # Use the preparer installed with the running app. Build the candidate
    # only from the bundle already verified against the signed manifest.
    preparer = prefix / ".update-preparer.sh"
    if not _owner_only(preparer):
        raise UpdateError("The managed installation has no trusted update preparer.")
    result = _run(
        [
            "bash",
            str(preparer),
            "--stage-only",
            "--version",
            version,
            "--prefix",
            str(prefix),
            "--bundle",
            str(directory / _bundle(version)),
            "--expected-bundle-sha256",
            bundle_digest,
        ],
        env=_child_env() | {"MENAGERIE_STATE": str(state)},
        timeout=420,
        capture=True,
    )
    paths = [
        line.removeprefix("Prepared application: ")
        for line in result.splitlines()
        if line.startswith("Prepared application: ")
    ]
    if len(paths) != 1:
        raise UpdateError("The installer did not identify one prepared version.")
    return _release_target(Path(paths[0]), prefix)


PROBE = """
import asyncio
import sys
from pathlib import Path
import httpx
from controlplane.api import create_app
from controlplane.store import Store
from controlplane.version import VERSION

state = Path(sys.argv[1])
Store.check_compatible(Path(sys.argv[2]))
app = create_app(str(state))

async def check():
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1") as client:
        health = (await client.get("/health")).raise_for_status().json()
        assert health["ok"] is True and health["service"] == "menagerie"
        status = (await client.get("/api/status")).raise_for_status().json()
        assert status["version"] == VERSION == sys.argv[3]
        assert Path(status["state_path"]) == state
        models = (await client.get("/v1/models")).raise_for_status().json()
        assert models["object"] == "list" and isinstance(models["data"], list)

asyncio.run(check())
"""


def _probe(candidate, state, backup, version):
    # Probe the candidate's real dashboard/catalog APIs with a copied registry,
    # without starting workers or listeners on the current host.
    with tempfile.TemporaryDirectory(prefix=".probe-", dir=backup.parent) as work:
        scratch = Path(work)
        shutil.copyfile(backup, scratch / REGISTRY)
        _run(
            [
                str(candidate / "bin/python"),
                "-I",
                "-c",
                PROBE,
                work,
                str(state),
                version,
            ],
            env=_child_env(),
            timeout=45,
        )


def _swap(prefix, current, candidate, *, verify):
    previous = _pointer(prefix, "previous", required=False)
    with tempfile.TemporaryDirectory(prefix=".activate-", dir=prefix) as work:
        temp = Path(work)
        (temp / "current").symlink_to(candidate, target_is_directory=True)
        (temp / "previous").symlink_to(current, target_is_directory=True)
        (temp / "original-current").symlink_to(current, target_is_directory=True)
        if previous is not None:
            (temp / "original-previous").symlink_to(previous, target_is_directory=True)
        (temp / "previous").replace(prefix / "previous")
        switched = False
        try:
            (temp / "current").replace(prefix / "current")
            switched = True
            verify()
        except BaseException:
            if switched:
                (temp / "original-current").replace(prefix / "current")
            if previous is not None:
                (temp / "original-previous").replace(prefix / "previous")
            else:
                (prefix / "previous").unlink(missing_ok=True)
            raise


def apply_update(*, state, version, confirm=False, rollback=False):
    if not confirm:
        raise UpdateError(
            "Pass --confirm only after reviewing the version and stopping Menagerie."
        )
    prefix = managed_prefix()
    state = host.state_path(state)
    if not _owner_only(state, directory=True):
        raise UpdateError(
            "Use the existing state owned by this local Menagerie install."
        )
    root = _stage_root(state)
    try:
        # Must be idle, not just momentarily between requests with daemon running.
        with _lock(state / "daemon.lock"), _lock(root / STAGE_LOCK):
            return _apply_stopped(prefix, state, root, version, rollback)
    except RuntimeError:
        raise UpdateError(
            "Menagerie or another update is active. Let work finish and stop it first."
        ) from None
    except (OSError, sqlite3.Error):
        raise UpdateError(
            "The update could not safely read or prepare this installation."
        ) from None


def _apply_stopped(prefix, state, root, version, rollback):
    previous_at_start = _pointer(prefix, "current")
    if rollback:
        if version is not None:
            raise UpdateError(
                "Use rollback without a version to restore the previous app."
            )
        candidate = _pointer(prefix, "previous")
        line = _run(
            [
                str(candidate / "bin/python"),
                "-I",
                "-c",
                "from controlplane.version import VERSION; print(VERSION)",
            ],
            env=_child_env(),
            timeout=10,
            capture=True,
        )
        version = line.strip()
        release_order(version)
    else:
        if version is None:
            raise UpdateError("Specify exactly the version you reviewed and staged.")
        require_upgrade(version)
        directory = _staged(root, version)
        _verify_provenance(directory, version)
        digests = _manifest_digests(directory, version)
        _verify_files(directory, digests)
        if (
            shutil.disk_usage(prefix).free
            < INSTALL_RESERVE + 2 * (directory / _bundle(version)).stat().st_size
        ):
            raise UpdateError("Not enough disk space to prepare the update.")
        candidate = _prepare(
            prefix, directory, state, version, digests[_bundle(version)]
        )
    backups = root / "registry-backups"
    backups.mkdir(mode=0o700, exist_ok=True)
    if not _owner_only(backups, directory=True):
        raise UpdateError("The backup destination is not user-owned.")
    if shutil.disk_usage(backups).free < 3 * (state / REGISTRY).stat().st_size:
        raise UpdateError("Not enough disk space to back up the registry.")
    descriptor, path = tempfile.mkstemp(
        prefix="registry-", suffix=".sqlite3", dir=backups
    )
    os.close(descriptor)
    backup = Path(path)
    try:
        _copy_registry(state, backup)
    except BaseException:
        backup.unlink(missing_ok=True)
        raise
    _probe(candidate, state, backup, version)
    with _lock(prefix / ".menagerie-install.lock"):
        if _pointer(prefix, "current") != previous_at_start:
            raise UpdateError(
                "The selected app changed during preparation. Review it again."
            )

        def verify_current():
            if _pointer(prefix, "current") != candidate:
                raise UpdateError(
                    "The selected app did not match the approved version."
                )
            _probe(prefix / "current", state, backup, version)

        _swap(prefix, previous_at_start, candidate, verify=verify_current)
    return {"version": version, "state_preserved": True, "restart_required": True}
