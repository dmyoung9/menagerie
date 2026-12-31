//! Node-local catalog, install, activation and rollback orchestration.

use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use crate::{
    engine_catalog::{discover, recipe_package_digest},
    engine_evidence::{CompanionFile, InstalledEngine, LocalEngineEvidenceProvider},
    engine_install::{download_verified_with_policy, extract_archive_into, verify_executable},
    engine_store::{EngineStore, InstalledBuild},
};
use menagerie_core::{
    engine_catalog::{CudaSupport, EngineRecipe, EngineSourceId, Platform},
    engine_evidence::{EngineEvidenceProvider, Sha256Digest},
    runtime_protocol::{RuntimeFamily, RuntimeProtocol},
};
use serde::{Deserialize, Serialize};
use sha2::Digest;

const PROBE_TIMEOUT: Duration = Duration::from_secs(45);
const JOBS_FILE: &str = "engine-install-jobs.json";
const MAX_JOBS_FILE: u64 = 2 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InstallJobState {
    Queued,
    Running,
    Cancelling,
    Succeeded,
    Failed,
    Cancelled,
}

impl InstallJobState {
    fn active(&self) -> bool {
        matches!(self, Self::Queued | Self::Running | Self::Cancelling)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct InstallJob {
    pub id: String,
    pub recipe_id: String,
    pub created_ms: u64,
    pub state: InstallJobState,
    pub build_id: Option<String>,
    pub error: Option<String>,
}

pub struct EngineManager {
    store: EngineStore,
    client: reqwest::Client,
    recipes: Mutex<BTreeMap<String, EngineRecipe>>,
    install_lock: tokio::sync::Mutex<()>,
    jobs_path: PathBuf,
    jobs: Mutex<BTreeMap<String, InstallJob>>,
    cancellations: Mutex<BTreeMap<String, tokio::sync::watch::Sender<bool>>>,
}

pub async fn cuda_support(platform: Platform) -> CudaSupport {
    let output = crate::runtime_probe::run(
        Path::new("nvidia-smi"),
        &["--query-gpu=driver_version", "--format=csv,noheader"],
        Duration::from_secs(5),
    )
    .await;
    let Ok(output) = output else {
        return CudaSupport::default();
    };
    output
        .lines()
        .filter_map(parse_driver_version)
        .min()
        .map_or_else(CudaSupport::default, |version| {
            CudaSupport::from_driver(platform, version)
        })
}

fn parse_driver_version(value: &str) -> Option<(u32, u32, u32)> {
    let value = value.trim();
    let mut parts = value.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next().map_or(Some(0), |part| part.parse().ok())?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

pub(crate) fn parse_digest(value: &str) -> io::Result<Sha256Digest> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(io::Error::other("invalid installed engine digest"));
    }
    let mut digest = [0; 32];
    for (index, byte) in digest.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16)
            .map_err(|_| io::Error::other("invalid installed engine digest"))?;
    }
    Ok(Sha256Digest(digest))
}

