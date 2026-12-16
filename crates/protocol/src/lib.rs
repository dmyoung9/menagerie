//! Bootstrap wire types, not the versioned management API.
use menagerie_core::Readiness;
use serde::{Deserialize, Serialize};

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
