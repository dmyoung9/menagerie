"""Versioned user-space engine installs from upstream release assets."""

import asyncio
import contextlib
import hashlib
import platform
import re
import shutil
import sys
import tarfile
import time
import zipfile
from pathlib import Path, PurePosixPath

from . import adapters, engine_catalog, host
from .store import identity


def _fill(template, values):
    """Substitute declared placeholders without raising on a source typo."""
    return re.sub(
        r"\{(\w+)\}",
        lambda match: str(values.get(match.group(1), match.group(0))),
        template,
    )


def repository_url(repository):
    """Turn a GitHub owner/repo slug into the provenance URL we record."""
    if not repository or "://" in repository:
        return repository
    return "https://github.com/" + repository


def release_recipes(source, releases, machine, system="Linux"):
    """Select concrete assets for a source; never the moving GitHub /latest URL.

    ``source`` is a declared source dictionary or its id, so upstream and fork
    builds share one selection path. Patterns match the exact release tag, and
    a build whose required runtime companion is absent is not offered.
    """
    if isinstance(source, str):
        source = engine_catalog.source(source)
    arch = engine_catalog.ARCHITECTURES.get((machine or "").lower())
    if not source or source.get("install") != "release" or not arch:
        return []
    target = source["systems"].get(system) or {}
    if arch not in target.get("arches", list(engine_catalog.ARCHITECTURES.values())):
        return []
    tags = re.compile(source.get("tags") or r".+")
    recipes = {}
    order = {}
    for release in releases:
        tag = release.get("tag_name", "")
        if release.get("draft") or not tags.fullmatch(tag):
            continue
        if release.get("prerelease") and not source.get("prerelease"):
            continue
        assets = release.get("assets", [])
        for spec in target.get("assets", []):
            backend = spec["backend"]
            if backend in recipes:
                continue
            pattern = re.compile(
                spec["pattern"]
                .replace("{tag}", re.escape(tag))
                .replace("{arch}", re.escape(arch))
            )
            matched = None
            for asset in assets:
                match = pattern.fullmatch(asset["name"])
                if match:
                    matched = asset, match
                    break
            if matched is None:
                continue
            chosen, match = matched
            selected = [chosen]
            if spec.get("companion"):
                wanted = _fill(
                    spec["companion"],
                    {
                        "name": chosen["name"],
                        "tag": tag,
                        "arch": arch,
                        **match.groupdict(),
                    },
                )
                companion = next((a for a in assets if a["name"] == wanted), None)
                if not companion:
                    continue
                selected.append(companion)
            if any(
                not re.fullmatch(r"sha256:[0-9a-f]{64}", a.get("digest") or "")
                for a in selected
            ):
                continue
            cuda = match.groupdict().get("cuda")
            if backend == "cuda":
                requirements = (
                    f"{system}; CUDA {cuda} runtime; NVIDIA driver compatible "
                    "with it; installed executable probe required"
                    if cuda
                    else f"{system}; NVIDIA driver compatible with the selected "
                    "CUDA build; installed executable probe required"
                )
            else:
                requirements = f"{system} CPU"
            recipes[backend] = {
                "engine": source["protocol"],
                "source": source["id"],
                "source_name": source["name"],
                "repository": source.get("repository"),
                "version": tag,
                "backend": backend,
                "kind": "archive",
                "system": system,
                "archive_format": target["archive_format"],
                "assets": [
                    {
                        "url": a["browser_download_url"],
                        "sha256": a["digest"][7:],
                        "size": a["size"],
                    }
                    for a in selected
                ],
                "requirements": requirements,
            }
            # Present builds in the order upstream published them.
            order[backend] = assets.index(chosen)
    return [recipes[backend] for backend in sorted(recipes, key=order.get)]


