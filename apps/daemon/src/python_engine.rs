//! Install from a node-approved, offline wheel set. Never run a resolver
//! against the network or accept package names, URLs, or argv from a request.

use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

use menagerie_core::engine_catalog::{
    AssetRecipe, Backend, CudaSupport, EngineRecipe, EngineSourceId, Platform,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::runtime_probe::run_command_until_cancelled;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lock {
    version: String,
    platform: String,
    cuda: String,
    wheels: Vec<Wheel>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Wheel {
    name: String,
    size: u64,
    sha256: String,
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid node-approved vLLM wheel set",
    )
}

pub(crate) fn recipe(
    root: &Path,
    platform: Platform,
    cuda: CudaSupport,
) -> io::Result<Option<EngineRecipe>> {
    if !matches!(platform, Platform::LinuxX64 | Platform::LinuxArm64) {
        return Ok(None);
    }
    let path = root.join("manifest.json");
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !meta.is_file() || fs::canonicalize(&path)? != path || meta.len() > 128 * 1024 {
        return Err(invalid());
    }
    let lock: Lock =
        serde_json::from_reader(File::open(path)?.take(128 * 1024 + 1)).map_err(|_| invalid())?;
    if lock.platform != platform.target() {
        return Ok(None);
    }
    let supported = match lock.cuda.as_str() {
        "12" => cuda.runtime_12,
        "13" => cuda.runtime_13,
        _ => return Err(invalid()),
    };
    if !supported {
        return Ok(None);
    }
    if lock.wheels.is_empty()
        || lock.wheels.len() > 256
        || lock.version.is_empty()
        || lock.version.len() > 96
        || !lock
            .version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+'))
    {
        return Err(invalid());
    }
    let expected = format!("vllm-{}-", lock.version);
    let mut unique = BTreeSet::new();
    let mut main = 0;
    let mut installers = 0;
    let mut total = 0_u64;
    let mut assets = Vec::new();
    for wheel in lock.wheels {
        if !wheel.name.ends_with(".whl")
            || !wheel.name.as_bytes()[0].is_ascii_alphanumeric()
            || wheel.name.len() > 220
            || !wheel
                .name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'+'))
            || !unique.insert(wheel.name.to_ascii_lowercase())
            || wheel.size == 0
        {
            return Err(invalid());
        }
        total = total.saturating_add(wheel.size);
        if total > 24 * 1024 * 1024 * 1024 {
            return Err(invalid());
        }
        if wheel.name.to_ascii_lowercase().starts_with("vllm-") {
            if !wheel.name.starts_with(&expected) {
                return Err(invalid());
            }
            main += 1;
        }
        if wheel.name.to_ascii_lowercase().starts_with("pip-") {
            if !is_installer(&wheel.name) {
                return Err(invalid());
            }
            installers += 1;
        }
        assets.push(AssetRecipe {
            name: wheel.name,
            url: String::new(),
            size: wheel.size,
            sha256: crate::engine_manager::parse_digest(&wheel.sha256)?.0,
        });
    }
    if main != 1 || installers != 1 {
        return Err(invalid());
    }
    assets.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(Some(EngineRecipe {
        source: EngineSourceId::Vllm,
        engine_family: "vllm",
        release: lock.version,
        platform,
        backend: Backend::Cuda,
        archive_format: "wheelhouse",
        requirements: format!(
            "{}; CUDA {}; node-approved wheel set; local Python with venv",
            platform.target(),
            lock.cuda
        ),
        assets,
    }))
}

fn is_installer(name: &str) -> bool {
    name.starts_with("pip-") && name.ends_with("-py3-none-any.whl")
}

pub(crate) fn stage_wheels(
    root: &Path,
    staging: &Path,
    recipe: &EngineRecipe,
    cancelled: &tokio::sync::watch::Receiver<bool>,
) -> io::Result<()> {
    let wheel_dir = staging.join("wheels");
    fs::create_dir(&wheel_dir)?;
    let mut lock = File::create(staging.join("requirements.txt"))?;
    for asset in &recipe.assets {
        let source = root.join(&asset.name);
        let meta = fs::symlink_metadata(&source)?;
        if !meta.is_file() || meta.len() != asset.size || fs::canonicalize(&source)? != source {
            return Err(invalid());
        }
        let mut input = File::open(source)?.take(asset.size + 1);
        let destination = wheel_dir.join(&asset.name);
        let mut output = File::create_new(&destination)?;
        let mut digest = Sha256::new();
        let mut size = 0;
        let mut buffer = [0; 64 * 1024];
        loop {
            if *cancelled.borrow() {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "installation cancelled",
                ));
            }
            let read = input.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            size += read as u64;
            digest.update(&buffer[..read]);
            output.write_all(&buffer[..read])?;
        }
        if size != asset.size || <[u8; 32]>::from(digest.finalize()) != asset.sha256 {
            return Err(invalid());
        }
        drop(output);
        crate::engine_install::validate_wheel(&destination)?;
        if !is_installer(&asset.name) {
            writeln!(
                lock,
                "./wheels/{} --hash={}",
                asset.name,
                crate::engine_catalog::sha256_text(&asset.sha256)
            )?;
        }
    }
    Ok(())
}

