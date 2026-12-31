//! Shared bootstrap and disposable node wire types, not the full management API.
use std::time::SystemTime;

use menagerie_core::{
    Readiness,
    engine_evidence::{
        EngineEvidenceV1, EvidenceFreshness, Finding, FindingStatus, Sha256Digest,
        VerificationScope,
    },
};
use serde::{Deserialize, Serialize};

pub mod node_demo;

#[derive(Debug, Deserialize, Serialize)]
pub struct ReadyResponse {
    pub ready: bool,
}

impl From<Readiness> for ReadyResponse {
    fn from(value: Readiness) -> Self {
        Self {
            ready: value.is_ready(),
        }
    }
}

/// Read-only wire view of node-owned engine evidence. Timestamps are Unix
/// milliseconds; missing/pre-epoch values remain absent rather than fabricated.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EngineEvidenceResponse {
    pub node_id: String,
    pub enrollment_generation: u64,
    pub engine_build_id: String,
    pub manifest: EngineBuildResponse,
    pub mechanisms: Vec<MechanismEvidenceResponse>,
    pub observed_at_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EngineBuildResponse {
    pub engine_family: String,
    pub supplier: String,
    pub release: String,
    pub target_platform: String,
    pub package_sha256: String,
    pub executable_sha256: String,
    pub companion_sha256: Vec<String>,
    pub advertised_mechanisms: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct MechanismEvidenceResponse {
    pub mechanism: String,
    pub advertised: FindingResponse,
    pub verified: FindingResponse,
    pub verification_scope: Option<VerificationScopeResponse>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FindingResponse {
    pub status: FindingStatusResponse,
    pub source: String,
    pub observed_at_ms: Option<u64>,
    pub freshness: EvidenceFreshnessResponse,
    pub reason: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FindingStatusResponse {
    Supported,
    Unsupported,
    Unknown,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceFreshnessResponse {
    Current,
    Expired,
    ObsoleteSession,
    Missing,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct VerificationScopeResponse {
    pub executable_sha256: String,
    pub companion_sha256: Vec<String>,
    pub device_id: Option<String>,
    pub driver_id: Option<String>,
    pub runtime_id: Option<String>,
    pub workload: Option<String>,
}

impl From<&EngineEvidenceV1> for EngineEvidenceResponse {
    fn from(value: &EngineEvidenceV1) -> Self {
        Self {
            node_id: value.node_id.clone(),
            enrollment_generation: value.enrollment_generation,
            engine_build_id: value.engine_build_id.clone(),
            manifest: EngineBuildResponse {
                engine_family: value.manifest.engine_family.clone(),
                supplier: value.manifest.supplier.clone(),
                release: value.manifest.release.clone(),
                target_platform: value.manifest.target_platform.clone(),
                package_sha256: digest_string(value.manifest.package_sha256),
                executable_sha256: digest_string(value.manifest.executable_sha256),
                companion_sha256: value
                    .manifest
                    .companion_sha256
                    .iter()
                    .copied()
                    .map(digest_string)
                    .collect(),
                advertised_mechanisms: value.manifest.advertised_mechanisms.clone(),
            },
            mechanisms: value
                .mechanisms
                .iter()
                .map(|(mechanism, evidence)| MechanismEvidenceResponse {
                    mechanism: mechanism.clone(),
                    advertised: (&evidence.advertised).into(),
                    verified: (&evidence.verified).into(),
                    verification_scope: evidence.verification_scope.as_ref().map(Into::into),
                })
                .collect(),
            observed_at_ms: timestamp_ms(value.observed_at),
        }
    }
}

impl From<&Finding> for FindingResponse {
    fn from(value: &Finding) -> Self {
        Self {
            status: match value.status {
                FindingStatus::Supported => FindingStatusResponse::Supported,
                FindingStatus::Unsupported => FindingStatusResponse::Unsupported,
                FindingStatus::Unknown => FindingStatusResponse::Unknown,
            },
            source: value.source.clone(),
            observed_at_ms: value.observed_at.and_then(timestamp_ms),
            freshness: match value.freshness {
                EvidenceFreshness::Current => EvidenceFreshnessResponse::Current,
                EvidenceFreshness::Expired => EvidenceFreshnessResponse::Expired,
                EvidenceFreshness::ObsoleteSession => EvidenceFreshnessResponse::ObsoleteSession,
                EvidenceFreshness::Missing => EvidenceFreshnessResponse::Missing,
            },
            reason: value.reason.clone(),
        }
    }
}

impl From<&VerificationScope> for VerificationScopeResponse {
    fn from(value: &VerificationScope) -> Self {
        Self {
            executable_sha256: digest_string(value.executable_sha256),
            companion_sha256: value
                .companion_sha256
                .iter()
                .copied()
                .map(digest_string)
                .collect(),
            device_id: value.device_id.clone(),
            driver_id: value.driver_id.clone(),
            runtime_id: value.runtime_id.clone(),
            workload: value.workload.clone(),
        }
    }
}

fn digest_string(value: Sha256Digest) -> String {
    format!("sha256:{}", value.to_hex())
}

fn timestamp_ms(value: SystemTime) -> Option<u64> {
    value
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use menagerie_core::engine_evidence::{EngineBuildManifest, MechanismEvidence};

    #[test]
    fn engine_evidence_mapping_preserves_advertised_unknown_and_scope() {
        let observed_at = SystemTime::UNIX_EPOCH + std::time::Duration::from_millis(1234);
        let digest = Sha256Digest([0x11; 32]);
        let evidence = EngineEvidenceV1 {
            node_id: "n1".into(),
            enrollment_generation: 2,
            engine_build_id: "build-1".into(),
            manifest: EngineBuildManifest {
                engine_family: "llama.cpp".into(),
                supplier: "fixture".into(),
                release: "b1".into(),
                target_platform: "linux-x86_64".into(),
                package_sha256: digest,
                executable_sha256: digest,
                companion_sha256: Vec::new(),
                advertised_mechanisms: vec!["draft".into()],
            },
            mechanisms: vec![(
                "draft".into(),
                MechanismEvidence {
                    advertised: Finding {
                        status: FindingStatus::Supported,
                        source: "help".into(),
                        observed_at: Some(observed_at),
                        freshness: EvidenceFreshness::Current,
                        reason: None,
                    },
                    verified: Finding::unknown("execution", "not observed"),
                    verification_scope: None,
                },
            )],
            observed_at,
        };

        let wire = EngineEvidenceResponse::from(&evidence);
        assert_eq!(wire.node_id, "n1");
        assert_eq!(wire.observed_at_ms, Some(1234));
        assert_eq!(
            wire.manifest.executable_sha256,
            format!("sha256:{}", "11".repeat(32))
        );
        assert!(matches!(
            wire.mechanisms[0].advertised.status,
            FindingStatusResponse::Supported
        ));
        assert!(matches!(
            wire.mechanisms[0].verified.status,
            FindingStatusResponse::Unknown
        ));
        assert_eq!(
            wire.mechanisms[0].verified.reason.as_deref(),
            Some("not observed")
        );
    }
}
