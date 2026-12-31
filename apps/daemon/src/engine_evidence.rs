//! Node-local evidence from the bytes of a registered engine installation.

use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::Mutex,
    time::SystemTime,
};

use menagerie_core::engine_evidence::{
    EngineBuildManifest, EngineEvidenceProvider, EngineEvidenceV1, EvidenceFreshness,
    ExecutionOutcome, Finding, FindingStatus, MechanismEvidence, Sha256Digest, VerificationScope,
};
use sha2::{Digest, Sha256};

#[derive(Clone, Debug)]
pub struct CompanionFile {
    pub id: String,
    pub path: PathBuf,
}

#[derive(Clone, Debug)]
pub struct InstalledEngine {
    pub node_id: String,
    pub enrollment_generation: u64,
    pub engine_family: String,
    pub supplier: String,
    pub release: String,
    pub target_platform: String,
    /// Digest of the verified release package, not a mutable download URL.
    pub package_sha256: Sha256Digest,
    pub executable: PathBuf,
    pub companions: Vec<CompanionFile>,
    /// Help-derived mechanisms are valid only for these exact registered bytes.
    pub advertised_executable_sha256: Sha256Digest,
    pub advertised_companion_sha256: Vec<Sha256Digest>,
    pub advertised_mechanisms: Vec<String>,
}

#[derive(Clone, Debug)]
struct ExecutionFinding {
    status: FindingStatus,
    source: &'static str,
    observed_at: SystemTime,
    scope: VerificationScope,
    reason: Option<String>,
}

/// Resolves the registered installation on every read. A same-path binary
/// replacement therefore changes the reported build fingerprint immediately.
pub struct LocalEngineEvidenceProvider {
    installed: InstalledEngine,
    execution: Mutex<BTreeMap<String, ExecutionFinding>>,
}

impl LocalEngineEvidenceProvider {
    pub fn new(installed: InstalledEngine) -> Self {
        Self {
            installed,
            execution: Mutex::default(),
        }
    }

    pub(crate) fn matches_manifest(&self, manifest: &EngineBuildManifest) -> bool {
        manifest.executable_sha256 == self.installed.advertised_executable_sha256
            && manifest.companion_sha256 == self.installed.advertised_companion_sha256
    }

    /// Record only outcomes that establish support or incompatibility.
    /// Resource pressure and other transient failures do not become negatives.
    pub fn record_execution(
        &self,
        mechanism: &str,
        outcome: ExecutionOutcome,
        scope: VerificationScope,
        reason: Option<String>,
    ) -> io::Result<bool> {
        let snapshot = self.snapshot()?;
        if !snapshot.is_advertised(mechanism)
            || scope.executable_sha256 != snapshot.manifest.executable_sha256
            || scope.companion_sha256 != snapshot.manifest.companion_sha256
        {
            return Ok(false);
        }
        let (status, source) = match outcome {
            ExecutionOutcome::Succeeded => (FindingStatus::Supported, "ordinary-execution"),
            ExecutionOutcome::ExplicitlyUnsupported => {
                (FindingStatus::Unsupported, "engine-incompatibility")
            }
            ExecutionOutcome::TransientFailure => return Ok(false),
        };
        self.execution
            .lock()
            .map_err(|_| io::Error::other("engine evidence lock poisoned"))?
            .insert(
                mechanism.to_owned(),
                ExecutionFinding {
                    status,
                    source,
                    observed_at: SystemTime::now(),
                    scope,
                    reason,
                },
            );
        Ok(true)
    }