async def exact_share_recipe(client, store, source_id, version, backend, recipe_id):
    """Resolve only a catalog build; share data never supplies a URL or command."""
    system = platform.system()
    # Older links only bind to the original platform's recipe fingerprint.
    if source_id is None:
        if not re.fullmatch(r"[a-f0-9]{64}", str(recipe_id or "")):
            raise ValueError("This link does not identify a managed engine build")
        try:
            recipe = store.get("engine_recipe", recipe_id)
        except KeyError:
            await catalog(client, store)
            try:
                recipe = store.get("engine_recipe", recipe_id)
            except KeyError:
                raise ValueError(
                    "This older link has no matching build on this platform"
                ) from None
        if (
            recipe.get("engine") != "llama.cpp"
            or recipe.get("system", "Linux") != system
            or (version and version != recipe["version"])
            or (backend and backend != recipe["backend"])
        ):
            raise ValueError("This older link has no matching build on this platform")
        return recipe

    item = engine_catalog.source(source_id)
    if (
        not item
        or item["protocol"] != "llama.cpp"
        or system not in item["systems"]
        or not isinstance(version, str)
        or not re.fullmatch(item["tags"], version)
        or not isinstance(backend, str)
    ):
        raise ValueError("No matching managed engine build is supported here")
    response = await client.get(
        f"https://api.github.com/repos/{item['repository']}/releases/tags/{version}",
        timeout=30,
    )
    response.raise_for_status()
    release = response.json()
    if release.get("tag_name") != version:
        raise ValueError("Engine release did not resolve to the requested version")
    candidates = [
        recipe
        for recipe in release_recipes(item, [release], platform.machine(), system)
        if recipe["backend"] == backend
    ]
    if len(candidates) != 1:
        raise ValueError(
            "No checksummed build matches the shared engine on this platform"
        )
    recipe = candidates[0]
    recipe["id"] = identity(recipe)
    store.put("engine_recipe", recipe, historical=False)
    return recipe


async def stable_release(client, item, machine, system):
    """Return one published stable release's recipes, never older fallbacks."""
    api = f"https://api.github.com/repos/{item['repository']}"

    async def get(path):
        response = await client.get(api + path, timeout=30)
        response.raise_for_status()
        return response.json()

    release = await get("/releases/latest")
    tag = release.get("tag_name", "")
    if (
        release.get("draft") is not False
        or release.get("prerelease") is not False
        or not re.fullmatch(item.get("stable_tags", item["tags"]), tag)
    ):
        raise ValueError("No published stable release found for this engine.")

    recipes = release_recipes(item, [release], machine, system)
    pointer = item.get("stable_pointer")
    if recipes or not pointer:
        return tag, recipes

    # Upstream llama.cpp can publish a small stable release with a pointer
    # to the numbered binary rather than repeating the archives under vX.Y.Z.
    assets = [a for a in release["assets"] if a.get("name") == pointer]
    if not assets:
        return tag, []
    url = f"https://github.com/{item['repository']}/releases/download/{tag}/{pointer}"
    sha = re.fullmatch(r"sha256:([0-9a-f]{64})", assets[0].get("digest") or "")
    if (
        len(assets) != 1
        or assets[0].get("browser_download_url") != url
        or sha is None
        or not 0 < assets[0].get("size", 0) <= 128
    ):
        raise ValueError("The stable release’s build reference could not be verified.")
    async with client.stream("GET", url, timeout=30, follow_redirects=True) as response:
        response.raise_for_status()
        content = bytearray()
        async for chunk in response.aiter_bytes():
            content.extend(chunk)
            if len(content) > 128:
                raise ValueError("The stable release’s build reference is too large.")
    if hashlib.sha256(content).hexdigest() != sha[1]:
        raise ValueError("The stable release’s build reference failed verification.")
    binary_tag = content.decode("ascii").strip()
    if not re.fullmatch(r"b\d+", binary_tag):
        raise ValueError("The stable release did not identify a valid numbered build.")
    stable_commit, binary_commit = await asyncio.gather(
        get("/commits/" + tag), get("/commits/" + binary_tag)
    )
    stable_sha = stable_commit.get("sha", "")
    if not re.fullmatch(r"[a-f0-9]{40}", stable_sha) or (
        stable_sha != binary_commit.get("sha")
    ):
        raise ValueError(
            "The numbered build does not match the stable release’s commit."
        )
    archive = await get("/releases/tags/" + binary_tag)
    if archive.get("tag_name") != binary_tag or archive.get("draft") is not False:
        raise ValueError("The stable release’s numbered build was not found.")
    return tag, release_recipes(item, [archive], machine, system)


