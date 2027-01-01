//! Node-owned engine identity and capability evidence.
//!
//! The snapshot separates what an executable advertises from what has been
//! observed in execution. Unknown or expired evidence is never positive proof.
//! Wire encoding belongs to `menagerie-protocol`; providers must resolve the
//! installed executable bytes rather than trusting a path or version string.

use std::time::{Duration, SystemTime};

/// SHA-256 identity of bytes or a canonical manifest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Sha256Digest(pub [u8; 32]);

impl Sha256Digest {
    pub fn to_hex(self) -> String {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut encoded = String::with_capacity(64);
        for byte in self.0 {
            encoded.push(HEX[(byte >> 4) as usize] as char);
            encoded.push(HEX[(byte & 0x0f) as usize] as char);
        }
        encoded
    }
}

/// Supported, unsupported, or not yet established. `Unknown` is deliberately
/// distinct from unsupported: absent evidence does not prove incompatibility.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FindingStatus {
    Supported,
    Unsupported,
    Unknown,
}

/// Where a finding came from, and when it was observed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Finding {
    pub status: FindingStatus,
    pub source: String,
    pub observed_at: Option<SystemTime>,
    pub freshness: EvidenceFreshness,
    /// A short, actionable explanation when the finding is not current.
    pub reason: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EvidenceFreshness {
    Current,
    Expired,
    ObsoleteSession,
    Missing,
}

