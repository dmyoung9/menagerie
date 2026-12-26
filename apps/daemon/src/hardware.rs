//! Bounded provider execution for hardware evidence.

use std::sync::Arc;

use menagerie_core::hardware::Provider;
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
        tokio::task::spawn_blocking(move || {
            let _slot = slot;
            runtime.block_on(async move {
                // The method itself can do synchronous work before returning a
                // future, so check cancellation before calling it.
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
                started.notify_one();
                std::future::pending().await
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

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn cancelling_caller_drops_cooperative_probe() {
        let started = Arc::new(tokio::sync::Notify::new());
        let dropped = Arc::new(tokio::sync::Notify::new());
        let provider = Arc::new(CooperativeProvider {
            started: Arc::clone(&started),
            dropped: Arc::clone(&dropped),
            timeout: Duration::from_secs(30),
        });
        let caller = tokio::spawn(probe_bounded(provider));

        tokio::time::timeout(Duration::from_secs(1), started.notified())
            .await
            .expect("probe should start");
        caller.abort();
        tokio::time::timeout(Duration::from_secs(1), dropped.notified())
            .await
            .expect("cancelled probe future should be dropped");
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
}