async def catalog(client, store):
    system = platform.system()
    if system not in {"Linux", "Windows"}:
        return {
            "engines": [],
            "note": "Managed engines support Linux and Windows x64. Register an existing engine on other platforms.",
        }

    async def discover(item):
        try:
            stable_version = None
            if item.get("install") == "pypi":
                response = await client.get(
                    "https://pypi.org/pypi/"
                    + item.get("package", item["id"])
                    + "/json",
                    timeout=30,
                )
                response.raise_for_status()
                version = response.json()["info"]["version"]
                if not re.fullmatch(r"\d+\.\d+\.\d+(?:\.post\d+)?", version):
                    raise ValueError("No stable vLLM release found")
                recipes = [
                    {
                        "engine": item["protocol"],
                        "source": item["id"],
                        "source_name": item["name"],
                        "repository": item.get("repository"),
                        "version": version,
                        "backend": "cuda",
                        "kind": "venv",
                        "requirements": "Linux NVIDIA GPU; compatible driver and Python wheel. Isolated environment; several GB download.",
                    }
                ]
            else:
                stable_version, recipes = await stable_release(
                    client, item, platform.machine(), system
                )
            for recipe in recipes:
                recipe["id"] = identity(recipe)
                store.put("engine_recipe", recipe, historical=False)
            return {
                "id": item["id"],
                "name": item["name"],
                "description": item["description"],
                "protocol": item["protocol"],
                "repository": item.get("repository"),
                # The display label is not part of the immutable recipe or
                # persisted installed ID; existing older links retain identity.
                "releases": [
                    recipe | {"stable_version": stable_version or recipe["version"]}
                    for recipe in recipes
                ],
                "note": ""
                if recipes
                else "No checksummed build for this platform in the latest stable release.",
            }
        except (ValueError, KeyError, OSError) as exc:
            return _unavailable(item, str(exc))
        except Exception as exc:
            # One unavailable supplier must not hide the other engines.
            return _unavailable(item, f"Release discovery failed: {exc}")

    supported = [item for item in engine_catalog.SOURCES if system in item["systems"]]
    return {"engines": await asyncio.gather(*(discover(e) for e in supported))}


def _unavailable(item, note):
    return {
        "id": item["id"],
        "name": item["name"],
        "description": item["description"],
        "protocol": item["protocol"],
        "repository": item.get("repository"),
        "releases": [],
        "note": note,
    }


def unpack(archive, destination):
    if zipfile.is_zipfile(archive):
        with zipfile.ZipFile(archive) as bundle:
            members = bundle.infolist()
            if sum(m.file_size for m in members) > 12 * 1024**3 or len(members) > 20000:
                raise ValueError("Engine archive exceeds extraction limits")
            seen = set()
            for member in members:
                # ZipInfo.filename is normalized/truncated by Python on some
                # hosts. Validate the original archive spelling, including NULs.
                name = member.orig_filename
                parts = PurePosixPath(name).parts
                if (
                    not parts
                    or name.startswith("/")
                    or "\\" in name
                    or re.search(r'[\x00-\x1f<>"|?*]', name)
                    or any(
                        p in {".", ".."}
                        or ":" in p
                        or p.endswith((" ", "."))
                        or re.fullmatch(
                            r"(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?", p, re.I
                        )
                        for p in parts
                    )
                    or (member.external_attr >> 16) & 0o170000 == 0o120000
                ):
                    raise ValueError("Unsafe Windows engine archive member")
                key = "/".join(parts).casefold()
                target = destination.joinpath(*parts)
                if key in seen or (
                    target.exists() and not (member.is_dir() and target.is_dir())
                ):
                    raise ValueError("Engine archive contains colliding paths")
                seen.add(key)
            bundle.extractall(destination)
        return
    with tarfile.open(archive, "r:gz") as bundle:
        members = bundle.getmembers()
        if sum(m.size for m in members) > 12 * 1024**3:
            raise ValueError("Engine archive exceeds the 12 GiB extraction limit")
        # data_filter rejects escapes, special files and links outside destination.
        bundle.extractall(destination, members=members, filter="data")


