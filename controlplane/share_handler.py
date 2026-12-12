"""Open portable share links in a dashboard chosen by this device's user."""

import os
import re
import subprocess
import sys
import tempfile
import webbrowser
from pathlib import Path
from urllib.parse import urlsplit

_SCHEME = "x-scheme-handler/menagerie"
_ENTRY = "menagerie-share.desktop"
_SEGMENT = r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}"
_ROUTE = re.compile(
    rf"(?:models/repo/{_SEGMENT}/{_SEGMENT}\?"
    r"(?:revision=[a-f0-9]{40}&)?view=about|share\?deployment=[A-Za-z0-9_-]{1,6000})",
    re.ASCII,
)
_PREFIX = "menagerie://open/"


def dashboard_origin(value):
    try:
        url = urlsplit(value)
        if (
            re.fullmatch(r"https?://[A-Za-z0-9.\-:\[\]]+/?", value)
            and url.hostname
            and (url.port is None or 1 <= url.port <= 65535)
        ):
            return f"{url.scheme}://{url.netloc}"
    except ValueError:
        pass
    raise ValueError(
        "Use an HTTP or HTTPS dashboard address without a path or credentials."
    )


def destination(uri, dashboard):
    route = uri.removeprefix(_PREFIX)
    if route == uri or not _ROUTE.fullmatch(route):
        raise ValueError("This isn't a supported Menagerie share link.")
    return dashboard_origin(dashboard) + "/#/" + route


def open_link(uri, dashboard):
    target = destination(uri, dashboard)
    if not webbrowser.open(target, new=2):
        raise RuntimeError(
            "Couldn't open your default browser. Check your browser settings and try again."
        )
    return {"opened": True}


def install(dashboard, command, *, keep_existing=False):
    """Register this desktop; an explicit remote dashboard remains user-selected."""
    if not sys.platform.startswith("linux"):
        raise ValueError("Automatic link registration is only supported on Linux.")
    origin = dashboard_origin(dashboard) if dashboard is not None else None
    executable = Path(os.path.abspath(command))
    if not executable.is_file() or not re.fullmatch(
        r"[A-Za-z0-9_./+ -]+", str(executable)
    ):
        raise ValueError("Run this from the installed menagerie executable.")
    current = subprocess.run(
        ["xdg-mime", "query", "default", _SCHEME],
        check=True,
        stdout=subprocess.PIPE,
        text=True,
    ).stdout.strip()
    if current and keep_existing:
        return {"registered": current == _ENTRY, "existing": True}
    if current and current != _ENTRY:
        raise RuntimeError(
            "Another app already handles Menagerie links in this desktop."
        )
    data_home = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    if not data_home.is_absolute():
        raise ValueError("XDG_DATA_HOME must be absolute.")
    applications = data_home / "applications"
    applications.mkdir(parents=True, exist_ok=True)
    entry = applications / _ENTRY
    args = f' --dashboard "{origin}"' if origin else ""
    contents = (
        "[Desktop Entry]\n"
        "Type=Application\nName=Open in Menagerie\n"
        f'Exec="{executable}" open-link{args} -- %u\n'
        f"MimeType={_SCHEME};\nNoDisplay=true\nTerminal=false\n"
    )
    # Atomic replacement also avoids following any pre-existing entry symlink.
    fd, name = tempfile.mkstemp(dir=applications)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write(contents)
        Path(name).replace(entry)
    finally:
        Path(name).unlink(missing_ok=True)
    subprocess.run(["xdg-mime", "default", _ENTRY, _SCHEME], check=True)
    selected = subprocess.run(
        ["xdg-mime", "query", "default", _SCHEME],
        check=True,
        stdout=subprocess.PIPE,
        text=True,
    ).stdout.strip()
    if selected != _ENTRY:
        raise RuntimeError("The desktop did not select Menagerie as the link handler.")
    return {"registered": True, "dashboard": origin}
