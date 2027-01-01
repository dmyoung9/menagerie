//! Node service: a bounded SQLite worker and a typed work-owner boundary.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex, mpsc},
    time::{Duration, Instant},
};

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use tokio::{sync::oneshot, task::JoinHandle};

use crate::{
    deployment_review::{Facts, ReviewedDeployment, revalidate},
    operations::{
        ApprovedIntent, Authority, Job, Observation, OperationRepository, Receipt, Recorded, State,
    },
    registry::Registry,
};

pub type StorageResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;
type Command = Box<dyn FnOnce(&mut Registry) + Send>;

#[derive(Clone)]
pub struct Store {
    send: mpsc::SyncSender<Command>,
    pub node: Arc<str>,
    pub(crate) cursor_key: [u8; 32],
}

impl Store {
    pub fn open(path: &Path, resume: bool) -> StorageResult<(Self, std::thread::JoinHandle<()>)> {
        let mut registry = if resume {
            Registry::resume(path)?
        } else {
            Registry::create(path)?
        };
        let node = Arc::from(registry.node_id());
        let cursor_key = registry.cursor_key();
        let (send, recv) = mpsc::sync_channel::<Command>(32);
        let thread = std::thread::spawn(move || {
            while let Ok(command) = recv.recv() {
                command(&mut registry);
            }
        });
        Ok((
            Self {
                send,
                node,
                cursor_key,
            },
            thread,
        ))
    }

    pub async fn call<T: Send + 'static>(
        &self,
        task: impl FnOnce(&mut Registry) -> StorageResult<T> + Send + 'static,
    ) -> StorageResult<T> {
        let (reply, recv) = oneshot::channel();
        self.send
            .try_send(Box::new(move |registry| {
                // Once queued, a lost HTTP response must not undo the transaction.
                let _ = reply.send(task(registry));
            }))
            .map_err(|_| "storage queue unavailable")?;
        recv.await?
    }

    pub async fn ready(&self) -> bool {
        tokio::time::timeout(Duration::from_secs(2), self.call(|db| Ok(db.ready())))
            .await
            .is_ok_and(|answer| answer.unwrap_or(false))
    }
}

pub fn now_ms() -> u64 {
    u64::try_from(time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000)
        .unwrap_or_default()
}

