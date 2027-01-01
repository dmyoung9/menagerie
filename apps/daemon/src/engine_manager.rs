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
    engine_evidence::{EngineEvidenceProvider, EngineEvidenceV1, Sha256Digest},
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
    Committing,
    Succeeded,
    Failed,
    Cancelled,
}

impl InstallJobState {
    pub(crate) fn active(&self) -> bool {
        matches!(
            self,
            Self::Queued | Self::Running | Self::Cancelling | Self::Committing
        )
    }

    pub(crate) fn revision(&self) -> u64 {
        match self {
            Self::Queued => 1,
            Self::Running => 2,
            Self::Cancelling => 3,
            Self::Committing => 4,
            Self::Succeeded | Self::Failed | Self::Cancelled => 5,
        }
    }

    pub(crate) fn management_state(&self) -> crate::operations::State {
        use crate::operations::State;
        match self {
            Self::Queued => State::Queued,
            Self::Running | Self::Committing => State::Running,
            Self::Cancelling => State::Stopping,
            Self::Succeeded => State::Succeeded,
            Self::Failed => State::Failed,
            Self::Cancelled => State::Cancelled,
        }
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cancellation_receipt: Option<String>,
}

impl InstallJob {
    pub(crate) fn failed_before_dispatch(id: String, recipe_id: String, created_ms: u64) -> Self {
        Self {
            id,
            recipe_id,
            created_ms,
            state: InstallJobState::Failed,
            build_id: None,
            error: Some("installation did not dispatch".into()),
            cancellation_receipt: None,
        }
    }