impl EngineManager {
    pub fn open(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref();
        fs::create_dir_all(root)?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 5 {
                    return attempt.error("engine release redirect limit reached");
                }
                if crate::engine_install::validate_response_url(attempt.url(), false).is_err() {
                    return attempt.error("engine release redirect left approved asset hosts");
                }
                attempt.follow()
            }))
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|error| io::Error::other(format!("engine HTTP client: {error}")))?;
        let store = EngineStore::open(root)?;
        let jobs_path = store.root().join(JOBS_FILE);
        let mut jobs = load_jobs(&jobs_path)?;
        let mut changed = false;
        for job in jobs.values_mut().filter(|job| job.state.active()) {
            job.state = InstallJobState::Failed;
            job.error = Some("installation interrupted by daemon restart".into());
            changed = true;
        }
        let manager = Self {
            store,
            client,
            recipes: Mutex::default(),
            install_lock: tokio::sync::Mutex::new(()),
            jobs_path,
            jobs: Mutex::new(jobs),
            cancellations: Mutex::default(),
        };
        if changed {
            manager.persist_current_jobs()?;
        }
        Ok(manager)
    }

    pub async fn refresh(
        &self,
        source: EngineSourceId,
        platform: Platform,
        cuda: CudaSupport,
    ) -> io::Result<Vec<(String, EngineRecipe)>> {
        let recipes = if source == EngineSourceId::Vllm {
            crate::python_engine::recipe(&self.store_root().join("wheelhouse"), platform, cuda)?
                .into_iter()
                .collect()
        } else {
            discover(&self.client, source, platform, cuda).await?
        };
        let mut cached = self
            .recipes
            .lock()
            .map_err(|_| io::Error::other("engine catalog lock poisoned"))?;
        cached.retain(|_, recipe| recipe.source != source);
        let recipes = recipes
            .into_iter()
            .map(|recipe| (recipe_id(&recipe), recipe))
            .collect::<Vec<_>>();
        for (id, recipe) in &recipes {
            cached.insert(id.clone(), recipe.clone());
        }
        Ok(recipes)
    }

    /// Installs only an exact recipe from this node's latest successful
    /// catalog refresh. Caller-provided URLs or digests are never accepted.
    pub async fn install(&self, recipe_id: &str) -> io::Result<InstalledBuild> {
        let (_cancel, receiver) = tokio::sync::watch::channel(false);
        self.install_recipe(self.recipe(recipe_id)?, false, receiver)
            .await
    }

    fn recipe(&self, id: &str) -> io::Result<EngineRecipe> {
        self.recipes
            .lock()
            .map_err(|_| io::Error::other("engine catalog lock poisoned"))?
            .get(id)
            .cloned()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "engine recipe not found"))
    }

    pub fn start_install(self: &Arc<Self>, recipe_id: &str) -> io::Result<InstallJob> {
        self.start_install_with_policy(recipe_id, false)
    }

    fn start_install_with_policy(
        self: &Arc<Self>,
        recipe_id: &str,
        allow_loopback_http: bool,
    ) -> io::Result<InstallJob> {
        let recipe = self.recipe(recipe_id)?;
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| io::Error::other("engine job lock poisoned"))?;
        if let Some(existing) = jobs
            .values()
            .find(|job| job.recipe_id == recipe_id && job.state.active())
        {
            return Ok(existing.clone());
        }
        let previous = jobs.clone();
        if jobs.len() >= 256 {
            let oldest = jobs
                .values()
                .filter(|job| !job.state.active())
                .min_by_key(|job| job.created_ms)
                .map(|job| job.id.clone());
            let Some(oldest) = oldest else {
                return Err(io::Error::other("engine install job limit reached"));
            };
            jobs.remove(&oldest);
        }
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| io::Error::other("random source unavailable"))?;
        let job = InstallJob {
            id: format!("engine-install-{}", hex(&random)),
            recipe_id: recipe_id.into(),
            created_ms: time::OffsetDateTime::now_utc()
                .unix_timestamp_nanos()
                .max(0) as u64
                / 1_000_000,
            state: InstallJobState::Queued,
            build_id: None,
            error: None,
        };
        jobs.insert(job.id.clone(), job.clone());
        if let Err(error) = self.persist_jobs(&jobs) {
            *jobs = previous;
            return Err(error);
        }
        let (cancel, cancelled) = tokio::sync::watch::channel(false);
        self.cancellations
            .lock()
            .map_err(|_| io::Error::other("engine cancellation lock poisoned"))?
            .insert(job.id.clone(), cancel);
        drop(jobs);
        let manager = self.clone();
        let id = job.id.clone();
        tokio::spawn(async move {
            let _ = manager.set_job_state(&id, InstallJobState::Running, None, None);
            let result = manager
                .install_recipe(recipe, allow_loopback_http, cancelled)
                .await;
            match result {
                Ok(build) => {
                    let _ = manager.set_job_state(
                        &id,
                        InstallJobState::Succeeded,
                        Some(build.build_id),
                        None,
                    );
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {
                    let _ = manager.set_job_state(
                        &id,
                        InstallJobState::Cancelled,
                        None,
                        Some("installation cancelled".into()),
                    );
                }
                Err(_) => {
                    let _ = manager.set_job_state(
                        &id,
                        InstallJobState::Failed,
                        None,
                        Some("download, archive verification, or executable probe failed".into()),
                    );
                }
            }
            if let Ok(mut cancellations) = manager.cancellations.lock() {
                cancellations.remove(&id);
            }
        });
        Ok(job)
    }

    pub fn job(&self, id: &str) -> io::Result<Option<InstallJob>> {
        Ok(self
            .jobs
            .lock()
            .map_err(|_| io::Error::other("engine job lock poisoned"))?
            .get(id)
            .cloned())
    }

    pub fn install_jobs(&self) -> io::Result<Vec<InstallJob>> {
        Ok(self
            .jobs
            .lock()
            .map_err(|_| io::Error::other("engine job lock poisoned"))?
            .values()
            .cloned()
            .collect())
    }

    pub fn cancel_install(&self, id: &str) -> io::Result<Option<InstallJob>> {
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| io::Error::other("engine job lock poisoned"))?;
        let Some(job) = jobs.get_mut(id) else {
            return Ok(None);
        };
        if !job.state.active() {
            return Ok(Some(job.clone()));
        }
        let cancellations = self
            .cancellations
            .lock()
            .map_err(|_| io::Error::other("engine cancellation lock poisoned"))?;
        let Some(cancel) = cancellations.get(id) else {
            return Ok(Some(job.clone()));
        };
        job.state = InstallJobState::Cancelling;
        let result = job.clone();
        cancel.send_replace(true);
        self.persist_jobs(&jobs)?;
        Ok(Some(result))
    }

    fn set_job_state(
        &self,
        id: &str,
        state: InstallJobState,
        build_id: Option<String>,
        error: Option<String>,
    ) -> io::Result<()> {
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| io::Error::other("engine job lock poisoned"))?;
        let job = jobs
            .get_mut(id)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "engine install job missing"))?;
        if job.state == InstallJobState::Cancelling && state == InstallJobState::Running {
            return Ok(());
        }
        job.state = state;
        job.build_id = build_id;
        job.error = error;
        self.persist_jobs(&jobs)
    }

    fn persist_current_jobs(&self) -> io::Result<()> {
        let jobs = self
            .jobs
            .lock()
            .map_err(|_| io::Error::other("engine job lock poisoned"))?;
        self.persist_jobs(&jobs)
    }

    fn persist_jobs(&self, jobs: &BTreeMap<String, InstallJob>) -> io::Result<()> {
        let bytes = serde_json::to_vec(jobs)
            .map_err(|_| io::Error::other("could not encode engine install jobs"))?;
        if bytes.len() as u64 > MAX_JOBS_FILE {
            return Err(io::Error::other("engine install job history exceeds limit"));
        }
        let mut random = [0; 8];
        getrandom::fill(&mut random).map_err(|_| io::Error::other("random source unavailable"))?;
        let temp = self
            .jobs_path
            .with_file_name(format!(".engine-jobs-{}.tmp", hex(&random)));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        let result = (|| {
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, &self.jobs_path)?;
            crate::engine_store::sync_directory(self.store_root())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }

    #[cfg(all(test, unix))]
    async fn install_with_test_policy(
        &self,
        recipe_id: &str,
        allow_loopback_http: bool,
    ) -> io::Result<InstalledBuild> {
        let (_cancel, receiver) = tokio::sync::watch::channel(false);
        self.install_recipe(self.recipe(recipe_id)?, allow_loopback_http, receiver)
            .await
    }

    async fn install_recipe(
        &self,
        recipe: EngineRecipe,
        allow_loopback_http: bool,
        mut cancelled: tokio::sync::watch::Receiver<bool>,
    ) -> io::Result<InstalledBuild> {
        let _install = tokio::select! {
            biased;
            _ = cancelled.wait_for(|value| *value) => return Err(cancelled_install()),
            lock = self.install_lock.lock() => lock,
        };
        let package_sha256 = recipe_package_digest(&recipe);
        if let Some(build) = self.store.reuse(&recipe, &package_sha256)? {
            return Ok(build);
        }
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| io::Error::other("random source unavailable"))?;
        let staging_root = self.store_root().join(format!(".stage-{}", hex(&random)));
        fs::create_dir(&staging_root)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&staging_root, fs::Permissions::from_mode(0o700))?;
        }
        let staging = Arc::new(StagingDirectory {
            path: staging_root.clone(),
            committed: AtomicBool::new(false),
        });
        if recipe.source == EngineSourceId::Vllm {
            let wheelhouse = self.store_root().join("wheelhouse");
            let destination = staging_root.clone();
            let locked_recipe = recipe.clone();
            let worker_guard = staging.clone();
            let copying_cancelled = cancelled.clone();
            let copied = tokio::task::spawn_blocking(move || {
                let result = crate::python_engine::stage_wheels(
                    &wheelhouse,
                    &destination,
                    &locked_recipe,
                    &copying_cancelled,
                );
                drop(worker_guard);
                result
            })
            .await;
            if *cancelled.borrow() {
                return Err(cancelled_install());
            }
            copied.map_err(|_| io::Error::other("wheel verification worker failed"))??;
            let installed =
                crate::python_engine::install(&staging_root, &recipe, &mut cancelled).await;
            if *cancelled.borrow() {
                return Err(cancelled_install());
            }
            installed?;
        }
        for (index, asset) in recipe
            .assets
            .iter()
            .enumerate()
            .filter(|_| recipe.source != EngineSourceId::Vllm)
        {
            let archive = staging_root.join(format!("asset-{index}.{}", recipe.archive_format));
            tokio::select! {
                biased;
                _ = cancelled.wait_for(|value| *value) => return Err(cancelled_install()),
                result = download_verified_with_policy(&self.client, asset, &archive, allow_loopback_http) => result?,
            }
            let archive_path = archive.clone();
            let destination = staging_root.clone();
            let format = recipe.archive_format;
            let worker_guard = staging.clone();
            let extraction = tokio::task::spawn_blocking(move || {
                let result = extract_archive_into(&archive_path, &destination, format);
                drop(worker_guard);
                result
            })
            .await;
            // A blocking extractor cannot be dropped as a cancellation mechanism.
            // Wait for it to release its staging directory before recording cancellation.
            if *cancelled.borrow() {
                return Err(cancelled_install());
            }
            extraction.map_err(|_| io::Error::other("engine extraction worker failed"))??;
            fs::remove_file(archive)?;
        }
        let (runtime, executable) = runtime_details(&recipe)?;
        let verification = verify_executable(
            &staging_root,
            executable,
            RuntimeProtocol::for_family(runtime),
            PROBE_TIMEOUT,
        )
        .await;
        if *cancelled.borrow() {
            return Err(cancelled_install());
        }
        let verified = verification?;
        let build = self
            .store
            .commit_verified(&recipe, package_sha256, &staging_root, verified)?;
        staging.committed.store(true, Ordering::Release);
        Ok(build)
    }

    pub fn installed(&self) -> io::Result<Vec<InstalledBuild>> {
        self.store.list()
    }

    pub fn active(&self, family: &str) -> io::Result<Option<InstalledBuild>> {
        self.store.active(family)
    }

    pub fn get(&self, build_id: &str) -> io::Result<Option<InstalledBuild>> {
        self.store.get(build_id)
    }

    pub fn integrity(&self, build_id: &str) -> io::Result<Option<bool>> {
        self.store.integrity(build_id)
    }

    pub fn evidence(
        &self,
        node_id: &str,
        enrollment_generation: u64,
        build_id: &str,
    ) -> io::Result<Option<menagerie_core::engine_evidence::EngineEvidenceV1>> {
        let Some(build) = self.store.get(build_id)? else {
            return Ok(None);
        };
        let root = self.store_root().join(&build.build_id);
        // Do not follow substituted directory links outside the managed tree.
        for path in std::iter::once(root.join(&build.executable))
            .chain(build.companions.keys().map(|relative| root.join(relative)))
        {
            if fs::canonicalize(&path).ok().as_ref() != Some(&path) {
                return Ok(None);
            }
        }
        let package_sha256 = parse_digest(&build.package_sha256)?;
        let advertised_executable_sha256 = parse_digest(&build.executable_sha256)?;
        let mut companions = Vec::with_capacity(build.companions.len());
        let mut advertised_companion_sha256 = Vec::with_capacity(build.companions.len());
        for (relative, digest) in &build.companions {
            companions.push(CompanionFile {
                id: relative.clone(),
                path: root.join(relative),
            });
            advertised_companion_sha256.push(parse_digest(digest)?);
        }
        let provider = LocalEngineEvidenceProvider::new(InstalledEngine {
            node_id: node_id.into(),
            enrollment_generation,
            engine_family: build.engine_family,
            supplier: build.source,
            release: build.release,
            target_platform: build.platform,
            package_sha256,
            executable: root.join(build.executable),
            companions,
            advertised_executable_sha256,
            advertised_companion_sha256,
            advertised_mechanisms: build.advertised_mechanisms,
        });
        match provider.snapshot() {
            Ok(snapshot) => Ok(Some(snapshot)),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::InvalidData | io::ErrorKind::NotFound
                ) =>
            {
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    pub fn activate(&self, build_id: &str) -> io::Result<InstalledBuild> {
        self.store.activate(build_id)
    }

    pub fn rollback(&self, family: &str) -> io::Result<Option<InstalledBuild>> {
        self.store.rollback(family)
    }

    pub fn add_reference(&self, build_id: &str, owner: &str) -> io::Result<()> {
        self.store.add_reference(build_id, owner)
    }

    pub fn remove_reference(&self, build_id: &str, owner: &str) -> io::Result<()> {
        self.store.remove_reference(build_id, owner)
    }

    pub fn remove(&self, build_id: &str) -> io::Result<bool> {
        self.store.remove(build_id)
    }

    fn store_root(&self) -> &Path {
        self.store.root()
    }
}

fn cancelled_install() -> io::Error {
    io::Error::new(io::ErrorKind::Interrupted, "installation cancelled")
}

fn runtime_details(recipe: &EngineRecipe) -> io::Result<(RuntimeFamily, &'static str)> {
    match recipe.engine_family {
        "llama.cpp" => {
            let executable = if recipe.platform == Platform::WindowsX64 {
                "llama-server.exe"
            } else {
                "llama-server"
            };
            Ok((RuntimeFamily::LlamaCpp, executable))
        }
        "vllm" if recipe.source == EngineSourceId::Vllm => {
            Ok((RuntimeFamily::Vllm, "menagerie-vllm"))
        }
        _ => Err(io::Error::other("unsupported engine protocol family")),
    }
}

struct StagingDirectory {
    path: PathBuf,
    committed: AtomicBool,
}

impl Drop for StagingDirectory {
    fn drop(&mut self) {
        if !self.committed.load(Ordering::Acquire) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut result = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        result.push(HEX[(byte >> 4) as usize] as char);
        result.push(HEX[(byte & 0x0f) as usize] as char);
    }
    result
}

fn recipe_id(recipe: &EngineRecipe) -> String {
    let mut digest = sha2::Sha256::new();
    for part in [
        recipe.source.id().as_bytes(),
        recipe.release.as_bytes(),
        recipe.platform.target().as_bytes(),
        recipe.backend.id().as_bytes(),
        &recipe_package_digest(recipe),
    ] {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part);
    }
    format!("recipe-{}", hex(&digest.finalize()))
}

