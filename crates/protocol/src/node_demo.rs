//! Wire inputs for the disposable node slice. These are not the full schemas.
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewRequest {
    pub action: String,
    pub mode: String,
    pub unload_ids: Vec<DeploymentRef>,
    pub confirm_interrupt: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeploymentRef {
    pub node_id: String,
    pub id: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Approval {
    pub plan_token: String,
    pub payload_digest: String,
    pub scope_fingerprint: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Proposal {
    pub desired: Configuration,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Configuration {
    pub name: String,
    pub engine_build_id: String,
    pub instances: Vec<Instance>,
    pub policy: Policy,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Instance {
    pub instance_id: String,
    pub variant_id: String,
    pub artifact_ids: Vec<String>,
    pub alias: String,
    pub options: EmptyOptions,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct EmptyOptions {}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub enabled: bool,
    pub max_loaded: u8,
    pub allow_idle_unload: bool,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Context {
    pub version: String,
    pub node_id: String,
    pub session_id: String,
    pub boot_generation: u64,
    pub enrollment_generation: u64,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum PeerRequest {
    Hello {
        node_id: String,
        versions: Vec<String>,
        required_features: Vec<String>,
    },
    #[serde(rename = "inventory.get")]
    InventoryGet {
        context: Context,
        correlation_id: String,
    },
    Command {
        context: Context,
        operation_id: String,
        correlation_id: String,
        budget_ms: u64,
        operation: PeerOperation,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
pub enum PeerOperation {
    #[serde(rename = "deployment.apply")]
    Apply {
        target: NodeRef,
        expected_revision: u64,
        configuration_digest: String,
        plan_token: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NodeRef {
    pub node_id: String,
    pub kind: String,
    pub id: String,
}
