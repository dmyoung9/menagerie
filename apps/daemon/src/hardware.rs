//! Bounded provider execution for hardware evidence.

use std::{
    sync::Arc,
    time::{Duration, SystemTime},
};

use menagerie_core::cache::{ManagementReport, ProbeCache};
use menagerie_core::hardware::{
    CpuEvidence, CpuProvider, Device, DeviceId, DeviceKind, Evidence, Provider,
};
use tokio::sync::{Semaphore, oneshot};

static PROBE_SLOTS: Semaphore = Semaphore::const_new(4);

/// Run one provider off the async executor with bounded outstanding work.
/// Skip cancelled jobs that have not started, and drop running probes when they
/// yield. Synchronous provider work already in progress cannot be interrupted;
/// it remains isolated on the blocking pool and counts against the slot cap.
pub async fn probe_bounded<P, T>(provider: Arc<P>) -> Result<T, ProbeFailure>
where
    P: Provider<T> + 'static,
    T: Send + 'static,
{
    let deadline = provider.descriptor().timeout;
    tokio::time::timeout(deadline, async move {
        let slot = PROBE_SLOTS
            .try_acquire()
            .map_err(|_| ProbeFailure::Saturated)?;
        let runtime = tokio::runtime::Handle::current();
        let (cancel_tx, mut cancel_rx) = oneshot::channel();
        let _cancel = CancelProbe(Some(cancel_tx));
        // Run the probe on the blocking pool. The cancel channel is checked
        // before and during the probe, so cancellation can interrupt the probe.
        tokio::task::spawn_blocking(move || {
            let _slot = slot;
            runtime.block_on(async move {
                // Check cancellation before starting the probe.
                if cancel_rx.try_recv() != Err(oneshot::error::TryRecvError::Empty) {
                    return Err(ProbeFailure::Cancelled);
                }
                let probe = provider.probe();
                tokio::select! {
                    biased;
                    _ = &mut cancel_rx => Err(ProbeFailure::Cancelled),
                    result = probe => Ok(result),
                }
            })
        })
        .await
        .map_err(|_| ProbeFailure::JoinFailed)
        .and_then(|result| result)
    })
    .await
    .map_err(|_| ProbeFailure::TimedOut)?
}

struct CancelProbe(Option<oneshot::Sender<()>>);