def _family(recipe):
    return recipe.get("source") or recipe["engine"], recipe["backend"]


def matching_install(store, recipe, replace_id=None):
    matches = [
        r
        for r in store.list("runtime")
        if isinstance(r.get("managed"), dict)
        and (r["managed"].get("source") or r["engine"], r["managed"].get("backend"))
        == _family(recipe)
    ]
    if len(matches) > 1:
        raise ValueError(
            "More than one managed engine matches; remove duplicates before updating"
        )
    old = matches[0] if matches else None
    if replace_id is not None and (old is None or old["id"] != replace_id):
        raise ValueError("The engine selected for update no longer matches this build")
    if old and old["managed"]["recipe_id"] != recipe["id"]:
        if replace_id is None:
            raise ValueError(
                "This engine is installed; use Install update to replace it"
            )
        if not _newer(recipe["version"], old.get("version", "")):
            raise ValueError("The selected build is not a newer comparable release")
    return old


def _newer(target, current):
    for pattern in (
        r"((?:prism-)?b)(\d+)(?:-[0-9a-f]+)?",
        r"(v?)(\d+)\.(\d+)\.(\d+)(?:\.post(\d+))?",
    ):
        a, b = re.fullmatch(pattern, target), re.fullmatch(pattern, current or "")
        if a and b and a[1] == b[1]:
            return tuple(int(v or 0) for v in a.groups()[1:]) > tuple(
                int(v or 0) for v in b.groups()[1:]
            )
    return False


def check_dependents(manager, engine_id, candidate=None):
    store = manager.store
    for group in store.list("deployment_set"):
        if group.get("runtime_id") == engine_id and group.get("engine_pool"):
            if candidate and not candidate["capabilities"].get("mechanisms", {}).get(
                "router"
            ):
                raise ValueError(
                    "The new engine does not support the existing shared runtime"
                )
    for deployment in store.list("deployment"):
        applied = deployment.get("profile_snapshot") or deployment
        if engine_id not in (applied.get("runtime_id"), deployment.get("runtime_id")):
            continue
        if (
            deployment.get("state") not in {"STOPPED", "FAILED"}
            or deployment.get("pid")
            or manager.inflight.get(deployment["id"], 0)
            or deployment["id"] in manager.processes
            or any(
                member in manager.processes
                for member in manager.unit(deployment["id"])["member_ids"]
            )
        ):
            raise ValueError("Stop deployments using this engine before updating it")
        if candidate:
            for profile in (applied, deployment):
                if profile.get("runtime_id") != engine_id:
                    continue
                artifact = store.get("artifact", profile["artifact_id"])
                errors = adapters.validate_profile(profile, artifact, candidate)
                if errors:
                    raise ValueError(f"{deployment['name']}: " + "; ".join(errors))


def _publish_new(store, recipe, runtime):
    if matching_install(store, recipe) is not None:
        raise ValueError("An engine in this family was installed in the meantime")
    return store.put("runtime", runtime)


async def _publish_install(jobs, recipe, runtime, old, replace_id):
    async with jobs.manager.lock:
        current = matching_install(jobs.store, recipe, replace_id)
        if current["revision"] != old["revision"]:
            raise ValueError("The installed engine changed; check for updates again")
        check_dependents(jobs.manager, old["id"], runtime)
        runtime["id"] = old["id"]
        runtime["managed"]["previous_recipe_id"] = old["managed"]["recipe_id"]
        return jobs.store.put("runtime", runtime, expected=old["revision"])


