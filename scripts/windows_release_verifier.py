"""Bundle a pinned GitHub CLI to verify GitHub release attestations on Windows."""

import hashlib
import io
import urllib.request
import zipfile

VERSION = "2.106.1"
SHA256 = "13a7ffb0aee8d0a172a6749916dd6d7b6b5013d4c3b08ef0533c6be769f61425"
ARCHIVE_LIMIT = 20 * 1024**2
URL = (
    f"https://github.com/cli/cli/releases/download/v{VERSION}/"
    f"gh_{VERSION}_windows_amd64.zip"
)


def bundle_verifier(payload):
    with urllib.request.urlopen(URL, timeout=60) as response:
        archive = response.read(ARCHIVE_LIMIT + 1)
    if len(archive) > ARCHIVE_LIMIT or hashlib.sha256(archive).hexdigest() != SHA256:
        raise RuntimeError("The pinned Windows release verifier failed its checksum")
    # Copy fixed filenames only; never extract archive-supplied paths.
    with zipfile.ZipFile(io.BytesIO(archive)) as source:
        (payload / "gh.exe").write_bytes(source.read("bin/gh.exe"))
        (payload / "GITHUB-CLI-LICENSE.txt").write_bytes(source.read("LICENSE"))
