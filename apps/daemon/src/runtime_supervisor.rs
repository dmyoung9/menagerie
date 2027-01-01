//! Linux node runtime owner. The watchdog, not the HTTP task, owns the group.
//!
//! A durable launch record precedes spawning the watchdog. When the daemon
//! disappears, EOF tells the watchdog to reap its own group. A replacement
//! daemon only reads cleanup evidence; it never signals a stored identifier.

use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

use menagerie_core::engine_evidence::{
    EngineBuildManifest, EngineEvidenceProvider, ExecutionOutcome, VerificationScope,
};
use serde::{Deserialize, Serialize};

use crate::{
    engine_evidence::LocalEngineEvidenceProvider,
    engine_manager::EngineManager,
    lifecycle::{Allocation, Denied, Owner, Phase, RequestLease, ResidentPolicy, Safeguards},
    process_group::ProcessGroup,
};

const TIMEOUT: Duration = Duration::from_secs(5);
const START_LIMIT: Duration = Duration::from_secs(30);
const MARKER_LIMIT: u64 = 4096;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    boot: String,
    build: String,
    #[serde(default)]
    pid_namespace: Option<PathBuf>,
}

struct Running {
    allocation: Allocation,
    journal: Journal,
    record: PathBuf,
    child: Child,
    provider: Arc<LocalEngineEvidenceProvider>,
    started: Instant,
    exited: bool,
}

/// A command derived on the executing node from a revalidated deployment
/// plan. This is not a wire DTO: no request may supply argv, cwd or a build
/// path directly to the supervisor.
pub struct ResolvedLaunch {
    pub pool: String,
    pub generation: u64,
    pub build_id: String,
    pub reviewed_manifest: EngineBuildManifest,
    pub arguments: Vec<OsString>,
    pub directory: PathBuf,
    pub policy: ResidentPolicy,
}

#[derive(Debug)]
pub enum LaunchFailure {
    Admission(Denied),
    BuildChanged,
    Io(io::Error),
}

impl From<io::Error> for LaunchFailure {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

pub struct Supervisor {
    root: PathBuf,
    engine_root: PathBuf,
    boot: String,
    pid_namespace: PathBuf,
    node: String,
    watchdog: PathBuf,
    engines: Arc<EngineManager>,
    owner: Arc<Owner>,
    running: Mutex<BTreeMap<String, Running>>,
}

impl Supervisor {
    /// Run on a blocking worker before the daemon publishes its listeners.
    pub fn open(
        directory: &Path,
        node: String,
        engines: Arc<EngineManager>,
        watchdog: PathBuf,
    ) -> io::Result<Self> {
        let root = directory.canonicalize()?.join("runtime-ownership");
        let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id")?
            .trim()
            .to_owned();
        if boot.is_empty() {
            return Err(io::Error::other("kernel boot identity unavailable"));
        }
        let supervisor = Self {
            root,
            engine_root: directory.join("engines").canonicalize()?,
            boot,
            pid_namespace: fs::read_link("/proc/self/ns/pid")?,
            node,
            watchdog,
            engines,
            owner: Owner::new(16, 128),
            running: Mutex::default(),
        };
        supervisor.recover()?;
        Ok(supervisor)
    }

    fn recover(&self) -> io::Result<()> {
        if !self.journal_exists()? {
            return Ok(());
        }
        let deadline = Instant::now() + TIMEOUT;
        loop {
            let mut pending = false;
            for entry in fs::read_dir(&self.root)? {
                let entry = entry?;
                if !entry.file_type()?.is_dir() {
                    return Err(io::Error::other("unexpected runtime ownership entry"));
                }
                let record = entry.path();
                let name = entry.file_name();
                if let Some((kind, id)) = name.to_str().and_then(|name| name.split_once('-'))
                    && matches!(kind, "pending" | "retired")
                    && valid_id(id)
                {
                    fs::remove_dir_all(record)?;
                    continue;
                }
                let journal = read_record(&record)?;
                if journal.boot != self.boot || marker_exists(&record, "clean")? {
                    self.release_record(&record, &journal)?;
                } else {
                    let lock = OpenOptions::new()
                        .read(true)
                        .write(true)
                        .open(record.join("launch.json"))?;
                    match lock.try_lock() {
                        Ok(()) if !marker_exists(&record, "armed")? => {
                            // No locked watchdog has armed a spawn. A late
                            // watchdog cannot create its witness after removal.
                            self.release_record(&record, &journal)?;
                        }
                        Ok(()) => {
                            // A service manager can kill the daemon and
                            // watchdog together. With the watchdog lock free,
                            // an acknowledged group that no longer exists
                            // proves absence without targeting a reused PID.
                            if journal.pid_namespace.as_ref() == Some(&self.pid_namespace)
                                && let Some(group) = read_spawned_group(&record)?
                                && !ProcessGroup::has_live_members(group)?
                            {
                                self.release_record(&record, &journal)?;
                            } else {
                                pending = true;
                            }
                        }
                        Err(std::fs::TryLockError::WouldBlock) => pending = true,
                        Err(std::fs::TryLockError::Error(error)) => return Err(error),
                    }
                }
            }
            if !pending {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(io::Error::other(
                    "runtime cleanup unconfirmed; refusing to advertise readiness",
                ));
            }
            thread::sleep(Duration::from_millis(25));
        }
    }

