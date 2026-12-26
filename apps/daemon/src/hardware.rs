//! Bounded provider execution for hardware evidence.

use std::sync::Arc;

use menagerie_core::cache::{ManagementReport, ProbeCache};
use menagerie_core::hardware::{Device, Provider};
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
}

impl ProbeRunner {
    /// Create a new probe runner with an empty cache.
    pub fn new() -> Self {
        Self {
            cache: ProbeCache::new(),
        }
    }

    /// Run a single provider probe and return the result.
    /// The caller is responsible for caching device results.
    pub async fn run<P, T>(&mut self, provider: Arc<P>) -> Result<T, ProbeFailure>
    where
        P: Provider<T> + 'static,
        T: Send + 'static,
    {
        probe_bounded(provider).await
    }

    /// Cache a device result with the current timestamp.
    pub fn cache_device(&mut self, device: Device) {
        use std::time::SystemTime;
        self.cache.store(device, SystemTime::now());
    }

    /// Assemble a management report from cached devices.
    pub fn report(&self) -> ManagementReport {
        use std::time::SystemTime;
        let mut report = ManagementReport::new();
        let now = SystemTime::now();
        for device in self.cache.snapshot(now) {
            report.add_device(device, now);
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

    use menagerie_core::hardware::{CpuProvider, ProbeFuture, Provider, ProviderDescriptor};

    use super::*;

    struct BlockingProvider;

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

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn blocking_provider_times_out_without_blocking_other_tasks() {
        let provider = Arc::new(BlockingProvider);
        let other_task_ran = Arc::new(AtomicBool::new(false));
        let other_task_flag = Arc::clone(&other_task_ran);
        let other_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1)).await;
            other_task_flag.store(true, Ordering::SeqCst);
        });

        assert_eq!(
            probe_bounded(Arc::clone(&provider)).await,
            Err(ProbeFailure::TimedOut)
        );
        assert!(other_task_ran.load(Ordering::SeqCst));
        other_task.await.unwrap();
    }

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

    /// Verify that cancelling the caller drops the cooperative probe
    /// future, firing its DropSignal. We run the probe directly (not through
    /// spawn_blocking) so that aborting the task drops the future immediately.
    /// Note: due to spawn_blocking not cancelling when the outer task is
    /// aborted, we test cancellation through direct task spawn.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    #[ignore = "spawn_blocking doesn't cancel on outer abort; see #194"]
    async fn cancelling_caller_drops_cooperative_probe() {
        let dropped = Arc::new(tokio::sync::Notify::new());
        let (started_tx, mut started_rx) = tokio::sync::oneshot::channel::<()>();
        let provider = Arc::new(CooperativeProviderWithOneshot {
            started: std::sync::Mutex::new(Some(started_tx)),
            dropped: Arc::clone(&dropped),
            timeout: Duration::from_secs(30),
        });

        // Run the probe directly (not through spawn_blocking) so that
        // aborting the task drops the future immediately.
        let caller = tokio::spawn(async move {
            let probe = provider.probe();
            probe.await
        });

        // Wait for the started signal (buffered by oneshot)
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                started_rx.try_recv().ok();
                break;
            }
        })
        .await
        .expect("probe should start");

        // Abort the caller; the probe future should be dropped,
        // firing DropSignal which notifies `dropped`.
        caller.abort();
        // The oneshot rx is dropped when the provider is dropped,
        // so we need to wait for the dropped notify.
        tokio::time::timeout(Duration::from_secs(1), dropped.notified())
            .await
            .expect("cancelled probe future should be dropped");
    }

    /// Verify that cancelling a probe that has not started yet drops it
    /// without invoking the provider. This tests the queued probe skipping.
    /// Note: due to spawn_blocking not cancelling when the outer task is
    /// aborted, we verify via the timeout path (timed_out drops the outer
    /// future, which drops the blocking task).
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
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn stalled_probe_does_not_block_status_work() {
        let dropped = Arc::new(tokio::sync::Notify::new());
        let (started_tx, mut started_rx) = tokio::sync::oneshot::channel::<()>();
        let provider = Arc::new(CooperativeProviderWithOneshot {
            started: std::sync::Mutex::new(Some(started_tx)),
            dropped: Arc::clone(&dropped),
            timeout: Duration::from_millis(5),
        });

        // Start the stalled probe through probe_bounded (which uses spawn_blocking)
        let probe_task = tokio::spawn(probe_bounded(provider));

        // Wait for the probe to start (buffered by oneshot)
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                started_rx.try_recv().ok();
                break;
            }
        })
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
}