pub fn stamp(ms: u64) -> String {
    time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .ok()
        .and_then(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".into())
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Approval {
    pub plan_token: String,
    pub payload_digest: String,
    pub scope_fingerprint: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ObjectReference {
    pub node_id: String,
    pub id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewRequest {
    pub action: String,
    pub mode: String,
    pub unload_ids: Vec<ObjectReference>,
    pub confirm_interrupt: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewPlan {
    #[serde(flatten)]
    pub approval: Approval,
    pub node_id: String,
    pub action: String,
    pub revisions: serde_json::Value,
    pub expires_at: String,
    pub ttl_ms: u64,
    pub effects: serde_json::Value,
    pub warnings: Vec<String>,
    #[serde(skip)]
    pub reviewed_revision: u64,
}

#[derive(Clone, Copy, Debug)]
pub enum ReviewFailure {
    Stale(u64),
    Invalid,
    Expired,
    Denied,
    Changed,
}

#[derive(Clone, Copy, Debug)]
pub enum OwnerState {
    Unknown,
    NotStarted,
    Running { completed: u64, total: Option<u64> },
    Completed,
    Failed,
    CleanedUp,
}

/// Implementations own reviewed intents and the effect. Calls may do remote I/O;
/// they are never made on the storage thread. Cancellation is idempotent by job.
pub trait WorkOwner: Send + Sync {
    fn permits_start(&self, authority: &Authority, target: &str) -> bool;
    /// Resolve the current installed content and lifecycle scope. Never accept
    /// client-supplied digests, allocation IDs, or candidate unloads.
    fn deployment_facts<'a>(
        &'a self,
        _node: &'a str,
        _deployment: &'a crate::deployment::Deployment,
        _request: &'a ReviewRequest,
    ) -> BoxFuture<'a, Result<Facts, ReviewFailure>> {
        Box::pin(async { Err(ReviewFailure::Denied) })
    }
    /// Check that the node owns the selected engine/artifacts and supports this
    /// configuration. Return true only when the target is confirmed unloaded.
    /// The service holds the target's admission slot until the proposal is
    /// committed. Apply must still check membership and dependencies afresh.
    fn check_configuration<'a>(
        &'a self,
        _target: Option<&'a str>,
        _configuration: &'a crate::deployment::Configuration,
    ) -> BoxFuture<'a, Result<bool, ReviewFailure>> {
        Box::pin(async { Err(ReviewFailure::Denied) })
    }
    /// Build a read-only plan from the current node-owned deployment and engine
    /// evidence. Implementations must retain the private binding for `approve`
    /// to revalidate immediately before the durable operation is admitted.
    fn review(
        &self,
        _authority: &Authority,
        _node_id: &str,
        _target: &str,
        _revision: u64,
        _request: &ReviewRequest,
    ) -> Result<ReviewPlan, ReviewFailure> {
        Err(ReviewFailure::Invalid)
    }
    #[allow(clippy::too_many_arguments)]
    fn approve(
        &self,
        authority: &Authority,
        target: &str,
        revision: u64,
        approval: &Approval,
        operation_id: &str,
        job_id: &str,
        kind: crate::operations::Kind,
    ) -> Result<(Option<u64>, ApprovedIntent), ReviewFailure>;
    fn start<'a>(&'a self, job: &'a Job) -> BoxFuture<'a, ()>;
    /// Execute under the lifecycle owner's lock. Before any apply effect the
    /// owner must compare the persisted intent with current evidence, using
    /// the same lock to cover both the comparison and the effect. An error
    /// means no effect was attempted; failures after an effect are observed
    /// through `observe`, not reported as a review rejection.
    fn execute<'a>(&'a self, job: &'a Job) -> BoxFuture<'a, Result<(), ReviewFailure>> {
        Box::pin(async move {
            if job.receipt.kind != crate::operations::Kind::Start {
                return Err(ReviewFailure::Invalid);
            }
            self.start(job).await;
            Ok(())
        })
    }
    fn observe<'a>(&'a self, job: &'a Job) -> BoxFuture<'a, OwnerState>;
    fn stop<'a>(&'a self, job: &'a Job) -> BoxFuture<'a, ()>;
    /// Optional scheduling delay, before the durable transition to dispatch.
    fn dispatch_ready<'a>(&'a self, _receipt: &'a Receipt) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }
}

#[derive(Clone)]
pub struct Work {
    store: Store,
    pub owner: Arc<dyn WorkOwner>,
    active: Arc<Mutex<HashSet<String>>>,
    plans: Arc<Mutex<HashMap<String, (Instant, ReviewedDeployment)>>>,
}

impl Work {
    pub fn new(store: Store, owner: Arc<dyn WorkOwner>) -> Self {
        Self {
            store,
            owner,
            active: Arc::default(),
            plans: Arc::default(),
        }
    }

    async fn saved(&self, id: &str) -> Result<crate::deployment::Deployment, ReviewFailure> {
        let id = id.to_owned();
        self.store
            .call(move |db| db.deployment(&id))
            .await
            .map_err(|_| ReviewFailure::Invalid)?
            .ok_or(ReviewFailure::Invalid)
    }

    async fn facts(
        &self,
        saved: &crate::deployment::Deployment,
        request: &ReviewRequest,
    ) -> Result<Facts, ReviewFailure> {
        let facts = tokio::time::timeout(
            Duration::from_secs(5),
            self.owner
                .deployment_facts(&self.store.node, saved, request),
        )
        .await
        .map_err(|_| ReviewFailure::Invalid)??;
        if facts.engine.node_id != *self.store.node {
            return Err(ReviewFailure::Invalid);
        }
        Ok(facts)
    }

    pub async fn review_apply(
        &self,
        authority: &Authority,
        id: &str,
        revision: u64,
        request: &ReviewRequest,
    ) -> Result<ReviewPlan, ReviewFailure> {
        let saved = self.saved(id).await?;
        if saved.revision != revision {
            return Err(ReviewFailure::Stale(saved.revision));
        }
        let facts = self.facts(&saved, request).await?;
        let now = Instant::now();
        let plan = ReviewedDeployment::issue(&saved, authority, request, &facts, now)?;
        let response = plan.response().clone();
        let mut plans = self.plans.lock().map_err(|_| ReviewFailure::Invalid)?;
        plans.retain(|_, (created, _)| now.duration_since(*created) < Duration::from_secs(120));
        if plans.len() >= 256 {
            return Err(ReviewFailure::Invalid);
        }
        plans.insert(response.approval.plan_token.clone(), (now, plan));
        Ok(response)
    }

    pub async fn approve_apply(
        &self,
        authority: &Authority,
        id: &str,
        revision: u64,
        approval: &Approval,
    ) -> Result<(Option<u64>, ApprovedIntent), ReviewFailure> {
        let saved = self.saved(id).await?;
        if saved.revision != revision {
            return Err(ReviewFailure::Stale(saved.revision));
        }
        let plan = {
            let plans = self.plans.lock().map_err(|_| ReviewFailure::Invalid)?;
            plans
                .get(&approval.plan_token)
                .cloned()
                .ok_or(ReviewFailure::Invalid)?
                .1
        };
        let facts = self.facts(&saved, plan.request()).await?;
        let intent = plan.approve(
            &saved,
            authority,
            crate::operations::Kind::Apply,
            approval,
            &facts,
            Instant::now(),
        )?;
        Ok((Some(plan.expires_at_ms()), intent))
    }

    async fn check_apply(&self, job: &Job) -> Result<(), ReviewFailure> {
        let intent = job.approved_intent.as_ref().ok_or(ReviewFailure::Invalid)?;
        let request = serde_json::from_value(intent.review["request"].clone())
            .map_err(|_| ReviewFailure::Invalid)?;
        let saved = self.saved(&job.target).await?;
        let facts = self.facts(&saved, &request).await?;
        if job.deadline_ms.is_none_or(|deadline| now_ms() >= deadline) {
            return Err(ReviewFailure::Expired);
        }
        revalidate(intent, &saved, &facts)
    }

    /// Reserve a bounded dispatch slot before admission. Its guard follows the
    /// service task even if the HTTP request or its acknowledgment disappears.
    pub fn reserve(&self, target: &str) -> Option<Dispatch> {
        let mut active = self.active.lock().ok()?;
        if active.len() >= 16 || !active.insert(target.to_owned()) {
            return None;
        }
        Some(Dispatch {
            active: self.active.clone(),
            target: target.to_owned(),
        })
    }

    pub async fn dispatch(
        &self,
        receipt: Receipt,
        _reserved: Dispatch,
        mut shutdown: tokio::sync::watch::Receiver<bool>,
    ) {
        tokio::select! {
            biased;
            _ = shutdown.wait_for(|stop|*stop) => return,
            ready = tokio::time::timeout(Duration::from_secs(5),self.owner.dispatch_ready(&receipt)) => {
                if ready.is_err() {return}
            }
        }
        let id = receipt.operation_id;
        let result = self
            .store
            .call(move |db| db.record(&id, Observation::Dispatched, now_ms()))
            .await;
        if let Ok(Recorded::Applied(job)) = result
            && job.state == State::Running
        {
            let execute = async {
                if job.receipt.kind == crate::operations::Kind::Apply {
                    self.check_apply(&job).await?;
                }
                self.owner.execute(&job).await
            };
            // A deadline on the observation of admission is not proof of no effect.
            let rejected = tokio::select! {
                biased;
                _ = shutdown.wait_for(|stop|*stop) => false,
                result = tokio::time::timeout(Duration::from_secs(5), execute) => {
                    matches!(result, Ok(Err(_)))
                }
            };
            if rejected {
                let id = job.receipt.operation_id;
                let _ = self
                    .store
                    .call(move |db| db.record(&id, Observation::Rejected, now_ms()))
                    .await;
            }
        }
    }

    pub fn reconciler(&self) -> JoinHandle<()> {
        let work = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(250));
            loop {
                tick.tick().await;
                work.reconcile().await;
            }
        })
    }

    async fn reconcile(&self) {
        let mut after = String::new();
        loop {
            let cursor = after;
            let Ok(rows) = self.store.call(move |db| db.recovery_batch(&cursor)).await else {
                return;
            };
            if rows.is_empty() {
                return;
            }
            after = rows
                .last()
                .expect("nonempty batch")
                .receipt
                .operation_id
                .clone();
            for mut job in rows {
                if job.receipt.kind == crate::operations::Kind::EngineInstall {
                    continue;
                }
                if self
                    .active
                    .lock()
                    .map_or(true, |active| active.contains(&job.target))
                {
                    continue;
                }
                let id = job.receipt.operation_id.clone();
                if job.deadline_ms.is_some_and(|end| now_ms() >= end)
                    && job.state != State::Stopping
                {
                    let target = id.clone();
                    if let Ok(Recorded::Applied(stopping)) = self
                        .store
                        .call(move |db| db.record(&target, Observation::StopRequested, now_ms()))
                        .await
                    {
                        job = stopping;
                    }
                }
                if job.state == State::Stopping {
                    let _ = tokio::time::timeout(Duration::from_millis(200), self.owner.stop(&job))
                        .await;
                }
                let Ok(observed) =
                    tokio::time::timeout(Duration::from_millis(200), self.owner.observe(&job))
                        .await
                else {
                    continue;
                };
                let update = match observed {
                    OwnerState::Unknown => None,
                    OwnerState::NotStarted if job.state == State::Stopping => {
                        Some(Observation::CleanupConfirmed)
                    }
                    OwnerState::NotStarted => Some(Observation::Rejected),
                    OwnerState::Completed if job.state != State::Queued => {
                        Some(Observation::Completed)
                    }
                    OwnerState::Failed if job.state != State::Queued => Some(Observation::Failed),
                    OwnerState::CleanedUp => Some(Observation::CleanupConfirmed),
                    OwnerState::Running { completed, total } => {
                        let operation = id.clone();
                        let _ = self
                            .store
                            .call(move |db| db.progress(&operation, completed, total))
                            .await;
                        None
                    }
                    _ => None,
                };
                if let Some(update) = update {
                    let _ = self
                        .store
                        .call(move |db| db.record(&id, update, now_ms()))
                        .await;
                }
            }
        }
    }
}

pub struct Dispatch {
    active: Arc<Mutex<HashSet<String>>>,
    target: String,
}

impl Drop for Dispatch {
    fn drop(&mut self) {
        if let Ok(mut set) = self.active.lock() {
            set.remove(&self.target);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unavailable_storage_is_not_ready() {
        let (send, recv) = mpsc::sync_channel(1);
        drop(recv);
        assert!(
            !Store {
                send,
                node: Arc::from("fixture-node"),
                cursor_key: [0; 32]
            }
            .ready()
            .await
        );
    }

    #[tokio::test]
    async fn saturated_probe_queue_is_not_ready() {
        let (send, _recv) = mpsc::sync_channel::<Command>(1);
        send.try_send(Box::new(|_| {})).expect("first command fits");
        assert!(
            !Store {
                send,
                node: Arc::from("fixture-node"),
                cursor_key: [0; 32]
            }
            .ready()
            .await
        );
    }
}
