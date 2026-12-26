//! Bounded provider execution for hardware evidence.

use menagerie_core::hardware::Provider;

/// Run one provider without making its deadline part of the request/status
/// path. A timed-out provider produces no sample; callers keep the last sample
/// with its original timestamp and let it age to stale.
pub async fn probe_bounded<P, T>(provider: &P) -> Result<T, ProbeFailure>
where
    P: Provider<T>,
{
    tokio::time::timeout(provider.descriptor().timeout, provider.probe())
        .await
        .map_err(|_| ProbeFailure::TimedOut)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProbeFailure {
    TimedOut,
}

#[cfg(test)]
mod tests {
    use std::{future::pending, time::Duration};

    use menagerie_core::hardware::{ProbeFuture, Provider, ProviderDescriptor};

    use super::*;

    struct StalledProvider;

    impl Provider<()> for StalledProvider {
        fn descriptor(&self) -> ProviderDescriptor {
            ProviderDescriptor {
                id: "stalled-fixture",
                platform: "test",
                timeout: Duration::from_millis(10),
                cache_for: Duration::from_secs(1),
            }
        }

        fn probe(&self) -> ProbeFuture<'_, ()> {
            Box::pin(pending())
        }
    }

    #[tokio::test]
    async fn stalled_provider_times_out_without_blocking_other_tasks() {
        let provider = StalledProvider;
        let other_task = tokio::spawn(async { 42 });

        assert_eq!(probe_bounded(&provider).await, Err(ProbeFailure::TimedOut));
        assert_eq!(other_task.await.unwrap(), 42);
    }
}
