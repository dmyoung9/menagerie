//! Application-owned operation types. HTTP credentials and request bodies never cross this port.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Provision,
    EngineInstall,
    Start,
    Apply,
    Stop,
    Delete,
    Revoke,
    Detach,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Queued,
    Running,
    Stopping,
    Succeeded,
    Failed,
    Cancelled,
    Rejected,
}

/// An observation comes from the owner of the work, not from a client timeout.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Observation {
    Dispatched,
    StopRequested,
    Completed,
    Failed,
    CleanupConfirmed,
    Rejected,
}

impl State {
    pub fn active(self) -> bool {
        matches!(self, Self::Queued | Self::Running | Self::Stopping)
    }

    pub(crate) fn observe(self, observation: Observation) -> Option<Self> {
        use {Observation as O, State as S};
        match (self, observation) {
            (S::Queued, O::Dispatched) => Some(S::Running),
            (S::Queued | S::Running, O::StopRequested) => Some(S::Stopping),
            (S::Running | S::Stopping, O::Completed) => Some(S::Succeeded),
            (S::Running | S::Stopping, O::Failed) => Some(S::Failed),
            (S::Stopping, O::CleanupConfirmed) => Some(S::Cancelled),
            (S::Queued | S::Running, O::Rejected) => Some(S::Rejected),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Authority {
    pub principal: String,
    pub grant_generation: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Key {
    wire: String,
    pub(crate) issued_ms: u64,
}

impl Key {
    pub fn parse(wire: &str) -> Option<Self> {
        let (stamp, uuid) = wire.strip_prefix("m1.")?.split_once('.')?;
        let issued_ms = stamp.parse::<u64>().ok()?;
        if stamp.len() != 13
            || !stamp.bytes().all(|b| b.is_ascii_digit())
            || uuid.len() != 36
            || uuid.as_bytes()[14] != b'4'
            || !matches!(uuid.as_bytes()[19], b'8' | b'9' | b'a' | b'b')
            || !uuid.bytes().enumerate().all(|(i, c)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    c == b'-'
                } else {
                    c.is_ascii_digit() || (b'a'..=b'f').contains(&c)
                }
            })
        {
            return None;
        }
        Some(Self {
            wire: wire.to_owned(),
            issued_ms,
        })
    }

    pub fn as_str(&self) -> &str {
        &self.wire
    }
}

/// The caller must authenticate, check scope and structurally validate before admission.
#[derive(Clone, Debug)]
pub struct CommandKey {
    pub authority: Authority,
    pub key: Key,
    /// Digest covering method, canonical route/query, precondition and payload.
    pub binding: [u8; 32],
    pub now_ms: u64,
    pub correlation: String,
}

/// Immutable review snapshot for the operation. Non-secret evidence of
/// which configuration, unload consent, and revision the operator approved.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ApprovedIntent {
    pub node_id: String,
    pub deployment_id: String,
    pub revision: u64,
    pub action: String,
    pub principal: String,
    pub generation: u64,
    pub review: Value,
}

#[derive(Clone, Debug)]
pub struct Submission {
    pub command: CommandKey,
    pub kind: Kind,
    pub target: String,
    pub plan_binding: [u8; 32],
    pub deadline_ms: Option<u64>,
}

/// Immutable fields needed to reconstruct the original 202 and scoped Location.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Receipt {
    pub node_id: String,
    pub operation_id: String,
    pub job_id: String,
    pub kind: Kind,
    pub accepted_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Job {
    pub receipt: Receipt,
    pub state: State,
    pub deadline_ms: Option<u64>,
    pub completed_bytes: u64,
    pub total_bytes: Option<u64>,
    pub target: String,
    pub approved_intent: Option<ApprovedIntent>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Admission {
    Accepted(Receipt),
    Replayed(Receipt),
    Conflict,
    Expired,
    Future,
    PlanInvalid,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Recorded {
    Applied(Job),
    Unchanged(Job),
    NotFound,
}

/// Synchronous transaction port. Adapters must be called from a blocking worker.
pub trait OperationRepository {
    type Error;

    fn submit(
        &mut self,
        command: &Submission,
        approved_intent: Option<&ApprovedIntent>,
    ) -> Result<Admission, Self::Error>;

    fn operation(&self, id: &str) -> Result<Option<Job>, Self::Error>;

    /// Candidates for reconciliation with the work owner, never a redispatch queue.
    fn recovery_batch(&self, after: &str) -> Result<Vec<Job>, Self::Error>;

    /// Persist the state and its event in one transaction, or leave both unchanged.
    fn record(
        &mut self,
        id: &str,
        observation: Observation,
        now_ms: u64,
    ) -> Result<Recorded, Self::Error>;
}
