"""Validate a release version and prepare bounded, checksummed publication inputs."""

import argparse
import gzip
import hashlib
import json
import re
import shutil
import subprocess
import tarfile
import tomllib
import xml.etree.ElementTree as ET
from pathlib import Path


def python_package_version(version: str) -> str:
    match = re.fullmatch(r"([0-9]+\.[0-9]+\.[0-9]+)(?:-beta([1-9][0-9]*))?", version)
    if match is None:
        raise ValueError("Invalid release version (expected X.Y.Z or X.Y.Z-betaN)")
    base, beta_number = match.groups()
    return f"{base}b{beta_number}" if beta_number else base


def validate_installed_version(version: str, installed_version: str):
    # Hatch can preserve the display version in METADATA even when the wheel
    # filename and dist-info directory use the normalized PEP 440 version.
    package_version = python_package_version(version)
    if installed_version not in {version, package_version}:
        raise RuntimeError(
            "Installed wheel does not match the requested installer version"
        )


def validate_version(root: Path, tag: str | None = None) -> str:
    version = tomllib.loads((root / "pyproject.toml").read_text())["project"]["version"]
    python_package_version(version)
    if tag is not None and tag != "v" + version:
        raise ValueError("Tag does not match project version")
    for directory in ("frontend", "plugins/opencode"):
        package = json.loads((root / directory / "package.json").read_text())
        lock = json.loads((root / directory / "package-lock.json").read_text())
        if any(
            v != version
            for v in (
                package["version"],
                lock["version"],
                lock["packages"][""]["version"],
            )
        ):
            raise ValueError(f"Version mismatch in {directory}")
    runtime = (root / "controlplane/version.py").read_text()
    if f'VERSION = "{version}"' not in runtime:
        raise ValueError("Runtime version mismatch")
    installer = (root / "install.sh").read_text()
    if (
        not re.search(r"^version=" + re.escape(version) + r"$", installer, re.MULTILINE)
        or f"default: {version}" not in installer
    ):
        raise ValueError("Installer version mismatch")
    template = ET.parse(root / "deploy/unraid/menagerie.xml").getroot()
    if template.findtext("Repository") != f"ghcr.io/dmyoung9/menagerie:{version}":
        raise ValueError("Unraid image version mismatch")
    return version


def write_linux_bundle(bundle: Path, wheel: Path, requirements: Path):
    # Stable headers: timestamps, host paths, and owner IDs are not payload.
    with bundle.open("wb") as output:
        with gzip.GzipFile(
            filename="", fileobj=output, mode="wb", mtime=0
        ) as compressed:
            with tarfile.open(fileobj=compressed, mode="w|") as archive:
                for path in (wheel, requirements):
                    entry = tarfile.TarInfo(path.name)
                    entry.size = path.stat().st_size
                    entry.mode = 0o644
                    with path.open("rb") as stream:
                        archive.addfile(entry, stream)


def publication_inputs(directory: Path, version: str) -> list[Path]:
    assets = [
        directory / "install.sh",
        directory / f"menagerie-{version}-linux.tar.gz",
        directory / "windows" / f"menagerie-{version}-windows-x64-setup.exe",
        directory / "menagerie-unraid.xml",
        directory / f"menagerie-{python_package_version(version)}.tar.gz",
    ]
    if not all(asset.is_file() and asset.stat().st_size for asset in assets):
        raise ValueError("One or more required release assets are missing or empty")
    return assets


def stage_assets(directory: Path, staging: Path, version: str, image: str):
    assets = publication_inputs(directory, version)
    if not re.fullmatch(
        r"ghcr\.io/[a-z0-9_.-]+/[a-z0-9_.-]+@sha256:[a-f0-9]{64}", image
    ):
        raise ValueError("Expected an immutable GHCR digest")
    staging.mkdir()
    for asset in assets:
        shutil.copyfile(asset, staging / asset.name)
    for asset in (assets[0], assets[2]):
        # Keep the published Linux and Windows installer verification commands
        # working without requiring users to download any other payload.
        (staging / f"{asset.name}.sha256").write_text(checksum_line(asset))
    (staging / "container-image.txt").write_text(image + "\n")
    lines = [checksum_line(asset) for asset in sorted(staging.iterdir())]
    (staging / "SHA256SUMS").write_text("".join(lines))


def checksum_line(asset: Path) -> str:
    with asset.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return f"{digest}  {asset.name}\n"


def prepare(root: Path, directory: Path, tag: str | None = None):
    version = validate_version(root, tag)
    wheel = directory / f"menagerie-{python_package_version(version)}-py3-none-any.whl"
    source = directory / f"menagerie-{python_package_version(version)}.tar.gz"
    if not wheel.is_file() or not source.is_file():
        raise ValueError("Build matching wheel and source distribution first")
    requirements = directory / f"menagerie-{version}-requirements.txt"
    subprocess.run(
        [
            "uv",
            "export",
            "--locked",
            "--no-dev",
            "--no-emit-project",
            "--no-hashes",
            "--no-header",  # The generated command includes the output path.
            "--output-file",
            str(requirements.resolve()),
        ],
        cwd=root,
        check=True,
        stdout=subprocess.DEVNULL,
    )
    shutil.copyfile(root / "install.sh", directory / "install.sh")
    shutil.copyfile(
        root / "deploy/unraid/menagerie.xml", directory / "menagerie-unraid.xml"
    )
    bundle = directory / f"menagerie-{version}-linux.tar.gz"
    write_linux_bundle(bundle, wheel, requirements)
    (directory / "SHA256SUMS").write_text(checksum_line(bundle))
    print(
        f"Prepared release {version}: version alignment, dependency constraints and Linux bundle"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path("dist"))
    parser.add_argument("--tag")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--stage", type=Path)
    mode.add_argument("--check-publication-inputs", action="store_true")
    parser.add_argument(
        "--image", help="Immutable container image (required with --stage)"
    )
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    if args.check_publication_inputs:
        publication_inputs(args.directory, validate_version(root, args.tag))
    elif args.stage is not None:
        stage_assets(
            args.directory,
            args.stage,
            validate_version(root, args.tag),
            args.image or "",
        )
    else:
        prepare(root, args.directory, args.tag)
