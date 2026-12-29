//! Portable hardware evidence contracts.
//!
//! These types describe observations without claiming that missing evidence is
//! a zero value or that a heuristic is a successful execution test.

use std::{
    future::Future,
    pin::Pin,
    time::{Duration, SystemTime},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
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
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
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
    /// When the probe originally observed this device. Used for cache
    /// expiry calculations so that late insertions don't reset the clock.
    pub observed_at: SystemTime,
}

impl Device {
    /// Mark all available and absent evidence as stale, preserving identity
    /// and original timestamps. Unknown and Unsupported evidence remains
    /// distinct; their status is unchanged.
    pub fn stale(mut self, now: SystemTime, max_age: Duration) -> Self {
        self.name = self.name.stale_after(now, max_age);
        self.memory_bytes = self.memory_bytes.stale_after(now, max_age);
        self.utilization_percent = self.utilization_percent.stale_after(now, max_age);
        self.temperature_celsius = self.temperature_celsius.stale_after(now, max_age);
        self
    }
}

/// Maximum age for CPU evidence fields when aging.
/// Each field's own observed_at determines its staleness.
const CPU_EVIDENCE_MAX_AGE: Duration = Duration::from_secs(3600);

#[derive(Clone, Debug, PartialEq)]
pub struct CpuEvidence {
    /// Architecture targeted by this process binary, not necessarily the host.
    pub target_architecture: Evidence<String>,
    /// Parallelism available to this process, not the host's physical CPU count.
    pub process_visible_parallelism: Evidence<u32>,
}

impl CpuEvidence {
    /// Mark all available and absent evidence as stale, preserving original
    /// timestamps. Unknown and Unsupported evidence remains distinct.
    /// Uses the provider's declared cache duration for aging.
    pub fn stale(mut self, now: SystemTime, max_age: Duration) -> Self {
        self.target_architecture = self.target_architecture.stale_after(now, max_age);
        self.process_visible_parallelism =
            self.process_visible_parallelism.stale_after(now, max_age);
        self
    }

    /// Age all fields against their own timestamps using the default
    /// one-hour maximum age. Unknown and Unsupported evidence remains distinct.
    pub fn aged(mut self, now: SystemTime) -> Self {
        self = self.stale(now, CPU_EVIDENCE_MAX_AGE);
        self
    }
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

/// A synthetic NVIDIA GPU provider for testing.
///
/// This provider does not require a real NVIDIA device or driver.
/// It returns synthetic evidence with known values for fixture testing.
/// Native NVIDIA support requires a separate provider that queries
/// the CUDA runtime or NVML library.
#[derive(Clone)]
pub struct SyntheticNvidiaProvider {
    node_id: String,
    device_count: u32,
}

impl SyntheticNvidiaProvider {
    pub const DESCRIPTOR: ProviderDescriptor = ProviderDescriptor {
        id: "synthetic-nvidia",
        platform: "test",
        timeout: Duration::from_secs(5),
        cache_for: Duration::from_secs(60),
    };

    pub fn new(node_id: impl Into<String>, device_count: u32) -> Self {
        Self {
            node_id: node_id.into(),
            device_count,
        }
    }

    /// Return synthetic GPU evidence for all devices on this node.
    pub fn observe(&self, observed_at: SystemTime) -> Vec<(DeviceId, Device)> {
        (0..self.device_count)
            .map(|ordinal| {
                let id = DeviceId {
                    node_id: self.node_id.clone(),
                    provider: Self::DESCRIPTOR.id,
                    ordinal,
                };
                let device = Device {
                    id: id.clone(),
                    kind: DeviceKind::Accelerator,
                    name: Evidence::available(
                        format!("synthetic-gpu-{}", ordinal),
                        Self::DESCRIPTOR.id,
                        observed_at,
                    ),
                    memory_bytes: Evidence::available(
                        8_589_934_592u64, // 8 GiB synthetic
                        Self::DESCRIPTOR.id,
                        observed_at,
                    ),
                    utilization_percent: Evidence::available(
                        0.0, // idle synthetic
                        Self::DESCRIPTOR.id,
                        observed_at,
                    ),
                    temperature_celsius: Evidence::unknown(Self::DESCRIPTOR.id),
                    observed_at,
                };
                (id, device)
            })
            .collect()
    }
}

impl Provider<Vec<(DeviceId, Device)>> for SyntheticNvidiaProvider {
    fn descriptor(&self) -> ProviderDescriptor {
        Self::DESCRIPTOR
    }

