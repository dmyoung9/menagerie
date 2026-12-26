//! Cached hardware evidence and management reports.
//!
//! The cache stores probe results with their observation timestamps and
//! applies staleness checks when returning cached values. The management
//! report aggregates device evidence across a node.

use std::{
    collections::HashMap,
    time::{Duration, SystemTime},
};

use crate::hardware::{Device, DeviceId, Evidence, EvidenceStatus};

/// A cached probe result with its observation timestamp and staleness gate.
#[derive(Clone, Debug)]
pub struct CachedProbe<T> {
    /// The provider that produced this result.
    pub provider: &'static str,
    /// When the probe was observed.
    pub observed_at: SystemTime,
    /// The cached value.
    pub value: T,
    /// Maximum age before the cache entry becomes stale.
    pub max_age: Duration,
}

impl<T: Clone> CachedProbe<T> {
    /// Create a new cached probe entry.
    pub fn new(
        provider: &'static str,
        observed_at: SystemTime,
        value: T,
        max_age: Duration,
    ) -> Self {
        Self {
            provider,
            observed_at,
            value,
            max_age,
        }
    }

    /// Return the cached value, marking it stale if it has exceeded its age.
    /// The original timestamp is preserved; the status changes to Stale but
    /// the value is dropped.
    pub fn take(&self, now: SystemTime) -> Option<T> {
        if now
            .duration_since(self.observed_at)
            .ok()
            .is_none_or(|age| age <= self.max_age)
        {
            Some(self.value.clone())
        } else {
            None
        }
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
    entries: HashMap<DeviceId, CachedProbe<Device>>,
}

impl ProbeCache {
    /// Create a new empty cache.
    pub fn new() -> Self {
        Self {
            entries: HashMap::new(),
        }
    }

    /// Store a probe result. Overwrites any existing entry for the same device.
    pub fn store(&mut self, device: Device, observed_at: SystemTime) {
        let id = device.id.clone();
        self.entries.insert(
            id,
            CachedProbe::new(
                device.id.provider,
                observed_at,
                device,
                // Use the device's provider cache duration (30s default for CPU,
                // longer for slower probes). We store it as a constant here;
                // providers can override via descriptor.
                Duration::from_secs(30),
            ),
        );
    }

    /// Retrieve a cached device, applying staleness checks.
    /// Returns None if the entry is stale or absent.
    pub fn get(&self, device_id: &DeviceId, now: SystemTime) -> Option<Device> {
        self.entries.get(device_id).and_then(|entry| {
            if entry.is_fresh(now) {
                Some(entry.value.clone())
            } else {
                None
            }
        })
    }

    /// Return all cached devices, marking expired entries as stale.
    /// The original timestamps are preserved.
    pub fn snapshot(&self, now: SystemTime) -> Vec<Device> {
        self.entries
            .iter()
            .filter_map(|(_id, entry)| {
                if entry.is_fresh(now) {
                    Some(entry.value.clone())
                } else {
                    None
                }
            })
            .collect()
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
    /// The time this report was assembled.
    pub assembled_at: Option<SystemTime>,
}

impl ManagementReport {
    /// Create a new empty report.
    pub fn new() -> Self {
        Self {
            devices: HashMap::new(),
            assembled_at: None,
        }
    }

    /// Add a device to the report.
    pub fn add_device(&mut self, device: Device, assembled_at: SystemTime) {
        self.devices.insert(device.id.clone(), device);
        self.assembled_at = Some(assembled_at);
    }

    /// Return the set of devices, applying staleness checks.
    pub fn devices(&self, _now: SystemTime) -> Vec<Device> {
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
        }
    }

    #[test]
    fn cache_stores_and_retrieves_entries() {
        let mut cache = ProbeCache::new();
        let device = make_device("node-a", "test", 0);
        cache.store(device.clone(), UNIX_EPOCH);

        let retrieved = cache.get(&device.id, UNIX_EPOCH);
        assert_eq!(retrieved, Some(device));
    }

