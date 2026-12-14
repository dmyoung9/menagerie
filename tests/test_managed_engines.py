import asyncio
import hashlib
import io
import tarfile
import threading
from types import SimpleNamespace

import httpx
import pytest

from controlplane import adapters, host
from controlplane import managed_engines as engines
from controlplane.api import create_app
from controlplane.jobs import Jobs
from controlplane.store import Store


def asset(name, content=b"binary"):
    return {
        "name": name,
        "browser_download_url": "https://example.test/" + name,
        "digest": "sha256:" + hashlib.sha256(content).hexdigest(),
        "size": len(content),
    }


def test_release_selection_skips_marker_release_and_requires_cuda_libraries():
    cuda = asset("llama-b123-bin-ubuntu-cuda-12.8-x64.tar.gz")
    cpu = asset("llama-b123-bin-ubuntu-x64.tar.gz")
    releases = [
        {"tag_name": "v1", "assets": [asset("nightly-tag.txt")]},
        {"tag_name": "b123", "prerelease": True, "assets": [cuda, cpu]},
    ]
    assert [
        r["backend"] for r in engines.release_recipes("llama.cpp", releases, "x86_64")
    ] == ["cpu"]
    releases[1]["assets"].append(asset("cudart-" + cuda["name"]))
    recipes = engines.release_recipes("llama.cpp", releases, "x86_64")
    assert recipes[0]["version"] == "b123"
    assert len(recipes[0]["assets"]) == 2
    assert engines.release_recipes("llama.cpp", releases, "unsupported") == []
    cpu.pop("digest")
    assert len(engines.release_recipes("llama.cpp", releases, "x86_64")) == 1


def test_prism_release_selection_keeps_shared_protocol_and_fork_assets():
    cuda = asset("llama-prism-b12128-d7b2896-bin-linux-cuda-12.8-x64.tar.gz")
    cpu = asset("llama-prism-b12128-d7b2896-bin-ubuntu-x64.tar.gz")
    releases = [
        {"tag_name": "prism-b10831-9d9efea", "assets": []},
        {"tag_name": "prism-b12128-d7b2896", "assets": [cpu, cuda]},
    ]
    recipes = {
        r["backend"]: r for r in engines.release_recipes("prism", releases, "x86_64")
    }
    assert set(recipes) == {"cuda", "cpu"}
    prism = recipes["cuda"]
    assert prism["engine"] == "llama.cpp"
    assert prism["source"] == "prism"
    assert prism["repository"] == "PrismML-Eng/llama.cpp"
    assert prism["version"] == "prism-b12128-d7b2896"
    # Prism links CUDA statically on Linux and publishes no cudart companion.
    assert len(prism["assets"]) == 1
    assert "CUDA 12.8" in prism["requirements"]
    assert recipes["cpu"]["assets"][0]["url"].endswith(cpu["name"])


def test_prism_source_ignores_upstream_and_unknown_tags():
    upstream = asset("llama-b12128-bin-ubuntu-cuda-12.8-x64.tar.gz")
    releases = [
        {"tag_name": "b12128", "prerelease": True, "assets": [upstream]},
        {
            "tag_name": "prism-b12128",
            "assets": [asset("llama-prism-b12128-bin-ubuntu-x64.tar.gz")],
        },
    ]
    assert engines.release_recipes("prism", releases, "x86_64") == []


def archive(name="bin/llama-server", link=None):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w:gz") as tar:
        entry = tarfile.TarInfo(name)
        content = b"#!/bin/sh\necho 'test-engine --ctx-size --parallel'\n"
        entry.mode = 0o755
        if link:
            entry.type, entry.linkname = tarfile.SYMTYPE, link
        else:
            entry.size = len(content)
        tar.addfile(entry, None if link else io.BytesIO(content))
    return output.getvalue()