    fn journal_exists(&self) -> io::Result<bool> {
        match fs::symlink_metadata(&self.root) {
            Ok(meta) if meta.is_dir() => Ok(true),
            Ok(_) => Err(io::Error::other(
                "runtime ownership directory is not a directory",
            )),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    fn release_record(&self, record: &Path, journal: &Journal) -> io::Result<()> {
        match self
            .engines
            .remove_reference(&journal.build, &reference(record)?)
        {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        let retired = self.root.join(format!(
            "retired-{}",
            record.file_name().expect("valid record").to_string_lossy()
        ));
        fs::rename(record, &retired)?;
        File::open(&self.root)?.sync_all()?;
        fs::remove_dir_all(retired)
    }

    /// Blocking operation. The exact manifest is checked again after acquiring
    /// a store reference and before spawning. Intent and unload consent are
    /// validated by the deployment adapter, not by an engine path or PID.
    pub fn launch(
        &self,
        launch: ResolvedLaunch,
        measured: Safeguards,
    ) -> Result<Allocation, LaunchFailure> {
        let mut running = self.running.lock().expect("runtime lock poisoned");
        if running.contains_key(&launch.pool) {
            return Err(LaunchFailure::Admission(Denied::AlreadyOwned));
        }
        let allocation = self
            .owner
            .reserve(launch.pool.clone(), launch.policy, measured, Instant::now())
            .map_err(LaunchFailure::Admission)?;
        match self.launch_reserved(
            &launch.build_id,
            launch.generation,
            &launch.reviewed_manifest,
            &launch.arguments,
            &launch.directory,
            allocation.clone(),
        ) {
            Ok(tree) => {
                running.insert(launch.pool, tree);
                Ok(allocation)
            }
            Err(error) => {
                // A spawn returned no handle, so no owned tree was launched.
                let _ = self.owner.failed(&allocation);
                let _ = self.owner.cleaned(&allocation);
                Err(error)
            }
        }
    }

    fn launch_reserved(
        &self,
        build_id: &str,
        generation: u64,
        reviewed: &EngineBuildManifest,
        arguments: &[OsString],
        directory: &Path,
        allocation: Allocation,
    ) -> Result<Running, LaunchFailure> {
        let build = self
            .engines
            .get(build_id)?
            .ok_or(LaunchFailure::BuildChanged)?;
        let provider = self
            .engines
            .execution_provider(&self.node, generation, &build)?;
        let journal = Journal {
            boot: self.boot.clone(),
            build: build_id.into(),
            pid_namespace: Some(self.pid_namespace.clone()),
        };
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| io::Error::other("random source unavailable"))?;
        let name = random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        if !self.journal_exists()? {
            fs::DirBuilder::new().mode(0o700).create(&self.root)?;
        }
        // No launch can occur until the journal directory itself is durable.
        File::open(self.root.parent().expect("journal has a state directory"))?.sync_all()?;
        let record = self.root.join(&name);
        let staging = self.root.join(format!("pending-{name}"));
        fs::DirBuilder::new().mode(0o700).create(&staging)?;
        let publish = (|| -> io::Result<()> {
            let mut output = private_file(&staging.join("launch.json"))?;
            serde_json::to_writer(&mut output, &journal)?;
            output.sync_all()?;
            File::open(&staging)?.sync_all()?;
            fs::rename(&staging, &record)?;
            File::open(&self.root)?.sync_all()
        })();
        if let Err(error) = publish {
            let _ = fs::remove_dir_all(&staging);
            return Err(error.into());
        }
        let prepared = (|| {
            self.engines.add_reference(build_id, &reference(&record)?)?;
            let snapshot = provider
                .snapshot()
                .map_err(|_| LaunchFailure::BuildChanged)?;
            if &snapshot.manifest != reviewed || !provider.matches_manifest(&snapshot.manifest) {
                return Err(LaunchFailure::BuildChanged);
            }
            let executable = self
                .engine_root
                .join(build.directory())
                .join(&build.executable);
            let child = Command::new(&self.watchdog)
                .arg("--runtime-watchdog")
                .arg(&record)
                .arg(directory)
                .arg(executable)
                .args(arguments)
                .env_clear()
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            Ok(child)
        })();
        match prepared {
            Ok(child) => Ok(Running {
                allocation,
                journal,
                record,
                child,
                provider,
                started: Instant::now(),
                exited: false,
            }),
            Err(err) => {
                // No external watchdog was spawned. Preserve the record if
                // releasing the reference fails rather than lose recovery data.
                self.release_record(&record, &journal)?;
                Err(err)
            }
        }
    }

    pub fn phase(&self, allocation: &Allocation) -> Result<Phase, Denied> {
        self.owner.phase(allocation)
    }

    /// Report a bounded engine health observation, scoped to this launch.
    /// A spawn on its own never marks the allocation ready.
    pub fn health(&self, allocation: &Allocation, healthy: bool) -> Result<(), Denied> {
        let mut running = self.running.lock().expect("runtime lock poisoned");
        self.owner.phase(allocation)?;
        let tree = running
            .get_mut(allocation.pool())
            .ok_or(Denied::StaleAllocation)?;
        let spawned = marker_exists(&tree.record, "spawned").unwrap_or(false);
        let alive = matches!(tree.child.try_wait(), Ok(None));
        if !spawned || !alive || marker_exists(&tree.record, "clean").unwrap_or(true) {
            return Err(Denied::NotReady);
        }
        self.owner.health(allocation, healthy, Instant::now())
    }

    pub fn admit(&self, key: &Allocation) -> Result<RequestLease, Denied> {
        self.owner.admit(key)
    }

    /// Called only for an explicit reviewed stop. Once marked draining the
    /// same allocation cannot be admitted by another caller.
    pub fn stop_idle(&self, key: &Allocation) -> Result<bool, Denied> {
        let mut running = self.running.lock().expect("runtime lock poisoned");
        let accepted = self.owner.stop_idle(key)?;
        if accepted && let Some(tree) = running.get_mut(key.pool()) {
            drop(tree.child.stdin.take());
        }
        Ok(accepted)
    }

    pub fn reclaim(&self, reviewed: &[Allocation], measured: Safeguards) -> Option<Allocation> {
        let mut running = self.running.lock().expect("runtime lock poisoned");
        let key = self.owner.reclaim(reviewed, measured, Instant::now())?;
        if let Some(tree) = running.get_mut(key.pool()) {
            drop(tree.child.stdin.take());
        }
        Some(key)
    }

    /// Only actual adapter observations are forwarded to #198. A healthy HTTP
    /// endpoint is not evidence that a mechanism was exercised.
    pub fn record_execution(
        &self,
        key: &Allocation,
        mechanism: &str,
        outcome: ExecutionOutcome,
        scope: VerificationScope,
    ) -> io::Result<bool> {
        let provider = {
            let running = self.running.lock().expect("runtime lock poisoned");
            if self.owner.phase(key) != Ok(Phase::Ready) {
                return Ok(false);
            }
            running.get(key.pool()).map(|tree| tree.provider.clone())
        };
        match provider {
            Some(provider) => provider.record_execution(mechanism, outcome, scope, None),
            None => Ok(false),
        }
    }

    pub fn tick(&self) -> io::Result<()> {
        let mut running = self.running.lock().expect("runtime lock poisoned");
        let mut clean = Vec::new();
        for (pool, tree) in running.iter_mut() {
            tree.exited |= tree.child.try_wait()?.is_some();
            let phase = self.owner.phase(&tree.allocation);
            if tree.exited
                || (phase == Ok(Phase::Starting) && tree.started.elapsed() >= START_LIMIT)
            {
                let _ = self.owner.failed(&tree.allocation);
                drop(tree.child.stdin.take());
            }
            if tree.exited
                && marker_exists(&tree.record, "clean")?
                && (tree.allocation.cleanup().is_some()
                    || self.owner.cleaned(&tree.allocation).is_ok())
            {
                clean.push(pool.clone());
            }
        }
        for pool in clean {
            let tree = running.get(&pool).expect("known runtime");
            self.release_record(&tree.record, &tree.journal)?;
            running.remove(&pool);
        }
        // The stored timeout is itself the reviewed idle-unload policy.
        // Pressure-driven unloads still require exact reviewed allocations.
        let candidates = running
            .values()
            .map(|tree| tree.allocation.clone())
            .collect::<Vec<_>>();
        if let Some(idle) = self
            .owner
            .reclaim(&candidates, Safeguards::default(), Instant::now())
            && let Some(tree) = running.get_mut(idle.pool())
        {
            drop(tree.child.stdin.take());
        }
        Ok(())
    }

    pub fn shutdown(&self) -> io::Result<()> {
        {
            let mut running = self.running.lock().expect("runtime lock poisoned");
            self.owner.shutdown();
            for tree in running.values_mut() {
                drop(tree.child.stdin.take());
            }
        }
        let deadline = Instant::now() + TIMEOUT;
        loop {
            self.tick()?;
            if self
                .running
                .lock()
                .expect("runtime lock poisoned")
                .is_empty()
            {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(io::Error::other(
                    "runtime shutdown could not confirm cleanup",
                ));
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
}

fn reference(record: &Path) -> io::Result<String> {
    let name = record
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| valid_id(name))
        .ok_or_else(|| io::Error::other("invalid runtime ownership record"))?;
    Ok(format!("runtime:{name}"))
}

fn valid_id(name: &str) -> bool {
    name.len() == 32 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn private_file(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

fn read_record(path: &Path) -> io::Result<Journal> {
    reference(path)?;
    let mut bytes = Vec::new();
    File::open(path.join("launch.json"))?
        .take(MARKER_LIMIT + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MARKER_LIMIT {
        return Err(io::Error::other("runtime ownership record exceeds limit"));
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn marker_exists(path: &Path, label: &str) -> io::Result<bool> {
    match fs::symlink_metadata(path.join(label)) {
        Ok(meta) if meta.is_file() => Ok(true),
        Ok(_) => Err(io::Error::other("invalid runtime ownership witness")),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

fn mark(path: &Path, label: &str) -> io::Result<()> {
    write_witness(path, label, b"1\n")
}

fn write_witness(path: &Path, label: &str, value: &[u8]) -> io::Result<()> {
    let mut witness = private_file(&path.join(label))?;
    witness.write_all(value)?;
    witness.sync_all()?;
    File::open(path)?.sync_all()
}

fn read_spawned_group(path: &Path) -> io::Result<Option<i32>> {
    match File::open(path.join("spawned")) {
        Ok(file) => {
            let mut witness = String::new();
            file.take(32).read_to_string(&mut witness)?;
            Ok(witness
                .strip_suffix('\n')
                .and_then(|value| value.parse::<i32>().ok())
                .filter(|group| *group > 1))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Internal watchdog entry point. The pipe reader owns no engine handles and
/// writes no cleanup witness; only the sole process-group owner may do that.
pub fn run_watchdog(mut args: impl Iterator<Item = OsString>) -> io::Result<()> {
    let mut path = || {
        args.next()
            .map(PathBuf::from)
            .ok_or_else(|| io::Error::other("missing watchdog path"))
    };
    let record = path()?;
    let directory = path()?;
    let executable = path()?;
    let arguments = args.collect::<Vec<_>>();
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .open(record.join("launch.json"))?;
    lock.try_lock()?;
    read_record(&record)?;
    let (eof, parent) = mpsc::sync_channel(1);
    thread::Builder::new().spawn(move || {
        let _ = io::stdin().lock().read(&mut [0]);
        let _ = eof.send(());
    })?;
    mark(&record, "armed")?;
    let mut process = match ProcessGroup::spawn(&executable, &arguments, &directory) {
        Ok(process) => process,
        Err(error) => {
            mark(&record, "clean")?;
            return Err(error);
        }
    };
    let spawned = write_witness(
        &record,
        "spawned",
        format!("{}\n", process.group_id()).as_bytes(),
    );
    if spawned.is_ok() {
        loop {
            if !matches!(
                parent.recv_timeout(Duration::from_millis(20)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) || !matches!(process.root_exited(), Ok(false))
            {
                break;
            }
        }
    }
    process.stop(Duration::from_millis(100), Instant::now() + TIMEOUT)?;
    mark(&record, "clean")?;
    spawned
}
