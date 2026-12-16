"""Exercise the package-install shell sequence without APT, networking or Docker."""

import json
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(
    os.name != "posix", reason="The Docker RUN fixture requires a POSIX shell"
)

SOURCES = """Types: deb
URIs: http://archive.ubuntu.com/ubuntu/
Suites: noble noble-updates
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: http://security.ubuntu.com/ubuntu/
Suites: noble-security
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
"""


def package_step():
    lines = (Path(__file__).parents[1] / "deploy/Dockerfile").read_text().splitlines()
    start = next(index for index, line in enumerate(lines) if line.startswith("RUN "))
    command = []
    for line in lines[start:]:
        command.append(line.removesuffix("\\").strip())
        if not line.endswith("\\"):
            break
    return " ".join(command).removeprefix("RUN ")


def run_step(tmp_path, fail_calls=()):
    sources = tmp_path / "ubuntu.sources"
    sources.write_text(SOURCES)
    lists = tmp_path / "lists"
    lists.mkdir()
    (lists / "synthetic-index").write_text("synthetic index")
    bootstrap = tmp_path / "bootstrap.list"
    backup = tmp_path / "ubuntu.sources.backup"
    log = tmp_path / "apt.jsonl"
    marker = tmp_path / "ca-ready"
    binaries = tmp_path / "bin"
    binaries.mkdir()
    apt = binaries / "apt-get"
    apt.write_text(
        f"#!{sys.executable}\n"
        """import json, os, sys
from pathlib import Path
log = Path(os.environ["APT_LOG"])
calls = log.read_text().splitlines() if log.exists() else []
marker = Path(os.environ["CA_MARKER"])
event = {"args": sys.argv[1:],
         "sources": Path(os.environ["APT_SOURCES"]).read_text(),
         "ca_ready": marker.exists(),
         "bootstrap": Path(os.environ["BOOTSTRAP_SOURCES"]).read_text()
         if Path(os.environ["BOOTSTRAP_SOURCES"]).exists() else None}
with log.open("a") as output:
    output.write(json.dumps(event) + "\\n")
if len(calls) + 1 in json.loads(os.environ["FAIL_CALLS"]):
    sys.exit(67)
if "ca-certificates" in sys.argv:
    marker.write_text("synthetic CA bundle")
"""
    )
    apt.chmod(0o755)
    date = binaries / "date"
    date.write_text(
        "#!/bin/sh\n"
        '[ "$*" = "-u -d 1 hour ago +%Y%m%dT%H0000Z" ] || exit 68\n'
        'printf "%s\\n" 20261216T170000Z\n'
    )
    date.chmod(0o755)
    for tool in ("sed", "rm", "cp", "mv"):
        executable = shutil.which(tool)
        assert executable, f"{tool} is required for the shell fixture"
        (binaries / tool).symlink_to(executable)
    command = (
        package_step()
        .replace("/etc/apt/sources.list.d/ubuntu.sources", shlex.quote(str(sources)))
        .replace("/var/lib/apt/lists/*", shlex.quote(str(lists)) + "/*")
        .replace("/tmp/menagerie-bootstrap.list", shlex.quote(str(bootstrap)))
        .replace("/tmp/menagerie-ubuntu.sources", shlex.quote(str(backup)))
    )
    result = subprocess.run(
        ["/bin/sh", "-c", command],
        env={
            "PATH": str(binaries),
            "APT_LOG": str(log),
            "APT_SOURCES": str(sources),
            "CA_MARKER": str(marker),
            "BOOTSTRAP_SOURCES": str(bootstrap),
            "FAIL_CALLS": json.dumps(fail_calls),
        },
        capture_output=True,
        text=True,
        timeout=10,
    )
    events = [json.loads(line) for line in log.read_text().splitlines()]
    return result, events, sources, lists


HTTPS_SOURCES = SOURCES.replace("http://", "https://")
SNAPSHOT_URL = "https://snapshot.ubuntu.com/ubuntu/20261216T170000Z/"
SNAPSHOT_SOURCES = HTTPS_SOURCES.replace(
    "https://archive.ubuntu.com/ubuntu/", SNAPSHOT_URL
).replace("https://security.ubuntu.com/ubuntu/", SNAPSHOT_URL)


def apt_action(event):
    return next(arg for arg in event["args"] if arg in {"update", "install"})


def test_package_install_bootstraps_trust_before_https_refresh(tmp_path):
    result, events, sources, lists = run_step(tmp_path)
    assert result.returncode == 0, result.stderr
    assert [apt_action(event) for event in events] == [
        "update",
        "install",
        "update",
        "install",
    ]
    bootstrap = (
        "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] "
        "http://archive.ubuntu.com/ubuntu/ noble main\n"
    )
    assert [event["bootstrap"] for event in events] == [
        bootstrap,
        bootstrap,
        None,
        None,
    ]
    assert all("Dir::Etc::sourceparts=-" in event["args"] for event in events[:2])
    assert events[1]["args"][-1] == "ca-certificates"
    assert events[3]["args"][-8:] == [
        "ca-certificates",
        "openssl",
        "libssl3t64",
        "python3",
        "python3-venv",
        "libgomp1",
        "libcurl4t64",
        "tini",
    ]
    assert [event["ca_ready"] for event in events] == [False, False, True, True]
    assert [event["sources"] for event in events] == [
        SOURCES,
        SOURCES,
        HTTPS_SOURCES,
        HTTPS_SOURCES,
    ]
    assert sources.read_text() == HTTPS_SOURCES
    assert list(lists.iterdir()) == []
    assert not (tmp_path / "ubuntu.sources.backup").exists()


@pytest.mark.parametrize("failed_live_call", [3, 4])
def test_live_archive_failure_uses_signed_snapshot(tmp_path, failed_live_call):
    result, events, sources, lists = run_step(tmp_path, [failed_live_call])
    assert result.returncode == 0, result.stderr
    assert len(events) == failed_live_call + 2
    assert [apt_action(event) for event in events[-2:]] == ["update", "install"]
    assert [event["sources"] for event in events[-2:]] == [SNAPSHOT_SOURCES] * 2
    assert all(event["ca_ready"] for event in events[-2:])
    assert "signed snapshot 20261216T170000Z" in result.stderr
    assert sources.read_text() == HTTPS_SOURCES
    assert list(lists.iterdir()) == []
    assert not (tmp_path / "ubuntu.sources.backup").exists()


@pytest.mark.parametrize("fail_call", [1, 2])
def test_failed_bootstrap_stops_the_build(tmp_path, fail_call):
    result, events, sources, _ = run_step(tmp_path, [fail_call])
    assert result.returncode == 67
    assert len(events) == fail_call
    assert sources.read_text() == SOURCES


@pytest.mark.parametrize("failed_snapshot_call", [5, 6])
def test_failed_snapshot_stops_the_build(tmp_path, failed_snapshot_call):
    result, events, sources, _ = run_step(tmp_path, [4, failed_snapshot_call])
    assert result.returncode == 67
    assert len(events) == failed_snapshot_call
    assert sources.read_text() == SNAPSHOT_SOURCES
