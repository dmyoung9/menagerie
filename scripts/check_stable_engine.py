"""Check the app's discovery contract against the official stable llama.cpp binary."""

import asyncio
import json
import tempfile
from pathlib import Path

from controlplane import adapters, capabilities
from scripts.stable_llama import resolve_cpu

# Only options the app uses as discovery gates, not a frozen copy of --help.
ROUTER = {"models-preset", "models-max", "models-autoload"}
VIDEO = {"mmproj", "video-fps"}


def check(binary, release):
    runtime = {
        "engine": "llama.cpp",
        "execution_kind": "native",
        "executable": str(binary),
        "env": {},
        "trust": True,
    }
    observed = asyncio.run(adapters.probe(runtime))
    if release["commit"][:7] not in observed["version"]:
        raise RuntimeError(
            "llama-server version does not match the resolved stable commit"
        )
    flags = set(observed["flags"])
    for name, required in (("routing", ROUTER), ("video setup", VIDEO)):
        missing = required - flags
        if missing:
            raise RuntimeError(
                f"Stable llama.cpp changed {name}: missing {sorted(missing)}"
            )
    if not observed["mechanisms"].get("router"):
        raise RuntimeError("Menagerie did not recognize stable llama.cpp as a router")
    video_capable_model = {
        "metadata": {"video_preprocessor_config": {"video_processor_type": "Synthetic"}}
    }
    evidence = capabilities.effective(
        video_capable_model, runtime | {"capabilities": observed}, {"config": {}}
    )
    if evidence["video_setup"] is not True:
        raise RuntimeError(
            "Menagerie failed to detect video setup on the stable engine"
        )
    if evidence["effective"]["input_video"]["status"] == "supported":
        raise RuntimeError(
            "An engine probe alone must not claim a loaded video deployment"
        )
    print(json.dumps(release | {"routing": True, "video_setup": True}, sort_keys=True))


def main():
    with tempfile.TemporaryDirectory(prefix="menagerie-stable-engine-") as work:
        check(*resolve_cpu(Path(work)))


if __name__ == "__main__":
    main()
