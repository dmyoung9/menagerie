"""Show a host-side path chooser. Call only after enforcing the local boundary."""

import asyncio
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Literal

PickerKind = Literal["file", "directory", "companion", "executable"]
_TITLES = {
    "file": "Choose a GGUF file",
    "directory": "Choose a Safetensors model folder",
    "companion": "Choose a GGUF companion file",
    "executable": "Choose an engine executable",
}


class PickerUnavailable(Exception):
    """A native dialog is not available in this desktop session."""


def picker_command(kind: PickerKind):
    folder = kind == "directory"
    title = _TITLES[kind]
    executable = kind == "executable"
    if sys.platform.startswith("linux") and (
        os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")
    ):
        if command := shutil.which("zenity"):
            return [
                command,
                "--file-selection",
                "--title=" + title,
                *(
                    ["--directory"]
                    if folder
                    else []
                    if executable
                    else ["--file-filter=GGUF weights | *.gguf *.GGUF"]
                ),
            ]
        if command := shutil.which("kdialog"):
            return [
                command,
                "--title",
                title,
                "--getexistingdirectory" if folder else "--getopenfilename",
                str(Path.home()),
                *([] if folder or executable else ["*.gguf *.GGUF|GGUF weights"]),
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
                    "$p.Filter = 'Executables (*.exe)|*.exe';"
                    if executable
                    else "$p.Filter = 'GGUF weights (*.gguf)|*.gguf';"
                )
                + "$property = 'FileName';"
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


async def choose_model_path(kind: PickerKind):
    command = picker_command(kind)
    # Call only fixed executables and arguments. Never pass a browser-supplied
    # path or text to a command interpreter.
    try:
        process = await asyncio.create_subprocess_exec(
            *command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            **(
                {"creationflags": subprocess.CREATE_NO_WINDOW}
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
    except TimeoutError as exc:
        raise PickerUnavailable(
            "The system picker timed out. Try again or enter the path."
        ) from exc
    finally:
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await process.wait()
    if process.returncode == 1:
        return None  # User cancelled the dialog.
    if process.returncode:
        raise PickerUnavailable(
            "Couldn't open the system picker. Enter the path instead."
        )
    try:
        value = output.decode("utf-8-sig" if os.name == "nt" else "utf-8")
        value = json.loads(value) if os.name == "nt" else value.removesuffix("\n")
        if not isinstance(value, str) or not value or "\0" in value:
            raise ValueError
        path = Path(value)
    except (ValueError, TypeError) as exc:
        raise PickerUnavailable(
            "The system picker didn't return a valid path."
        ) from exc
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
