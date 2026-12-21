import hashlib
import os
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from controlplane.telemetry import gpu_process_usage
from scripts.prepare_release import (
    prepare,
    python_package_version,
    stage_assets,
    validate_installed_version,
    validate_version,
    write_linux_bundle,
)

ROOT = Path(__file__).resolve().parents[1]


def test_container_pid_namespace_does_not_report_false_zero_gpu_usage():
    host = {"gpus": [{"index": 0}], "processes": [{"pid": 123, "gpu_mib": 64}]}
    assert gpu_process_usage(host, [123]) == 64
    assert gpu_process_usage(host | {"gpu_process_attribution": False}, [123]) is None
    assert gpu_process_usage({"gpus": [], "processes": []}, [123]) is None


def test_release_versions_align():
    version = validate_version(ROOT)
    assert validate_version(ROOT, "v" + version) == version
    with pytest.raises(ValueError, match="Tag does not match"):
        validate_version(ROOT, "v0.0.0")


@pytest.mark.parametrize(
    ("version", "package_version"),
    [("3.5.0", "3.5.0"), ("3.5.0-beta1", "3.5.0b1"), ("3.5.0-beta12", "3.5.0b12")],
)
def test_python_package_version(version, package_version):
    assert python_package_version(version) == package_version
    with pytest.raises(ValueError, match="Invalid release version"):
        python_package_version("3.5.0\n")


@pytest.mark.parametrize("metadata_version", ["3.5.0-beta1", "3.5.0b1"])
def test_beta_installer_accepts_matching_wheel_metadata(metadata_version):
    validate_installed_version("3.5.0-beta1", metadata_version)
    with pytest.raises(RuntimeError, match="Installed wheel does not match"):
        validate_installed_version("3.5.0-beta1", "3.5.0")


def test_mismatched_installer_blocks_release(tmp_path):
    for path in (
        "pyproject.toml",
        "frontend/package.json",
        "frontend/package-lock.json",
        "plugins/opencode/package.json",
        "plugins/opencode/package-lock.json",
        "controlplane/version.py",
        "install.sh",
        "deploy/unraid/menagerie.xml",
    ):
        target = tmp_path / path
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / path, target)
    installer = tmp_path / "install.sh"
    installer.write_text(installer.read_text().replace("version=", "version=0", 1))
    with pytest.raises(ValueError, match="Installer version mismatch"):
        validate_version(tmp_path)


def test_unraid_template_preserves_network_and_privilege_boundaries():
    template = ET.parse(ROOT / "deploy/unraid/menagerie.xml").getroot()
    assert template.findtext("Network") == "host"
    assert template.findtext("Privileged") == "false"
    assert "--user=99:100" in template.findtext("ExtraParams")
    assert "--cap-drop=ALL" in template.findtext("ExtraParams")
    paths = [c for c in template.findall("Config") if c.get("Type") == "Path"]
    assert [c.get("Target") for c in paths] == ["/data"]
    assert "/var/run/docker.sock" not in ET.tostring(template).decode()
    assert (
        template.find("Config[@Target='MENAGERIE_DASHBOARD_ADDRESS']").get("Default")
        == ""
    )


def make_bundle(tmp_path):
    version = validate_version(ROOT)
    wheel = tmp_path / f"menagerie-{python_package_version(version)}-py3-none-any.whl"
    wheel.write_bytes(b"synthetic wheel")
    requirements = tmp_path / f"menagerie-{version}-requirements.txt"
    requirements.write_text("synthetic-package==1.0\n")
    bundle = tmp_path / f"menagerie-{version}-linux.tar.gz"
    write_linux_bundle(bundle, wheel, requirements)
    return version, bundle, wheel, requirements


def test_release_bundle_is_deterministic_and_staging_is_allowlisted(tmp_path):
    dist = tmp_path / "dist"
    dist.mkdir()
    version, bundle, wheel, requirements = make_bundle(dist)
    original = bundle.read_bytes()
    write_linux_bundle(bundle, wheel, requirements)
    assert bundle.read_bytes() == original
    source = f"menagerie-{python_package_version(version)}.tar.gz"
    setup = f"menagerie-{version}-windows-x64-setup.exe"
    for name in (source, "install.sh", "menagerie-unraid.xml", "menagerie-extra.txt"):
        (dist / name).write_text(name)
    (dist / "windows").mkdir()
    (dist / "windows" / setup).write_text("synthetic installer")
    stage = tmp_path / "published"
    image = "ghcr.io/example/menagerie@sha256:" + "1" * 64
    stage_assets(dist, stage, version, image)
    assert {path.name for path in stage.iterdir()} == {
        bundle.name,
        source,
        setup,
        setup + ".sha256",
        "install.sh",
        "install.sh.sha256",
        "menagerie-unraid.xml",
        "SHA256SUMS",
        "container-image.txt",
    }
    assert (stage / "container-image.txt").read_text() == image + "\n"
    lines = (stage / "SHA256SUMS").read_text().splitlines()
    assert len(lines) == 8
    for line in lines:
        digest, name = line.split()
        assert hashlib.sha256((stage / name).read_bytes()).hexdigest() == digest
    (dist / "windows" / setup).unlink()
    with pytest.raises(ValueError, match="missing or empty"):
        stage_assets(dist, tmp_path / "missing", version, image)