    // An accepted cancellation survives cleanup and recent-history eviction.
    pub(crate) fn cancellation_view(
        &self,
        revision: Option<u64>,
        receipt: Option<&str>,
    ) -> Result<Self, u64> {
        if receipt.is_some() && self.cancellation_receipt.as_deref() == receipt {
            let mut accepted = self.clone();
            accepted.state = InstallJobState::Cancelling;
            accepted.error = None;
            return Ok(accepted);
        }
        if revision.is_some_and(|revision| revision != self.state.revision()) {
            return Err(self.state.revision());
        }
        Ok(self.clone())
    }
}

pub struct EngineManager {
    store: Arc<EngineStore>,
    client: reqwest::Client,
    recipes: Mutex<BTreeMap<String, EngineRecipe>>,
    install_lock: tokio::sync::Mutex<()>,
    jobs_path: PathBuf,
    jobs: Mutex<BTreeMap<String, InstallJob>>,
    cancellations: Mutex<BTreeMap<String, tokio::sync::watch::Sender<bool>>>,
    scans: Arc<tokio::sync::Semaphore>,
    observations: Mutex<BTreeMap<ObservationKey, Arc<LocalEngineEvidenceProvider>>>,
    #[cfg(test)]
    fixture_catalog: AtomicBool,
    #[cfg(test)]
    before_selection: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

type ObservationKey = (String, u64, String, String);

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
            if let Some(build_id) = store.completed_install(&job.id)? {
                job.state = InstallJobState::Succeeded;
                job.build_id = Some(build_id);
                job.error = None;
            } else if job.state == InstallJobState::Cancelling {
                job.state = InstallJobState::Cancelled;
                job.error = Some("installation cancelled".into());
            } else {
                job.state = InstallJobState::Failed;
                job.error = Some("installation interrupted by daemon restart".into());
            }
            changed = true;
        }
        let manager = Self {
            store: Arc::new(store),
            client,
            recipes: Mutex::default(),
            install_lock: tokio::sync::Mutex::new(()),
            jobs_path,
            jobs: Mutex::new(jobs),
            cancellations: Mutex::default(),
            scans: Arc::new(tokio::sync::Semaphore::new(1)),
            observations: Mutex::default(),
            #[cfg(test)]
            fixture_catalog: AtomicBool::new(false),
            #[cfg(test)]
            before_selection: Mutex::default(),
        };
        if changed {
            manager.persist_current_jobs()?;
        }
        manager.store.forget_completed_installs(None)?;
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
        self.install_recipe(self.recipe(recipe_id)?, false, receiver, None)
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
        #[cfg(test)]
        if self.fixture_catalog.load(Ordering::Relaxed) {
            return self.start_install_with_policy(recipe_id, true, None, None, None);
        }
        self.start_install_with_policy(recipe_id, false, None, None, None)
    }

    pub(crate) fn has_recipe(&self, id: &str) -> bool {
        self.recipe(id).is_ok()
    }

    pub(crate) fn dispatch_install(
        self: &Arc<Self>,
        recipe: &str,
        id: &str,
        registry: crate::service::Store,
        archived: Option<&str>,
    ) -> io::Result<()> {
        #[cfg(test)]
        let loopback = self.fixture_catalog.load(Ordering::Relaxed);
        #[cfg(not(test))]
        let loopback = false;
        self.start_install_with_policy(recipe, loopback, Some(id), Some(registry), archived)
            .map(|_| ())
    }

    pub(crate) fn eviction_candidate(&self) -> io::Result<Option<InstallJob>> {
        let jobs = self
            .jobs
            .lock()
            .map_err(|_| io::Error::other("engine job lock poisoned"))?;
        if jobs.len() < 256 {
            return Ok(None);
        }
        Ok(jobs
            .values()
            .filter(|job| !job.state.active())
            .min_by_key(|job| job.created_ms)
            .cloned())
    }

    pub(crate) async fn local_recipes(
        &self,
        source: EngineSourceId,
    ) -> io::Result<Vec<(String, EngineRecipe)>> {
        #[cfg(test)]
        if self.fixture_catalog.load(Ordering::Relaxed) {
            return Ok(self
                .recipes
                .lock()
                .map_err(|_| io::Error::other("engine catalog lock poisoned"))?
                .iter()
                .filter(|(_, recipe)| recipe.source == source)
                .map(|(id, recipe)| (id.clone(), recipe.clone()))
                .collect());
        }
        let platform =
            Platform::current().ok_or_else(|| io::Error::from(io::ErrorKind::Unsupported))?;
        self.refresh(source, platform, cuda_support(platform).await)
            .await
    }

    fn start_install_with_policy(
        self: &Arc<Self>,
        recipe_id: &str,
        allow_loopback_http: bool,
        id: Option<&str>,
        registry: Option<crate::service::Store>,
        archived: Option<&str>,
    ) -> io::Result<InstallJob> {
        let recipe = self.recipe(recipe_id)?;
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| io::Error::other("engine job lock poisoned"))?;
        if let Some(existing) = jobs.values().find(|job| match id {
            Some(id) => job.id == id,
            None => job.recipe_id == recipe_id && job.state.active(),
        }) {
            return Ok(existing.clone());
        }
        let previous = jobs.clone();
        if jobs.len() >= 256 {
            let oldest = jobs
                .values()
                .filter(|job| {
                    !job.state.active() && (registry.is_none() || archived == Some(job.id.as_str()))
                })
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
            id: id.map_or_else(|| format!("engine-install-{}", hex(&random)), str::to_owned),
            recipe_id: recipe_id.into(),
            created_ms: time::OffsetDateTime::now_utc()
                .unix_timestamp_nanos()
                .max(0) as u64
                / 1_000_000,
            state: InstallJobState::Queued,
            build_id: None,
            error: None,
            cancellation_receipt: None,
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
                .install_recipe(recipe, allow_loopback_http, cancelled, Some(&id))
                .await;
            match result {
                Ok(build) => {
                    if manager
                        .set_job_state(&id, InstallJobState::Succeeded, Some(build.build_id), None)
                        .is_ok()
                    {
                        let _ = manager.store.forget_completed_installs(Some(&id));
                    }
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
            if let Some(registry) = registry
                && let Ok(Some(job)) = manager.job(&id)
            {
                let _ = registry
                    .call(move |db| db.archive_engine_install(&job, crate::service::now_ms()))
                    .await;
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
        self.cancel_install_checked(id, None, None)
            .map(|result| result.expect("no precondition"))
    }

    pub(crate) fn cancel_install_checked(
        &self,
        id: &str,
        revision: Option<u64>,
        receipt: Option<&str>,
    ) -> io::Result<Result<Option<InstallJob>, u64>> {
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| io::Error::other("engine job lock poisoned"))?;
        let Some(job) = jobs.get_mut(id) else {
            return Ok(Ok(None));
        };
        let view = match job.cancellation_view(revision, receipt) {
            Ok(view) => view,
            Err(current) => return Ok(Err(current)),
        };
        if !job.state.active()
            || matches!(
                view.state,
                InstallJobState::Committing | InstallJobState::Cancelling
            )
        {
            return Ok(Ok(Some(view)));
        }
        let cancellations = self
            .cancellations
            .lock()
            .map_err(|_| io::Error::other("engine cancellation lock poisoned"))?;
        let Some(cancel) = cancellations.get(id) else {
            return Ok(Ok(Some(job.clone())));
        };
        let before = job.clone();
        job.state = InstallJobState::Cancelling;
        job.cancellation_receipt = receipt.map(str::to_owned);
        let result = job.clone();
        if let Err(error) = self.persist_jobs(&jobs) {
            jobs.insert(id.into(), before);
            return Err(error);
        }
        cancel.send_replace(true);
        Ok(Ok(Some(result)))
    }

    fn begin_commit(
        &self,
        id: Option<&str>,
        cancelled: &tokio::sync::watch::Receiver<bool>,
    ) -> io::Result<()> {
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| io::Error::other("engine job lock poisoned"))?;
        if *cancelled.borrow() {
            return Err(cancelled_install());
        }
        if let Some(id) = id {
            let job = jobs
                .get_mut(id)
                .ok_or_else(|| io::Error::other("install job missing"))?;
            // The registry commit records the outcome atomically with selection.
            // If we exit before that write, the disk job is still interrupted.
            job.state = InstallJobState::Committing;
        }
        Ok(())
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
        if job.state == InstallJobState::Cancelling {
            job.state = InstallJobState::Cancelled;
            job.error = Some("installation cancelled".into());
            return self.persist_jobs(&jobs);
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
            let _ = crate::engine_store::sync_directory(self.store_root());
            Ok(())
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
        self.install_recipe(self.recipe(recipe_id)?, allow_loopback_http, receiver, None)
            .await
    }

    async fn install_recipe(
        &self,
        recipe: EngineRecipe,
        allow_loopback_http: bool,
        mut cancelled: tokio::sync::watch::Receiver<bool>,
        job: Option<&str>,
    ) -> io::Result<InstalledBuild> {
        let _install = tokio::select! {
            biased;
            _ = cancelled.wait_for(|value| *value) => return Err(cancelled_install()),
            lock = self.install_lock.lock() => lock,
        };
        let package_sha256 = recipe_package_digest(&recipe);
        let store = self.store.clone();
        let reuse_recipe = recipe.clone();
        let reusable =
            tokio::task::spawn_blocking(move || store.reusable(&reuse_recipe, &package_sha256))
                .await
                .map_err(io::Error::other)??;
        if let Some(build) = reusable {
            self.begin_commit(job, &cancelled)?;
            let store = self.store.clone();
            let job = job.map(str::to_owned);
            return tokio::task::spawn_blocking(move || {
                store.activate_verified(&build, job.as_deref())
            })
            .await
            .map_err(io::Error::other)?;
        }
        if *cancelled.borrow() {
            return Err(cancelled_install());
        }
        let suffix = if recipe.source == EngineSourceId::Vllm {
            // Python-generated metadata includes its staging path. The
            // node-serialized install uses the same path for the same recipe,
            // so a fresh install can reproduce the environment fingerprint.
            hex(&package_sha256)
        } else {
            let mut random = [0; 16];
            getrandom::fill(&mut random)
                .map_err(|_| io::Error::other("random source unavailable"))?;
            hex(&random)
        };
        let staging_root = self.store_root().join(format!(".stage-{suffix}"));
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
        self.begin_commit(job, &cancelled)?;
        let store = self.store.clone();
        let job = job.map(str::to_owned);
        tokio::task::spawn_blocking(move || {
            let build = store.commit_verified(
                &recipe,
                package_sha256,
                &staging_root,
                verified,
                job.as_deref(),
            )?;
            staging.committed.store(true, Ordering::Release);
            Ok(build)
        })
        .await
        .map_err(io::Error::other)?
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

    #[cfg(test)]
    pub fn integrity(&self, build_id: &str) -> io::Result<Option<bool>> {
        self.store.integrity(build_id)
    }

    #[cfg(test)]
    pub fn evidence(
        &self,
        node_id: &str,
        enrollment_generation: u64,
        build_id: &str,
    ) -> io::Result<Option<EngineEvidenceV1>> {
        let Some(build) = self.store.get(build_id)? else {
            return Ok(None);
        };
        Ok(self.scan_build(node_id, enrollment_generation, &build)?.1)
    }

    /// The node lifecycle retains this handle for the selected installation
    /// across launch and submits only the mechanisms actually exercised.
    pub fn execution_provider(
        &self,
        node_id: &str,
        enrollment_generation: u64,
        build: &InstalledBuild,
    ) -> io::Result<Arc<LocalEngineEvidenceProvider>> {
        let key = (
            node_id.into(),
            enrollment_generation,
            build.build_id.clone(),
            build.directory().into(),
        );
        let mut observations = self
            .observations
            .lock()
            .map_err(|_| io::Error::other("engine evidence cache poisoned"))?;
        if let Some(provider) = observations.get(&key) {
            return Ok(provider.clone());
        }
        if observations.len() >= 256 {
            observations.pop_first();
        }
        let root = self.store_root().join(build.directory());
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
        let provider = Arc::new(LocalEngineEvidenceProvider::new(InstalledEngine {
            node_id: node_id.into(),
            enrollment_generation,
            engine_family: build.engine_family.clone(),
            supplier: build.source.clone(),
            release: build.release.clone(),
            target_platform: build.platform.clone(),
            package_sha256,
            executable: root.join(&build.executable),
            companions,
            advertised_executable_sha256,
            advertised_companion_sha256,
            advertised_mechanisms: build.advertised_mechanisms.clone(),
        }));
        observations.insert(key, provider.clone());
        Ok(provider)
    }

    pub(crate) fn scan_build(
        &self,
        node_id: &str,
        generation: u64,
        build: &InstalledBuild,
    ) -> io::Result<(bool, Option<EngineEvidenceV1>)> {
        let provider = self.execution_provider(node_id, generation, build)?;
        Ok(match provider.snapshot() {
            Ok(snapshot) => (
                provider.matches_manifest(&snapshot.manifest),
                Some(snapshot),
            ),
            Err(_) => (false, None),
        })
    }

    pub(crate) async fn scan_inventory(
        self: &Arc<Self>,
        node: &str,
        generation: u64,
        rows: Vec<InstalledBuild>,
    ) -> io::Result<Vec<ScannedBuild>> {
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let manager = self.clone();
        let node = node.to_owned();
        self.inventory_worker(move || {
            rows.into_iter()
                .map(|build| {
                    let (intact, evidence) = manager.scan_build(&node, generation, &build)?;
                    Ok((build, intact, evidence))
                })
                .collect()
        })
        .await
    }

    pub(crate) async fn inventory_worker<T: Send + 'static>(
        &self,
        scan: impl FnOnce() -> io::Result<T> + Send + 'static,
    ) -> io::Result<T> {
        let permit =
            self.scans.clone().try_acquire_owned().map_err(|_| {
                io::Error::new(io::ErrorKind::WouldBlock, "engine inventory scan busy")
            })?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            scan()
        })
        .await
        .map_err(io::Error::other)?
    }

    /// Resolve the selected installed build, never whichever build is active.
    /// Review and execution must refuse an installation whose bytes no longer
    /// match its registered manifest. The evidence ID is a byte/provenance
    /// fingerprint, distinct from the installed build's inventory ID.
    pub async fn deployment_evidence(
        self: &Arc<Self>,
        node: &str,
        generation: u64,
        build_id: &str,
    ) -> io::Result<Option<EngineEvidenceV1>> {
        let node = node.to_owned();
        let build_id = build_id.to_owned();
        let manager = self.clone();
        self.inventory_worker(move || {
            let Some(build) = manager.get(&build_id)? else {
                return Ok(None);
            };
            let (intact, evidence) = manager.scan_build(&node, generation, &build)?;
            Ok(evidence.filter(|_| intact))
        })
        .await
    }

    pub fn activate(&self, build_id: &str) -> io::Result<InstalledBuild> {
        self.store.activate(build_id)
    }

    pub fn rollback(&self, family: &str) -> io::Result<Option<InstalledBuild>> {
        self.store.rollback(family)
    }

    pub(crate) fn select_command(
        &self,
        target: &str,
        rollback: bool,
        command: &str,
    ) -> io::Result<InstalledBuild> {
        #[cfg(test)]
        {
            let stall = self.before_selection.lock().unwrap().take();
            if let Some(stall) = stall {
                stall();
            }
        }
        if rollback {
            self.store
                .rollback_command(target, Some(command))?
                .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))
        } else {
            self.store.activate_command(target, Some(command))
        }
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

    pub(crate) fn remove_checked(
        &self,
        build_id: &str,
        revision: u64,
        command: &str,
    ) -> io::Result<crate::engine_store::Removal> {
        self.store
            .remove_checked(build_id, Some((revision, command)))
    }

    pub(crate) fn forget_removal(&self, command: &str) -> io::Result<()> {
        self.store.forget_removal(command)
    }

    fn store_root(&self) -> &Path {
        self.store.root()
    }
}

