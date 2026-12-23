//! Settings shared by the v1 and compatibility adapters.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SafeSettings {
    pub theme: Theme,
    pub history_days: u16,
}

impl SafeSettings {
    pub fn valid(&self) -> bool {
        (1..=365).contains(&self.history_days)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct LegacySettings {
    pub sample_seconds: f64,
    pub retention_days: u16,
    pub summary_days: u16,
    pub history_quota_mib: u16,
    pub gpu_headroom_mib: u64,
    pub ram_headroom_mib: u64,
    pub temperature_limit: u8,
    pub max_queue: u16,
    pub expose_on_demand: bool,
}

impl Default for LegacySettings {
    fn default() -> Self {
        Self {
            sample_seconds: 2.0,
            retention_days: 7,
            summary_days: 90,
            history_quota_mib: 512,
            gpu_headroom_mib: 2048,
            ram_headroom_mib: 4096,
            temperature_limit: 85,
            max_queue: 32,
            expose_on_demand: true,
        }
    }
}

impl LegacySettings {
    pub fn valid(&self) -> bool {
        (1.0..=60.0).contains(&self.sample_seconds)
            && (1..=90).contains(&self.retention_days)
            && (1..=365).contains(&self.summary_days)
            && (16..=16384).contains(&self.history_quota_mib)
            && self.gpu_headroom_mib >= 2048
            && self.ram_headroom_mib >= 4096
            && (60..=85).contains(&self.temperature_limit)
            && (1..=256).contains(&self.max_queue)
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct Values {
    pub theme: Theme,
    pub legacy: LegacySettings,
}

impl Values {
    pub fn safe(&self) -> SafeSettings {
        SafeSettings {
            theme: self.theme,
            history_days: self.legacy.summary_days,
        }
    }

    pub fn replace_safe(&mut self, input: SafeSettings) {
        self.theme = input.theme;
        self.legacy.summary_days = input.history_days;
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Settings {
    pub revision: u64,
    pub values: Values,
}