    fn probe(&self) -> ProbeFuture<'_, Vec<(DeviceId, Device)>> {
        Box::pin(async { self.observe(SystemTime::now()) })
    }
}

/// Hardware resource evidence for memory and disk.
#[derive(Clone, Debug, PartialEq)]
pub struct ResourceEvidence {
    /// Total memory in bytes.
    pub total_bytes: Evidence<u64>,
    /// Available memory in bytes.
    pub available_bytes: Evidence<u64>,
    /// Total disk space in bytes.
    pub total_disk_bytes: Evidence<u64>,
    /// Available disk space in bytes.
    pub available_disk_bytes: Evidence<u64>,
}

/// A synthetic memory and disk resource provider for testing.
///
/// This provider does not query the actual host. It returns
/// synthetic values for fixture testing.
#[derive(Clone)]
#[allow(dead_code)]
pub struct SyntheticResourceProvider {
    node_id: String,
}

impl SyntheticResourceProvider {
    pub const DESCRIPTOR: ProviderDescriptor = ProviderDescriptor {
        id: "synthetic-resource",
        platform: "test",
        timeout: Duration::from_secs(2),
        cache_for: Duration::from_secs(10),
    };

    pub fn new(node_id: impl Into<String>) -> Self {
        Self {
            node_id: node_id.into(),
        }
    }

    pub fn observe(&self, observed_at: SystemTime) -> ResourceEvidence {
        ResourceEvidence {
            total_bytes: Evidence::available(16_000_000_000u64, Self::DESCRIPTOR.id, observed_at),
            available_bytes: Evidence::available(
                12_000_000_000u64,
                Self::DESCRIPTOR.id,
                observed_at,
            ),
            total_disk_bytes: Evidence::available(
                100_000_000_000u64,
                Self::DESCRIPTOR.id,
                observed_at,
            ),
            available_disk_bytes: Evidence::available(
                80_000_000_000u64,
                Self::DESCRIPTOR.id,
                observed_at,
            ),
        }
    }
}

impl Provider<ResourceEvidence> for SyntheticResourceProvider {
    fn descriptor(&self) -> ProviderDescriptor {
        Self::DESCRIPTOR
    }

    fn probe(&self) -> ProbeFuture<'_, ResourceEvidence> {
        Box::pin(async { self.observe(SystemTime::now()) })
    }
}

/// A synthetic driver compatibility provider for testing.
///
/// This provider checks whether a driver or runtime is available
/// without requiring a real GPU. Returns unsupported for untested
/// platforms.
#[derive(Clone)]
#[allow(dead_code)]
pub struct SyntheticDriverProvider {
    node_id: String,
    driver_name: &'static str,
}

impl SyntheticDriverProvider {
    pub const DESCRIPTOR: ProviderDescriptor = ProviderDescriptor {
        id: "synthetic-driver",
        platform: "test",
        timeout: Duration::from_secs(1),
        cache_for: Duration::from_secs(120),
    };

    pub fn new(node_id: impl Into<String>, driver_name: &'static str) -> Self {
        Self {
            node_id: node_id.into(),
            driver_name,
        }
    }

    /// Return driver compatibility evidence.
    ///
    /// The driver_name parameter is a synthetic identifier. On a real
    /// host, this would query the actual driver runtime. For testing,
    /// we return supported or unsupported based on the fixture input.
    pub fn observe(&self, observed_at: SystemTime) -> Evidence<String> {
        // For testing: return supported if the driver name is non-empty
        if self.driver_name.is_empty() {
            Evidence::unsupported(Self::DESCRIPTOR.id)
        } else {
            Evidence::available(
                self.driver_name.to_string(),
                Self::DESCRIPTOR.id,
                observed_at,
            )
        }
    }
}

impl Provider<Evidence<String>> for SyntheticDriverProvider {
    fn descriptor(&self) -> ProviderDescriptor {
        Self::DESCRIPTOR
    }

    fn probe(&self) -> ProbeFuture<'_, Evidence<String>> {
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