    fn snapshot_inner(&self) -> io::Result<EngineEvidenceV1> {
        // The store supplies canonical paths; substituted directory links
        // cannot turn an inventory scan into a read outside the managed tree.
        for path in std::iter::once(&self.installed.executable).chain(
            self.installed
                .companions
                .iter()
                .map(|companion| &companion.path),
        ) {
            if std::fs::canonicalize(path)? != *path {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "engine evidence path changed",
                ));
            }
        }
        let executable_sha256 = hash_file(&self.installed.executable)?;
        let mut companions = Vec::with_capacity(self.installed.companions.len());
        for companion in &self.installed.companions {
            companions.push((companion.id.clone(), hash_companion(&companion.path)?));
        }
        companions.sort_by(|left, right| left.0.cmp(&right.0));
        let companion_sha256 = companions
            .iter()
            .map(|(_, digest)| *digest)
            .collect::<Vec<_>>();
        let intact = executable_sha256 == self.installed.advertised_executable_sha256
            && companion_sha256 == self.installed.advertised_companion_sha256;
        let now = SystemTime::now();
        let manifest = EngineBuildManifest {
            engine_family: self.installed.engine_family.clone(),
            supplier: self.installed.supplier.clone(),
            release: self.installed.release.clone(),
            target_platform: self.installed.target_platform.clone(),
            package_sha256: self.installed.package_sha256,
            executable_sha256,
            companion_sha256,
            advertised_mechanisms: if intact {
                self.installed.advertised_mechanisms.clone()
            } else {
                Vec::new()
            },
        };
        let build_id = manifest.build_id();
        let mut execution = self
            .execution
            .lock()
            .map_err(|_| io::Error::other("engine evidence lock poisoned"))?;
        if !intact {
            execution.clear();
        }
        let mechanisms = self
            .installed
            .advertised_mechanisms
            .iter()
            .map(|name| {
                let advertised = if intact {
                    Finding {
                        status: FindingStatus::Supported,
                        source: "installed-executable-help".into(),
                        observed_at: Some(now),
                        freshness: EvidenceFreshness::Current,
                        reason: None,
                    }
                } else {
                    Finding::unknown(
                        "executable-fingerprint",
                        "installed executable bytes changed; refresh this build",
                    )
                };
                let verified = match (intact, execution.get(name)) {
                    (true, Some(observation))
                        if observation.scope.executable_sha256 == executable_sha256
                            && observation.scope.companion_sha256 == manifest.companion_sha256 =>
                    {
                        Finding {
                            status: observation.status,
                            source: observation.source.into(),
                            observed_at: Some(observation.observed_at),
                            freshness: EvidenceFreshness::Current,
                            reason: observation.reason.clone(),
                        }
                    }
                    _ => Finding::unknown(
                        "execution",
                        "no current execution observation for these installed bytes",
                    ),
                };
                (
                    name.clone(),
                    MechanismEvidence {
                        advertised,
                        verified,
                        verification_scope: execution.get(name).and_then(|observation| {
                            (intact
                                && observation.scope.executable_sha256 == executable_sha256
                                && observation.scope.companion_sha256 == manifest.companion_sha256)
                                .then(|| observation.scope.clone())
                        }),
                    },
                )
            })
            .collect();
        Ok(EngineEvidenceV1 {
            node_id: self.installed.node_id.clone(),
            enrollment_generation: self.installed.enrollment_generation,
            engine_build_id: build_id,
            manifest,
            mechanisms,
            observed_at: now,
        })
    }
}

impl EngineEvidenceProvider for LocalEngineEvidenceProvider {
    type Error = io::Error;

    fn snapshot(&self) -> Result<EngineEvidenceV1, Self::Error> {
        let result = self.snapshot_inner();
        if result.is_err() {
            self.execution
                .lock()
                .map_err(|_| io::Error::other("engine evidence lock poisoned"))?
                .clear();
        }
        result
    }
}

fn hash_file(path: &Path) -> io::Result<Sha256Digest> {
    let metadata = std::fs::symlink_metadata(path)?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "engine evidence requires a regular file",
        ));
    }
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(Sha256Digest(hasher.finalize().into()))
}

