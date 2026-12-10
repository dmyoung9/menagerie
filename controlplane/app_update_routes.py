"""Browser boundary for explicitly trusted update staging; this never activates code."""

from collections.abc import Callable
from ipaddress import IPv4Address, IPv4Network
from typing import Protocol
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

_LOCAL_HOSTS = {"127.0.0.1", "::1"}
_BROWSER_HOSTS = _LOCAL_HOSTS | {"localhost"}
_PRIVATE_LAN = tuple(
    map(IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
)


def _private_lan(host):
    try:
        address = IPv4Address(host)
    except (TypeError, ValueError):
        return False
    return any(address in network for network in _PRIVATE_LAN)


class UpdateInstallerApi(Protocol):
    def snapshot(self) -> dict: ...

    async def start(
        self, version: str, *, approved_release: str, install_method: str
    ) -> object: ...

    async def cancel(self) -> object: ...


def can_stage_update(request: Request, trusted_lan_address: str | None = None) -> bool:
    """Allow direct loopback or an explicitly trusted private LAN listener."""
    listener, port = request.scope.get("server") or (None, None)
    peer = request.client
    try:
        origin = urlsplit(request.headers.get("origin", ""))
        hostname, url_port = request.url.hostname, request.url.port
    except ValueError:
        return False
    local = (
        listener in _LOCAL_HOSTS
        and peer
        and peer.host in _LOCAL_HOSTS
        and hostname in _BROWSER_HOSTS
    )
    lan = (
        trusted_lan_address
        and listener == hostname == trusted_lan_address
        and _private_lan(listener)
        and peer
        and _private_lan(peer.host)
    )
    return bool(
        (local or lan)
        and (url_port or 80) == port
        and request.url.scheme == "http"
        and not any(
            header.startswith("x-forwarded-") or header == "forwarded"
            for header in request.headers
        )
        and (
            request.method == "GET"
            or (
                origin.scheme == "http"
                and origin.netloc == request.headers.get("host")
                and not (origin.path or origin.query or origin.fragment)
            )
        )
    )


class StageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: str = Field(
        max_length=48, pattern=r"^[0-9]+\.[0-9]+\.[0-9]+(-beta[1-9][0-9]*)?$"
    )


def create_update_install_router(
    installer: UpdateInstallerApi,
    release_snapshot: Callable[[], dict],
    update_error: type[Exception],
    trusted_lan_address: str | None = None,
) -> APIRouter:
    router = APIRouter(prefix="/api/app-updates/install")

    def require_allowed(request: Request) -> None:
        if not can_stage_update(request, trusted_lan_address):
            raise HTTPException(403, "Update staging requires a trusted dashboard")

    @router.get("")
    async def staging_status(request: Request, response: Response) -> dict:
        require_allowed(request)
        response.headers["Cache-Control"] = "no-store"
        return installer.snapshot()

    @router.post("/stage")
    async def stage(request: Request, body: StageRequest) -> dict:
        require_allowed(request)
        data = release_snapshot()
        latest = data.get("latest")
        method = data.get("installed", {}).get("method")
        if (
            data.get("status") != "update_available"
            or data.get("checking")
            or not isinstance(latest, dict)
            or latest.get("version") != body.version
            or not isinstance(latest.get("asset"), dict)
        ):
            raise HTTPException(409, "Check for an available update before staging")
        if method != "managed-linux":
            raise HTTPException(409, "This installation is managed outside Menagerie")
        try:
            await installer.start(
                body.version, approved_release=latest["version"], install_method=method
            )
        except update_error as error:
            raise HTTPException(409, str(error)) from error
        return installer.snapshot()

    @router.post("/cancel")
    async def cancel(request: Request) -> dict:
        require_allowed(request)
        try:
            await installer.cancel()
        except update_error as error:
            raise HTTPException(409, str(error)) from error
        return installer.snapshot()

    return router