impl Finding {
    pub fn unknown(source: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            status: FindingStatus::Unknown,
            source: source.into(),
            observed_at: None,
            freshness: EvidenceFreshness::Missing,
            reason: Some(reason.into()),
        }
    }

    /// Expiration removes positive proof without turning it into a negative
    /// finding. The original observation time and source remain diagnosable.
    pub fn expire_if_older_than(mut self, now: SystemTime, max_age: Duration) -> Self {
        if self.freshness == EvidenceFreshness::Current
            && self
                .observed_at
                .and_then(|at| now.duration_since(at).ok())
                .is_none_or(|age| age > max_age)
        {
            self.status = FindingStatus::Unknown;
            self.freshness = EvidenceFreshness::Expired;
            self.reason =
                Some("execution evidence expired; retry the operation to refresh it".into());
        }
        self
    }

    pub fn is_current_support(&self) -> bool {
        self.status == FindingStatus::Supported
            && self.freshness == EvidenceFreshness::Current
            && self.observed_at.is_some()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MechanismEvidence {
    pub advertised: Finding,
    pub verified: Finding,
    /// Exact executable, companions, device/driver/runtime and workload scope
    /// that produced `verified`. It is not a global engine-family claim.
    pub verification_scope: Option<VerificationScope>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerificationScope {
    pub executable_sha256: Sha256Digest,
    pub companion_sha256: Vec<Sha256Digest>,
    pub device_id: Option<String>,
    pub driver_id: Option<String>,
    pub runtime_id: Option<String>,
    pub workload: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EngineBuildManifest {
    pub engine_family: String,
    pub supplier: String,
    pub release: String,
    pub target_platform: String,
    pub package_sha256: Sha256Digest,
    pub executable_sha256: Sha256Digest,
    pub companion_sha256: Vec<Sha256Digest>,
    pub advertised_mechanisms: Vec<String>,
}

impl EngineBuildManifest {
    /// Stable identity for the immutable installed build, including provenance
    /// and all bytes that are required to launch it.
    pub fn build_id(&self) -> String {
        let mut identity = String::from("engine-build-v1");
        for field in [
            self.engine_family.as_str(),
            self.supplier.as_str(),
            self.release.as_str(),
            self.target_platform.as_str(),
        ] {
            identity.push(':');
            identity.push_str(&field.len().to_string());
            identity.push(':');
            identity.push_str(field);
        }
        identity.push_str(":package:");
        identity.push_str(&self.package_sha256.to_hex());
        identity.push_str(":executable:");
        identity.push_str(&self.executable_sha256.to_hex());
        let mut companions = self.companion_sha256.clone();
        companions.sort_by_key(|digest| digest.to_hex());
        for companion in companions {
            identity.push_str(":companion:");
            identity.push_str(&companion.to_hex());
        }
        identity
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EngineEvidenceV1 {
    pub node_id: String,
    pub enrollment_generation: u64,
    pub engine_build_id: String,
    pub manifest: EngineBuildManifest,
    pub mechanisms: Vec<(String, MechanismEvidence)>,
    pub observed_at: SystemTime,
}

impl EngineEvidenceV1 {
    /// Whether a mechanism is advertised for normal use. Execution evidence
    /// is learned separately and is not a blanket launch gate.
    pub fn is_advertised(&self, mechanism: &str) -> bool {
        self.mechanisms
            .iter()
            .any(|(name, evidence)| name == mechanism && evidence.advertised.is_current_support())
    }

    /// Execution findings only apply to the byte-identical build and scope.
    pub fn is_verified_for(&self, mechanism: &str, scope: &VerificationScope) -> bool {
        self.mechanisms.iter().any(|(name, evidence)| {
            name == mechanism
                && evidence.verified.is_current_support()
                && evidence.verification_scope.as_ref() == Some(scope)
                && scope.executable_sha256 == self.manifest.executable_sha256
                && scope.companion_sha256 == self.manifest.companion_sha256
        })
    }

    /// Rebind a snapshot to the executable bytes observed on the node.
    ///
    /// A path, release label, or registry ID can remain unchanged while the
    /// bytes at that path are replaced. When the digest changes, neither help
    /// advertisements nor execution findings from the old executable remain
    /// current. Callers must probe the new executable before restoring them.
    pub fn observe_executable_digest(&mut self, digest: Sha256Digest) -> bool {
        if self.manifest.executable_sha256 == digest {
            return false;
        }

        self.manifest.executable_sha256 = digest;
        self.engine_build_id = self.manifest.build_id();
        for (_, evidence) in &mut self.mechanisms {
            evidence.advertised = Finding::unknown(
                "executable-fingerprint",
                "installed executable bytes changed",
            );
            evidence.verified = Finding::unknown(
                "executable-fingerprint",
                "installed executable bytes changed",
            );
            evidence.verification_scope = None;
        }
        self.manifest.advertised_mechanisms.clear();
        true
    }

    /// Record one ordinary execution observation. Resource or transient
    /// failures do not prove that a mechanism is unsupported.
    pub fn record_execution(
        &mut self,
        mechanism: &str,
        outcome: ExecutionOutcome,
        scope: VerificationScope,
        observed_at: SystemTime,
    ) -> bool {
        let Some((_, evidence)) = self
            .mechanisms
            .iter_mut()
            .find(|(name, _)| name == mechanism)
        else {
            return false;
        };

        let status = match outcome {
            ExecutionOutcome::Succeeded => FindingStatus::Supported,
            ExecutionOutcome::ExplicitlyUnsupported => FindingStatus::Unsupported,
            ExecutionOutcome::TransientFailure => return false,
        };
        let source = match outcome {
            ExecutionOutcome::Succeeded => "ordinary-execution",
            ExecutionOutcome::ExplicitlyUnsupported => "engine-incompatibility",
            ExecutionOutcome::TransientFailure => unreachable!(),
        };
        evidence.verified = Finding {
            status,
            source: source.into(),
            observed_at: Some(observed_at),
            freshness: EvidenceFreshness::Current,
            reason: None,
        };
        evidence.verification_scope = Some(scope);
        true
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExecutionOutcome {
    Succeeded,
    ExplicitlyUnsupported,
    TransientFailure,
}

/// Read-only, node-local source of the current snapshot.
pub trait EngineEvidenceProvider: Send + Sync {
    type Error;

    fn snapshot(&self) -> Result<EngineEvidenceV1, Self::Error>;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn finding(status: FindingStatus, at: SystemTime) -> Finding {
        Finding {
            status,
            source: "fixture-help".into(),
            observed_at: Some(at),
            freshness: EvidenceFreshness::Current,
            reason: None,
        }
    }

    fn fixture() -> (EngineEvidenceV1, VerificationScope) {
        let at = SystemTime::UNIX_EPOCH + Duration::from_secs(100);
        let executable = Sha256Digest([0x11; 32]);
        let scope = VerificationScope {
            executable_sha256: executable,
            companion_sha256: vec![],
            device_id: Some("gpu-a".into()),
            driver_id: Some("driver-fixture".into()),
            runtime_id: Some("runtime-fixture".into()),
            workload: Some("context".into()),
        };
        let snapshot = EngineEvidenceV1 {
            node_id: "n1".into(),
            enrollment_generation: 2,
            engine_build_id: "b1".into(),
            manifest: EngineBuildManifest {
                engine_family: "llama.cpp".into(),
                supplier: "fixture".into(),
                release: "r1".into(),
                target_platform: "linux-x86_64".into(),
                package_sha256: Sha256Digest([0x33; 32]),
                executable_sha256: executable,
                companion_sha256: vec![],
                advertised_mechanisms: vec!["context".into(), "draft".into()],
            },
            mechanisms: vec![
                (
                    "context".into(),
                    MechanismEvidence {
                        advertised: finding(FindingStatus::Supported, at),
                        verified: finding(FindingStatus::Supported, at),
                        verification_scope: Some(scope.clone()),
                    },
                ),
                (
                    "draft".into(),
                    MechanismEvidence {
                        advertised: finding(FindingStatus::Supported, at),
                        verified: Finding::unknown("execution", "not observed yet"),
                        verification_scope: None,
                    },
                ),
            ],
            observed_at: at,
        };
        (snapshot, scope)
    }

    #[test]
    fn advertised_only_mechanism_is_available_without_verified_execution() {
        let (snapshot, _) = fixture();
        assert!(snapshot.is_advertised("draft"));
        assert!(!snapshot.is_verified_for(
            "draft",
            &VerificationScope {
                executable_sha256: snapshot.manifest.executable_sha256,
                companion_sha256: vec![],
                device_id: None,
                driver_id: None,
                runtime_id: None,
                workload: None,
            }
        ));
    }

    #[test]
    fn verification_is_bound_to_executable_bytes_and_scope() {
        let (snapshot, scope) = fixture();
        assert!(snapshot.is_verified_for("context", &scope));

        let mut replacement = snapshot.clone();
        replacement.manifest.executable_sha256 = Sha256Digest([0x22; 32]);
        assert!(!replacement.is_verified_for("context", &scope));
    }

    #[test]
    fn expired_execution_becomes_unknown_not_unsupported() {
        let at = SystemTime::UNIX_EPOCH + Duration::from_secs(100);
        let expired = finding(FindingStatus::Supported, at)
            .expire_if_older_than(at + Duration::from_secs(11), Duration::from_secs(10));
        assert_eq!(expired.status, FindingStatus::Unknown);
        assert_eq!(expired.freshness, EvidenceFreshness::Expired);
        assert!(!expired.is_current_support());
    }

    #[test]
    fn same_path_executable_replacement_invalidates_advertisement_and_verification() {
        let (mut snapshot, scope) = fixture();
        assert!(snapshot.is_advertised("context"));
        assert!(snapshot.is_verified_for("context", &scope));

        assert!(snapshot.observe_executable_digest(Sha256Digest([0x22; 32])));
        assert_eq!(snapshot.engine_build_id, snapshot.manifest.build_id());
        assert!(!snapshot.is_advertised("context"));
        assert!(!snapshot.is_advertised("draft"));
        assert!(!snapshot.is_verified_for("context", &scope));
        assert_eq!(
            snapshot.mechanisms[0].1.verified.freshness,
            EvidenceFreshness::Missing
        );
    }

    #[test]
    fn ordinary_success_learns_scoped_support_but_transient_failure_does_not() {
        let (mut snapshot, scope) = fixture();
        assert!(!snapshot.record_execution(
            "draft",
            ExecutionOutcome::TransientFailure,
            scope.clone(),
            SystemTime::UNIX_EPOCH + Duration::from_secs(200),
        ));
        assert!(!snapshot.is_verified_for("draft", &scope));

        assert!(snapshot.record_execution(
            "draft",
            ExecutionOutcome::Succeeded,
            scope.clone(),
            SystemTime::UNIX_EPOCH + Duration::from_secs(201),
        ));
        assert!(snapshot.is_verified_for("draft", &scope));
    }
}