/// A Python runtime depends on modules and resources, not just its launcher
/// and native libraries. Bind the complete, relocatable environment as one
/// companion instead of copying thousands of file digests onto the wire.
pub(crate) fn hash_companion(path: &Path) -> io::Result<Sha256Digest> {
    if path.file_name().is_none_or(|name| name != "python-env")
        || !std::fs::symlink_metadata(path)?.is_dir()
    {
        return hash_file(path);
    }
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid Python environment tree",
        )
    };
    let mut pending = vec![path.to_owned()];
    let mut files = BTreeMap::new();
    let mut entries = 0;
    let mut bytes = 0_u64;
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(directory)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            entries += 1;
            if entries > 200_000 {
                return Err(invalid());
            }
            let file = entry.path();
            if kind.is_dir() {
                pending.push(file);
            } else if kind.is_file() {
                bytes = bytes.saturating_add(entry.metadata()?.len());
                if bytes > 64 * 1024 * 1024 * 1024 {
                    return Err(invalid());
                }
                let relative = file
                    .strip_prefix(path)
                    .ok()
                    .and_then(Path::to_str)
                    .ok_or_else(invalid)?;
                files.insert(relative.to_owned(), hash_file(&file)?);
            } else {
                return Err(invalid());
            }
        }
    }
    let mut hasher = Sha256::new();
    hasher.update(b"menagerie-python-env-v1");
    for (relative, digest) in files {
        hasher.update((relative.len() as u64).to_be_bytes());
        hasher.update(relative.as_bytes());
        hasher.update(digest.0);
    }
    Ok(Sha256Digest(hasher.finalize().into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use menagerie_core::engine_evidence::EngineEvidenceProvider;
    use tempfile::tempdir;

    fn digest(bytes: &[u8]) -> Sha256Digest {
        Sha256Digest(Sha256::digest(bytes).into())
    }

    fn provider(path: &Path) -> LocalEngineEvidenceProvider {
        LocalEngineEvidenceProvider::new(InstalledEngine {
            node_id: "n1".into(),
            enrollment_generation: 2,
            engine_family: "llama.cpp".into(),
            supplier: "fixture".into(),
            release: "b1".into(),
            target_platform: "linux-x86_64".into(),
            package_sha256: digest(b"package"),
            executable: std::fs::canonicalize(path).unwrap(),
            companions: Vec::new(),
            advertised_executable_sha256: digest(b"build one"),
            advertised_companion_sha256: Vec::new(),
            advertised_mechanisms: vec!["context".into(), "draft".into()],
        })
    }

    fn scope(snapshot: &EngineEvidenceV1, mechanism: &str) -> VerificationScope {
        VerificationScope {
            executable_sha256: snapshot.manifest.executable_sha256,
            companion_sha256: snapshot.manifest.companion_sha256.clone(),
            device_id: Some("gpu-a".into()),
            driver_id: Some("driver-fixture".into()),
            runtime_id: Some("runtime-fixture".into()),
            workload: Some(mechanism.into()),
        }
    }

    #[test]
    fn same_path_replacement_changes_fingerprint_and_discards_old_evidence() {
        let temp = tempdir().unwrap();
        let executable = temp.path().join("engine");
        std::fs::write(&executable, b"build one").unwrap();
        let provider = provider(&executable);
        let original = provider.snapshot().unwrap();
        assert!(original.is_advertised("draft"));
        let verification_scope = scope(&original, "draft");
        assert!(
            provider
                .record_execution(
                    "draft",
                    ExecutionOutcome::Succeeded,
                    verification_scope.clone(),
                    None
                )
                .unwrap()
        );
        assert!(
            provider
                .snapshot()
                .unwrap()
                .is_verified_for("draft", &verification_scope)
        );

        std::fs::write(&executable, b"build two").unwrap();
        let replaced = provider.snapshot().unwrap();
        assert_ne!(
            replaced.manifest.executable_sha256,
            original.manifest.executable_sha256
        );
        assert_ne!(replaced.engine_build_id, original.engine_build_id);
        assert!(!replaced.is_advertised("draft"));
        assert!(!replaced.is_verified_for("draft", &verification_scope));
    }

    #[test]
    fn transient_failure_does_not_record_incompatibility() {
        let temp = tempdir().unwrap();
        let executable = temp.path().join("engine");
        std::fs::write(&executable, b"build one").unwrap();
        let provider = provider(&executable);
        let snapshot = provider.snapshot().unwrap();
        let verification_scope = scope(&snapshot, "draft");
        assert!(
            !provider
                .record_execution(
                    "draft",
                    ExecutionOutcome::TransientFailure,
                    verification_scope,
                    Some("out of memory".into())
                )
                .unwrap()
        );
        assert!(
            !provider
                .snapshot()
                .unwrap()
                .is_verified_for("draft", &scope(&snapshot, "draft"))
        );
    }
}
