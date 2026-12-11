"""Preflight and application-only recovery for native Windows updates."""

import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from .app_update_install import (
    REGISTRY,
    UpdateError,
    _windows_plain_path,
    release_order,
)
from .store import Store
from .version import VERSION

INSTALL_KEY = (
    r"Software\Microsoft\Windows\CurrentVersion\Uninstall"
    r"\{B420E046-AF92-4534-B165-059AD27C3E42}_is1"
)


def registered_location():
    import winreg

    with winreg.OpenKey(
        winreg.HKEY_CURRENT_USER,
        INSTALL_KEY,
        access=winreg.KEY_READ | winreg.KEY_WOW64_64KEY,
    ) as key:
        value, kind = winreg.QueryValueEx(key, "InstallLocation")
        if kind != winreg.REG_SZ or not value:
            raise UpdateError("Windows setup did not register this installation.")
    return Path(value)


def checked_path(path, *, directory):
    if not path.is_absolute() or not _windows_plain_path(path, directory=directory):
        raise UpdateError(
            "The Windows updater cannot use a missing or redirected path."
        )
    if any(not _windows_plain_path(parent, directory=True) for parent in path.parents):
        raise UpdateError("The Windows updater cannot use a redirected path.")
    return path.resolve(strict=True)


def identity(state):
    state = checked_path(state, directory=True)
    db = checked_path(state / REGISTRY, directory=False)
    return [[p.st_dev, p.st_ino] for p in (state.stat(), db.stat())]


def validate_state(app, state):
    state = checked_path(state, directory=True)
    if state.is_relative_to(app) or app.is_relative_to(state):
        raise UpdateError("Windows application files must be separate from user data.")
    ident = identity(state)
    try:
        Store.check_compatible(state)
        with closing(
            sqlite3.connect((state / REGISTRY).as_uri() + "?mode=ro", uri=True)
        ) as db:
            for (text,) in db.execute(
                "SELECT data FROM objects WHERE kind = 'artifact'"
            ):
                location = json.loads(text).get("local_path")
                if location and Path(location).resolve().is_relative_to(app):
                    raise UpdateError(
                        "Move model weights out of the application directory before updating."
                    )
    except sqlite3.Error as error:
        raise UpdateError(
            "The existing Menagerie registry could not be verified."
        ) from error
    return ident


def installed_root():
    if sys.platform != "win32" or not getattr(sys, "frozen", False):
        raise UpdateError("Use the official installer to update this Windows app.")
    try:
        app = checked_path(registered_location(), directory=True)
        running = checked_path(Path(sys.executable), directory=False)
        stamp = checked_path(app / "build.json", directory=False)
        if running.parent != app or running.name.casefold() != "menagerie.exe":
            raise UpdateError("This is not the installed Menagerie application.")
        if stamp.stat().st_size > 4096:
            raise UpdateError("Invalid installed release information.")
        build = json.loads(stamp.read_text(encoding="utf-8"))
        if build.get("kind") != "release" or build.get("version") != VERSION:
            raise UpdateError(
                "Only official Windows installations can use this updater."
            )
    except UpdateError:
        raise
    except (OSError, ValueError, AttributeError) as error:
        raise UpdateError(
            "Use the official installer to update this Windows app."
        ) from error
    return app


def setup_command(app, setup, version):
    release_order(version)
    if setup.name != f"menagerie-{version}-windows-x64-setup.exe":
        raise UpdateError("Windows setup does not match the selected version.")
    return [
        str(checked_path(setup, directory=False)),
        "/SILENT",
        "/NORESTART",
        f"/DIR={app}",
    ]


def recovery_paths(app):
    return (
        app.with_name(app.name + ".menagerie-previous"),
        app.with_name(app.name + ".menagerie-incomplete"),
    )


def rollback_application(app, backup, incomplete):
    checked_path(backup, directory=True)
    if app.exists() or app.is_symlink():
        checked_path(app, directory=True)
        if incomplete.exists() or incomplete.is_symlink():
            raise UpdateError(
                "The prior application backup was retained; recovery needs attention."
            )
        app.rename(incomplete)
    backup.rename(app)


def replace_application(app, install, validate, stop_candidate):
    """Leave the existing app in place until shutdown and verified activation."""
    backup, incomplete = recovery_paths(app)
    if any(path.exists() or path.is_symlink() for path in (backup, incomplete)):
        raise UpdateError("A prior Windows update needs recovery before a new update.")
    checked_path(app, directory=True)
    app.rename(backup)
    try:
        install()
        validate()
    except (OSError, ValueError, RuntimeError):
        if not stop_candidate():
            raise UpdateError(
                "Could not stop the new version. The old application was retained."
            ) from None
        rollback_application(app, backup, incomplete)
        return False
    return True
