"""Opt-in CPU acceptance for a real clip, with no installed state or engine."""

import asyncio
import base64
import os
import socket
import subprocess
import tempfile
from pathlib import Path

import httpx

from controlplane import adapters
from controlplane.api import create_app
from scripts.stable_llama import resolve_cpu, verified_download

REPOSITORY = "ggml-org/SmolVLM2-256M-Video-Instruct-GGUF"
REVISION = "a48f519adb9e5a5f262e3a5004fb9a88fcfca54e"
FIXTURES = {
    "SmolVLM2-256M-Video-Instruct-Q8_0.gguf": "ab12ad7a42e2ed0e72e7f8136d0f71b190797f0c9834f0036c714ffb7b6617ed",
    "mmproj-SmolVLM2-256M-Video-Instruct-Q8_0.gguf": "05d5751132244a6ebd64cba9b34898c0d874b2cb78159d758e1d4da3aad91581",
}


async def verify(tmp_path):
    binary, release = resolve_cpu(tmp_path)
    for name, checksum in FIXTURES.items():
        verified_download(
            f"https://huggingface.co/{REPOSITORY}/resolve/{REVISION}/{name}",
            tmp_path / name,
            checksum,
        )
    weights, projector = [tmp_path / name for name in FIXTURES]
    clip = tmp_path / "clip.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=red:s=64x64:r=4:d=1",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-threads",
            "1",
            str(clip),
        ],
        check=True,
        timeout=20,
    )

    app = create_app(tmp_path / "registry")
    store, manager = app.state.store, app.state.manager
    manager.host = {"gpus": [], "ram_total_mib": 8192, "ram_available_mib": 6144}
    runtime = {
        "id": "runtime",
        "name": "Official stable llama.cpp CPU",
        "executable": str(binary),
        "execution_kind": "native",
        "engine": "llama.cpp",
        "env": {},
        "trust": True,
    }
    runtime["capabilities"] = await adapters.probe(runtime)
    assert release["commit"][:7] in runtime["capabilities"]["version"]
    store.put("runtime", runtime)
    store.put("artifact", adapters.inspect_artifact(weights) | {"id": "weights"})
    config = {
        "mmproj": str(projector),
        "ctx-size": 8192,
        "threads": 4,
        "parallel": 1,
        "gpu-layers": 0,
    }
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    profile = {
        "artifact_id": "weights",
        "runtime_id": "runtime",
        "config": config,
        "raw_args": [],
        "catalog": {},
    }
    store.put(
        "deployment",
        profile
        | {
            "id": "a",
            "name": "Stable video test",
            "alias": "a",
            "gpu": None,
            "residency": "on-demand",
            "state": "STOPPED",
            "enabled": True,
            "port": port,
            "priority": 50,
            "idle_timeout": 60,
            "allow_eviction": False,
            "queue_timeout": 90,
            "allow_uncertain": True,
            "reservation_mib": 2048,
            "reservation_active": 0,
            "profile_snapshot": profile,
        },
    )
    video = base64.b64encode(clip.read_bytes()).decode()
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:

            async def modalities():
                rows = (await client.get("/v1/models")).json()["data"]
                row = next(entry for entry in rows if entry["id"] == "a")
                return row.get("architecture", {}).get("input_modalities", [])

            assert "video" not in await modalities()
            response = await client.post(
                "/v1/chat/completions",
                json={
                    "model": "a",
                    "max_tokens": 5,
                    "temperature": 0,
                    "messages": [
                        {
                            "role": "user",
                            "content": [
                                {"type": "input_video", "input_video": {"data": video}},
                                {
                                    "type": "text",
                                    "text": "What color fills the clip? Answer with one word.",
                                },
                            ],
                        }
                    ],
                },
            )
            assert response.status_code == 200, response.text
            assert "red" in response.json()["choices"][0]["message"]["content"].lower()
            assert set(await modalities()) == {"text", "image", "video"}
            print(
                f"{release['stable']} ({release['commit'][:12]}): real video completed and advertised only when loaded"
            )
    finally:
        await manager.close()


def main():
    if os.getenv("CI"):
        raise SystemExit(
            "Use check_stable_engine for CI; real inference is local only."
        )
    with tempfile.TemporaryDirectory(prefix="menagerie-stable-video-") as raw:
        root = Path(raw)
        home = root / "home"
        home.mkdir()
        os.environ.update(
            {
                "HOME": str(home),
                "XDG_CONFIG_HOME": str(home / "config"),
                "XDG_CACHE_HOME": str(home / "cache"),
                "XDG_DATA_HOME": str(home / "data"),
            }
        )
        asyncio.run(verify(root))


if __name__ == "__main__":
    main()