@pytest.mark.parametrize(
    "name,link", [("../escape", None), ("bin/link", "/tmp/outside")]
)
def test_archive_rejects_path_and_link_escapes(tmp_path, name, link):
    path = tmp_path / "test.tar.gz"
    path.write_bytes(archive(name, link))
    with pytest.raises(tarfile.FilterError):
        engines.unpack(path, tmp_path / "engine")
    assert not (tmp_path / "escape").exists()


@pytest.mark.asyncio
async def test_vllm_probe_reads_full_serve_help(tmp_path):
    executable = tmp_path / "vllm"
    executable.write_text(
        '#!/bin/sh\nif [ "$1" = serve ] && [ "$2" = --help=all ]; then\n echo "--max-model-len --gpu-memory-utilization"\nelse\n echo "--help --version"\nfi\n'
    )
    executable.chmod(0o700)
    result = await adapters.probe(
        {
            "engine": "vllm",
            "execution_kind": "native",
            "executable": str(executable),
            "trust": True,
        }
    )
    assert "max-model-len" in result["flags"]
    assert "gpu-memory-utilization" in result["flags"]


@pytest.mark.asyncio
async def test_install_verifies_probes_and_preserves_existing_install(
    tmp_path, monkeypatch
):
    store = Store(tmp_path)
    content = archive()
    recipe = {
        "id": "test-recipe",
        "engine": "llama.cpp",
        "version": "test",
        "backend": "cpu",
        "kind": "archive",
        "assets": [
            {
                "url": "https://example.test/engine.tar.gz",
                "size": len(content),
                "sha256": hashlib.sha256(content).hexdigest(),
            }
        ],
    }
    store.put("engine_recipe", recipe)
    progress = []
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda request: httpx.Response(200, content=content)
        )
    ) as client:
        jobs = SimpleNamespace(
            store=store,
            manager=SimpleNamespace(client=client),
            progress=lambda *args: progress.append(args),
        )
        loop = asyncio.get_running_loop()
        entered = asyncio.Event()
        release = threading.Event()
        unpack = engines.unpack

        def paused_unpack(archive_path, root):
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(3), "Extraction blocked the progress reader"
            return unpack(archive_path, root)

        monkeypatch.setattr(engines, "unpack", paused_unpack)
        install = asyncio.create_task(engines.install(jobs, "job", recipe["id"]))
        try:
            await asyncio.wait_for(entered.wait(), timeout=2)
            assert progress[-1] == ("job", "Verified SHA-256; extracting engine")
            assert not install.done()
        finally:
            release.set()
        runtime = await install
        assert progress[0] == (
            "job",
            "Downloading",
            {"done_bytes": 0, "total_bytes": len(content)},
        )
        assert progress[1][2]["done_bytes"] == len(content)
        assert progress[1][2]["total_bytes"] == len(content)
        assert progress[2] == ("job", "Verified SHA-256; extracting engine")
        assert "ctx-size" in runtime["capabilities"]["flags"]
        assert runtime["managed"]["recipe_id"] == recipe["id"]
        with pytest.raises(FileExistsError):
            await engines.install(jobs, "job", recipe["id"])
        assert (tmp_path / "engines/test-recipe/bin/llama-server").exists()
        engines.remove(store, runtime)
        store.delete("runtime", runtime["id"])
        assert not (tmp_path / "engines/test-recipe").exists()
        recipe["assets"][0]["sha256"] = "0" * 64
        store.put("engine_recipe", recipe)
        with pytest.raises(ValueError, match="verification"):
            await engines.install(jobs, "job", recipe["id"])
        assert not (tmp_path / "engines/test-recipe").exists()