async def install(jobs, ident, recipe_id, *, replace_id=None):
    recipe = jobs.store.get("engine_recipe", recipe_id)
    if recipe.get("system", "Linux") != platform.system():
        raise ValueError(
            "Engine recipe targets a different operating system; refresh the engine catalog"
        )
    old = matching_install(jobs.store, recipe, replace_id)
    if old and old["managed"]["recipe_id"] == recipe_id:
        if replace_id:
            return old
        raise FileExistsError("This engine build is already installed")
    if old:
        check_dependents(jobs.manager, old["id"])
    root = jobs.store.root / "engines" / recipe_id
    root.parent.mkdir(parents=True, exist_ok=True)
    install_lock = host.lock_file(root.parent / (recipe_id + ".lock"))
    pending = root / ".menagerie-install"
    fingerprint = identity({k: v for k, v in recipe.items() if k != "revision"})
    try:
        # Only a provably incomplete, unregistered install may be retried in
        # place. Completed installations and unfamiliar directories are retained.
        if (
            root.is_dir()
            and not root.is_symlink()
            and pending.is_file()
            and pending.read_text(encoding="utf-8") == fingerprint
            and not any(
                r.get("managed", {}).get("root") == str(root)
                for r in jobs.store.list("runtime")
            )
        ):
            shutil.rmtree(root)
        root.mkdir()
    except BaseException:
        install_lock.close()
        raise
    try:
        pending.write_text(fingerprint, encoding="utf-8")
        if recipe["kind"] == "archive":
            for index, asset in enumerate(recipe["assets"]):
                archive = (
                    root / f"download-{index}.{recipe.get('archive_format', 'tar.gz')}"
                )
                digest, received = hashlib.sha256(), 0
                phase = "Downloading"
                if len(recipe["assets"]) > 1:
                    phase += f" archive {index + 1} of {len(recipe['assets'])}"
                started = last_update = time.monotonic()
                jobs.progress(
                    ident, phase, {"done_bytes": 0, "total_bytes": asset["size"]}
                )
                async with jobs.manager.client.stream(
                    "GET", asset["url"], follow_redirects=True, timeout=120
                ) as response:
                    response.raise_for_status()
                    with archive.open("xb") as output:
                        async for block in response.aiter_bytes(1024 * 1024):
                            received += len(block)
                            if received > asset["size"]:
                                raise ValueError(
                                    "Engine download exceeds published asset size"
                                )
                            output.write(block)
                            digest.update(block)
                            now = time.monotonic()
                            if now - last_update >= 0.35 or received == asset["size"]:
                                elapsed = now - started
                                jobs.progress(
                                    ident,
                                    phase,
                                    {
                                        "done_bytes": received,
                                        "total_bytes": asset["size"],
                                        "rate_bytes_per_second": received / elapsed
                                        if elapsed >= 0.35
                                        else None,
                                    },
                                )
                                last_update = now
                if received != asset["size"] or digest.hexdigest() != asset["sha256"]:
                    raise ValueError("Engine download failed SHA-256/size verification")
                jobs.progress(ident, "Verified SHA-256; extracting engine")
                # Archive extraction can take seconds. Keep the dashboard and
                # progress reads responsive, but never clean a tree still being
                # written by the extraction thread.
                extraction = asyncio.create_task(
                    asyncio.to_thread(unpack, archive, root)
                )
                try:
                    await asyncio.shield(extraction)
                except asyncio.CancelledError:
                    while not extraction.done():
                        try:
                            await asyncio.shield(extraction)
                        except asyncio.CancelledError:
                            continue
                        except Exception:
                            break
                    if not extraction.cancelled():
                        extraction.exception()
                    raise
                archive.unlink()
            windows = platform.system() == "Windows"
            binaries = list(
                root.rglob("llama-server.exe" if windows else "llama-server")
            )
            if len(binaries) != 1:
                raise ValueError("Release must contain exactly one llama-server")
            executable = binaries[0]
            if not windows:
                executable.chmod(executable.stat().st_mode | 0o100)
            libraries = sorted(
                {str(p.parent) for p in root.rglob("*.so*") if p.is_file()}
            )
            env = (
                {"LD_LIBRARY_PATH": ":".join(libraries)}
                if libraries and not windows
                else {}
            )
        else:
            jobs.progress(ident, "Creating isolated vLLM environment")
            await adapters.command(
                [sys.executable, "-m", "venv", str(root)], timeout=120
            )
            jobs.progress(
                ident,
                f"Installing vLLM {recipe['version']} and binary dependencies; this can take several minutes",
            )
            await adapters.command(
                [
                    str(root / "bin/python"),
                    "-m",
                    "pip",
                    "--isolated",
                    "install",
                    "--index-url",
                    "https://pypi.org/simple",
                    "--only-binary=:all:",
                    "--disable-pip-version-check",
                    "--no-cache-dir",
                    f"vllm=={recipe['version']}",
                ],
                timeout=3600,
            )
            executable, env = root / "bin/vllm", {}
        jobs.progress(ident, "Checking installed engine")
        env |= {
            "HF_HOME": str(jobs.store.root / "cache/huggingface"),
            "XDG_CACHE_HOME": str(jobs.store.root / "cache"),
        }
        if recipe["engine"] == "vllm":
            env |= {
                "TRITON_CACHE_DIR": str(jobs.store.root / "cache/triton"),
                "CUDA_CACHE_PATH": str(jobs.store.root / "cache/cuda"),
                "VLLM_CACHE_ROOT": str(jobs.store.root / "cache/vllm"),
            }
        runtime = {
            "id": "managed-" + recipe_id[:32],
            "name": f"{recipe.get('source_name') or recipe['engine']} {recipe['version']} · {recipe['backend']}",
            "engine": recipe["engine"],
            "version": recipe["version"],
            "fork_url": repository_url(recipe.get("repository")),
            "execution_kind": "native",
            "executable": str(executable),
            "env": env,
            "trust": True,
            "command_template": [],
            "managed": {
                "root": str(root),
                "recipe_id": recipe_id,
                "source": recipe.get("source") or recipe["engine"],
                "backend": recipe["backend"],
                "dll_dirs": sorted({str(p.parent) for p in root.rglob("*.dll")})
                if platform.system() == "Windows"
                else [],
            },
        }
        runtime["capabilities"] = await adapters.probe(runtime)
        saved = (
            await _publish_install(jobs, recipe, runtime, old, replace_id)
            if old
            else _publish_new(jobs.store, recipe, runtime)
        )
        with contextlib.suppress(OSError):
            pending.unlink()
        if old:
            with contextlib.suppress(OSError, ValueError, RuntimeError):
                _prune_backup(jobs.store, old["managed"].get("previous_recipe_id"))
        return saved
    except BaseException:
        shutil.rmtree(root)
        raise
    finally:
        install_lock.close()


