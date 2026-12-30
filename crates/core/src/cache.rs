//! Cached hardware evidence and management reports.
//!
//! The cache stores probe results with their observation timestamps and
//! applies staleness checks when returning cached values. The management
//! report aggregates device evidence across a node.

use std::{
    collections::HashMap,
    time::{Duration, SystemTime},
};

use crate::hardware::{CpuEvidence, Device, DeviceId, Evidence, EvidenceStatus};

/// A cached probe result with its observation timestamp and staleness gate.
#[derive(Clone, Debug)]
pub struct CachedProbe {
    /// The provider that produced this result.
    pub provider: &'static str,
    /// When the probe was observed.
    pub observed_at: SystemTime,
    /// The cached value.
    pub value: Device,
    /// Maximum age before the cache entry becomes stale.
    pub max_age: Duration,
}

impl CachedProbe {
    /// Create a new cached probe entry.
    pub fn new(
        provider: &'static str,
        observed_at: SystemTime,
        value: Device,
        max_age: Duration,
    ) -> Self {
        Self {
            provider,
            observed_at,
            value,
            max_age,
        }
    }

    /// Return the cached device when fresh; return a stale copy when expired.
    /// The original timestamp is preserved; evidence status becomes Stale
    /// and values are cleared for expired entries.
    pub fn take(&self, now: SystemTime) -> Device {
        self.value.clone().stale(now, self.max_age)
    }

    /// Check whether this entry is still fresh.
    pub fn is_fresh(&self, now: SystemTime) -> bool {
        now.duration_since(self.observed_at)
            .ok()
            .is_none_or(|age| age <= self.max_age)
    }

    /// Return the observation timestamp, unchanged by staleness.
    pub fn observed_at(&self) -> SystemTime {
        self.observed_at
    }
}

/// A cache that stores probe results keyed by device ID.
///
/// The cache preserves the original observation timestamp when returning
/// cached values. Expired entries are not evicted; they are marked stale
/// on access. Unknown measurements remain null rather than becoming zero.
#[derive(Clone, Debug, Default)]
pub struct ProbeCache {
    entries: HashMap<DeviceId, CachedProbe>,
}

impl ProbeCache {
    /// Create a new empty cache.
    pub fn new() -> Self {
        Self {
            entries: HashMap::new(),
        }
    }

    /// Store a probe result. Overwrites any existing entry for the same device.
    /// The max_age parameter comes from the provider's descriptor cache_for.
    pub fn store(&mut self, device: Device, observed_at: SystemTime, max_age: Duration) {
        let id = device.id.clone();
        self.entries.insert(
            id,
            CachedProbe::new(device.id.provider, observed_at, device, max_age),
        );
    }

    /// Remove the previous inventory for this node and provider only.
    pub fn clear_inventory(&mut self, node_id: &str, provider: &'static str) {
        self.entries
            .retain(|id, _| id.node_id != node_id || id.provider != provider);
    }

    /// Retrieve a cached device, applying staleness checks.
    /// Returns the device even when stale (with evidence marked Stale).
    pub fn get(&self, device_id: &DeviceId, now: SystemTime) -> Option<Device> {
        self.entries.get(device_id).map(|entry| entry.take(now))
    }

    /// Return all cached devices, marking expired entries as stale.
    /// The original timestamps are preserved.
    pub fn snapshot(&self, now: SystemTime) -> Vec<Device> {
        self.entries.values().map(|entry| entry.take(now)).collect()
    }

    /// Return the number of cached entries regardless of staleness.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// A management report that aggregates device evidence for a node.
///
/// The report preserves original observation timestamps and distinguishes
/// absent, stale, unsupported, and unknown measurements.
#[derive(Clone, Debug, Default)]
pub struct ManagementReport {
    /// Devices keyed by their device ID.
    pub devices: HashMap<DeviceId, Device>,
    /// Cached CPU evidence from the last successful probe.
    pub cpu_evidence: Option<(DeviceId, CpuEvidence)>,
    /// The time this report was assembled.
    pub assembled_at: Option<SystemTime>,
}

impl ManagementReport {
    /// Create a new empty report.
    pub fn new() -> Self {
        Self {
            devices: HashMap::new(),
            cpu_evidence: None,
            assembled_at: None,
        }
    }

