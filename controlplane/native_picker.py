"""Show a host-side model chooser. Call only after enforcing the local boundary."""

import asyncio
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path


class PickerUnavailable(Exception):
    """A native dialog is not available in this desktop session."""


def picker_command(kind):
    folder = kind == "directory"
    title = "Choose a Safetensors model folder" if folder else "Choose a GGUF file"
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
                *([] if folder else ["*.gguf *.GGUF|GGUF weights"]),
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
                "$p.Title = 'Choose a GGUF file';"
                "$p.Filter = 'GGUF weights (*.gguf)|*.gguf';"
                "$property = 'FileName';"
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
        "No system picker is available on the Menagerie host. Enter the model path instead."
    )


async def choose_model_path(kind):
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
            "Couldn't open the system picker. Enter the model path instead."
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
            "Couldn't open the system picker. Enter the model path instead."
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
    if not path.is_absolute() or (
        not path.is_dir()
        if kind == "directory"
        else not path.is_file() or path.suffix.lower() != ".gguf"
    ):
        raise PickerUnavailable("Choose a GGUF file or a Safetensors model folder.")
    return str(path)