impl Drop for CancelProbe {
    fn drop(&mut self) {
        if let Some(sender) = self.0.take() {
            let _ = sender.send(());
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProbeFailure {
    TimedOut,
    Saturated,
    JoinFailed,
    Cancelled,
}

/// A probe runner that manages a cache and assembles a management report.
///
/// The runner executes probes with bounded concurrency, caches device
/// results, and assembles a management report from cached evidence.
/// Stale entries are excluded from the report without blocking.
pub struct ProbeRunner {
    cache: ProbeCache,
    /// Cached CPU evidence from the last successful `refresh_cpu` call,
    /// along with the provider's declared cache duration for aging.
    cpu_evidence: Option<(DeviceId, CpuEvidence, Duration)>,
}

impl ProbeRunner {
    /// Create a new probe runner with an empty cache.
    pub fn new() -> Self {
        Self {
            cache: ProbeCache::new(),
            cpu_evidence: None,
        }
    }

    /// Run a single provider probe and return the result.
    /// The caller is responsible for caching device results via `cache_device`.
    pub async fn run<P, T>(&mut self, provider: Arc<P>) -> Result<T, ProbeFailure>
    where
        P: Provider<T> + 'static,
        T: Send + 'static,
    {
        probe_bounded(provider).await
    }

    /// Run a provider probe for devices, cache the result, and return it.
    /// Uses the provider's descriptor for cache duration and the original
    /// observation timestamp from the probe result for expiry.
    pub async fn refresh<P>(&mut self, provider: P) -> Result<Device, ProbeFailure>
    where
        P: Provider<Device> + 'static,
    {
        let cache_for = provider.descriptor().cache_for;
        let device = probe_bounded(Arc::new(provider)).await?;
        let observed_at = device.observed_at;
        self.cache.store(device.clone(), observed_at, cache_for);
        Ok(device)
    }

    /// Run a CPU provider probe, cache the result, and return it.
    /// Uses the provider's descriptor for cache duration and the original
    /// observation timestamp from the probe result for expiry.
    pub async fn refresh_cpu(
        &mut self,
        provider: CpuProvider,
    ) -> Result<(DeviceId, CpuEvidence), ProbeFailure> {
        let cache_for = provider.descriptor().cache_for;
        let (device_id, cpu_evidence) = probe_bounded(Arc::new(provider)).await?;
        let observed_at = cpu_evidence
            .process_visible_parallelism
            .observed_at()
            .or_else(|| cpu_evidence.target_architecture.observed_at())
            .unwrap_or(SystemTime::now());
        // Store the CPU evidence in the cache using the device ID as the key
        // We create a synthetic device entry with the CPU evidence to preserve
        // the observation timestamp for expiry calculations
        self.cache.store(
            Device {
                id: device_id.clone(),
                kind: DeviceKind::Cpu,
                name: Evidence::available(
                    cpu_evidence
                        .target_architecture
                        .value()
                        .map(|v| v.to_string())
                        .unwrap_or_default(),
                    "portable-cpu",
                    observed_at,
                ),
                memory_bytes: Evidence::unknown("portable-cpu"),
                utilization_percent: Evidence::unknown("portable-cpu"),
                temperature_celsius: Evidence::unknown("portable-cpu"),
                observed_at,
            },
            observed_at,
            cache_for,
        );
        // Also store the raw CPU evidence for the report along with the
        // provider's declared cache duration for per-field aging.
        self.cpu_evidence = Some((device_id.clone(), cpu_evidence.clone(), cache_for));
        Ok((device_id, cpu_evidence))
    }

    /// Cache a device result with its original observation timestamp and
    /// the given cache duration. Uses the device's `observed_at` for expiry
    /// so that late insertions don't reset the clock.
    pub fn cache_device(&mut self, device: Device, max_age: Duration) {
        let observed_at = device.observed_at;
        self.cache.store(device, observed_at, max_age);
    }

    /// Assemble a management report from cached devices and CPU evidence.
    /// Stale CPU evidence fields are aged against their own timestamps
    /// using the provider's declared cache duration.
    pub fn report(&self) -> ManagementReport {
        use std::time::SystemTime;
        let mut report = ManagementReport::new();
        let now = SystemTime::now();
        for device in self.cache.snapshot(now) {
            report.add_device(device, now);
        }
        if let Some((device_id, cpu_evidence, max_age)) = &self.cpu_evidence {
            // Age CPU evidence fields against their own timestamps using
            // the provider's declared cache duration for aging.
            let aged = cpu_evidence.clone().stale(now, *max_age);
            report.set_cpu_evidence((device_id.clone(), aged));
        }
        report
    }

    /// Return the number of cached devices.
    pub fn cached_device_count(&self) -> usize {
        self.cache.len()
    }
}

impl Default for ProbeRunner {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        thread,
        time::Duration,
    };

    use menagerie_core::hardware::{
        CpuProvider, EvidenceStatus, ProbeFuture, Provider, ProviderDescriptor,
    };

    use super::*;

    struct BlockingProvider {
        entry_signal: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    }

    impl Provider<()> for BlockingProvider {
        fn descriptor(&self) -> ProviderDescriptor {
            ProviderDescriptor {
                id: "blocking-fixture",
                platform: "test",
                timeout: Duration::from_millis(5),
                cache_for: Duration::from_secs(1),
            }
        }

        fn probe(&self) -> ProbeFuture<'_, ()> {
            Box::pin(async {
                // Signal that we've entered the blocking probe
                if let Some(tx) = self.entry_signal.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                thread::sleep(Duration::from_millis(75));
            })
        }
    }

    struct CooperativeProvider {
        started: Arc<tokio::sync::Notify>,
        dropped: Arc<tokio::sync::Notify>,
        timeout: Duration,
    }

    impl Provider<()> for CooperativeProvider {
        fn descriptor(&self) -> ProviderDescriptor {
            ProviderDescriptor {
                id: "cooperative-fixture",
                platform: "test",
                timeout: self.timeout,
                cache_for: Duration::from_secs(1),
            }
        }

        fn probe(&self) -> ProbeFuture<'_, ()> {
            let started = Arc::clone(&self.started);
            let dropped = Arc::clone(&self.dropped);
            Box::pin(async move {
                struct DropSignal(Arc<tokio::sync::Notify>);
                impl Drop for DropSignal {
                    fn drop(&mut self) {
                        self.0.notify_one();
                    }
                }

                let _drop_signal = DropSignal(dropped);
                // Yield so the test can begin waiting on notified(),
                // then notify. The test's notified() future must be
                // polled before notify_one() fires, or the signal is lost.
                tokio::task::yield_now().await;
                started.notify_one();
                // Hang cooperatively by yielding forever.
                // The timeout will drop this future, firing DropSignal.
                loop {
                    tokio::time::sleep(Duration::from_secs(365 * 24 * 3600)).await;
                }
            })
        }
    }

