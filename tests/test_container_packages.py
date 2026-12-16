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


def run_step(tmp_path, fail_call=0):
    sources = tmp_path / "ubuntu.sources"
    sources.write_text(SOURCES)
    lists = tmp_path / "lists"
    lists.mkdir()
    (lists / "synthetic-index").write_text("synthetic index")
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
         "ca_ready": marker.exists()}
with log.open("a") as output:
    output.write(json.dumps(event) + "\\n")
if len(calls) + 1 == int(os.environ["FAIL_CALL"]):
    sys.exit(67)
if "ca-certificates" in sys.argv:
    marker.write_text("synthetic CA bundle")
"""
    )
    apt.chmod(0o755)
    for tool in ("sed", "rm"):
        executable = shutil.which(tool)
        assert executable, f"{tool} is required for the shell fixture"
        (binaries / tool).symlink_to(executable)
    command = (
        package_step()
        .replace("/etc/apt/sources.list.d/ubuntu.sources", shlex.quote(str(sources)))
        .replace("/var/lib/apt/lists/*", shlex.quote(str(lists)) + "/*")
    )
    result = subprocess.run(
        ["/bin/sh", "-c", command],
        env={
            "PATH": str(binaries),
            "APT_LOG": str(log),
            "APT_SOURCES": str(sources),
            "CA_MARKER": str(marker),
            "FAIL_CALL": str(fail_call),
        },
        capture_output=True,
        text=True,
        timeout=10,
    )
    events = [json.loads(line) for line in log.read_text().splitlines()]
    return result, events, sources, lists


def test_package_install_bootstraps_trust_before_https_refresh(tmp_path):
    result, events, sources, lists = run_step(tmp_path)
    assert result.returncode == 0, result.stderr
    install = ["install", "-y", "--no-install-recommends"]
    assert [event["args"] for event in events] == [
        ["update"],
        [*install, "ca-certificates"],
        ["update"],
        [*install, "python3", "python3-venv", "libgomp1", "libcurl4t64", "tini"],
    ]
    https_sources = SOURCES.replace("http://", "https://")
    assert [event["sources"] for event in events] == [
        SOURCES,
        SOURCES,
        https_sources,
        https_sources,
    ]
    assert [event["ca_ready"] for event in events] == [False, False, True, True]
    assert sources.read_text() == https_sources
    assert list(lists.iterdir()) == []


@pytest.mark.parametrize("fail_call", [1, 2, 3, 4])
def test_failed_package_stage_stops_the_build(tmp_path, fail_call):
    result, events, sources, lists = run_step(tmp_path, fail_call)
    assert result.returncode == 67
    assert len(events) == fail_call
    assert (lists / "synthetic-index").is_file()
    expected_sources = (
        SOURCES if fail_call <= 2 else SOURCES.replace("http://", "https://")
    )
    assert sources.read_text() == expected_sources
