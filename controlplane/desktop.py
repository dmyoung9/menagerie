"""Install Menagerie's Linux application-menu entry for the current user."""

import os
import re
import sys
import tempfile
from pathlib import Path


def _write_asset(target, data):
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=target.parent)
    temp = Path(name)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(data)
        temp.chmod(0o644)
        temp.replace(target)
    finally:
        temp.unlink(missing_ok=True)


def install(command):
    if not sys.platform.startswith("linux"):
        raise ValueError("Application-menu registration is only supported on Linux.")
    executable = Path(os.path.abspath(command))
    if not executable.is_file() or not re.fullmatch(
        r"[A-Za-z0-9_./+ -]+", str(executable)
    ):
        raise ValueError("Run this from the installed menagerie executable.")
    data_home = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    if not data_home.is_absolute():
        raise ValueError("XDG_DATA_HOME must be absolute.")
    icon = Path(__file__).resolve().parent / "brand" / "menagerie.svg"
    if not icon.is_file():
        icon = (
            Path(__file__).resolve().parents[1]
            / "frontend/src/assets/menagerie-arch.svg"
        )
    _write_asset(
        data_home / "icons/hicolor/scalable/apps/menagerie.svg", icon.read_bytes()
    )
    content = (
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=Menagerie\n"
        "Comment=Open the local Menagerie dashboard\n"
        f'Exec="{executable}" desktop open\n'
        "Icon=menagerie\n"
        "Terminal=false\n"
        "Categories=Utility;\n"
    )
    _write_asset(data_home / "applications/menagerie.desktop", content.encode())
    return {"registered": True}