pub(crate) type ScannedBuild = (InstalledBuild, bool, Option<EngineEvidenceV1>);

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
    use crate::test_asset_server::{serve_asset, write_response};
    use menagerie_core::engine_catalog::{AssetRecipe, Backend};
    use sha2::{Digest, Sha256};
    use tempfile::tempdir;

    #[test]
    fn parses_driver_versions_without_accepting_malformed_values() {
        assert_eq!(parse_driver_version("570.86.10"), Some((570, 86, 10)));
        assert_eq!(parse_driver_version("570.26"), Some((570, 26, 0)));
        assert_eq!(parse_driver_version("570.2x"), None);
        assert_eq!(parse_driver_version("  "), None);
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
        let recipe = recipe(serve_asset(bytes.clone()).await, &bytes, "b1");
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
        let first_recipe = recipe(serve_asset(valid.clone()).await, &valid, "b1");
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
        let bad_recipe = recipe(serve_asset(invalid.to_vec()).await, invalid, "b2");
        manager
            .recipes
            .lock()
            .unwrap()
            .insert("bad".into(), bad_recipe);
        assert!(manager.install_with_test_policy("bad", true).await.is_err());
        let mut wrong_digest = recipe(serve_asset(valid.clone()).await, &valid, "b3");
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
    async fn exact_recipe_repairs_a_referenced_active_build() {
        let temp = tempdir().unwrap();
        let root = temp.path().join("engines");
        let manager = EngineManager::open(&root).unwrap();
        let bytes = tar_with_script();
        let mut pinned = recipe(serve_asset(bytes.clone()).await, &bytes, "b1");
        let id = recipe_id(&pinned);
        manager
            .recipes
            .lock()
            .unwrap()
            .insert(id.clone(), pinned.clone());
        let first = manager.install_with_test_policy(&id, true).await.unwrap();
        manager
            .add_reference(&first.build_id, "deployment:fixture")
            .unwrap();
        fs::remove_file(root.join(first.directory()).join(&first.executable)).unwrap();
        assert_eq!(manager.integrity(&first.build_id).unwrap(), Some(false));
        assert!(manager.install_with_test_policy(&id, true).await.is_err());
        assert_eq!(
            manager.active("llama.cpp").unwrap().unwrap().directory(),
            first.directory()
        );

        pinned.assets[0].url = serve_asset(bytes).await;
        assert_eq!(recipe_id(&pinned), id);
        manager.recipes.lock().unwrap().insert(id.clone(), pinned);
        let repaired = manager.install_with_test_policy(&id, true).await.unwrap();
        assert_eq!(repaired.build_id, first.build_id);
        assert_ne!(repaired.directory(), first.directory());
        assert!(repaired.references.contains("deployment:fixture"));
        assert_eq!(manager.integrity(&first.build_id).unwrap(), Some(true));
        assert!(manager.rollback("llama.cpp").unwrap().is_none());
        assert!(manager.remove(&first.build_id).is_err());
        drop(manager);
        let reopened = EngineManager::open(&root).unwrap();
        assert!(!root.join(first.directory()).exists());
        assert_eq!(reopened.active("llama.cpp").unwrap(), Some(repaired));
    }

    #[tokio::test]
    async fn inventory_retains_scoped_fake_execution_until_bytes_change() {
        use menagerie_core::engine_evidence::{ExecutionOutcome, VerificationScope};

        let temp = tempdir().unwrap();
        let manager = Arc::new(EngineManager::open(temp.path().join("engines")).unwrap());
        let bytes = tar_with_script();
        let pinned = recipe(serve_asset(bytes.clone()).await, &bytes, "b1");
        let id = recipe_id(&pinned);
        manager.recipes.lock().unwrap().insert(id.clone(), pinned);
        let build = manager.install_with_test_policy(&id, true).await.unwrap();
        let provider = manager
            .execution_provider("fixture-node", 2, &build)
            .unwrap();
        let launch = provider.snapshot().unwrap();
        assert_eq!(
            manager
                .deployment_evidence("fixture-node", 2, &build.build_id)
                .await
                .unwrap()
                .unwrap()
                .engine_build_id,
            launch.engine_build_id
        );
        let scope = VerificationScope {
            executable_sha256: launch.manifest.executable_sha256,
            companion_sha256: launch.manifest.companion_sha256,
            device_id: Some("fixture-gpu".into()),
            driver_id: Some("fixture-driver".into()),
            runtime_id: Some("fixture-runtime".into()),
            workload: Some("fixture-workload".into()),
        };
        assert!(
            provider
                .record_execution(
                    "native_fit",
                    ExecutionOutcome::Succeeded,
                    scope.clone(),
                    None
                )
                .unwrap()
        );
        let snapshot =
            |generation| manager.scan_inventory("fixture-node", generation, vec![build.clone()]);
        let mut seen = snapshot(2).await.unwrap();
        let evidence = seen.pop().unwrap().2.unwrap();
        assert!(evidence.is_verified_for("native_fit", &scope));
        assert_eq!(
            evidence
                .mechanisms
                .iter()
                .find(|(name, _)| name == "native_fit")
                .unwrap()
                .1
                .verification_scope
                .as_ref(),
            Some(&scope)
        );
        assert!(
            !snapshot(3)
                .await
                .unwrap()
                .pop()
                .unwrap()
                .2
                .unwrap()
                .is_verified_for("native_fit", &scope)
        );

        let installed = manager
            .store_root()
            .join(build.directory())
            .join(&build.executable);
        let original = fs::read(&installed).unwrap();
        fs::write(&installed, b"different bytes").unwrap();
        assert!(
            manager
                .deployment_evidence("fixture-node", 2, &build.build_id)
                .await
                .unwrap()
                .is_none()
        );
        let (_, intact, changed) = snapshot(2).await.unwrap().pop().unwrap();
        let changed = changed.unwrap();
        assert!(!intact);
        assert_ne!(changed.engine_build_id, launch.engine_build_id);
        assert!(!changed.is_verified_for("native_fit", &scope));
        fs::write(installed, original).unwrap();
        assert!(
            !snapshot(2)
                .await
                .unwrap()
                .pop()
                .unwrap()
                .2
                .unwrap()
                .is_verified_for("native_fit", &scope)
        );
    }

    #[tokio::test]
    async fn local_engine_http_contract_covers_a_populated_install_lifecycle() {
        use reqwest::Method;
        use serde_json::{Value, json};

        let temp = tempdir().unwrap();
        let (store, registry) =
            crate::service::Store::open(&temp.path().join("db"), false).unwrap();
        let node_id = store.node.to_string();
        let (stop, _) = tokio::sync::watch::channel(false);
        let node = Arc::new(
            crate::http::Node::new(store, None, temp.path().to_owned(), None, stop).unwrap(),
        );
        node.write_token().unwrap();
        let token = fs::read_to_string(temp.path().join("management.token")).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = crate::http::router(node.clone(), crate::http::Surface::Local(address));
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let manager = node.engines.clone();
        manager.fixture_catalog.store(true, Ordering::Relaxed);
        let bytes = tar_with_script();
        let first = recipe(serve_asset(bytes.clone()).await, &bytes, "b1");
        let second = recipe(serve_asset(bytes.clone()).await, &bytes, "b2");
        let stalled = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stalled_url = format!("http://{}/asset", stalled.local_addr().unwrap());
        let (opened, ready) = tokio::sync::oneshot::channel();
        let (release, hold) = tokio::sync::oneshot::channel();
        let length = bytes.len();
        let download = tokio::spawn(async move {
            let (mut stream, _) = stalled.accept().await.unwrap();
            write_response(&mut stream, length, b"x").await;
            opened.send(()).unwrap();
            hold.await.unwrap();
        });
        let third = recipe(stalled_url, &bytes, "b3");
        let ids = [recipe_id(&first), recipe_id(&second), recipe_id(&third)];
        manager
            .recipes
            .lock()
            .unwrap()
            .extend(ids.iter().cloned().zip([first, second, third]));

        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let now = time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000;
        let key_for = |n: u64| format!("m1.{now}.00000000-0000-4000-8000-{n:012x}");
        let keys = std::sync::atomic::AtomicU64::new(100);
        let call = |method: Method, route: String, body: Option<Value>| {
            let separator = if route.contains('?') { '&' } else { '?' };
            let builder = client
                .request(
                    method.clone(),
                    format!("http://{address}/api/v1/{route}{separator}node_id={node_id}"),
                )
                .header("X-Menagerie-Token", token.trim())
                .header(
                    "Idempotency-Key",
                    key_for(keys.fetch_add(1, Ordering::Relaxed)),
                );
            async move {
                let response = match body {
                    Some(body) => builder.json(&body),
                    None if method != Method::GET => builder.header("Content-Length", "0"),
                    None => builder,
                }
                .send()
                .await
                .unwrap();
                (
                    response.status().as_u16(),
                    response.json::<Value>().await.unwrap(),
                )
            }
        };
        let capture = |method: &str, route: &str, status: u16, body: &Value| {
            // Allow the offline OpenAPI validator to check actual fixture
            // exchanges. No credentials or filesystem paths are captured.
            println!(
                "engine-contract: {}",
                json!({"method":method,"path":format!("/api/v1/{route}"),"status":status,"body":body})
            );
        };
        let discover = "engine-recipes?source=llama.cpp";
        let (status, recipes) = call(Method::GET, discover.into(), None).await;
        assert_eq!(status, 200);
        assert_eq!(recipes["items"].as_array().unwrap().len(), 3);
        capture("get", discover, status, &recipes);

        let mut installed = Vec::new();
        let mut original_acceptance = None;
        for (index, id) in ids.iter().take(2).enumerate() {
            let submission = client
                .post(format!(
                    "http://{address}/api/v1/engine-installs?node_id={node_id}"
                ))
                .header("X-Menagerie-Token", token.trim())
                .header("Idempotency-Key", key_for(20 + index as u64))
                .json(&json!({"recipe_id":id}))
                .send()
                .await
                .unwrap();
            let status = submission.status().as_u16();
            let location = submission.headers()["location"]
                .to_str()
                .unwrap()
                .to_owned();
            let job: Value = submission.json().await.unwrap();
            assert_eq!(status, 202);
            assert_eq!(job["state"], "queued");
            assert_eq!(job["kind"], "engine_install");
            assert_eq!(job["self"], location);
            if index == 0 {
                original_acceptance = Some((location, job.clone()));
            }
            capture("post", "engine-installs", status, &job);
            let route = format!("engine-installs/{}", job["job_id"].as_str().unwrap());
            let build = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let (status, job) = call(Method::GET, route.clone(), None).await;
                    assert_eq!(status, 200);
                    match job["state"].as_str().unwrap() {
                        "succeeded" => {
                            capture("get", &route, status, &job);
                            break job["engine_build_id"].as_str().unwrap().to_owned();
                        }
                        "queued" | "running" | "committing" => tokio::task::yield_now().await,
                        other => panic!("unexpected install state: {other}"),
                    }
                }
            })
            .await
            .unwrap();
            installed.push(build);
        }

        let (status, inventory) = call(Method::GET, "engines".into(), None).await;
        assert_eq!(status, 200);
        assert_eq!(inventory["items"].as_array().unwrap().len(), 2);
        assert!(
            inventory["items"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["integrity"] == "verified" && row["engine_evidence"].is_object())
        );
        capture("get", "engines", status, &inventory);
        let detail = format!("engines/{}", installed[0]);
        let (status, build) = call(Method::GET, detail.clone(), None).await;
        assert_eq!(status, 200);
        assert_eq!(build["engine_build_id"], installed[0]);
        capture("get", &detail, status, &build);
        let installed_copy = manager.get(&installed[0]).unwrap().unwrap();
        let observer = manager
            .execution_provider(&node_id, 1, &installed_copy)
            .unwrap();
        let manifest = observer.snapshot().unwrap().manifest;
        assert!(
            observer
                .record_execution(
                    "native_fit",
                    menagerie_core::engine_evidence::ExecutionOutcome::Succeeded,
                    menagerie_core::engine_evidence::VerificationScope {
                        executable_sha256: manifest.executable_sha256,
                        companion_sha256: manifest.companion_sha256,
                        device_id: Some("fixture-gpu".into()),
                        driver_id: Some("fixture-driver".into()),
                        runtime_id: Some("fixture-runtime".into()),
                        workload: Some("fixture-workload".into()),
                    },
                    None,
                )
                .unwrap()
        );
        let finding = |inventory: Value| {
            inventory["engine_evidence"]["mechanisms"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["mechanism"] == "native_fit")
                .unwrap()
                .clone()
        };
        let (status, evidence) = call(Method::GET, detail.clone(), None).await;
        assert_eq!(status, 200);
        let observed = finding(evidence);
        assert_eq!(observed["verified"]["status"], "supported");
        assert_eq!(
            observed["verification_scope"]["workload"],
            "fixture-workload"
        );
        let path = manager
            .store_root()
            .join(installed_copy.directory())
            .join(&installed_copy.executable);
        let original = fs::read(&path).unwrap();
        fs::write(&path, b"changed engine").unwrap();
        let (status, changed) = call(Method::GET, detail.clone(), None).await;
        assert_eq!(status, 200);
        assert_eq!(changed["integrity"], "changed");
        assert_eq!(finding(changed)["verified"]["status"], "unknown");
        fs::write(&path, original).unwrap();
        let activate = format!("engines/{}/activate", installed[0]);
        let (status, result) = call(Method::POST, activate.clone(), None).await;
        assert_eq!(status, 200);
        assert_eq!(result["engine_build_id"], installed[0]);
        capture("post", &activate, status, &result);
        let rollback = || {
            client
                .post(format!(
                    "http://{address}/api/v1/engine-rollback/llama.cpp?node_id={node_id}"
                ))
                .header("X-Menagerie-Token", token.trim())
                .header("Idempotency-Key", key_for(30))
                .header("Content-Length", "0")
        };
        let original = rollback().send().await.unwrap();
        assert_eq!(original.status(), 200);
        let selected: Value = original.json().await.unwrap();
        assert_eq!(selected["engine_build_id"], installed[1]);
        capture("post", "engine-rollback/llama.cpp", 200, &selected);
        let duplicate = rollback().send().await.unwrap();
        assert_eq!(duplicate.status(), 200);
        assert_eq!(duplicate.headers()["idempotency-replayed"], "true");
        assert_eq!(duplicate.json::<Value>().await.unwrap(), selected);
        assert_eq!(
            manager.active("llama.cpp").unwrap().unwrap().build_id,
            selected["engine_build_id"]
        );
        // A fixture reference is not needed here: rollback history still
        // protects the first build until the owner releases that slot.
        let url = |route: &str| format!("http://{address}/api/v1/{route}?node_id={node_id}");
        let copy = manager.get(&installed[0]).unwrap().unwrap();
        let directory = manager.store_root().join(copy.directory());
        let response = client
            .get(url(&detail))
            .header("X-Menagerie-Token", token.trim())
            .send()
            .await
            .unwrap();
        let etag = response.headers()["etag"].to_str().unwrap().to_owned();
        let revision = copy.removal_revision();
        let stale = etag.replace(
            &format!("/{revision}\""),
            &format!("/{}\"", if revision == 1 { 2 } else { 1 }),
        );
        let remove_route = format!("{detail}/remove");
        let remove = |tag: Option<&str>, n: u8, credential: &str| {
            let request = client
                .post(url(&remove_route))
                .header("X-Menagerie-Token", credential)
                .header("Content-Length", "0")
                .header(
                    "Idempotency-Key",
                    format!("m1.{now}.00000000-0000-4000-8000-{n:012x}"),
                );
            match tag {
                Some(tag) => request.header("If-Match", tag),
                None => request,
            }
        };
        for (tag, n, expected, code) in [
            (None, 1, 428, "precondition_required"),
            (Some(stale.as_str()), 2, 412, "revision_conflict"),
            (Some(etag.as_str()), 3, 409, "resource_in_use"),
        ] {
            let response = remove(tag, n, token.trim()).send().await.unwrap();
            assert_eq!(response.status(), expected);
            let body: Value = response.json().await.unwrap();
            assert_eq!(body["error"]["code"], code);
            assert!(directory.is_dir());
            assert!(manager.get(&installed[0]).unwrap().is_some());
            capture("post", &remove_route, expected, &body);
        }
        assert!(
            manager
                .store
                .discard_rollback("llama.cpp", &installed[0])
                .unwrap()
        );
        let prior = remove(Some(&etag), 3, token.trim()).send().await.unwrap();
        assert_eq!(prior.status(), 409);
        assert_eq!(prior.headers()["idempotency-replayed"], "true");
        assert!(directory.is_dir());
        let first = remove(Some(&etag), 4, token.trim()).send().await.unwrap();
        assert_eq!(first.status(), 200);
        assert!(!first.headers().contains_key("idempotency-replayed"));
        let removed: Value = first.json().await.unwrap();
        assert_eq!(removed, json!({"removed":true}));
        assert!(!directory.exists());
        assert!(manager.get(&installed[0]).unwrap().is_none());
        let denied = remove(Some(&etag), 4, "wrong-token").send().await.unwrap();
        assert_eq!(denied.status(), 401);
        assert!(!denied.headers().contains_key("idempotency-replayed"));
        let retry = remove(Some(&etag), 4, token.trim()).send().await.unwrap();
        assert_eq!(retry.status(), 200);
        assert_eq!(retry.headers()["idempotency-replayed"], "true");
        assert_eq!(retry.json::<Value>().await.unwrap(), removed);
        let conflict = remove(Some(&stale), 4, token.trim()).send().await.unwrap();
        assert_eq!(conflict.status(), 409);
        assert_eq!(
            conflict.json::<Value>().await.unwrap()["error"]["code"],
            "operation_key_conflict"
        );
        capture("post", &remove_route, 200, &removed);

        let (status, job) = call(
            Method::POST,
            "engine-installs".into(),
            Some(json!({"recipe_id":ids[2]})),
        )
        .await;
        assert_eq!(status, 202);
        let route = format!("engine-installs/{}", job["job_id"].as_str().unwrap());
        tokio::time::timeout(Duration::from_secs(5), ready)
            .await
            .unwrap()
            .unwrap();
        let (scan_entered, entered) = tokio::sync::oneshot::channel();
        let (resume_scan, stalled_scan) = std::sync::mpsc::channel();
        *manager.before_selection.lock().unwrap() = Some(Box::new(move || {
            scan_entered.send(()).unwrap();
            stalled_scan.recv_timeout(Duration::from_secs(5)).unwrap();
        }));
        let selection = client
            .post(url(&format!("engines/{}/activate", installed[1])))
            .header("X-Menagerie-Token", token.trim())
            .header("Content-Length", "0")
            .header("Idempotency-Key", key_for(31));
        let scanning = tokio::spawn(async move { selection.send().await.unwrap().status() });
        tokio::time::timeout(Duration::from_secs(5), entered)
            .await
            .unwrap()
            .unwrap();
        let (status, _) = call(Method::GET, "engines".into(), None).await;
        assert_eq!(status, 503, "a second scan is bounded rather than queued");
        let (status, jobs) = call(Method::GET, "engine-installs".into(), None).await;
        assert_eq!(status, 200);
        assert_eq!(jobs["items"].as_array().unwrap().len(), 3);
        capture("get", "engine-installs", status, &jobs);
        let response = client
            .get(url(&route))
            .header("X-Menagerie-Token", token.trim())
            .send()
            .await
            .unwrap();
        let job_etag = response.headers()["etag"].clone();
        let cancel = |n| {
            client
                .delete(url(&route))
                .header("X-Menagerie-Token", token.trim())
                .header("Content-Length", "0")
                .header("Idempotency-Key", key_for(n))
        };
        assert_eq!(cancel(10).send().await.unwrap().status(), 428);
        let stale_job_tag = format!("\"{node_id}/{}/1\"", job["job_id"].as_str().unwrap());
        assert_eq!(
            cancel(11)
                .header("If-Match", stale_job_tag)
                .send()
                .await
                .unwrap()
                .status(),
            412
        );
        let response = tokio::time::timeout(
            Duration::from_secs(2),
            cancel(12).header("If-Match", job_etag.clone()).send(),
        )
        .await
        .expect("cancellation waited for the held selection scan")
        .unwrap();
        let status = response.status().as_u16();
        assert_eq!(status, 202);
        let cancelling: Value = response.json().await.unwrap();
        assert_eq!(cancelling["state"], "cancelling");
        capture("delete", &route, status, &cancelling);
        assert!(!scanning.is_finished());
        resume_scan.send(()).unwrap();
        assert_eq!(scanning.await.unwrap(), 200);
        release.send(()).unwrap();
        download.await.unwrap();
        let final_job = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let (status, job) = call(Method::GET, route.clone(), None).await;
                assert_eq!(status, 200);
                if job["state"] == "cancelled" {
                    break job;
                }
                assert_eq!(job["state"], "cancelling");
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let replay = cancel(12)
            .header("If-Match", job_etag)
            .send()
            .await
            .unwrap();
        assert_eq!(replay.status(), 202);
        assert_eq!(replay.headers()["idempotency-replayed"], "true");
        assert_eq!(replay.json::<Value>().await.unwrap(), cancelling);
        assert!(final_job["engine_build_id"].is_null());
        capture("get", &route, 200, &final_job);
        assert_eq!(
            manager.active("llama.cpp").unwrap().unwrap().build_id,
            installed[1]
        );
        let old_job = original_acceptance.as_ref().unwrap().1["job_id"]
            .as_str()
            .unwrap();
        let old_detail = format!("engine-installs/{old_job}");
        let first = client
            .get(url(&old_detail))
            .header("X-Menagerie-Token", token.trim())
            .send()
            .await
            .unwrap();
        let original_tag = first.headers()["etag"].clone();
        let original_detail: Value = first.json().await.unwrap();
        assert_eq!(original_detail["engine_build_id"], installed[0]);
        {
            // Fill the recent-job cache cheaply, then admit through the real
            // route to exercise its eviction and archive ordering.
            let mut jobs = manager.jobs.lock().unwrap();
            jobs.get_mut(old_job).unwrap().created_ms = 0;
            for n in 0..253 {
                let id = format!("engine-install-{:032x}", n);
                jobs.insert(
                    id.clone(),
                    InstallJob::failed_before_dispatch(id, ids[0].clone(), 1),
                );
            }
            assert_eq!(jobs.len(), 256);
            // Synthetic entries are newer than the original (and distinct
            // from the three real jobs).
        }
        let (status, post_rollover) = call(
            Method::POST,
            "engine-installs".into(),
            Some(json!({"recipe_id":ids[1]})),
        )
        .await;
        assert_eq!(status, 202);
        assert!(manager.job(old_job).unwrap().is_none());
        let (status, detail) = call(Method::GET, old_detail.clone(), None).await;
        assert_eq!((status, detail), (200, original_detail.clone()));
        let latest = format!(
            "engine-installs/{}",
            post_rollover["job_id"].as_str().unwrap()
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let (status, job) = call(Method::GET, latest.clone(), None).await;
                assert_eq!(status, 200);
                if job["state"] == "succeeded" {
                    break;
                }
                assert_ne!(job["state"], "failed");
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        server.abort();
        assert!(server.await.unwrap_err().is_cancelled());
        drop(node);
        drop(manager);
        tokio::task::spawn_blocking(move || registry.join().unwrap())
            .await
            .unwrap();
        let (store, registry) = crate::service::Store::open(&temp.path().join("db"), true).unwrap();
        let (stop, _) = tokio::sync::watch::channel(false);
        let node = Arc::new(
            crate::http::Node::new(store, None, temp.path().to_owned(), None, stop).unwrap(),
        );
        node.recover_engine_installs().await.unwrap();
        node.write_token().unwrap();
        let current = fs::read_to_string(temp.path().join("management.token")).unwrap();
        assert_ne!(current, token);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = crate::http::router(node.clone(), crate::http::Surface::Local(address));
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let submit = |credential: &str, recipe: &str| {
            client
                .post(format!(
                    "http://{address}/api/v1/engine-installs?node_id={node_id}"
                ))
                .header("Idempotency-Key", key_for(20))
                .header("X-Menagerie-Token", credential)
                .json(&json!({"recipe_id":recipe}))
        };
        assert_eq!(
            submit(token.trim(), &ids[0]).send().await.unwrap().status(),
            401
        );
        let replayed = submit(current.trim(), &ids[0]).send().await.unwrap();
        let (location, acknowledgment) = original_acceptance.unwrap();
        assert_eq!(replayed.status(), 202);
        assert_eq!(replayed.headers()["location"], location.as_str());
        assert_eq!(replayed.headers()["idempotency-replayed"], "true");
        assert_eq!(replayed.json::<Value>().await.unwrap(), acknowledgment);
        let observed: Value = client
            .get(format!("http://{address}{location}"))
            .header("X-Menagerie-Token", current.trim())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(observed["state"], "succeeded");
        let conflict = submit(current.trim(), &ids[1]).send().await.unwrap();
        assert_eq!(conflict.status(), 409);
        assert_eq!(
            conflict.json::<Value>().await.unwrap()["error"]["code"],
            "operation_key_conflict"
        );
        assert_eq!(node.engines.install_jobs().unwrap().len(), 256);
        let old_job = acknowledgment["job_id"].as_str().unwrap();
        assert!(node.engines.job(old_job).unwrap().is_none());
        let url = |route: &str| format!("http://{address}/api/v1/{route}?node_id={node_id}");
        for (route, detailed) in [(old_detail, true), (format!("jobs/{old_job}"), false)] {
            let response = client
                .get(url(&route))
                .header("X-Menagerie-Token", current.trim())
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 200);
            assert_eq!(response.headers()["etag"], original_tag);
            let body: Value = response.json().await.unwrap();
            assert_eq!(body["state"], "succeeded");
            if detailed {
                assert_eq!(body, original_detail);
            } else {
                assert_eq!(
                    body["result"]["resources"],
                    json!([format!(
                        "/api/v1/engines/{}?node_id={node_id}",
                        installed[0]
                    )])
                );
            }
        }
        let cancel_location = format!(
            "operations/{}/cancel",
            acknowledgment["operation_id"].as_str().unwrap()
        );
        let response = client
            .post(url(&cancel_location))
            .header("X-Menagerie-Token", current.trim())
            .header("Content-Length", "0")
            .header("Idempotency-Key", key_for(32))
            .header("If-Match", original_tag.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.json::<Value>().await.unwrap(), observed);
        let response = client
            .delete(url(&format!("engine-installs/{old_job}")))
            .header("X-Menagerie-Token", current.trim())
            .header("Content-Length", "0")
            .header("Idempotency-Key", key_for(33))
            .header("If-Match", original_tag.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["etag"], original_tag);
        assert_eq!(response.json::<Value>().await.unwrap(), original_detail);
        server.abort();
        assert!(server.await.unwrap_err().is_cancelled());
        drop(node);
        tokio::task::spawn_blocking(move || registry.join().unwrap())
            .await
            .unwrap();
    }

    fn pending_job(
        manager: &EngineManager,
        digit: &str,
    ) -> (InstallJob, tokio::sync::watch::Receiver<bool>) {
        let job = InstallJob {
            id: format!("engine-install-{}", digit.repeat(32)),
            recipe_id: format!("recipe-{}", digit.repeat(64)),
            created_ms: 1,
            state: InstallJobState::Running,
            build_id: None,
            error: None,
            cancellation_receipt: None,
        };
        let (cancel, receiver) = tokio::sync::watch::channel(false);
        manager
            .jobs
            .lock()
            .unwrap()
            .insert(job.id.clone(), job.clone());
        manager
            .cancellations
            .lock()
            .unwrap()
            .insert(job.id.clone(), cancel);
        manager.persist_current_jobs().unwrap();
        (job, receiver)
    }

    #[tokio::test]
    async fn cancellation_and_activation_have_one_winner_for_reuse() {
        let temp = tempdir().unwrap();
        let manager = EngineManager::open(temp.path().join("engines")).unwrap();
        let bytes = tar_with_script();
        let pinned = recipe(serve_asset(bytes.clone()).await, &bytes, "b1");
        let newer = recipe(serve_asset(bytes.clone()).await, &bytes, "b2");
        for (label, recipe) in [("old", &pinned), ("new", &newer)] {
            manager
                .recipes
                .lock()
                .unwrap()
                .insert(label.into(), recipe.clone());
        }
        let first = manager.install_with_test_policy("old", true).await.unwrap();
        let second = manager.install_with_test_policy("new", true).await.unwrap();

        // Pause after the file scan, exactly where both installation paths
        // must acquire the commit gate before changing selection.
        let ready = manager
            .store
            .reusable(&pinned, &recipe_package_digest(&pinned))
            .unwrap()
            .unwrap();
        let (cancelled, receiver) = pending_job(&manager, "a");
        assert_eq!(
            manager
                .cancel_install(&cancelled.id)
                .unwrap()
                .unwrap()
                .state,
            InstallJobState::Cancelling
        );
        assert_eq!(
            manager
                .begin_commit(Some(&cancelled.id), &receiver)
                .unwrap_err()
                .kind(),
            io::ErrorKind::Interrupted
        );
        assert_eq!(manager.active("llama.cpp").unwrap(), Some(second));

        let (committing, receiver) = pending_job(&manager, "b");
        manager
            .begin_commit(Some(&committing.id), &receiver)
            .unwrap();
        assert_eq!(
            manager
                .cancel_install(&committing.id)
                .unwrap()
                .unwrap()
                .state,
            InstallJobState::Committing
        );
        assert!(!*receiver.borrow());
        manager
            .store
            .activate_verified(&ready, Some(&committing.id))
            .unwrap();
        assert_eq!(manager.active("llama.cpp").unwrap(), Some(first));
    }

    #[tokio::test]
    async fn restart_reconciles_both_sides_of_registry_publication() {
        let temp = tempdir().unwrap();
        let root = temp.path().join("engines");
        let manager = EngineManager::open(&root).unwrap();
        let bytes = tar_with_script();
        let pinned = recipe(serve_asset(bytes.clone()).await, &bytes, "b1");
        let id = recipe_id(&pinned);
        manager
            .recipes
            .lock()
            .unwrap()
            .insert(id.clone(), pinned.clone());
        let first = manager.install_with_test_policy(&id, true).await.unwrap();

        let (before, receiver) = pending_job(&manager, "c");
        manager.begin_commit(Some(&before.id), &receiver).unwrap();
        let orphan = root.join(format!(".build-{}", "1".repeat(32)));
        fs::create_dir(&orphan).unwrap();
        fs::write(orphan.join("fixture"), b"renamed staging tree").unwrap();
        let mut replacement = recipe(serve_asset(bytes.clone()).await, &bytes, "b2");
        let (after, receiver) = pending_job(&manager, "d");
        let committed = manager
            .install_recipe(replacement.clone(), true, receiver, Some(&after.id))
            .await
            .unwrap();
        // The registry commit landed, but the job-file write didn't happen.
        drop(manager);
        let reopened = EngineManager::open(&root).unwrap();
        assert!(!orphan.exists());
        assert_eq!(
            reopened.job(&before.id).unwrap().unwrap().state,
            InstallJobState::Failed
        );
        let job = reopened.job(&after.id).unwrap().unwrap();
        assert_eq!(job.state, InstallJobState::Succeeded);
        assert_eq!(job.build_id.as_deref(), Some(committed.build_id.as_str()));
        assert_eq!(
            reopened.active("llama.cpp").unwrap(),
            Some(committed.clone())
        );
        assert_eq!(reopened.rollback("llama.cpp").unwrap(), Some(first));
        replacement.assets[0].url = "http://127.0.0.1:1/asset".into();
        assert_eq!(
            reopened
                .store
                .reusable(&replacement, &recipe_package_digest(&replacement))
                .unwrap(),
            Some(committed)
        );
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
        let temp = tempdir().unwrap();
        let manager = Arc::new(EngineManager::open(temp.path().join("engines")).unwrap());
        let valid = tar_with_script();
        let first_recipe = recipe(serve_asset(valid.clone()).await, &valid, "b1");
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
        let length = valid.len();
        let (opened, ready) = tokio::sync::oneshot::channel();
        let (release, hold) = tokio::sync::oneshot::channel();
        let mock = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            write_response(&mut socket, length, b"x").await;
            opened.send(()).unwrap();
            hold.await.unwrap();
        });
        let second = recipe(format!("http://{address}/asset"), &valid, "b2");
        let id = recipe_id(&second);
        manager.recipes.lock().unwrap().insert(id.clone(), second);
        let job = manager
            .start_install_with_policy(&id, true, None, None, None)
            .unwrap();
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
            cancellation_receipt: None,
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
