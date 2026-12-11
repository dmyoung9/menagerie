"""Read-only update discovery for the exact Menagerie process serving this UI."""

import asyncio
import contextlib
import json
import os
import platform
import re
import sys
import tempfile
import time
from pathlib import Path
from typing import Literal

import httpx
from pydantic import BaseModel, ConfigDict

from .version import VERSION

REPOSITORY = "dmyoung9/menagerie"
GITHUB = f"https://github.com/{REPOSITORY}"
RELEASES_API = f"https://api.github.com/repos/{REPOSITORY}/releases?per_page=30"
MAX_DOCUMENT = 1_048_576
INTERVAL = 6 * 60 * 60
MIN_RECHECK = 30
RELEASE_FORMAT = re.compile(
    r"v?(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})(?:(?:-beta|b)([1-9][0-9]{0,7}))?"
)


def version_key(value):
    """Order the release formats Menagerie's publication pipeline supports."""
    match = RELEASE_FORMAT.fullmatch(value) if isinstance(value, str) else None
    if not match:
        return None
    major, minor, patch, beta = match.groups()
    return (int(major), int(minor), int(patch), beta is None, int(beta or 0))


def release_name(key):
    base = ".".join(map(str, key[:3]))
    return base if key[3] else f"{base}-beta{key[4]}"


def install_identity():
    system, machine = platform.system(), platform.machine().lower()
    arch = {"amd64": "x86_64", "arm64": "aarch64"}.get(machine, machine)
    method = "unmanaged"
    prefix = Path(sys.prefix).resolve()
    package = Path(__file__).resolve()
    if (
        system == "Linux"
        and os.environ.get("MENAGERIE_CONTAINER") == "1"
        and prefix == Path("/opt/menagerie")
        and package.is_relative_to(prefix)
    ):
        method = "container"
    elif (
        system == "Windows"
        and getattr(sys, "frozen", False)
        and Path(sys.executable).name.lower() == "menagerie.exe"
    ):
        method = "native-windows"
    elif system == "Linux" and package.is_relative_to(prefix):
        application = prefix.parent.parent
        marker = application / ".menagerie-installer"
        if (
            prefix.parent.name == "releases"
            and re.fullmatch(r"[a-f0-9]{64}", prefix.name)
            and marker.is_file()
            and not marker.is_symlink()
            and (prefix / ".complete").is_file()
            and (application / "current").is_symlink()
            and (application / "current").resolve() == prefix
        ):
            method = "managed-linux"
    return {
        "version": VERSION,
        "method": method,
        "platform": f"{system.lower()}-{arch}",
    }


def _authorized_local(request):
    loopback = {"127.0.0.1", "::1"}
    local_address = (request.scope.get("server") or (None, None))[0]
    return (
        local_address in loopback
        and request.client is not None
        and request.client.host in loopback
        and request.url.hostname in loopback | {"localhost"}
        and not any(
            key == "forwarded" or key.startswith("x-forwarded-")
            for key in request.headers
        )
    )


def normalize_releases(data):
    if not isinstance(data, list) or len(data) > 30:
        raise ValueError("Invalid release list")
    releases = []
    for row in data:
        if not isinstance(row, dict):
            continue
        tag = row.get("tag_name")
        key = version_key(tag)
        if (
            key is None
            or tag != f"v{release_name(key)}"
            or row.get("draft") is not False
            or row.get("prerelease") is not (not key[3])
            or not isinstance(row.get("published_at"), str)
            or not row["published_at"]
        ):
            continue
        version = release_name(key)
        asset_names = {
            f"menagerie-{version}-linux.tar.gz",
            f"menagerie-{version}-windows-x64-setup.exe",
            "container-image.txt",
        }
        assets = {}
        raw_assets = row.get("assets")
        if isinstance(raw_assets, list) and len(raw_assets) <= 100:
            for asset in raw_assets:
                if not isinstance(asset, dict):
                    continue
                name = asset.get("name")
                if not isinstance(name, str) or name not in asset_names:
                    continue
                url = f"{GITHUB}/releases/download/{tag}/{name}"
                size = asset.get("size")
                if (
                    asset.get("state") != "uploaded"
                    or asset.get("browser_download_url") != url
                    or type(size) is not int
                    or size < 1
                ):
                    continue
                digest = asset.get("digest")
                assets[name] = {
                    "name": name,
                    "url": url,
                    "size": size,
                    "digest": digest
                    if isinstance(digest, str)
                    and re.fullmatch(r"sha256:[a-f0-9]{64}", digest)
                    else None,
                }
        releases.append(
            {
                "version": version,
                "prerelease": not key[3],
                "release_url": f"{GITHUB}/releases/tag/{tag}",
                "assets": assets,
            }
        )
    return sorted(releases, key=lambda row: version_key(row["version"]), reverse=True)