@pytest.mark.asyncio
async def test_install_records_fork_provenance_under_the_shared_protocol(tmp_path):
    store = Store(tmp_path)
    content = archive()
    recipe = {
        "id": "prism-recipe",
        "engine": "llama.cpp",
        "source": "prism",
        "source_name": "llama.cpp · Prism",
        "repository": "PrismML-Eng/llama.cpp",
        "version": "prism-b12128-d7b2896",
        "backend": "cuda",
        "kind": "archive",
        "assets": [
            {
                "url": "https://example.test/prism.tar.gz",
                "size": len(content),
                "sha256": hashlib.sha256(content).hexdigest(),
            }
        ],
    }
    store.put("engine_recipe", recipe)
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda request: httpx.Response(200, content=content)
        )
    ) as client:
        jobs = SimpleNamespace(
            store=store,
            manager=SimpleNamespace(client=client),
            progress=lambda *args: None,
        )
        runtime = await engines.install(jobs, "job", recipe["id"])
    assert runtime["engine"] == "llama.cpp"
    assert runtime["fork_url"] == "https://github.com/PrismML-Eng/llama.cpp"
    assert runtime["managed"]["source"] == "prism"
    assert runtime["name"].startswith("llama.cpp · Prism prism-b12128-d7b2896")


def test_source_build_preflight_rejects_toolkits_that_cannot_target_the_gpu(
    tmp_path, monkeypatch
):
    jobs = Jobs(SimpleNamespace(store=Store(tmp_path)))
    source = {
        "engine": "llama.cpp",
        "url": "https://example.test/llama.cpp",
        "commit": "a" * 40,
    }
    monkeypatch.setattr(host, "gpu_capabilities", lambda: [(12, 0)])
    monkeypatch.setattr(host, "cuda_toolkit", lambda: None)
    with pytest.raises(ValueError, match="nvcc"):
        jobs.install_plan(source)
    monkeypatch.setattr(host, "cuda_toolkit", lambda: (12, 0))
    with pytest.raises(ValueError, match="12.8"):
        jobs.install_plan(source)
    monkeypatch.setattr(host, "cuda_toolkit", lambda: (12, 8))
    plan = jobs.install_plan(source)
    joined = [" ".join(command) for command in plan["commands"]]
    assert any("submodule update --init --recursive" in c for c in joined)
    assert any("-DCMAKE_CUDA_ARCHITECTURES=120" in c for c in joined)
    assert plan["toolchain"] == {"cuda": "12.8", "architectures": ["120"]}


def test_cuda_host_probes_parse_toolkit_and_compute_capability_output():
    assert host.cuda_release("Cuda compilation tools, release 12.8, V12.8.61") == (
        12,
        8,
    )
    assert host.cuda_release("command not found") is None
    assert host.compute_capabilities("12.0\n8.6\n") == [(8, 6), (12, 0)]
    assert host.compute_capabilities("") == []


@pytest.mark.asyncio
async def test_install_job_keeps_recipe_identity_and_allows_retry_after_failure(
    tmp_path, monkeypatch
):
    app = create_app(tmp_path)
    store = app.state.store
    for recipe in ("first-cuda", "first-cpu"):
        store.put(
            "engine_recipe", {"id": recipe, "engine": "llama.cpp", "version": "test"}
        )
    releases = {key: asyncio.Event() for key in ("first-cuda", "first-cpu")}
    attempts = []

    async def install(_jobs, job_id, recipe_id):
        attempts.append((job_id, recipe_id))
        await releases[recipe_id].wait()
        raise ValueError("Driver unavailable")

    monkeypatch.setattr(engines, "install", install)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        client.headers["X-Menagerie-Token"] = (await client.get("/api/status")).json()[
            "csrf_token"
        ]

        async def submit(recipe):
            response = await client.post(
                "/api/engines/install", json={"recipe_id": recipe}
            )
            assert response.status_code == 200
            return response.json()

        try:
            first = await submit("first-cuda")
            assert first["engine_recipe_id"] == "first-cuda"
            assert (await submit("first-cuda"))["id"] == first["id"]
            unrelated = await submit("first-cpu")
            assert unrelated["id"] != first["id"]
            releases["first-cuda"].set()
            async with asyncio.timeout(2):
                while store.get("job", first["id"])["state"] != "FAILED":
                    await asyncio.sleep(0)
            failed = store.get("job", first["id"])
            assert failed["engine_recipe_id"] == "first-cuda"
            assert failed["error"] == "Driver unavailable"
            assert store.get("job", unrelated["id"])["state"] == "RUNNING"
            retry = await submit("first-cuda")
            assert retry["id"] != first["id"]
            assert retry["engine_recipe_id"] == "first-cuda"
        finally:
            for event in releases.values():
                event.set()
            await asyncio.gather(*app.state.manager.tasks)
            await app.state.manager.client.aclose()

    assert [recipe_id for _, recipe_id in attempts].count("first-cuda") == 2
    assert not store.list("runtime")
    assert not store.list("artifact")