@pytest.mark.skipif(shutil.which("uv") is None, reason="requires uv export")
def test_prepared_linux_bundle_does_not_embed_output_directory(tmp_path):
    version = validate_version(ROOT)
    bundles = []
    for name in ("first-build", "another-build"):
        directory = tmp_path / name
        directory.mkdir()
        (
            directory / f"menagerie-{python_package_version(version)}-py3-none-any.whl"
        ).write_bytes(b"wheel")
        (directory / f"menagerie-{python_package_version(version)}.tar.gz").write_bytes(
            b"source"
        )
        prepare(ROOT, directory)
        bundles.append((directory / f"menagerie-{version}-linux.tar.gz").read_bytes())
    assert bundles[0] == bundles[1]


@pytest.mark.skipif(sys.platform != "linux", reason="Linux release installer")
@pytest.mark.parametrize(
    "mode", ["valid", "corrupt", "wrong-members", "duplicate-digest"]
)
def test_release_installer_verifies_one_bundle_before_bootstrap(tmp_path, mode):
    fixtures = tmp_path / "assets"
    fixtures.mkdir()
    version, bundle, wheel, requirements = make_bundle(fixtures)
    if mode == "wrong-members":
        write_linux_bundle(bundle, requirements, wheel)
    record = hashlib.sha256(bundle.read_bytes()).hexdigest() + "  " + bundle.name + "\n"
    (fixtures / "SHA256SUMS").write_text(
        record * (2 if mode == "duplicate-digest" else 1)
    )
    if mode == "corrupt":
        bundle.write_bytes(b"corrupt bundle")
    commands = tmp_path / "commands"
    commands.mkdir()
    curl = commands / "curl"
    curl.write_text(
        f"#!{sys.executable}\n"
        "import os,sys,shutil\nfrom pathlib import Path\n"
        "args=sys.argv[1:]; url=next(a for a in args if a.startswith('https://'))\n"
        "with open(os.environ['REQUESTS'], 'a') as requests: requests.write(url+'\\n')\n"
        "if 'astral-sh/uv' in url: sys.exit(91)\n"
        "source=Path(os.environ['FIXTURE_ASSETS'])/url.rsplit('/',1)[1]\n"
        "shutil.copyfile(source,args[args.index('-o')+1])\n"
    )
    curl.chmod(0o755)
    request_log = tmp_path / "requests"
    env = dict(
        os.environ,
        HOME=str(tmp_path / "home"),
        FIXTURE_ASSETS=str(fixtures),
        REQUESTS=str(request_log),
    )
    env["PATH"] = str(commands) + os.pathsep + env["PATH"]
    result = subprocess.run(
        [
            "bash",
            str(ROOT / "install.sh"),
            "--yes",
            "--prefix",
            str(tmp_path / "app"),
            "--bin-dir",
            str(tmp_path / "bin"),
        ],
        env=env,
        text=True,
        capture_output=True,
        timeout=15,
    )
    assert result.returncode != 0
    assert not (tmp_path / "app/releases").exists()
    requests = request_log.read_text().splitlines()
    base = f"https://github.com/dmyoung9/menagerie/releases/download/v{version}"
    assert requests[:2] == [f"{base}/SHA256SUMS", f"{base}/{bundle.name}"]
    if mode == "valid":
        assert result.returncode == 91  # reached the mocked uv bootstrap
        assert len(requests) == 3 and "astral-sh/uv" in requests[2]
    else:
        assert len(requests) == 2
        expected = {
            "corrupt": "Linux bundle checksum mismatch",
            "wrong-members": "Linux bundle has unexpected or missing contents",
            "duplicate-digest": "Missing or invalid Linux bundle checksum",
        }
        assert expected[mode] in result.stderr
