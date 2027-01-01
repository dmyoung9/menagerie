//! Node-local allocation and request ownership. No engine I/O runs under this lock.
//!
//! The reviewed-plan adapter must select the node-owned pool and verify the plan
//! before using this owner. Allocation handles are not authorization credentials.

use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicU8, Ordering},
    },
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Phase {
    Starting,
    Ready,
    Degraded,
    Draining,
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Cleaned {
    Stopped,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Denied {
    ShuttingDown,
    Capacity,
    AlreadyOwned,
    StaleAllocation,
    NotReady,
    Busy,
    NotDraining,
    MeasuredHeadroom,
    MeasuredTemperature,
}

/// Only fresh measurements belong here. Unknown or stale readings are None.
/// Estimates never become allocation limits or reclaim triggers.
#[derive(Clone, Debug, Default)]
pub struct Safeguards {
    pub available_ram_mib: Option<u64>,
    pub ram_floor_mib: u64,
    pub device: Option<DeviceMeasurement>,
}

#[derive(Clone, Debug)]
pub struct DeviceMeasurement {
    pub id: String,
    pub available_mib: Option<u64>,
    pub temperature_c: Option<i32>,
    pub device_floor_mib: u64,
    pub temperature_ceiling_c: Option<i32>,
}

impl Safeguards {
    fn check(&self, device_id: Option<&str>) -> Result<(), Denied> {
        let device = self
            .device
            .as_ref()
            .filter(|d| Some(d.id.as_str()) == device_id);
        if device
            .and_then(|d| d.temperature_c.zip(d.temperature_ceiling_c))
            .is_some_and(|(observed, ceiling)| observed >= ceiling)
        {
            return Err(Denied::MeasuredTemperature);
        }
        if self.ram_pressure() || device.is_some_and(DeviceMeasurement::pressure) {
            return Err(Denied::MeasuredHeadroom);
        }
        Ok(())
    }

    fn ram_pressure(&self) -> bool {
        self.available_ram_mib
            .is_some_and(|available| available < self.ram_floor_mib)
    }
}

impl DeviceMeasurement {
    fn pressure(&self) -> bool {
        self.available_mib
            .is_some_and(|available| available < self.device_floor_mib)
    }
}

#[derive(Clone, Debug, Default)]
pub struct ResidentPolicy {
    pub protected: bool,
    pub device_id: Option<String>,
    /// When the adapter owns idle residency, keep this None.
    pub idle_timeout: Option<Duration>,
}

#[derive(Clone, Debug)]
pub struct Allocation {
    pool: String,
    generation: Arc<AtomicU8>,
}

impl Allocation {
    pub fn pool(&self) -> &str {
        &self.pool
    }

    /// Terminal outcome remains available to this allocation's observer even
    /// after its pool key can be used again.
    pub fn cleanup(&self) -> Option<Cleaned> {
        match self.generation.load(Ordering::Acquire) {
            1 => Some(Cleaned::Stopped),
            2 => Some(Cleaned::Failed),
            _ => None,
        }
    }
}

struct Resident {
    generation: Arc<AtomicU8>,
    phase: Phase,
    policy: ResidentPolicy,
    active: usize,
    idle_since: Instant,
}

#[derive(Default)]
struct State {
    shutting_down: bool,
    requests: usize,
    residents: BTreeMap<String, Resident>,
}

pub struct Owner {
    state: Mutex<State>,
    capacity: usize,
    request_capacity: usize,
}

impl Owner {
    pub fn new(capacity: usize, request_capacity: usize) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::default(),
            capacity,
            request_capacity,
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("lifecycle state poisoned")
    }

    /// Local, delegated and on-demand callers must use the same owner and pool
    /// key. Insert Starting before any spawn; a failed or uncertain child keeps
    /// the key until its supervisor confirms cleanup.
    pub fn reserve(
        &self,
        pool: String,
        policy: ResidentPolicy,
        measured: Safeguards,
        now: Instant,
    ) -> Result<Allocation, Denied> {
        let mut state = self.lock();
        if state.shutting_down {
            return Err(Denied::ShuttingDown);
        }
        if state.residents.contains_key(&pool) {
            return Err(Denied::AlreadyOwned);
        }
        if state.residents.len() >= self.capacity {
            return Err(Denied::Capacity);
        }
        measured.check(policy.device_id.as_deref())?;
        let generation = Arc::new(AtomicU8::new(0));
        state.residents.insert(
            pool.clone(),
            Resident {
                generation: generation.clone(),
                phase: Phase::Starting,
                policy,
                active: 0,
                idle_since: now,
            },
        );
        Ok(Allocation { pool, generation })
    }

    fn resident<'a>(state: &'a mut State, key: &Allocation) -> Result<&'a mut Resident, Denied> {
        state
            .residents
            .get_mut(&key.pool)
            .filter(|resident| Arc::ptr_eq(&resident.generation, &key.generation))
            .ok_or(Denied::StaleAllocation)
    }

    pub fn phase(&self, key: &Allocation) -> Result<Phase, Denied> {
        Ok(Self::resident(&mut self.lock(), key)?.phase)
    }

    pub fn health(&self, key: &Allocation, healthy: bool, now: Instant) -> Result<(), Denied> {
        let mut state = self.lock();
        let resident = Self::resident(&mut state, key)?;
        match resident.phase {
            Phase::Starting if healthy => {
                resident.phase = Phase::Ready;
                resident.idle_since = now;
            }
            Phase::Ready | Phase::Degraded => {
                resident.phase = if healthy {
                    Phase::Ready
                } else {
                    Phase::Degraded
                };
            }
            _ => return Err(Denied::NotReady),
        }
        Ok(())
    }

    /// A heartbeat timeout, early exit or failed startup closes admission but
    /// does not prove that the old process tree is gone.
    pub fn failed(&self, key: &Allocation) -> Result<(), Denied> {
        let mut state = self.lock();
        let resident = Self::resident(&mut state, key)?;
        if resident.phase != Phase::Draining {
            resident.phase = Phase::Failed;
        }
        Ok(())
    }

    pub fn admit(self: &Arc<Self>, key: &Allocation) -> Result<RequestLease, Denied> {
        let mut state = self.lock();
        if state.shutting_down {
            return Err(Denied::ShuttingDown);
        }
        if state.requests >= self.request_capacity {
            return Err(Denied::Capacity);
        }
        let resident = Self::resident(&mut state, key)?;
        if resident.phase != Phase::Ready {
            return Err(Denied::NotReady);
        }
        resident.active += 1;
        state.requests += 1;
        Ok(RequestLease {
            owner: self.clone(),
            key: key.clone(),
        })
    }

    /// Explicit reviewed stop. This non-interrupting variant does not stop an
    /// allocation with requests in flight. Only the first caller wins teardown.
    pub fn stop_idle(&self, key: &Allocation) -> Result<bool, Denied> {
        let mut state = self.lock();
        let resident = Self::resident(&mut state, key)?;
        if resident.phase == Phase::Draining {
            return Ok(false);
        }
        if resident.active != 0 {
            return Err(Denied::Busy);
        }
        resident.phase = Phase::Draining;
        Ok(true)
    }

    /// Atomically select and claim one eligible resident. The caller must take
    /// a fresh reading before considering another pressure-driven reclaim.
    pub fn reclaim(
        &self,
        reviewed: &[Allocation],
        measured: Safeguards,
        now: Instant,
    ) -> Option<Allocation> {
        let mut state = self.lock();
        if state.shutting_down {
            return None;
        }
        let candidate = reviewed
            .iter()
            .filter_map(|key| {
                let resident = state.residents.get(&key.pool)?;
                let pressure = measured.ram_pressure()
                    || measured.device.as_ref().is_some_and(|device| {
                        resident.policy.device_id.as_deref() == Some(device.id.as_str())
                            && device.pressure()
                    });
                (Arc::ptr_eq(&resident.generation, &key.generation)
                    && resident.phase == Phase::Ready
                    && resident.active == 0
                    && !resident.policy.protected
                    && (pressure
                        || resident.policy.idle_timeout.is_some_and(|timeout| {
                            now.saturating_duration_since(resident.idle_since) >= timeout
                        })))
                .then_some((key, resident.idle_since))
            })
            .min_by_key(|(key, idle)| (*idle, &key.pool))?
            .0;
        Self::resident(&mut state, candidate).ok()?.phase = Phase::Draining;
        Some(candidate.clone())
    }

    /// Supervisor-confirmed teardown, not an instruction to signal a saved PID.
    pub fn cleaned(&self, key: &Allocation) -> Result<(), Denied> {
        let mut state = self.lock();
        let resident = Self::resident(&mut state, key)?;
        if !matches!(resident.phase, Phase::Draining | Phase::Failed) {
            return Err(Denied::NotDraining);
        }
        if resident.active != 0 {
            return Err(Denied::Busy);
        }
        let result = if resident.phase == Phase::Failed {
            2
        } else {
            1
        };
        resident.generation.store(result, Ordering::Release);
        state.residents.remove(&key.pool);
        Ok(())
    }

    /// Closes new admission and returns the allocations the supervisor still
    /// owns, including launches whose readiness probe has not completed.
    pub fn shutdown(&self) -> Vec<Allocation> {
        let mut state = self.lock();
        state.shutting_down = true;
        state
            .residents
            .iter_mut()
            .filter_map(|(pool, resident)| {
                if resident.phase == Phase::Draining {
                    return None;
                }
                resident.phase = Phase::Draining;
                Some(Allocation {
                    pool: pool.clone(),
                    generation: resident.generation.clone(),
                })
            })
            .collect()
    }
}