def release(tag, files=(), *, prerelease=False):
    return {
        "tag_name": tag,
        "assets": list(files),
        "draft": False,
        "prerelease": prerelease,
    }


@pytest.mark.parametrize("same_commit", [True, False])
async def test_discover_verifies_official_stable_pointer_without_rewriting_recipe_id(
    tmp_path, monkeypatch, same_commit
):
    monkeypatch.setattr(engines.platform, "system", lambda: "Linux")
    monkeypatch.setattr(engines.platform, "machine", lambda: "x86_64")
    store = Store(tmp_path)
    source = engines.engine_catalog.source("llama.cpp")
    monkeypatch.setattr(engines.engine_catalog, "SOURCES", [source])
    base = "/repos/ggml-org/llama.cpp"
    pointer_url = (
        "https://github.com/ggml-org/llama.cpp/releases/download/v1.2.3/nightly-tag.txt"
    )
    pointer = asset("nightly-tag.txt", b"b123\n") | {
        "browser_download_url": pointer_url
    }
    cpu = asset("llama-b123-bin-ubuntu-x64.tar.gz")
    # A broken CUDA variant must not draw in an older build.
    archive = release(
        "b123",
        [cpu, asset("llama-b123-bin-ubuntu-cuda-12.8-x64.tar.gz")],
        prerelease=True,
    )
    expected = engines.release_recipes(source, [archive], "x86_64")[0]
    expected_id = engines.identity(expected)
    requests = []

    def upstream(request):
        path = request.url.path
        requests.append(path)
        if str(request.url) == pointer_url:
            return httpx.Response(200, content=b"b123\n")
        replies = {
            base + "/releases/latest": release("v1.2.3", [pointer]),
            base + "/commits/v1.2.3": {"sha": "a" * 40},
            base + "/commits/b123": {"sha": ("a" if same_commit else "b") * 40},
            base + "/releases/tags/b123": archive,
        }
        return httpx.Response(200, json=replies[path])

    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
        builds = (await engines.catalog(client, store))["engines"][0]
    if same_commit:
        assert builds["releases"] == [
            expected | {"id": expected_id, "stable_version": "v1.2.3"}
        ]
        persisted = store.get("engine_recipe", expected_id)
        assert "stable_version" not in persisted
        assert {k: persisted[k] for k in expected} == expected
        assert base + "/releases/tags/b123" in requests
    else:
        assert builds["releases"] == []
        assert "does not match" in builds["note"]
        assert base + "/releases/tags/b123" not in requests
    assert base + "/releases" not in requests