def _prune_backup(store, recipe_id):
    # Previous builds are not registered. Keep one rollback copy; only clean a
    # recognized managed directory with no registered engine using its files.
    if not isinstance(recipe_id, str) or not re.fullmatch(r"[a-f0-9]{64}", recipe_id):
        return
    parent = store.root / "engines"
    path = parent / recipe_id
    if (
        path.is_symlink()
        or not path.is_dir()
        or path.resolve().parent != parent.resolve()
    ):
        return
    if any(
        r.get("executable")
        and Path(r["executable"]).resolve().is_relative_to(path.resolve())
        for r in store.list("runtime")
    ):
        return
    with contextlib.suppress(OSError):
        shutil.rmtree(path)


def remove(store, runtime):
    managed = runtime.get("managed")
    if not managed:
        raise ValueError("Only Menagerie-managed engine files can be removed")
    root = Path(managed["root"])
    expected = store.root / "engines" / managed["recipe_id"]
    if (
        root != expected
        or root.is_symlink()
        or root.resolve().parent != (store.root / "engines").resolve()
    ):
        raise ValueError("Engine installation path does not match its managed location")
    if any(
        r["id"] != runtime["id"]
        and Path(r["executable"]).resolve().is_relative_to(root.resolve())
        for r in store.list("runtime")
    ):
        raise ValueError("Another registered engine still uses this installation")
    if root.exists():
        shutil.rmtree(root)
    _prune_backup(store, managed.get("previous_recipe_id"))