pub(crate) async fn install(
    staging: &Path,
    recipe: &EngineRecipe,
    cancelled: &mut tokio::sync::watch::Receiver<bool>,
) -> io::Result<()> {
    let environment = staging.join("python-env");
    let installer = recipe
        .assets
        .iter()
        .find(|asset| is_installer(&asset.name))
        .ok_or_else(invalid)?;
    let installer = staging.join("wheels").join(&installer.name);
    let command = |python: &Path| {
        let mut process = tokio::process::Command::new(python);
        process
            .current_dir(staging)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", staging)
            .env("PIP_CONFIG_FILE", "/dev/null")
            .args(["-I", "-B"]);
        process
    };
    let mut venv = command(Path::new("/usr/bin/python3"));
    venv.args(["-m", "venv", "--without-pip", "--copies", "python-env"]);
    run_command_until_cancelled(venv, Duration::from_secs(30), Some(cancelled)).await?;
    // CPython's Linux venv may create lib64 -> lib. No package input can
    // contribute links to an activated tree.
    let lib64 = environment.join("lib64");
    if fs::read_link(&lib64).ok().as_deref() == Some(Path::new("lib")) {
        fs::remove_file(lib64)?;
    }
    let python = environment.join("bin/python");
    let pip = || {
        let mut process = command(&python);
        process.args(["-c", "import runpy, sys; sys.path.insert(0, sys.argv.pop(1)); runpy.run_module('pip', run_name='__main__', alter_sys=True)"])
            .arg(&installer);
        process
    };
    let mut install = pip();
    install.args([
        "install",
        "--no-index",
        "--no-deps",
        "--only-binary=:all:",
        "--require-hashes",
        "--no-compile",
        "--no-cache-dir",
        "--disable-pip-version-check",
        "--no-input",
        "-r",
        "requirements.txt",
    ]);
    run_command_until_cancelled(install, Duration::from_secs(15 * 60), Some(cancelled)).await?;
    let mut check = pip();
    check.args(["check", "--disable-pip-version-check"]);
    run_command_until_cancelled(check, Duration::from_secs(60), Some(cancelled)).await?;
    let mut verify = command(&python);
    verify.args(["-c", "from importlib.metadata import version; import sys; sys.exit(version('vllm') != sys.argv[1])", &recipe.release]);
    run_command_until_cancelled(verify, Duration::from_secs(30), Some(cancelled)).await?;
    fs::remove_dir_all(staging.join("wheels"))?;
    fs::remove_file(staging.join("requirements.txt"))?;
    write_launcher(staging.join("menagerie-vllm"))
}