fn load_jobs(path: &Path) -> io::Result<BTreeMap<String, InstallJob>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(error) => return Err(error),
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > MAX_JOBS_FILE {
        return Err(io::Error::other("invalid engine install job file"));
    }
    let jobs: BTreeMap<String, InstallJob> = serde_json::from_slice(&fs::read(path)?)
        .map_err(|_| io::Error::other("invalid engine install job state"))?;
    if jobs.iter().any(|(id, job)| {
        id != &job.id
            || !id.starts_with("engine-install-")
            || id.len() != 47
            || !id[15..].bytes().all(|byte| byte.is_ascii_hexdigit())
            || !job.recipe_id.starts_with("recipe-")
            || job.recipe_id.len() != 71
            || !job.recipe_id[7..]
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
    }) {
        return Err(io::Error::other("invalid engine install job identifier"));
    }
    Ok(jobs)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use menagerie_core::engine_catalog::{AssetRecipe, Backend};
    use sha2::{Digest, Sha256};
    use std::net::SocketAddr;
    use tempfile::tempdir;

    #[test]
    fn parses_driver_versions_without_accepting_malformed_values() {
        assert_eq!(parse_driver_version("570.86.10"), Some((570, 86, 10)));
        assert_eq!(parse_driver_version("570.26"), Some((570, 26, 0)));
        assert_eq!(parse_driver_version("570.2x"), None);
        assert_eq!(parse_driver_version("  "), None);
    }

    async fn mock_asset(bytes: Vec<u8>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address: SocketAddr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                bytes.len()
            );
            tokio::io::AsyncWriteExt::write_all(&mut socket, response.as_bytes())
                .await
                .unwrap();
            tokio::io::AsyncWriteExt::write_all(&mut socket, &bytes)
                .await
                .unwrap();
        });
        format!("http://{address}/asset")
    }

    fn tar_with_script() -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut archive = tar::Builder::new(&mut bytes);
        let script = b"#!/bin/sh\necho '--fit --models-preset --models-autoload --models-max'\n";
        let mut header = tar::Header::new_gnu();
        header.set_path("bin/llama-server").unwrap();
        header.set_size(script.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        archive.append(&header, &script[..]).unwrap();
        archive.finish().unwrap();
        drop(archive);
        let mut compressed = Vec::new();
        let mut encoder =
            flate2::write::GzEncoder::new(&mut compressed, flate2::Compression::default());
        std::io::Write::write_all(&mut encoder, &bytes).unwrap();
        encoder.finish().unwrap();
        compressed
    }

    fn recipe(url: String, bytes: &[u8], release: &str) -> EngineRecipe {
        EngineRecipe {
            source: EngineSourceId::LlamaCpp,
            engine_family: "llama.cpp",
            release: release.into(),
            platform: Platform::LinuxX64,
            backend: Backend::Cpu,
            archive_format: "tar.gz",
            requirements: "fixture".into(),
            assets: vec![AssetRecipe {
                name: format!("llama-{release}-fixture.tar.gz"),
                url,
                sha256: Sha256::digest(bytes).into(),
                size: bytes.len() as u64,
            }],
        }
    }

    #[tokio::test]
    async fn installation_uses_cached_recipe_and_activates_only_after_probe() {
        let temp = tempdir().unwrap();
        let manager = EngineManager::open(temp.path().join("engines")).unwrap();
        let bytes = tar_with_script();
        let id = "fixture-recipe";
        let recipe = recipe(mock_asset(bytes.clone()).await, &bytes, "b1");
        manager.recipes.lock().unwrap().insert(id.into(), recipe);
        let installed = manager.install_with_test_policy(id, true).await.unwrap();
        assert_eq!(installed.release, "b1");
        assert_eq!(
            manager.active("llama.cpp").unwrap().unwrap().build_id,
            installed.build_id
        );
        assert!(
            installed
                .advertised_mechanisms
                .contains(&"native_fit".into())
        );
        // The fixture server only accepts one request. Reinstall must verify
        // and reuse the existing files rather than contacting the asset URL.
        let reused = manager.install_with_test_policy(id, true).await.unwrap();
        assert_eq!(reused.build_id, installed.build_id);
        let snapshot = manager
            .evidence("fixture-node", 1, &installed.build_id)
            .unwrap()
            .unwrap();
        assert!(snapshot.is_advertised("native_fit"));
        assert_eq!(
            snapshot
                .mechanisms
                .iter()
                .find(|(name, _)| name == "native_fit")
                .unwrap()
                .1
                .verified
                .status,
            menagerie_core::engine_evidence::FindingStatus::Unknown
        );
    }

    #[tokio::test]
    async fn failed_install_does_not_replace_working_build() {
        let temp = tempdir().unwrap();
        let manager = EngineManager::open(temp.path().join("engines")).unwrap();
        let valid = tar_with_script();
        let first_recipe = recipe(mock_asset(valid.clone()).await, &valid, "b1");
        manager
            .recipes
            .lock()
            .unwrap()
            .insert("good".into(), first_recipe);
        let first = manager
            .install_with_test_policy("good", true)
            .await
            .unwrap();

        let invalid = b"not a tar archive";
        let bad_recipe = recipe(mock_asset(invalid.to_vec()).await, invalid, "b2");
        manager
            .recipes
            .lock()
            .unwrap()
            .insert("bad".into(), bad_recipe);
        assert!(manager.install_with_test_policy("bad", true).await.is_err());
        let mut wrong_digest = recipe(mock_asset(valid.clone()).await, &valid, "b3");
        wrong_digest.assets[0].sha256 = [0; 32];
        manager
            .recipes
            .lock()
            .unwrap()
            .insert("wrong-digest".into(), wrong_digest);
        assert!(
            manager
                .install_with_test_policy("wrong-digest", true)
                .await
                .is_err()
        );
        assert_eq!(
            manager.active("llama.cpp").unwrap().unwrap().build_id,
            first.build_id
        );
        assert_eq!(manager.installed().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn install_jobs_are_durable_and_cancellation_is_terminal() {
        let temp = tempdir().unwrap();
        let root = temp.path().join("engines");
        let manager = Arc::new(EngineManager::open(&root).unwrap());
        let recipe_id = format!("recipe-{}", "a".repeat(64));
        manager.recipes.lock().unwrap().insert(
            recipe_id.clone(),
            EngineRecipe {
                source: EngineSourceId::LlamaCpp,
                engine_family: "llama.cpp",
                release: "b1".into(),
                platform: Platform::LinuxX64,
                backend: Backend::Cpu,
                archive_format: "tar.gz",
                requirements: "fixture".into(),
                assets: Vec::new(),
            },
        );
        let queued = manager.start_install(&recipe_id).unwrap();
        let cancelling = manager.cancel_install(&queued.id).unwrap().unwrap();
        assert_eq!(cancelling.state, InstallJobState::Cancelling);
        let terminal = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let job = manager.job(&queued.id).unwrap().unwrap();
                if !job.state.active() {
                    break job;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(terminal.state, InstallJobState::Cancelled);
        drop(manager);
        let reopened = EngineManager::open(root).unwrap();
        assert_eq!(
            reopened.job(&queued.id).unwrap().unwrap().state,
            InstallJobState::Cancelled
        );
    }

    #[tokio::test]
    async fn cancelling_active_download_preserves_working_build_and_cleans_staging() {
        use tokio::io::AsyncWriteExt;

        let temp = tempdir().unwrap();
        let manager = Arc::new(EngineManager::open(temp.path().join("engines")).unwrap());
        let valid = tar_with_script();
        let first_recipe = recipe(mock_asset(valid.clone()).await, &valid, "b1");
        manager
            .recipes
            .lock()
            .unwrap()
            .insert("good".into(), first_recipe);
        let first = manager
            .install_with_test_policy("good", true)
            .await
            .unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\nx",
            valid.len()
        );
        let (opened, ready) = tokio::sync::oneshot::channel();
        let (release, hold) = tokio::sync::oneshot::channel();
        let mock = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            socket.write_all(response.as_bytes()).await.unwrap();
            opened.send(()).unwrap();
            hold.await.unwrap();
        });
        let second = recipe(format!("http://{address}/asset"), &valid, "b2");
        let id = recipe_id(&second);
        manager.recipes.lock().unwrap().insert(id.clone(), second);
        let job = manager.start_install_with_policy(&id, true).unwrap();
        tokio::time::timeout(Duration::from_secs(5), ready)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            manager.cancel_install(&job.id).unwrap().unwrap().state,
            InstallJobState::Cancelling
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while manager.job(&job.id).unwrap().unwrap().state.active() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            manager.job(&job.id).unwrap().unwrap().state,
            InstallJobState::Cancelled
        );
        assert_eq!(
            manager.active("llama.cpp").unwrap().unwrap().build_id,
            first.build_id
        );
        assert!(!fs::read_dir(manager.store_root()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".stage-")
        }));
        release.send(()).unwrap();
        mock.await.unwrap();
    }

    #[test]
    fn restart_marks_unfinished_install_jobs_failed_without_replaying() {
        let temp = tempdir().unwrap();
        let root = temp.path().join("engines");
        fs::create_dir(&root).unwrap();
        let id = format!("engine-install-{}", "b".repeat(32));
        let recipe_id = format!("recipe-{}", "c".repeat(64));
        let job = InstallJob {
            id: id.clone(),
            recipe_id,
            created_ms: 1,
            state: InstallJobState::Running,
            build_id: None,
            error: None,
        };
        fs::write(
            root.join(JOBS_FILE),
            serde_json::to_vec(&BTreeMap::from([(id.clone(), job)])).unwrap(),
        )
        .unwrap();
        let manager = EngineManager::open(root).unwrap();
        let recovered = manager.job(&id).unwrap().unwrap();
        assert_eq!(recovered.state, InstallJobState::Failed);
        assert_eq!(
            recovered.error.as_deref(),
            Some("installation interrupted by daemon restart")
        );
    }
}
