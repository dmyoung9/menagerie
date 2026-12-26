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
    status: EvidenceStatus,
    value: Option<T>,
    provider: &'static str,
    observed_at: Option<SystemTime>,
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

    pub const fn unknown(provider: &'static str) -> Self {
        Self {
            status: EvidenceStatus::Unknown,
            value: None,
            provider,
            observed_at: None,
        }
    }

    pub const fn unsupported(provider: &'static str) -> Self {
        Self {
            status: EvidenceStatus::Unsupported,
            value: None,
            provider,
            observed_at: None,
        }
    }

    pub const fn absent(provider: &'static str, observed_at: SystemTime) -> Self {
        Self {
            status: EvidenceStatus::Absent,
            value: None,
            provider,
            observed_at: Some(observed_at),
        }
    }

    pub const fn status(&self) -> EvidenceStatus {
        self.status
    }

    pub fn value(&self) -> Option<&T> {
        self.value.as_ref()
    }

    pub const fn provider(&self) -> &'static str {
        self.provider
    }

    pub const fn observed_at(&self) -> Option<SystemTime> {
        self.observed_at
    }

    pub fn stale_after(mut self, now: SystemTime, max_age: Duration) -> Self {
        if matches!(
            self.status,
            EvidenceStatus::Available | EvidenceStatus::Absent
        ) && self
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
    /// Architecture targeted by this process binary, not necessarily the host.
    pub target_architecture: Evidence<String>,
    /// Parallelism available to this process, not the host's physical CPU count.
    pub process_visible_parallelism: Evidence<u32>,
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

pub struct CpuProvider {
    node_id: String,
}

impl CpuProvider {
    pub const DESCRIPTOR: ProviderDescriptor = ProviderDescriptor {
        id: "portable-cpu",
        platform: "all",
        timeout: Duration::from_secs(1),
        cache_for: Duration::from_secs(30),
    };

    pub fn new(node_id: impl Into<String>) -> Self {
        Self {
            node_id: node_id.into(),
        }
    }

    /// Return process-visible parallelism and the binary target architecture,
    /// not host CPU facts. A failed count query stays unknown, never zero.
    fn observe(&self, observed_at: SystemTime) -> (DeviceId, CpuEvidence) {
        let processors = std::thread::available_parallelism()
            .ok()
            .and_then(|count| u32::try_from(count.get()).ok())
            .map(|count| Evidence::available(count, Self::DESCRIPTOR.id, observed_at))
            .unwrap_or_else(|| Evidence::unknown(Self::DESCRIPTOR.id));
        (
            DeviceId {
                node_id: self.node_id.clone(),
                provider: Self::DESCRIPTOR.id,
                ordinal: 0,
            },
            CpuEvidence {
                target_architecture: Evidence::available(
                    std::env::consts::ARCH.to_owned(),
                    Self::DESCRIPTOR.id,
                    observed_at,
                ),
                process_visible_parallelism: processors,
            },
        )
    }
}

impl Provider<(DeviceId, CpuEvidence)> for CpuProvider {
    fn descriptor(&self) -> ProviderDescriptor {
        Self::DESCRIPTOR
    }

    fn probe(&self) -> ProbeFuture<'_, (DeviceId, CpuEvidence)> {
        Box::pin(async { self.observe(SystemTime::now()) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::UNIX_EPOCH;

    #[test]
    fn cpu_provider_reports_portable_architecture_and_count() {
        let observed_at = SystemTime::now();
        let provider = CpuProvider::new("node-a");
        let (id, evidence) = provider.observe(observed_at);

        assert_eq!(id.node_id, "node-a");
        assert_eq!(id.provider, "portable-cpu");
        assert_eq!(id.ordinal, 0);
        assert_eq!(
            evidence.target_architecture.status(),
            EvidenceStatus::Available
        );
        assert_eq!(
            evidence.target_architecture.value().map(String::as_str),
            Some(std::env::consts::ARCH)
        );
        assert_eq!(
            evidence.process_visible_parallelism.status(),
            EvidenceStatus::Available
        );
        assert!(
            evidence
                .process_visible_parallelism
                .value()
                .is_some_and(|count| *count > 0)
        );
    }

    #[test]
    fn provider_probe_preserves_node_scoped_device_ids() {
        let first = CpuProvider::new("node-a").observe(SystemTime::now()).0;
        let second = CpuProvider::new("node-b").observe(SystemTime::now()).0;

        assert_eq!(first.ordinal, second.ordinal);
        assert_ne!(first, second);
    }

    #[test]
    fn absent_and_unsupported_evidence_never_become_zero() {
        let observed_at = SystemTime::now();
        let absent = Evidence::<u64>::absent("fixture", observed_at);
        let unsupported = Evidence::<u64>::unsupported("fixture");

        assert_eq!(absent.value(), None);
        assert_eq!(absent.status(), EvidenceStatus::Absent);
        assert_eq!(absent.observed_at(), Some(observed_at));
        assert_eq!(unsupported.value(), None);
        assert_eq!(unsupported.status(), EvidenceStatus::Unsupported);
    }

    #[test]
    fn stale_samples_drop_the_old_value() {
        let observed_at = UNIX_EPOCH + Duration::from_secs(100);
        let now = observed_at + Duration::from_secs(10);
        let evidence = Evidence::available(42_u64, "fixture", observed_at)
            .stale_after(now, Duration::from_secs(5));

        assert_eq!(evidence.status(), EvidenceStatus::Stale);
        assert_eq!(evidence.value(), None);
    }

    #[test]
    fn cached_absence_becomes_stale_after_a_missed_refresh() {
        let observed_at = UNIX_EPOCH + Duration::from_secs(100);
        let now = observed_at + Duration::from_secs(10);
        let evidence = Evidence::<u64>::absent("fixture", observed_at)
            .stale_after(now, Duration::from_secs(5));

        assert_eq!(evidence.status(), EvidenceStatus::Stale);
        assert_eq!(evidence.value(), None);
        assert_eq!(evidence.observed_at(), Some(observed_at));
    }
}