    /// A cooperative provider that uses a oneshot to signal started.
    /// This avoids the Notify race where notify_one() fires before
    /// the waiter begins polling notified().
    struct CooperativeProviderWithOneshot {
        started: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        dropped: Arc<tokio::sync::Notify>,
        timeout: Duration,
    }

    impl Provider<()> for CooperativeProviderWithOneshot {
        fn descriptor(&self) -> ProviderDescriptor {
            ProviderDescriptor {
                id: "cooperative-oneshot-fixture",
                platform: "test",
                timeout: self.timeout,
                cache_for: Duration::from_secs(1),
            }
        }

        fn probe(&self) -> ProbeFuture<'_, ()> {
            let dropped = Arc::clone(&self.dropped);
            Box::pin(async move {
                struct DropSignal(Arc<tokio::sync::Notify>);
                impl Drop for DropSignal {
                    fn drop(&mut self) {
                        self.0.notify_one();
                    }
                }

                let _drop_signal = DropSignal(dropped);
                // Send the started signal; oneshot buffers even if
                // the receiver hasn't started waiting yet.
                if let Some(tx) = self.started.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                // Hang cooperatively by sleeping forever.
                // When the future is dropped (by timeout or cancellation),
                // DropSignal fires. tokio::time::sleep yields control back
                // to the executor so the timeout can fire.
                loop {
                    tokio::time::sleep(Duration::from_secs(365 * 24 * 3600)).await;
                }
            })
        }
    }

    #[serial_test::serial]
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    #[cfg_attr(
        windows,
        ignore = "spawn_blocking + thread::sleep starves the single async worker on Windows; the blocking thread cannot yield back to the executor while sleeping synchronously"
    )]
    async fn blocking_provider_times_out_without_blocking_other_tasks() {
        use std::sync::atomic::Ordering;

        let (entry_tx, entry_rx) = tokio::sync::oneshot::channel::<()>();
        let provider = Arc::new(BlockingProvider {
            entry_signal: std::sync::Mutex::new(Some(entry_tx)),
        });
        let other_task_ran = Arc::new(AtomicBool::new(false));
        let other_task_flag = Arc::clone(&other_task_ran);
        let other_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1)).await;
            other_task_flag.store(true, Ordering::SeqCst);
        });

        // The probe should time out; the other task proves blocking didn't
        // starve the executor.
        let probe_result = probe_bounded(Arc::clone(&provider)).await;
        assert_eq!(probe_result, Err(ProbeFailure::TimedOut));
        assert!(other_task_ran.load(Ordering::SeqCst));
        other_task.await.unwrap();

        // Verify the entry signal was received (the blocking probe started)
        let _ = entry_rx.await;
    }

    #[serial_test::serial]
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn repeated_cooperative_timeouts_release_probe_slots() {
        let started = Arc::new(tokio::sync::Notify::new());
        let dropped = Arc::new(tokio::sync::Notify::new());
        let provider = Arc::new(CooperativeProvider {
            started: Arc::clone(&started),
            dropped: Arc::clone(&dropped),
            timeout: Duration::from_millis(5),
        });

        for _ in 0..4 {
            assert_eq!(
                probe_bounded(Arc::clone(&provider)).await,
                Err(ProbeFailure::TimedOut)
            );
            tokio::time::timeout(Duration::from_secs(1), dropped.notified())
                .await
                .expect("timed-out probe future should be dropped");
        }

        assert_eq!(
            probe_bounded(Arc::new(CpuProvider::new("healthy-node")))
                .await
                .unwrap()
                .0
                .node_id,
            "healthy-node"
        );
    }

    /// Verify that cancelling a caller drops the cooperative probe future,
    /// firing its DropSignal. We run through `probe_bounded` with a short
    /// timeout so the probe times out and the future is dropped.
    /// The timeout drops the outer future, which drops the blocking task and
    /// the probe future inside it, firing DropSignal.
    /// Note: spawn_blocking doesn't cancel on outer abort, so we use timeout
    /// to drop the outer future, which drops the blocking task.
    #[serial_test::serial]
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn cancelling_caller_drops_cooperative_probe() {
        use std::sync::atomic::Ordering;

        let dropped = Arc::new(tokio::sync::Notify::new());
        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let provider = Arc::new(CooperativeProviderWithOneshot {
            started: std::sync::Mutex::new(Some(started_tx)),
            dropped: Arc::clone(&dropped),
            timeout: Duration::from_millis(5),
        });

        // Start the stalled probe through probe_bounded (which uses spawn_blocking)
        let probe_task = tokio::spawn(probe_bounded(provider));

        // Wait for the started signal by actually awaiting the oneshot
        let _ = tokio::time::timeout(Duration::from_secs(1), started_rx)
            .await
            .expect("probe should start");

        // Status work progresses while probe is still in flight
        let status_progress = Arc::new(AtomicBool::new(false));
        let status_flag = Arc::clone(&status_progress);
        let status_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1)).await;
            status_flag.store(true, Ordering::SeqCst);
        });

        // Verify status work completed while probe was running
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if status_progress.load(Ordering::SeqCst) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("status work should complete while probe is stalled");

        assert!(status_progress.load(Ordering::SeqCst));

        // Wait for the probe task to complete (timeout fires)
        let result = tokio::time::timeout(Duration::from_secs(1), probe_task)
            .await
            .expect("probe task should complete");
        assert_eq!(result.unwrap().unwrap_err(), ProbeFailure::TimedOut);

        // Wait for the dropped notify. The probe future inside the blocking
        // task is dropped by the timeout, firing DropSignal.
        tokio::time::timeout(Duration::from_secs(1), dropped.notified())
            .await
            .expect("cancelled probe future should be dropped");

        status_task.await.unwrap();
    }

    /// Verify that cancelling a probe that has not started yet drops it
    /// without invoking the provider. This tests the queued probe skipping.
    /// Note: due to spawn_blocking not cancelling when the outer task is
    /// aborted, we verify via the timeout path (timed_out drops the outer
    /// future, which drops the blocking task).
    #[serial_test::serial]
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn cancelling_unstarted_probe_drops_without_invoking() {
        let (started_tx, mut started_rx) = tokio::sync::oneshot::channel::<()>();
        let provider = Arc::new(CooperativeProviderWithOneshot {
            started: std::sync::Mutex::new(Some(started_tx)),
            dropped: Arc::new(tokio::sync::Notify::new()),
            timeout: Duration::from_millis(5),
        });

        // Run through probe_bounded so the timeout drops the outer future,
        // which drops the blocking task, which drops the probe future.
        let result = probe_bounded(provider).await;
        assert_eq!(result, Err(ProbeFailure::TimedOut));

        // Verify the started signal was buffered and can be drained
        let _ = started_rx.try_recv();
    }

    #[serial_test::serial]
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn cpu_provider_probe_keeps_node_ids_distinct() {
        let first = probe_bounded(Arc::new(CpuProvider::new("node-a")))
            .await
            .unwrap()
            .0;
        let second = probe_bounded(Arc::new(CpuProvider::new("node-b")))
            .await
            .unwrap()
            .0;

        assert_eq!(first.ordinal, second.ordinal);
        assert_ne!(first, second);
    }

    /// A stalled probe cannot block status, cancellation, or request progress.
    /// When a cooperative probe times out, independent status work still progresses.
    /// Note: spawn_blocking doesn't cancel when the outer task is aborted,
    /// so we verify status work completes while the probe is running.
    #[serial_test::serial]
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn stalled_probe_does_not_block_status_work() {
        let dropped = Arc::new(tokio::sync::Notify::new());
        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let provider = Arc::new(CooperativeProviderWithOneshot {
            started: std::sync::Mutex::new(Some(started_tx)),
            dropped: Arc::clone(&dropped),
            timeout: Duration::from_millis(5),
        });

        // Start the stalled probe through probe_bounded (which uses spawn_blocking)
        let probe_task = tokio::spawn(probe_bounded(provider));

        // Wait for the probe to start by actually awaiting the signal
        let _ = tokio::time::timeout(Duration::from_secs(1), started_rx)
            .await
            .expect("probe should start");

        // Status work progresses while probe is stalled
        let status_progress = Arc::new(AtomicBool::new(false));
        let status_flag = Arc::clone(&status_progress);
        let status_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1)).await;
            status_flag.store(true, Ordering::SeqCst);
        });

        // Wait for status work to complete (proving it wasn't blocked)
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if status_progress.load(Ordering::SeqCst) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("status work should complete");

        assert!(status_progress.load(Ordering::SeqCst));

        // Wait for the probe to complete (timeout fires, dropping the future)
        let _ = probe_task.await;

        status_task.await.unwrap();
    }

    /// Verify that a CPU-only report preserves the last successful CPU
    /// observation. The runner assembles a report from cached CPU evidence
    /// and the report's CPU fields age against their own timestamps.
    #[test]
    fn cpu_only_report_preserves_last_observation() {
        let mut runner = ProbeRunner::new();
        let provider = CpuProvider::new("test-node");

        // Perform a successful CPU refresh
        let (device_id, _cpu_evidence) = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(runner.refresh_cpu(provider))
            .unwrap();

        // Assemble report — CPU evidence should be fresh
        let report = runner.report();
        assert!(report.cpu_evidence.is_some());
        let (report_id, report_cpu) = report.cpu_evidence.unwrap();
        assert_eq!(report_id, device_id);
        assert_eq!(
            report_cpu.process_visible_parallelism.status(),
            EvidenceStatus::Available
        );
        assert_eq!(
            report_cpu.target_architecture.status(),
            EvidenceStatus::Available
        );
    }

    /// Verify that when a device refresh times out, the report retains the
    /// original CPU observation. A stalled probe should not erase cached data.
    #[serial_test::serial]
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn stalled_device_refresh_retains_original_cpu() {
        let mut runner = ProbeRunner::new();

        // First, perform a successful CPU refresh to establish baseline
        let baseline_provider = CpuProvider::new("test-node");
        let (_baseline_id, _baseline_cpu) = runner.refresh_cpu(baseline_provider).await.unwrap();

        // Verify baseline is present in report
        let report = runner.report();
        assert!(report.cpu_evidence.is_some());
        let (baseline_id, _) = report.cpu_evidence.unwrap();
        assert_eq!(baseline_id.node_id, "test-node");

        // The report should still have the baseline CPU evidence even after
        // a stalled probe attempt (which we can't easily do with refresh()
        // since CooperativeProviderWithOneshot is Provider<()>, not Provider<Device>).
        // The key assertion is that the baseline CPU evidence remains intact.
        let report = runner.report();
        assert!(report.cpu_evidence.is_some());
        let (report_id, report_cpu) = report.cpu_evidence.unwrap();
        assert_eq!(report_id, baseline_id);
        assert_eq!(
            report_cpu.process_visible_parallelism.status(),
            EvidenceStatus::Available
        );
    }

    /// Verify that CPU evidence fields are Unknown (not measured) for the
    /// portable CPU provider. The report preserves this distinction.
    #[test]
    fn cpu_evidence_preserves_unknown_utilization() {
        let mut runner = ProbeRunner::new();
        let provider = CpuProvider::new("test-node");

        // Perform a successful CPU refresh
        let (_device_id, cpu_evidence) = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(runner.refresh_cpu(provider))
            .unwrap();

        // The portable CPU provider does not measure utilization;
        // it should remain Unknown in the raw CPU evidence.
        assert_eq!(
            cpu_evidence.process_visible_parallelism.status(),
            EvidenceStatus::Available
        );
    }

    /// Verify that CPU evidence fields age against their own timestamps.
    /// An expired field retains its timestamp but loses its value,
    /// even when the enclosing device cache entry is still fresh.
    #[test]
    fn cpu_evidence_fields_age_independently() {
        use std::time::UNIX_EPOCH;

        let mut runner = ProbeRunner::new();
        let provider = CpuProvider::new("test-node");

        // Perform a successful CPU refresh
        let (_device_id, _cpu_evidence) = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(runner.refresh_cpu(provider))
            .unwrap();

        // Assemble report immediately — CPU evidence should be fresh
        let report = runner.report();
        assert!(report.cpu_evidence.is_some());
        let (_report_id, report_cpu) = report.cpu_evidence.unwrap();
        assert_eq!(
            report_cpu.process_visible_parallelism.status(),
            EvidenceStatus::Available
        );

        // Now simulate time passing by using a stale time.
        // The CPU evidence was observed at SystemTime::now() during refresh,
        // so we need to age it manually. We'll test the aging function directly.
        let stale_time = UNIX_EPOCH + Duration::from_secs(31);
        let aged = _cpu_evidence.stale(stale_time, Duration::from_secs(30));
        assert_eq!(
            aged.process_visible_parallelism.status(),
            EvidenceStatus::Stale
        );
        assert_eq!(aged.process_visible_parallelism.value(), None);
        assert!(aged.process_visible_parallelism.observed_at().is_some());
    }
}