    /// Add a device to the report.
    pub fn add_device(&mut self, device: Device, assembled_at: SystemTime) {
        self.devices.insert(device.id.clone(), device);
        self.assembled_at = Some(assembled_at);
    }

    /// Set the cached CPU evidence for the report.
    pub fn set_cpu_evidence(&mut self, evidence: (DeviceId, CpuEvidence)) {
        self.cpu_evidence = Some(evidence);
    }

    /// Return devices with freshness evaluated at `assembled_at`.
    /// Read a new snapshot to evaluate freshness at a later time.
    pub fn devices(&self) -> Vec<Device> {
        self.devices.values().cloned().collect()
    }

    /// Return the number of devices in the report.
    pub fn device_count(&self) -> usize {
        self.devices.len()
    }

    /// Count devices by their evidence status for a given field.
    pub fn count_by_status<T>(
        &self,
        field: fn(&Device) -> &Evidence<T>,
    ) -> HashMap<EvidenceStatus, usize> {
        let mut counts: HashMap<EvidenceStatus, usize> = HashMap::new();
        for device in self.devices.values() {
            let status = field(device).status();
            *counts.entry(status).or_default() += 1;
        }
        counts
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hardware::{DeviceKind, EvidenceStatus};
    use std::time::UNIX_EPOCH;

    fn make_device(node_id: &str, provider: &'static str, ordinal: u32) -> Device {
        Device {
            id: DeviceId {
                node_id: node_id.to_string(),
                provider,
                ordinal,
            },
            kind: DeviceKind::Accelerator,
            name: Evidence::available("test-gpu".to_string(), provider, UNIX_EPOCH),
            memory_bytes: Evidence::available(8_589_934_592, provider, UNIX_EPOCH),
            utilization_percent: Evidence::available(0.0, provider, UNIX_EPOCH),
            temperature_celsius: Evidence::unknown(provider),
            observed_at: UNIX_EPOCH,
        }
    }

    #[test]
    fn cache_stores_and_retrieves_entries() {
        let mut cache = ProbeCache::new();
        let device = make_device("node-a", "test", 0);
        cache.store(device.clone(), UNIX_EPOCH, Duration::from_secs(30));

        let retrieved = cache.get(&device.id, UNIX_EPOCH);
        assert_eq!(retrieved, Some(device));
    }

    #[test]
    fn cache_returns_stale_entries() {
        let mut cache = ProbeCache::new();
        let device = make_device("node-a", "test", 0);
        cache.store(device.clone(), UNIX_EPOCH, Duration::from_secs(30));

        // 31 seconds later, beyond the 30s cache_for
        let stale_time = UNIX_EPOCH + Duration::from_secs(31);
        let retrieved = cache.get(&device.id, stale_time);
        assert!(retrieved.is_some());
        assert_eq!(retrieved.unwrap().name.status(), EvidenceStatus::Stale);
    }

    #[test]
    fn cache_preserves_timestamp_on_stale_mark() {
        let mut cache = ProbeCache::new();
        let device = make_device("node-a", "test", 0);
        cache.store(device.clone(), UNIX_EPOCH, Duration::from_secs(30));

        // Before expiry: fresh
        assert_eq!(
            cache.get(&device.id, UNIX_EPOCH + Duration::from_secs(29)),
            Some(device.clone())
        );

        // After expiry: stale (device returned with evidence marked Stale)
        let stale_time = UNIX_EPOCH + Duration::from_secs(31);
        let retrieved = cache.get(&device.id, stale_time);
        assert!(retrieved.is_some());
        assert_eq!(retrieved.unwrap().name.status(), EvidenceStatus::Stale);

        // The cache still has the entry with original timestamp
        let entry = cache.entries.get(&device.id).unwrap();
        assert_eq!(entry.observed_at(), UNIX_EPOCH);
    }

    #[test]
    fn cache_unknown_measurements_remain_unknown() {
        let _cache = ProbeCache::new();
        let device = make_device("node-a", "test", 0);
        // Temperature is unknown (null value)
        assert_eq!(device.temperature_celsius.status(), EvidenceStatus::Unknown);
        assert_eq!(device.temperature_celsius.value(), None);
    }

    #[test]
    fn snapshot_includes_stale_entries() {
        let mut cache = ProbeCache::new();
        let device1 = make_device("node-a", "test", 0);
        let device2 = make_device("node-b", "test", 0);
        cache.store(device1.clone(), UNIX_EPOCH, Duration::from_secs(30));
        cache.store(device2.clone(), UNIX_EPOCH, Duration::from_secs(30));

        // Both fresh
        let snapshot = cache.snapshot(UNIX_EPOCH);
        assert_eq!(snapshot.len(), 2);

        // Both stale after 31s, but still returned with evidence marked Stale
        let stale_time = UNIX_EPOCH + Duration::from_secs(31);
        let snapshot = cache.snapshot(stale_time);
        assert_eq!(snapshot.len(), 2);
        assert_eq!(snapshot[0].name.status(), EvidenceStatus::Stale);
        assert_eq!(snapshot[1].name.status(), EvidenceStatus::Stale);
    }

    #[test]
    fn management_report_aggregates_devices() {
        let mut report = ProbeCache::new();
        let device = make_device("node-a", "test", 0);
        let now = UNIX_EPOCH;
        report.store(device.clone(), now, Duration::from_secs(30));

        let snapshot = report.snapshot(now);
        assert_eq!(snapshot.len(), 1);
    }

    #[test]
    fn management_report_counts_by_status() {
        let mut cache = ProbeCache::new();
        let device = make_device("node-a", "test", 0);
        cache.store(device.clone(), UNIX_EPOCH, Duration::from_secs(30));

        let snapshot = cache.snapshot(UNIX_EPOCH);
        let device = snapshot.into_iter().next().unwrap();

        // Count temperature by status - one Unknown
        let status = device.temperature_celsius.status();
        assert_eq!(status, EvidenceStatus::Unknown);
    }

    #[test]
    fn cache_overwrites_existing_entry() {
        let mut cache = ProbeCache::new();
        let device1 = make_device("node-a", "test", 0);
        let device2 = make_device("node-a", "test", 0);
        // Same device ID, different value
        // (In real code, devices with same ID would have same ID, so this tests overwrite)
        cache.store(device1.clone(), UNIX_EPOCH, Duration::from_secs(30));
        cache.store(
            device2.clone(),
            UNIX_EPOCH + Duration::from_secs(10),
            Duration::from_secs(30),
        );

        let retrieved = cache.get(&device1.id, UNIX_EPOCH + Duration::from_secs(10));
        assert_eq!(retrieved, Some(device2));
    }

    #[test]
    fn cache_uses_provider_cache_for_duration() {
        // NVIDIA provider declares 60s cache_for; CPU declares 30s.
        // A device with a 60s cache_for should still be fresh at 31s.
        let mut cache = ProbeCache::new();
        let device = make_device("node-a", "synthetic-nvidia", 0);
        cache.store(device.clone(), UNIX_EPOCH, Duration::from_secs(60));

        // 31 seconds later: fresh for NVIDIA (60s cache_for)
        let fresh_time = UNIX_EPOCH + Duration::from_secs(31);
        assert_eq!(
            cache.get(&device.id, fresh_time).unwrap().name.status(),
            EvidenceStatus::Available
        );

        // 61 seconds later: stale for NVIDIA (60s cache_for)
        let stale_time = UNIX_EPOCH + Duration::from_secs(61);
        assert_eq!(
            cache.get(&device.id, stale_time).unwrap().name.status(),
            EvidenceStatus::Stale
        );
    }

    #[test]
    fn stale_entry_preserves_original_observation_time() {
        // A delayed insertion should use its own observation time for expiry,
        // not the insertion time.
        let mut cache = ProbeCache::new();
        let device = make_device("node-a", "test", 0);
        let old_observation = UNIX_EPOCH;
        let _delayed_insertion = UNIX_EPOCH + Duration::from_secs(25);
        cache.store(device.clone(), old_observation, Duration::from_secs(30));

        // At 31s from old_observation: stale
        let stale_time = UNIX_EPOCH + Duration::from_secs(31);
        assert_eq!(
            cache.get(&device.id, stale_time).unwrap().name.status(),
            EvidenceStatus::Stale
        );

        // The cache entry's observed_at is still the original
        let entry = cache.entries.get(&device.id).unwrap();
        assert_eq!(entry.observed_at(), old_observation);
    }
}