/// Move this into the task that owns upstream work, not just the downstream
/// response. Dropping a socket is not confirmation that the engine stopped.
#[must_use]
pub struct RequestLease {
    owner: Arc<Owner>,
    key: Allocation,
}

impl Drop for RequestLease {
    fn drop(&mut self) {
        let mut state = self.owner.lock();
        let resident = Owner::resident(&mut state, &self.key)
            .expect("live requests pin their allocation generation");
        resident.active -= 1;
        if resident.active == 0 {
            resident.idle_since = Instant::now();
        }
        state.requests -= 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reserve(owner: &Owner, pool: &str, policy: ResidentPolicy) -> Allocation {
        owner
            .reserve(pool.into(), policy, Safeguards::default(), Instant::now())
            .unwrap()
    }

    #[test]
    fn failed_replacement_cannot_report_ready_or_accept_stale_readiness() {
        let owner = Owner::new(1, 1);
        let other = Owner::new(1, 1);
        let original = reserve(&owner, "pool", ResidentPolicy::default());
        let foreign = reserve(&other, "pool", ResidentPolicy::default());
        assert_eq!(owner.phase(&foreign), Err(Denied::StaleAllocation));
        owner.health(&original, true, Instant::now()).unwrap();
        assert!(owner.stop_idle(&original).unwrap());
        assert!(!owner.stop_idle(&original).unwrap());
        owner.cleaned(&original).unwrap();
        let replacement = reserve(&owner, "pool", ResidentPolicy::default());
        owner.failed(&replacement).unwrap();
        assert_eq!(owner.phase(&replacement), Ok(Phase::Failed));
        assert_eq!(
            owner.health(&original, true, Instant::now()),
            Err(Denied::StaleAllocation)
        );
        assert_eq!(
            owner.health(&replacement, true, Instant::now()),
            Err(Denied::NotReady)
        );
        assert!(matches!(owner.admit(&replacement), Err(Denied::NotReady)));
        assert!(matches!(
            owner.reserve(
                "pool".into(),
                ResidentPolicy::default(),
                Safeguards::default(),
                Instant::now()
            ),
            Err(Denied::AlreadyOwned)
        ));
    }

    #[test]
    fn measured_pressure_reclaims_only_reviewed_idle_residents_on_the_affected_device() {
        let owner = Owner::new(6, 1);
        let tracked = |protected, device: &str| ResidentPolicy {
            protected,
            device_id: Some(device.into()),
            idle_timeout: None,
        };
        let busy = reserve(&owner, "busy", tracked(false, "gpu-a"));
        let pinned = reserve(&owner, "pinned", tracked(true, "gpu-a"));
        let wrong_device = reserve(&owner, "other", tracked(false, "gpu-b"));
        let unreviewed = reserve(&owner, "unreviewed", tracked(false, "gpu-a"));
        let idle = reserve(&owner, "idle", tracked(false, "gpu-a"));
        for key in [&busy, &pinned, &wrong_device, &unreviewed, &idle] {
            owner.health(key, true, Instant::now()).unwrap();
        }
        let lease = owner.admit(&busy).unwrap();
        let reviewed = [
            busy.clone(),
            pinned.clone(),
            wrong_device.clone(),
            idle.clone(),
        ];
        let device = DeviceMeasurement {
            id: "gpu-a".into(),
            available_mib: Some(11),
            temperature_c: None,
            device_floor_mib: 12,
            temperature_ceiling_c: Some(80),
        };
        let measured = Safeguards {
            device: Some(device.clone()),
            ..Safeguards::default()
        };
        assert!(matches!(
            owner.reserve(
                "new".into(),
                tracked(false, "gpu-a"),
                measured.clone(),
                Instant::now()
            ),
            Err(Denied::MeasuredHeadroom)
        ));
        let hot = Safeguards {
            device: Some(DeviceMeasurement {
                available_mib: None,
                temperature_c: Some(90),
                ..device
            }),
            ..Safeguards::default()
        };
        assert!(matches!(
            owner.reserve("new".into(), tracked(false, "gpu-a"), hot, Instant::now()),
            Err(Denied::MeasuredTemperature)
        ));
        assert!(
            owner
                .reclaim(&reviewed, Safeguards::default(), Instant::now())
                .is_none()
        );
        let reclaimed = owner
            .reclaim(&reviewed, measured.clone(), Instant::now())
            .unwrap();
        assert_eq!(reclaimed.pool(), idle.pool());
        assert!(owner.reclaim(&reviewed, measured, Instant::now()).is_none());
        owner.cleaned(&reclaimed).unwrap();
        assert_eq!(owner.stop_idle(&busy), Err(Denied::Busy));
        assert_eq!(owner.phase(&busy), Ok(Phase::Ready));
        for surviving in [&pinned, &wrong_device, &unreviewed] {
            assert_eq!(owner.phase(surviving), Ok(Phase::Ready));
        }
        assert!(matches!(owner.admit(&busy), Err(Denied::Capacity)));
        drop(lease);
        let next = owner.admit(&busy).unwrap();
        owner.health(&busy, false, Instant::now()).unwrap();
        assert_eq!(owner.phase(&busy), Ok(Phase::Degraded));
        drop(next);
        assert!(matches!(owner.admit(&busy), Err(Denied::NotReady)));
    }

    #[test]
    fn idle_timeout_and_shutdown_during_activation_are_distinct() {
        let owner = Owner::new(2, 1);
        let idle = reserve(
            &owner,
            "idle",
            ResidentPolicy {
                idle_timeout: Some(Duration::from_secs(3)),
                ..ResidentPolicy::default()
            },
        );
        let now = Instant::now();
        owner.health(&idle, true, now).unwrap();
        assert!(
            owner
                .reclaim(std::slice::from_ref(&idle), Safeguards::default(), now)
                .is_none()
        );
        assert!(
            owner
                .reclaim(
                    std::slice::from_ref(&idle),
                    Safeguards::default(),
                    now + Duration::from_secs(3),
                )
                .is_some()
        );
        let activating = reserve(&owner, "activating", ResidentPolicy::default());
        let pending = owner.shutdown();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].pool(), activating.pool());
        assert!(owner.shutdown().is_empty());
        assert_eq!(owner.health(&activating, true, now), Err(Denied::NotReady));
        assert!(matches!(
            owner.admit(&activating),
            Err(Denied::ShuttingDown)
        ));
        owner.cleaned(&activating).unwrap();
        owner.cleaned(&idle).unwrap();
    }

    #[tokio::test]
    async fn task_cancellation_releases_request_capacity() {
        let owner = Owner::new(1, 1);
        let key = reserve(&owner, "pool", ResidentPolicy::default());
        owner.health(&key, true, Instant::now()).unwrap();
        let lease = owner.admit(&key).unwrap();
        let task = tokio::spawn(async move {
            let _lease = lease;
            std::future::pending::<()>().await;
        });
        assert_eq!(owner.stop_idle(&key), Err(Denied::Busy));
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        let next = owner.admit(&key).unwrap();
        assert!(matches!(owner.admit(&key), Err(Denied::Capacity)));
        drop(next);
        assert!(owner.stop_idle(&key).unwrap());
    }
}
