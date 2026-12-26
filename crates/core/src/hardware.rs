//! Portable hardware evidence contracts.
//!
//! These types describe observations without claiming that missing evidence is
//! a zero value or that a heuristic is a successful execution test.

use std::{
    future::Future,
    pin::Pin,
    time::{Duration, SystemTime},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EvidenceStatus {
    Available,
    Absent,
    Unsupported,
    Unknown,
    Stale,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Evidence<T> {
    pub status: EvidenceStatus,
    pub value: Option<T>,
    pub provider: &'static str,
    pub observed_at: Option<SystemTime>,
}

impl<T> Evidence<T> {
    pub fn available(value: T, provider: &'static str, observed_at: SystemTime) -> Self {
        Self {
            status: EvidenceStatus::Available,
            value: Some(value),
            provider,
            observed_at: Some(observed_at),
        }
    }

    pub const fn unavailable(status: EvidenceStatus, provider: &'static str) -> Self {
        Self {
            status,
            value: None,
            provider,
            observed_at: None,
        }
    }

    pub fn stale_after(mut self, now: SystemTime, max_age: Duration) -> Self {
        if self.status == EvidenceStatus::Available
            && self
                .observed_at
                .and_then(|time| now.duration_since(time).ok())
                .is_none_or(|age| age > max_age)
        {
            self.status = EvidenceStatus::Stale;
            self.value = None;
        }
        self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeviceKind {
    Cpu,
    Accelerator,
    Other,
}

/// The ordinal is local to one provider on one node. It is not a hardware
/// serial, filesystem path, PCI address, or globally unique device identifier.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceId {
    pub node_id: String,
    pub provider: &'static str,
    pub ordinal: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Device {
    pub id: DeviceId,
    pub kind: DeviceKind,
    pub name: Evidence<String>,
    pub memory_bytes: Evidence<u64>,
    pub utilization_percent: Evidence<f64>,
    pub temperature_celsius: Evidence<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CpuEvidence {
    pub architecture: Evidence<String>,
    pub logical_processors: Evidence<u32>,
}

/// A provider declaration is metadata only; it does not advertise tested
/// support for a platform until the provider returns evidence there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProviderDescriptor {
    pub id: &'static str,
    pub platform: &'static str,
    pub timeout: Duration,
    pub cache_for: Duration,
}

pub type ProbeFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Providers expose asynchronous probes so a stalled source can be timed out
/// by its caller without blocking unrelated control-plane work.
pub trait Provider<T>: Send + Sync {
    fn descriptor(&self) -> ProviderDescriptor;
    fn probe(&self) -> ProbeFuture<'_, T>;
}

pub struct CpuProvider;

impl CpuProvider {
    pub const DESCRIPTOR: ProviderDescriptor = ProviderDescriptor {
        id: "portable-cpu",
        platform: "all",
        timeout: Duration::from_secs(1),
        cache_for: Duration::from_secs(30),
    };

    /// Return only facts available from Rust's portable standard library.
    /// A failed processor-count query stays unknown; it is never reported as 0.
    pub fn probe(node_id: impl Into<String>, observed_at: SystemTime) -> (DeviceId, CpuEvidence) {
        let processors = std::thread::available_parallelism()
            .ok()
            .and_then(|count| u32::try_from(count.get()).ok())
            .map(|count| Evidence::available(count, Self::DESCRIPTOR.id, observed_at))
            .unwrap_or_else(|| Evidence::unavailable(EvidenceStatus::Unknown, Self::DESCRIPTOR.id));
        (
            DeviceId {
                node_id: node_id.into(),
                provider: Self::DESCRIPTOR.id,
                ordinal: 0,
            },
            CpuEvidence {
                architecture: Evidence::available(
                    std::env::consts::ARCH.to_owned(),
                    Self::DESCRIPTOR.id,
                    observed_at,
                ),
                logical_processors: processors,
            },
        )
    }
}

impl Provider<(DeviceId, CpuEvidence)> for CpuProvider {
    fn descriptor(&self) -> ProviderDescriptor {
        Self::DESCRIPTOR
    }

    fn probe(&self) -> ProbeFuture<'_, (DeviceId, CpuEvidence)> {
        Box::pin(async { Self::probe("local", SystemTime::now()) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::UNIX_EPOCH;

    #[test]
    fn cpu_provider_reports_portable_architecture_and_count() {
        let observed_at = SystemTime::now();
        let (id, evidence) = CpuProvider::probe("node-a", observed_at);

        assert_eq!(id.node_id, "node-a");
        assert_eq!(id.provider, "portable-cpu");
        assert_eq!(id.ordinal, 0);
        assert_eq!(evidence.architecture.status, EvidenceStatus::Available);
        assert_eq!(
            evidence.architecture.value.as_deref(),
            Some(std::env::consts::ARCH)
        );
        assert_eq!(
            evidence.logical_processors.status,
            EvidenceStatus::Available
        );
        assert!(
            evidence
                .logical_processors
                .value
                .is_some_and(|count| count > 0)
        );
    }

    #[test]
    fn device_ordinals_are_scoped_to_the_node() {
        let first = DeviceId {
            node_id: "node-a".into(),
            provider: "test",
            ordinal: 0,
        };
        let second = DeviceId {
            node_id: "node-b".into(),
            provider: "test",
            ordinal: 0,
        };

        assert_ne!(first, second);
    }

    #[test]
    fn absent_and_unsupported_evidence_never_become_zero() {
        let absent = Evidence::<u64>::unavailable(EvidenceStatus::Absent, "fixture");
        let unsupported = Evidence::<u64>::unavailable(EvidenceStatus::Unsupported, "fixture");

        assert_eq!(absent.value, None);
        assert_eq!(unsupported.value, None);
        assert_ne!(absent.status, EvidenceStatus::Available);
    }

    #[test]
    fn stale_samples_drop_the_old_value() {
        let observed_at = UNIX_EPOCH + Duration::from_secs(100);
        let now = observed_at + Duration::from_secs(10);
        let evidence = Evidence::available(42_u64, "fixture", observed_at)
            .stale_after(now, Duration::from_secs(5));

        assert_eq!(evidence.status, EvidenceStatus::Stale);
        assert_eq!(evidence.value, None);
    }
}