def release_asset(release, installed):
    version, method, target = (
        release["version"],
        installed["method"],
        installed["platform"],
    )
    names = {
        ("managed-linux", "linux-x86_64"): f"menagerie-{version}-linux.tar.gz",
        ("managed-linux", "linux-aarch64"): f"menagerie-{version}-linux.tar.gz",
        (
            "native-windows",
            "windows-x86_64",
        ): f"menagerie-{version}-windows-x64-setup.exe",
        ("container", "linux-x86_64"): "container-image.txt",
    }
    return release["assets"].get(names.get((method, target)))


class UpstreamError(Exception):
    def __init__(self, message, retry_at=None):
        super().__init__(message)
        self.retry_at = retry_at


async def fetch_releases():
    """Contact only the public release metadata endpoint, without credentials."""
    timeout = httpx.Timeout(6, connect=3)
    async with asyncio.timeout(12):
        async with httpx.AsyncClient(
            timeout=timeout, trust_env=False, follow_redirects=False
        ) as client:
            async with client.stream(
                "GET",
                RELEASES_API,
                headers={
                    "Accept": "application/vnd.github+json",
                    "X-GitHub-Api-Version": "2022-11-28",
                },
            ) as response:
                if response.status_code in (403, 429):
                    now = time.time()
                    after = response.headers.get("retry-after", "")
                    reset = response.headers.get("x-ratelimit-reset", "")
                    deadline = (
                        now + int(after)
                        if re.fullmatch(r"[0-9]{1,10}", after)
                        else int(reset)
                        if re.fullmatch(r"[0-9]{1,12}", reset)
                        else None
                    )
                    raise UpstreamError(
                        "The release service is temporarily limiting checks.",
                        min(deadline, now + 86400) if deadline is not None else None,
                    )
                response.raise_for_status()
                payload = bytearray()
                async for chunk in response.aiter_bytes(chunk_size=16_384):
                    if len(payload) + len(chunk) > MAX_DOCUMENT:
                        raise ValueError("Release metadata exceeds its size limit")
                    payload.extend(chunk)
    return normalize_releases(json.loads(payload))


