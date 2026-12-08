"""Optional curl data path; the Hub SDK still owns metadata, cache and retries."""

import contextlib
import shutil
import subprocess
from urllib.parse import urlsplit

from tqdm.auto import tqdm

_SAFE_HEADERS = {"accept", "accept-encoding", "authorization", "user-agent"}
_HEADER_LIMIT = 64 * 1024


def _quoted(value):
    if any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise ValueError("Invalid HTTP option")
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _config(url, headers, hub_origin):
    target = urlsplit(url)
    origin = urlsplit(hub_origin)
    local = target.hostname in {"127.0.0.1", "::1", "localhost"}
    if (
        (target.scheme != "https" and not (local and target.scheme == "http"))
        or not target.hostname
        or target.username is not None
    ):
        return None
    allowed = "https,http" if local and target.scheme == "http" else "https"
    config = [
        f"url = {_quoted(url)}",
        f"proto = ={allowed}",
        f"proto-redir = ={allowed}",
    ]
    for key, value in headers.items():
        name = key.lower()
        if name not in _SAFE_HEADERS:
            return None
        if name == "authorization" and (
            target.scheme != "https"
            or (target.scheme, target.netloc) != (origin.scheme, origin.netloc)
        ):
            # A signed CDN URL already contains its own authorization. Never
            # send the Hub credential to another origin, even as the first hop.
            continue
        if name == "accept-encoding":
            continue
        config.append(f"header = {_quoted(key + ': ' + value)}")
    config.append('header = "Accept-Encoding: identity"')
    payload = ("\n".join(config) + "\n").encode()
    return payload if len(payload) <= 16 * 1024 else None


def _successful_headers(pipe):
    """Skip redirect/informational headers, then require a full HTTP 200."""
    remaining = _HEADER_LIMIT
    for _ in range(8):
        row = pipe.readline(min(4096, remaining) + 1)
        parts = row.split(maxsplit=2)
        remaining -= len(row)
        if remaining <= 0 or len(parts) < 2 or not parts[0].startswith(b"HTTP/"):
            return False
        try:
            status = int(parts[1])
        except ValueError:
            return False
        while remaining > 0:
            row = pipe.readline(remaining + 1)
            remaining -= len(row)
            if row in {b"\r\n", b"\n"}:
                break
            if not row:
                return False
        if remaining <= 0:
            return False
        if status == 200:
            return True
        if not (100 <= status < 200 or 300 <= status < 400):
            return False
    return False


def get_file(url, sink, options, *, hub_origin, rate, chunk_size):
    """Return bytes accepted, or None when the SDK should start at byte zero.

    On an interrupted body, return its verified HTTP-prefix length so the
    SDK's normal Range retry can pick up at precisely that byte.
    """
    binary = shutil.which("curl")
    if not binary or options.get("resume_size") or options.get("_tqdm_bar"):
        return None
    try:
        payload = _config(url, options.get("headers") or {}, hub_origin)
    except ValueError:
        return None
    if payload is None:
        return None
    expected = options["expected_size"]
    # The signed URL and optional Hub credential go over stdin, not argv or
    # stderr. Do not read .curlrc or allow a redirect to a non-HTTP protocol.
    args = [
        binary,
        "--disable",
        "--config",
        "-",
        "--silent",
        "--fail",
        "--location",
        "--max-redirs",
        "4",
        "--include",
        "--suppress-connect-headers",
        "--connect-timeout",
        "12",
        "--speed-limit",
        "1024",
        "--speed-time",
        "30",
        "--limit-rate",
        str(rate),
        "--output",
        "-",
    ]
    try:
        process = subprocess.Popen(
            args,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
    except OSError:
        return None
    count = 0
    try:
        with contextlib.suppress(BrokenPipeError):
            process.stdin.write(payload)
            process.stdin.close()
        if not _successful_headers(process.stdout):
            return None
        progress_factory = options.get("tqdm_class") or tqdm
        with progress_factory(
            total=expected, unit="B", unit_scale=True, desc="Downloading model"
        ) as progress:
            while chunk := process.stdout.read(chunk_size):
                if count + len(chunk) > expected:
                    raise OSError("Model response exceeded the pinned file size")
                sink.write(chunk)
                count += len(chunk)
                progress.update(len(chunk))
                if callable(up := getattr(progress, "update_transfer", None)):
                    up(len(chunk))
        if process.wait(timeout=5) and count == expected:
            raise OSError("HTTP transfer did not finish cleanly")
        return count
    finally:
        if process.poll() is None:
            process.kill()
        process.wait()
        process.stdin.close()
        process.stdout.close()
