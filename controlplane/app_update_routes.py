"""Browser boundary for local-only update staging; this never activates code."""

from collections.abc import Callable
from typing import Protocol
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

_LOCAL_HOSTS = {"127.0.0.1", "::1"}
_BROWSER_HOSTS = _LOCAL_HOSTS | {"localhost"}


class UpdateInstallerApi(Protocol):
    def snapshot(self) -> dict: ...

    async def start(
        self, version: str, *, approved_release: str, install_method: str
    ) -> object: ...

    async def cancel(self) -> object: ...


def require_local_install(request: Request) -> None:
    """Do not let an unauthenticated LAN dashboard invoke local staging."""
    listener, port = request.scope.get("server") or (None, None)
    peer = request.client
    try:
        origin = urlsplit(request.headers.get("origin", ""))
        hostname, url_port = request.url.hostname, request.url.port
    except ValueError:
        raise HTTPException(
            403, "Update staging requires the local dashboard"
        ) from None
    host = request.headers.get("host")
    if (
        listener not in _LOCAL_HOSTS
        or not peer
        or peer.host not in _LOCAL_HOSTS
        or hostname not in _BROWSER_HOSTS
        or (url_port or 80) != port
        or request.url.scheme != "http"
        or any(
            header.startswith("x-forwarded-") or header == "forwarded"
            for header in request.headers
        )
        or (
            request.method != "GET"
            and (origin.scheme != "http" or origin.netloc != host or origin.path)
        )
    ):
        raise HTTPException(403, "Update staging requires the local dashboard")


class StageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: str = Field(
        max_length=48, pattern=r"^[0-9]+\.[0-9]+\.[0-9]+(-beta[1-9][0-9]*)?$"
    )


def create_update_install_router(
    installer: UpdateInstallerApi,
    release_snapshot: Callable[[], dict],
    update_error: type[Exception],
) -> APIRouter:
    router = APIRouter(prefix="/api/app-updates/install")

    @router.get("")
    async def staging_status(request: Request, response: Response) -> dict:
        require_local_install(request)
        response.headers["Cache-Control"] = "no-store"
        return installer.snapshot()

    @router.post("/stage")
    async def stage(request: Request, body: StageRequest) -> dict:
        require_local_install(request)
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
        require_local_install(request)
        try:
            await installer.cancel()
        except update_error as error:
            raise HTTPException(409, str(error)) from error
        return installer.snapshot()

    return router
