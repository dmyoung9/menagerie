import hashlib
import json

from controlplane import expert_activity, native_expert_sampler


def test_packaged_sampler_uses_stock_engine_and_falls_back_when_abi_changes(
    tmp_path, monkeypatch
):
    sampler = native_expert_sampler
    assets = tmp_path / "assets"
    assets.mkdir()
    engine = tmp_path / "engine"
    engine.mkdir()
    for name in ("llama-server", *sampler.ABI_LIBRARIES, "libcudart.so.12"):
        (engine / name).write_bytes(name.encode())
    shim = assets / "expert-capture.so"
    shim.write_bytes(b"fixture")
    (assets / "qualification.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "abi_files": {
                    name: hashlib.sha256(name.encode()).hexdigest()
                    for name in sampler.ABI_LIBRARIES
                },
                "sampler_sha256": hashlib.sha256(b"fixture").hexdigest(),
            }
        )
    )
    monkeypatch.setattr(sampler, "ASSETS", assets)
    monkeypatch.setattr(sampler.platform, "system", lambda: "Linux")
    monkeypatch.setattr(sampler.platform, "machine", lambda: "x86_64")
    runtime = {
        "engine": "llama.cpp",
        "execution_kind": "native",
        "trust": True,
        "executable": str(engine / "llama-server"),
        "version": "a different displayed version",
        "capabilities": {"flags": sorted(sampler.ROUTER_FLAGS)},
    }
    assert expert_activity.OPTION not in runtime["capabilities"]["flags"]
    augmented = sampler.with_capability(runtime)
    assert augmented["executable"] == runtime["executable"]
    assert augmented["capabilities"]["mechanisms"]["expert_activity"]
    assert "menagerie-expert-lfm2moe" in augmented["capabilities"]["flags"]
    assert sampler.environment(runtime, [], {}) == {}
    assert sampler.environment(runtime, ["bad,alias"], {}) == {}
    assert sampler.environment(runtime | {"trust": False}, ["model"], {}) == {}
    env = sampler.environment(runtime, ["first-model"], {})
    assert env[expert_activity.ALIASES_ENV] == "first-model"
    assert env["LD_PRELOAD"] == str(shim)
    assert env["M43_CUDA_BACKEND"] == str(engine / "libggml-cuda.so")
    (engine / "llama-server").write_bytes(b"refreshed executable, same CUDA ABI")
    assert sampler.environment(runtime, ["model"], {})["LD_PRELOAD"] == str(shim)
    (engine / "libggml-cuda.so").write_bytes(b"new hook implementation")
    assert sampler.with_capability(runtime) == runtime
    assert sampler.environment(runtime, ["model"], {}) == {}
