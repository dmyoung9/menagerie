"""Show a host-side path chooser. Call only after enforcing the local boundary."""

import asyncio
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Literal

PickerKind = Literal["file", "directory", "model", "companion", "executable"]
_TITLES = {
    "file": "Choose a GGUF file",
    "directory": "Choose a Safetensors model folder",
    "model": "Add from File",
    "companion": "Choose a GGUF companion file",
    "executable": "Choose an engine executable",
}


class PickerUnavailable(Exception):
    """A native dialog is not available in this desktop session."""


def picker_command(kind: PickerKind, initial: Path | None = None):
    folder = kind == "directory"
    title = _TITLES[kind]
    if sys.platform.startswith("linux") and (
        os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")
    ):
        if command := shutil.which("zenity"):
            return [
                command,
                "--file-selection",
                "--title=" + title,
                *([f"--filename={initial}{os.sep}"] if initial else []),
                *(
                    ["--directory"]
                    if folder
                    else ["--file-filter=GGUF weights | *.gguf *.GGUF"]
                    if kind in {"file", "companion"}
                    else []
                ),
            ]
        if command := shutil.which("kdialog"):
            return [
                command,
                "--title",
                title,
                "--getexistingdirectory" if folder else "--getopenfilename",
                str(initial or Path.home()),
                *(
                    ["*.gguf *.GGUF|GGUF weights"]
                    if kind in {"file", "companion"}
                    else []
                ),
            ]
    if os.name == "nt":
        command = (
            Path(os.environ.get("SystemRoot", r"C:\Windows"))
            / "System32"
            / "WindowsPowerShell"
            / "v1.0"
            / "powershell.exe"
        )
        if command.is_file():
            select = (
                "$p = New-Object System.Windows.Forms.FolderBrowserDialog;"
                "$p.ShowNewFolderButton = $false;"
                "$p.Description = 'Choose a Safetensors model folder';"
                "$property = 'SelectedPath';"
                if folder
                else "$p = New-Object System.Windows.Forms.OpenFileDialog;"
                f"$p.Title = '{title}';"
                + (
                    "$p.Filter = 'GGUF weights (*.gguf)|*.gguf';"
                    if kind in {"file", "companion"}
                    else "$p.Filter = 'Executables (*.exe)|*.exe';"
                    if kind == "executable"
                    else ""
                )
                + "$property = 'FileName';"
                + (
                    "$p.InitialDirectory = $env:MENAGERIE_PICKER_START;"
                    if initial
                    else ""
                )
            )
            return [
                str(command),
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-Command",
                "[Console]::OutputEncoding = [Text.Encoding]::UTF8;"
                "$ErrorActionPreference = 'Stop';"
                "Add-Type -AssemblyName System.Windows.Forms;"
                "if (-not [Environment]::UserInteractive) { exit 2 };"
                + select
                + "try { if ($p.ShowDialog() -ne 'OK') { exit 1 };"
                "ConvertTo-Json -Compress -InputObject $p.$property } finally { $p.Dispose() }",
            ]
    raise PickerUnavailable(
        "No system picker is available on the Menagerie host. Enter the path instead."
    )


async def _run_picker(command, initial=None, portal=False):
    # Only fixed executables and arguments; the initial folder is server-owned.
    try:
        process = await asyncio.create_subprocess_exec(
            *command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            **(
                {
                    "creationflags": subprocess.CREATE_NO_WINDOW,
                    "env": os.environ | {"MENAGERIE_PICKER_START": str(initial or "")},
                }
                if os.name == "nt"
                else {}
            ),
        )
    except OSError as exc:
        raise PickerUnavailable(
            "Couldn't open the system picker. Enter the path instead."
        ) from exc
    try:
        output, _ = await asyncio.wait_for(process.communicate(), timeout=180)
        return process.returncode, output
    except TimeoutError as exc:
        raise PickerUnavailable(
            "The system picker timed out. Try again or enter the path."
        ) from exc
    finally:
        if process.returncode is None:
            try:
                if portal:
                    process.terminate()
                    try:
                        await asyncio.wait_for(process.wait(), timeout=2)
                    except TimeoutError:
                        process.kill()
                else:
                    process.kill()
            except ProcessLookupError:
                pass
            await process.wait()


def _model_selection(path):
    if path.is_dir() and any(p.is_file() for p in path.glob("*.safetensors")):
        return path
    if path.is_file():
        if path.suffix.lower() == ".gguf":
            return path
        if path.suffix.lower() == ".safetensors":
            return path.parent
        if path.name == "config.json" or path.name.endswith(".safetensors.index.json"):
            if any(p.is_file() for p in path.parent.glob("*.safetensors")):
                return path.parent
    raise PickerUnavailable(
        "Choose a GGUF file or a weight file inside a Safetensors model folder."
    )


async def choose_model_path(kind: PickerKind, initial: Path | None = None):
    portal = (
        kind in {"model", "companion", "executable"}
        and initial is not None
        and sys.platform.startswith("linux")
        and os.environ.get("DBUS_SESSION_BUS_ADDRESS")
        and Path("/usr/bin/python3").is_file()
    )
    if portal:
        status, output = await _run_picker(
            [
                "/usr/bin/python3",
                "-I",
                str(Path(__file__).with_name("portal_picker.py")),
                _TITLES[kind],
                str(initial),
            ],
            portal=True,
        )
        if status == 2:
            portal = False
    if not portal:
        command = picker_command(kind, initial) if initial else picker_command(kind)
        status, output = await _run_picker(command, initial)
    if status == 1:
        return None
    if status:
        raise PickerUnavailable(
            "Couldn't open the system picker. Enter the path instead."
        )
    try:
        value = output.decode("utf-8-sig" if os.name == "nt" else "utf-8")
        value = (
            json.loads(value) if portal or os.name == "nt" else value.removesuffix("\n")
        )
        if not isinstance(value, str) or not value or "\0" in value:
            raise ValueError
        path = Path(value)
    except (ValueError, TypeError) as exc:
        raise PickerUnavailable(
            "The system picker didn't return a valid path."
        ) from exc
    if not path.is_absolute():
        raise PickerUnavailable("The system picker didn't return an absolute path.")
    if kind == "model":
        return str(_model_selection(path))
    if not _valid_selection(path, kind):
        raise PickerUnavailable(_TITLES[kind] + ".")
    return str(path)


def _valid_selection(path: Path, kind: PickerKind):
    if not path.is_absolute():
        return False
    if kind == "directory":
        return path.is_dir()
    if not path.is_file():
        return False
    if kind == "executable":
        return (
            path.suffix.lower() == ".exe"
            if os.name == "nt"
            else os.access(path, os.X_OK)
        )
    return path.suffix.lower() == ".gguf"