class UpdatePreferences(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    channel: Literal["stable", "preview"]
    background: bool


class AppUpdates:
    def __init__(self, root, *, fetch=fetch_releases, identity=None, clock=time.time):
        self.path = root / "app-updates.json"
        self.fetch = fetch
        self.identity = identity or install_identity()
        self.clock = clock
        self.task = None
        self.poll = None
        self.write_lock = asyncio.Lock()
        self.channel = "stable"
        self.background = True
        self.last_attempt_at = None
        self.last_success_at = None
        self.retry_at = None
        self.upstream_retry_at = None
        self.error = None
        self.failures = 0
        self.releases = []
        self._load()

    def _load(self):
        # Persistence is optional on read; a malformed cache is never authoritative.
        try:
            if self.path.is_symlink() or self.path.stat().st_size > MAX_DOCUMENT:
                return
            root = json.loads(self.path.read_text(encoding="utf-8"))
            preferences = UpdatePreferences.model_validate(root["preferences"])
            self.channel, self.background = preferences.channel, preferences.background
            cached = root.get("releases", [])
            # Check the same canonical URL and asset metadata used for live data.
            self.releases = normalize_releases(cached)
            now = self.clock()
            for attr in ("last_attempt_at", "last_success_at"):
                value = root.get(attr)
                if type(value) in (int, float) and 0 < value <= now:
                    setattr(self, attr, value)
            retry = root.get("retry_at")
            if type(retry) in (int, float) and now < retry <= now + 86400:
                self.retry_at = retry
            upstream_retry = root.get("upstream_retry_at")
            if (
                type(upstream_retry) in (int, float)
                and now < upstream_retry <= now + 86400
            ):
                self.upstream_retry_at = upstream_retry
                self.error = "The release service is temporarily limiting checks."
            elif root.get("error") is True:
                self.error = (
                    "Could not check for releases. Showing the last saved result."
                )
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return

    def _document(self):
        # Keep compact, canonical metadata only. No release bodies or arbitrary URLs.
        return {
            "preferences": {"channel": self.channel, "background": self.background},
            "releases": [
                {
                    "tag_name": f"v{item['version']}",
                    "published_at": "verified",
                    "draft": False,
                    "prerelease": item["prerelease"],
                    "assets": [
                        asset
                        | {"browser_download_url": asset["url"], "state": "uploaded"}
                        for asset in item["assets"].values()
                    ],
                }
                for item in self.releases
            ],
            "last_attempt_at": self.last_attempt_at,
            "last_success_at": self.last_success_at,
            "retry_at": self.retry_at,
            "upstream_retry_at": self.upstream_retry_at,
            "error": bool(self.error),
        }

    def _write(self, document):
        tmp = None
        try:
            with tempfile.NamedTemporaryFile(
                "w", encoding="utf-8", dir=self.path.parent, delete=False
            ) as output:
                tmp = Path(output.name)
                json.dump(document, output, allow_nan=False)
            tmp.replace(self.path)
        finally:
            if tmp is not None:
                tmp.unlink(missing_ok=True)

    def snapshot(self, *, local=False):
        installed = self.identity | {
            "scope": "local"
            if local and self.identity["method"] != "container"
            else "server",
        }
        current = version_key(installed["version"])
        candidates = [
            item
            for item in self.releases
            if not item["prerelease"] or self.channel == "preview"
        ]
        compatible = [(item, release_asset(item, installed)) for item in candidates]
        selected, asset = next(
            ((item, asset) for item, asset in compatible if asset is not None),
            (candidates[0], None) if candidates else (None, None),
        )
        latest = (
            {key: selected[key] for key in ("version", "release_url", "prerelease")}
            | {
                "asset": asset,
                "image_ref": f"ghcr.io/{REPOSITORY}:{selected['version']}"
                if installed["method"] == "container" and asset
                else None,
            }
            if selected
            else None
        )
        status = "not_checked"
        if current is None:
            status = "unsupported"
        elif self.error:
            status = "check_failed"
        elif self.last_success_at is not None:
            newer = any(version_key(item["version"]) > current for item in candidates)
            if asset is not None and version_key(selected["version"]) > current:
                status = "update_available"
            elif asset is None or newer:
                status = "unsupported"
            else:
                status = "up_to_date"
        return {
            "installed": installed,
            "channel": self.channel,
            "background": self.background,
            "status": status,
            "checking": self.task is not None and not self.task.done(),
            "last_success_at": self.last_success_at,
            "last_attempt_at": self.last_attempt_at,
            "retry_at": self.retry_at if (self.retry_at or 0) > self.clock() else None,
            "latest": latest,
            "error": self.error,
        }

    def request_check(self, *, automatic=False):
        now = self.clock()
        if (
            (self.task is not None and not self.task.done())
            # A failed fetch backs off in the background, not on a user's retry.
            # Still honor a rate-limit deadline explicitly sent by GitHub.
            or (self.upstream_retry_at or 0) > now
            or (automatic and (self.retry_at or 0) > now)
            or (
                self.last_attempt_at is not None
                and not self.error
                and now - self.last_attempt_at
                < (INTERVAL if automatic else MIN_RECHECK)
            )
        ):
            return
        self.last_attempt_at = now
        self.task = asyncio.create_task(self._check())

    async def _check(self):
        error = None
        rate_limit = None
        try:
            releases = await self.fetch()
        except UpstreamError as exc:
            error, rate_limit = str(exc), exc.retry_at
        except (TimeoutError, OSError, ValueError, httpx.HTTPError):
            error = "Menagerie couldn’t reach the release service."
        async with self.write_lock:
            self.error = error
            self.upstream_retry_at = rate_limit
            if error:
                self.failures += 1
                delay = min(3600, 60 * 2 ** min(self.failures - 1, 6))
                self.retry_at = max(self.clock() + delay, rate_limit or 0)
            else:
                self.releases = releases
                self.last_success_at = self.clock()
                self.failures = 0
                self.retry_at = None
            with contextlib.suppress(OSError):
                await asyncio.to_thread(self._write, self._document())

    async def set_preferences(self, preferences):
        async with self.write_lock:
            document = self._document()
            document["preferences"] = preferences.model_dump()
            await asyncio.to_thread(self._write, document)
            self.channel, self.background = preferences.channel, preferences.background
        if self.background:
            self.request_check(automatic=True)

    def start(self):
        async def periodic():
            while True:
                if self.background:
                    self.request_check(automatic=True)
                await asyncio.sleep(60)

        self.poll = asyncio.create_task(periodic())

    async def close(self):
        # Finish a cache write already in progress, even during daemon shutdown.
        if self.poll is not None:
            self.poll.cancel()
            await asyncio.gather(self.poll, return_exceptions=True)
        if self.task is not None:
            await asyncio.gather(self.task, return_exceptions=True)
