//! Saved deployment snapshots. Runtime state belongs to the lifecycle owner.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Configuration {
    pub name: String,
    pub engine_build_id: String,
    pub instances: Vec<Instance>,
    pub policy: Policy,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Instance {
    pub instance_id: String,
    pub variant_id: String,
    pub artifact_ids: Vec<String>,
    pub alias: String,
    pub options: BTreeMap<String, Setting>,
    #[serde(default = "enabled_by_default", skip_serializing_if = "is_enabled")]
    pub enabled: bool,
}

fn enabled_by_default() -> bool {
    true
}

fn is_enabled(enabled: &bool) -> bool {
    *enabled
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Setting {
    Boolean(bool),
    Number(serde_json::Number),
    Text(String),
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub enabled: bool,
    pub max_loaded: u8,
    pub allow_idle_unload: bool,
}

impl Configuration {
    /// Structural validation only. The setup caller must resolve installed content
    /// and check engine compatibility before admitting this configuration.
    pub(crate) fn valid(&self) -> bool {
        !self.name.trim().is_empty()
            && self.name.chars().count() <= 128
            && valid_id(&self.engine_build_id)
            && (1..=100).contains(&self.instances.len())
            && (1..=100).contains(&self.policy.max_loaded)
            && self.member_ids().len() == self.instances.len()
            && self.instances.iter().all(|instance| {
                let alias = instance.alias.as_bytes();
                valid_id(&instance.instance_id)
                    && valid_id(&instance.variant_id)
                    && (1..=32).contains(&instance.artifact_ids.len())
                    && instance.artifact_ids.iter().all(|id| valid_id(id))
                    && instance.artifact_ids.iter().collect::<BTreeSet<_>>().len()
                        == instance.artifact_ids.len()
                    && (1..=128).contains(&alias.len())
                    && alias[0].is_ascii_alphanumeric()
                    && alias
                        .iter()
                        .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(b))
                    && instance.options.len() <= 128
            })
            && self.aliases().len() == self.instances.len()
    }

    pub(crate) fn member_ids(&self) -> BTreeSet<&str> {
        self.instances
            .iter()
            .map(|member| member.instance_id.as_str())
            .collect()
    }

    pub(crate) fn aliases(&self) -> BTreeSet<&str> {
        self.instances
            .iter()
            .map(|member| member.alias.as_str())
            .collect()
    }
}

fn valid_id(id: &str) -> bool {
    (3..=96).contains(&id.len())
        && id.as_bytes()[0].is_ascii_lowercase()
        && id.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_')
        })
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Deployment {
    pub id: String,
    pub revision: u64,
    pub applied_revision: u64,
    pub configuration: Configuration,
    pub desired: Option<Configuration>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub enum Rejection {
    Missing,
    Stale(u64),
    Invalid,
    UnloadRequired,
    OwnershipConflict,
    NoProposal,
    ActiveOperation,
}

pub type Change = Result<Deployment, Rejection>;

pub enum Write {
    Create(Configuration),
    Propose {
        id: String,
        revision: u64,
        desired: Configuration,
        unloaded: bool,
    },
    Discard {
        id: String,
        revision: u64,
    },
}
