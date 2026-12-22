//! Shared bootstrap and disposable node wire types, not the full management API.
use menagerie_core::Readiness;
use serde::{Deserialize, Serialize};

pub mod node_demo;

#[derive(Debug, Deserialize, Serialize)]
pub struct ReadyResponse {
    pub ready: bool,
}

impl From<Readiness> for ReadyResponse {
    fn from(value: Readiness) -> Self {
        Self {
            ready: value.is_ready(),
        }
    }
}