async def test_prism_refresh_offers_new_stable_only_without_switching_installs(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(engines.platform, "system", lambda: "Linux")
    monkeypatch.setattr(engines.platform, "machine", lambda: "x86_64")
    source = engines.engine_catalog.source("prism")
    monkeypatch.setattr(engines.engine_catalog, "SOURCES", [source])
    store = Store(tmp_path)
    old_tag = "prism-b1-abc"
    new_tag = "prism-b2-def"
    current = old_tag
    old = {"id": "installed-prism", "version": old_tag}
    saved = store.put("runtime", old)

    def upstream(request):
        assert request.url.path == "/repos/PrismML-Eng/llama.cpp/releases/latest"
        return httpx.Response(
            200,
            json=release(
                current,
                [
                    asset(f"llama-{current}-bin-ubuntu-x64.tar.gz"),
                ],
            ),
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
        first = (await engines.catalog(client, store))["engines"][0]["releases"]
        current = new_tag
        updated = (await engines.catalog(client, store))["engines"][0]["releases"]
    assert [recipe["version"] for recipe in first] == [old_tag]
    assert [recipe["version"] for recipe in updated] == [new_tag]
    assert store.list("runtime") == [saved]
    assert store.get("engine_recipe", first[0]["id"])["version"] == old_tag


async def test_stable_discovery_does_not_fall_back_to_previews(tmp_path, monkeypatch):
    monkeypatch.setattr(engines.platform, "system", lambda: "Linux")
    monkeypatch.setattr(engines.platform, "machine", lambda: "x86_64")
    source = engines.engine_catalog.source("prism")
    monkeypatch.setattr(engines.engine_catalog, "SOURCES", [source])

    def upstream(request):
        assert request.url.path.endswith("/releases/latest")
        return httpx.Response(200, json=release("prism-b123-abc", prerelease=True))

    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
        result = await engines.catalog(client, Store(tmp_path))
    assert result["engines"][0]["releases"] == []
    assert "No published stable release" in result["engines"][0]["note"]


@pytest.mark.parametrize(
    "state,compatible",
    [
        ("STOPPED", True),
        ("STOPPED", False),
        ("READY", True),
    ],
)
async def test_engine_update_replaces_stopped_install_without_changing_references(
    tmp_path, monkeypatch, state, compatible
):
    from test_controlplane import port, seed

    app = create_app(tmp_path)
    store, manager = app.state.store, app.state.manager
    await seed(store, tmp_path)
    old_id, new_id = "1" * 64, "2" * 64
    original = store.get("runtime", "runtime")
    original_path = tmp_path / "engines" / old_id
    original_path.mkdir(parents=True)
    old = store.put(
        "runtime",
        original
        | {
            "version": "b123",
            "managed": {
                "source": "llama.cpp",
                "backend": "cpu",
                "recipe_id": old_id,
                "root": str(original_path),
            },
        },
    )
    deployed = store.get("deployment", "a")
    if not compatible:
        deployed["profile_snapshot"]["config"] = {"removed-feature": True}
    deployed = store.put("deployment", deployed | {"state": state, "port": port()})
    content = archive()
    store.put(
        "engine_recipe",
        {
            "id": new_id,
            "engine": "llama.cpp",
            "source": "llama.cpp",
            "version": "b124",
            "backend": "cpu",
            "kind": "archive",
            "assets": [
                {
                    "url": "https://example.test/archive",
                    "size": len(content),
                    "sha256": hashlib.sha256(content).hexdigest(),
                }
            ],
        },
    )
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: httpx.Response(200, content=content))
    ) as assets:
        monkeypatch.setattr(manager, "client", assets)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as api:
            api.headers["X-Menagerie-Token"] = (await api.get("/api/status")).json()[
                "csrf_token"
            ]
            implicit = await api.post(
                "/api/engines/install", json={"recipe_id": new_id}
            )
            assert implicit.status_code == 400
            reply = await api.post(
                "/api/engines/install",
                json={"recipe_id": new_id, "replace_engine_id": "runtime"},
            )
            if state == "READY":
                assert reply.status_code == 400 and "Stop deployments" in reply.text
            else:
                assert reply.status_code == 200, reply.text
                job_id = reply.json()["id"]
                async with asyncio.timeout(5):
                    while store.get("job", job_id)["state"] in {"QUEUED", "RUNNING"}:
                        await asyncio.sleep(0.01)
                assert store.get("job", job_id)["state"] == (
                    "SUCCEEDED" if compatible else "FAILED"
                )
    assert len(store.list("runtime")) == 1
    assert store.get("deployment", "a") == deployed
    engine = store.get("runtime", "runtime")
    if state == "STOPPED" and compatible:
        assert engine["version"] == "b124"
        assert engine["managed"]["previous_recipe_id"] == old_id
        assert original_path.is_dir()
    else:
        assert engine == old
        assert not (tmp_path / "engines" / new_id).exists()