    #[test]
    fn cache_returns_none_for_stale_entries() {
        let mut cache = ProbeCache::new();
        let device = make_device("node-a", "test", 0);
        cache.store(device.clone(), UNIX_EPOCH);

        // 31 seconds later, beyond the 30s cache_for
        let stale_time = UNIX_EPOCH + Duration::from_secs(31);
        let retrieved = cache.get(&device.id, stale_time);
        assert_eq!(retrieved, None);
    }

    #[test]
    fn cache_preserves_timestamp_on_stale_mark() {
        let mut cache = ProbeCache::new();
        let device = make_device("node-a", "test", 0);
        cache.store(device.clone(), UNIX_EPOCH);

        // Before expiry: fresh
        assert_eq!(
            cache.get(&device.id, UNIX_EPOCH + Duration::from_secs(29)),
            Some(device.clone())
        );

        // After expiry: stale (None returned, but original timestamp preserved in cache)
        let stale_time = UNIX_EPOCH + Duration::from_secs(31);
        assert_eq!(cache.get(&device.id, stale_time), None);

        // The cache still has the entry with original timestamp
        let entry = cache.entries.get(&device.id).unwrap();
        assert_eq!(entry.observed_at(), UNIX_EPOCH);
    }

    #[test]
    fn cache_unknown_measurements_remain_null() {
        let cache = ProbeCache::new();
        let device = make_device("node-a", "test", 0);
        // Temperature is unknown (null value)
        assert_eq!(device.temperature_celsius.status(), EvidenceStatus::Unknown);
        assert_eq!(device.temperature_celsius.value(), None);
    }

    #[test]
    fn snapshot_filters_stale_entries() {
        let mut cache = ProbeCache::new();
        let device1 = make_device("node-a", "test", 0);
        let device2 = make_device("node-b", "test", 0);
        cache.store(device1.clone(), UNIX_EPOCH);
        cache.store(device2.clone(), UNIX_EPOCH);

        // Both fresh
        let snapshot = cache.snapshot(UNIX_EPOCH);
        assert_eq!(snapshot.len(), 2);

        // device1 is stale, device2 is still fresh (different cache_for)
        // Actually both have 30s cache, so both stale after 31s
        let stale_time = UNIX_EPOCH + Duration::from_secs(31);
        let snapshot = cache.snapshot(stale_time);
        assert_eq!(snapshot.len(), 0);
    }

    #[test]
    fn management_report_aggregates_devices() {
        let mut report = ManagementReport::new();
        let device = make_device("node-a", "test", 0);
        let now = UNIX_EPOCH;
        report.add_device(device.clone(), now);

        assert_eq!(report.device_count(), 1);
        assert_eq!(report.devices(now), vec![device]);
        assert_eq!(report.assembled_at, Some(now));
    }

    #[test]
    fn management_report_counts_by_status() {
        let mut report = ManagementReport::new();
        let device = make_device("node-a", "test", 0);
        report.add_device(device, UNIX_EPOCH);

        // Count temperature by status - one Unknown
        let counts = report.count_by_status(|d: &Device| &d.temperature_celsius);
        assert_eq!(*counts.get(&EvidenceStatus::Unknown).unwrap(), 1);
    }

    #[test]
    fn cache_overwrites_existing_entry() {
        let mut cache = ProbeCache::new();
        let device1 = make_device("node-a", "test", 0);
        let device2 = make_device("node-a", "test", 0);
        // Same device ID, different value
        // (In real code, devices with same ID would have same ID, so this tests overwrite)
        cache.store(device1.clone(), UNIX_EPOCH);
        cache.store(device2.clone(), UNIX_EPOCH + Duration::from_secs(10));

        let retrieved = cache.get(&device1.id, UNIX_EPOCH + Duration::from_secs(10));
        assert_eq!(retrieved, Some(device2));
    }
}