fn write_launcher(path: PathBuf) -> io::Result<()> {
    // `pip` console scripts contain an absolute staging path. Use a fixed
    // relocatable launcher after the build directory is committed instead.
    fs::write(path, b"#!/bin/sh\nexec \"${0%/*}/python-env/bin/python\" -I -B -c 'from vllm.entrypoints.cli.main import main; main()' \"$@\"\n")
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::engine_manager::EngineManager;
    use std::io::Cursor;

    // The fixture stands in for pip, not for a real package install. It asserts
    // the options used for offline, hash-pinned, wheel-only installation.
    const PIP_FIXTURE: &str = r#"
import pathlib, sys, sysconfig, zipfile
args = sys.argv[1:]
if args[0] == "install":
    for option in ("--no-index", "--no-deps", "--require-hashes", "--only-binary=:all:"):
        assert option in args
    for line in pathlib.Path("requirements.txt").read_text().splitlines():
        wheel, digest = line.split()
        import hashlib
        assert "--hash=sha256:" + hashlib.sha256(pathlib.Path(wheel).read_bytes()).hexdigest() == digest
        with zipfile.ZipFile(wheel) as archive:
            archive.extractall(sysconfig.get_path("purelib"))
elif args[0] != "check":
    raise AssertionError(args)
"#;
    const VLLM_FIXTURE: &str = r#"
import sys
def main():
    if sys.argv[1:] == ["--version"]:
        print("fixture vLLM 1.0")
    elif sys.argv[1:] == ["serve", "--help=all"]:
        print("--reasoning-parser --default-chat-template-kwargs")
    else:
        raise AssertionError(sys.argv)
"#;

    fn wheel(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for &(name, contents) in entries {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(contents.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn fixture(root: &Path) -> PathBuf {
        fs::create_dir(root).unwrap();
        let artifacts = [
            (
                "pip-1.0-py3-none-any.whl",
                wheel(&[("pip/__init__.py", ""), ("pip/__main__.py", PIP_FIXTURE)]),
            ),
            (
                "vllm-1.0-py3-none-any.whl",
                wheel(&[
                    ("vllm/entrypoints/cli/main.py", VLLM_FIXTURE),
                    (
                        "vllm-1.0.dist-info/METADATA",
                        "Metadata-Version: 2.1\nName: vllm\nVersion: 1.0\n",
                    ),
                ]),
            ),
        ];
        let wheels: Vec<_> = artifacts.into_iter().map(|(name, bytes)| {
            fs::write(root.join(name), &bytes).unwrap();
            serde_json::json!({
                "name":name,"size":bytes.len(),
                "sha256": crate::engine_catalog::sha256_text(&Sha256::digest(&bytes).into()).trim_start_matches("sha256:")
            })
        }).collect();
        let path = root.join("manifest.json");
        fs::write(&path, serde_json::to_vec(&serde_json::json!({
            "version":"1.0", "platform":Platform::current().unwrap().target(), "cuda":"12", "wheels":wheels
        })).unwrap()).unwrap();
        path
    }

    #[tokio::test]
    async fn pinned_python_build_is_relocatable_and_fingerprints_installed_code() {
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap().join("engines");
        let manager = EngineManager::open(&root).unwrap();
        fixture(&root.join("wheelhouse"));
        let platform = Platform::current().unwrap();
        let recipes = manager
            .refresh(EngineSourceId::Vllm, platform, CudaSupport::default())
            .await
            .unwrap();
        assert!(
            recipes.is_empty(),
            "a wheel set is not evidence of a usable driver"
        );
        let recipes = manager
            .refresh(
                EngineSourceId::Vllm,
                platform,
                CudaSupport {
                    runtime_12: true,
                    runtime_13: false,
                },
            )
            .await
            .unwrap();
        let (recipe_id, _) = &recipes[0];
        let build = manager.install(recipe_id).await.unwrap();
        assert_eq!(build.version.as_deref(), Some("fixture vLLM 1.0\n"));
        let dir = root.join(build.directory());
        let result = crate::runtime_probe::probe(
            dir.join(&build.executable),
            menagerie_core::runtime_protocol::RuntimeProtocol::for_family(
                menagerie_core::runtime_protocol::RuntimeFamily::Vllm,
            ),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert!(result.flags.contains("reasoning-parser"));
        assert!(!dir.join("wheels").exists());
        assert_eq!(manager.integrity(&build.build_id).unwrap(), Some(true));
        let snapshot = manager
            .evidence("fixture-node", 1, &build.build_id)
            .unwrap()
            .unwrap();
        assert!(snapshot.is_advertised("reasoning_parser"));
        fs::write(dir.join("python-env/pyvenv.cfg"), "changed fixture\n").unwrap();
        assert_eq!(manager.integrity(&build.build_id).unwrap(), Some(false));
        let changed = manager
            .evidence("fixture-node", 1, &build.build_id)
            .unwrap()
            .unwrap();
        assert_ne!(snapshot.engine_build_id, changed.engine_build_id);
        assert!(!changed.is_advertised("reasoning_parser"));
        let repaired = manager.install(recipe_id).await.unwrap();
        assert_eq!(repaired.build_id, build.build_id);
        assert_ne!(repaired.directory(), build.directory());
        assert_eq!(manager.integrity(&build.build_id).unwrap(), Some(true));
    }

    #[test]
    fn modified_wheel_never_reaches_python() {
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        let wheelhouse = root.join("wheelhouse");
        fixture(&wheelhouse);
        let staged = root.join("stage");
        fs::create_dir(&staged).unwrap();
        let recipe = recipe(
            &wheelhouse,
            Platform::current().unwrap(),
            CudaSupport {
                runtime_12: true,
                runtime_13: false,
            },
        )
        .unwrap()
        .unwrap();
        let path = wheelhouse.join("vllm-1.0-py3-none-any.whl");
        let mut bytes = fs::read(&path).unwrap();
        bytes[0] ^= 1;
        fs::write(path, bytes).unwrap();
        let (_sender, cancelled) = tokio::sync::watch::channel(false);
        assert!(stage_wheels(&wheelhouse, &staged, &recipe, &cancelled).is_err());
        assert!(!staged.join("python-env").exists());
    }
}
