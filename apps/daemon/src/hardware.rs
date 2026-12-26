//! Bounded provider execution for hardware evidence.

use std::sync::Arc;

use menagerie_core::hardware::Provider;
use tokio::sync::Semaphore;

static PROBE_SLOTS: Semaphore = Semaphore::const_new(4);

/// Run one provider off the async executor with bounded outstanding work.
/// A timed-out caller does not stop a non-yielding probe; its slot stays held
/// until that probe exits, preventing unbounded blocked threads.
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
        tokio::task::spawn_blocking(move || {
            let _slot = slot;
            runtime.block_on(provider.probe())
        })
        .await
        .map_err(|_| ProbeFailure::JoinFailed)
    })
    .await
    .map_err(|_| ProbeFailure::TimedOut)?
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProbeFailure {
    TimedOut,
    Saturated,
    JoinFailed,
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
