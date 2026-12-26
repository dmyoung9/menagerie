use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use menagerie_core::hardware::{CpuProvider, ProbeFuture, Provider, ProviderDescriptor};
use menagerie_daemon::hardware::{ProbeFailure, probe_bounded};
use tokio::sync::{Notify, oneshot};

struct QueuedProvider {
    invoked: Arc<AtomicBool>,
    dropped: Arc<Notify>,
}

impl Provider<()> for QueuedProvider {
    fn descriptor(&self) -> ProviderDescriptor {
        ProviderDescriptor {
            id: "queued-fixture",
            platform: "test",
            timeout: Duration::from_millis(5),
            cache_for: Duration::from_secs(1),
        }
    }

    fn probe(&self) -> ProbeFuture<'_, ()> {
        self.invoked.store(true, Ordering::SeqCst);
        Box::pin(std::future::ready(()))
    }
}

impl Drop for QueuedProvider {
    fn drop(&mut self) {
        self.dropped.notify_one();
    }
}

#[test]
fn timed_out_queued_probe_never_invokes_provider() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .max_blocking_threads(1)
        .enable_time()
        .build()
        .unwrap();

    runtime.block_on(async {
        let (started_tx, started_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let blocker = tokio::task::spawn_blocking(move || {
            let _ = started_tx.send(());
            let _ = release_rx.blocking_recv();
        });
        let guard_timeout = Duration::from_secs(5);
        tokio::time::timeout(guard_timeout, started_rx)
            .await
            .expect("blocking worker should start")
            .unwrap();

        let invoked = Arc::new(AtomicBool::new(false));
        let dropped = Arc::new(Notify::new());
        let provider = Arc::new(QueuedProvider {
            invoked: Arc::clone(&invoked),
            dropped: Arc::clone(&dropped),
        });
        assert_eq!(probe_bounded(provider).await, Err(ProbeFailure::TimedOut));

        release_tx.send(()).unwrap();
        blocker.await.unwrap();
        // Wait for the queued job to dispose of the provider before checking
        // invocation; checking before releasing the worker would miss the bug.
        tokio::time::timeout(guard_timeout, dropped.notified())
            .await
            .expect("cancelled queued work should release the provider");
        assert!(!invoked.load(Ordering::SeqCst));

        let (device, _) = probe_bounded(Arc::new(CpuProvider::new("healthy-node")))
            .await
            .expect("a healthy probe should still run");
        assert_eq!(device.node_id, "healthy-node");
    });
}