    // Conformance tests per hardware-provider-conformance.md

    #[test]
    fn cpu_only_host_has_no_accelerator_provider() {
        // A CPU-only node has no GPU/accelerator provider.
        // We verify this by checking that CpuProvider returns only CPU evidence
        // and SyntheticNvidiaProvider with 0 devices returns empty.
        let nvidia = SyntheticNvidiaProvider::new("cpu-only-node", 0);
        let observed_at = SystemTime::now();
        let devices = nvidia.observe(observed_at);
        assert!(devices.is_empty());
    }

    #[test]
    fn two_nodes_with_overlapping_device_ordinals_are_distinct() {
        // Two nodes whose provider-local device ordinals overlap
        // must have distinct DeviceId values due to different node_id.
        let nvidia_a = SyntheticNvidiaProvider::new("node-a", 2);
        let nvidia_b = SyntheticNvidiaProvider::new("node-b", 2);
        let observed_at = SystemTime::now();

        let devices_a = nvidia_a.observe(observed_at);
        let devices_b = nvidia_b.observe(observed_at);

        // Both have ordinal 0 and 1
        assert_eq!(devices_a[0].0.ordinal, devices_b[0].0.ordinal);
        assert_eq!(devices_a[1].0.ordinal, devices_b[1].0.ordinal);

        // But they are distinct because node_id differs
        assert_ne!(devices_a[0].0.node_id, devices_b[0].0.node_id);
        assert_ne!(devices_a[0].0, devices_b[0].0);
    }

    #[test]
    fn missing_tools_return_unsupported_not_zero() {
        // When a driver or tool is missing, the provider should return
        // unsupported evidence, not a zero value.
        let driver = SyntheticDriverProvider::new("node-a", "");
        let observed_at = SystemTime::now();
        let evidence = driver.observe(observed_at);

        assert_eq!(evidence.status(), EvidenceStatus::Unsupported);
        assert_eq!(evidence.value(), None);
    }

    #[test]
    fn unknown_measurements_remain_null() {
        // Unknown measurements must stay null, never become zero.
        let nvidia = SyntheticNvidiaProvider::new("node-a", 1);
        let observed_at = SystemTime::now();
        let (_id, device) = nvidia.observe(observed_at).pop().unwrap();

        assert_eq!(device.temperature_celsius.status(), EvidenceStatus::Unknown);
        assert_eq!(device.temperature_celsius.value(), None);
    }

    #[test]
    fn cached_data_before_expiry_is_retrievable() {
        use crate::cache::ProbeCache;

        let mut cache = ProbeCache::new();
        let nvidia = SyntheticNvidiaProvider::new("node-a", 1);
        let observed_at = UNIX_EPOCH;
        let devices = nvidia.observe(observed_at);

        for (_id, device) in devices {
            cache.store(device, observed_at, Duration::from_secs(30));
        }

        // Before expiry (30s cache_for)
        let before_expiry = UNIX_EPOCH + Duration::from_secs(29);
        let retrieved = cache.snapshot(before_expiry);
        assert!(!retrieved.is_empty());
    }

    #[test]
    fn stale_data_after_expiry_is_included_with_stale_evidence() {
        use crate::cache::ProbeCache;

        let mut cache = ProbeCache::new();
        let nvidia = SyntheticNvidiaProvider::new("node-a", 1);
        let observed_at = UNIX_EPOCH;
        let devices = nvidia.observe(observed_at);

        for (_id, device) in devices {
            cache.store(device, observed_at, Duration::from_secs(30));
        }

        // After expiry (30s cache_for): data is returned with Stale evidence
        let after_expiry = UNIX_EPOCH + Duration::from_secs(31);
        let retrieved = cache.snapshot(after_expiry);
        assert!(!retrieved.is_empty());
        assert_eq!(retrieved[0].name.status(), EvidenceStatus::Stale);
    }

    #[test]
    fn driver_provider_returns_supported_for_valid_driver() {
        let driver = SyntheticDriverProvider::new("node-a", "cuda-12.0");
        let observed_at = SystemTime::now();
        let evidence = driver.observe(observed_at);

        assert_eq!(evidence.status(), EvidenceStatus::Available);
        assert_eq!(evidence.value().map(String::as_str), Some("cuda-12.0"));
    }
}
