//! Portable adapter descriptions for supported command-line runtimes.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RuntimeFamily {
    LlamaCpp,
    Vllm,
    Sglang,
    Custom,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RuntimeProtocol {
    pub family: RuntimeFamily,
    pub formats: &'static [&'static str],
    pub help_args: &'static [&'static str],
    pub version_args: &'static [&'static str],
    pub properties_path: Option<&'static str>,
}

impl RuntimeProtocol {
    pub fn for_family(family: RuntimeFamily) -> Self {
        match family {
            RuntimeFamily::LlamaCpp => Self {
                family,
                formats: &["gguf"],
                help_args: &["--help"],
                version_args: &["--version"],
                properties_path: Some("/props"),
            },
            RuntimeFamily::Vllm => Self {
                family,
                formats: &["safetensors"],
                help_args: &["serve", "--help=all"],
                version_args: &["--version"],
                properties_path: None,
            },
            RuntimeFamily::Sglang => Self {
                family,
                formats: &["safetensors"],
                help_args: &["--help"],
                version_args: &["--version"],
                properties_path: None,
            },
            RuntimeFamily::Custom => Self {
                family,
                formats: &[],
                help_args: &["--help"],
                version_args: &[],
                properties_path: None,
            },
        }
    }

    pub fn advertised_mechanisms(&self, help: &str) -> Vec<(&'static str, bool)> {
        let flags = flag_set(help);
        match self.family {
            RuntimeFamily::LlamaCpp => vec![
                ("native_fit", flags.contains("fit")),
                ("native_idle_sleep", flags.contains("sleep-idle-seconds")),
                (
                    "native_pool",
                    ["models-preset", "models-autoload", "models-max"]
                        .iter()
                        .all(|flag| flags.contains(flag)),
                ),
                ("router_memory", flags.contains("models-memory-margin")),
                ("device_selection", flags.contains("device")),
            ],
            RuntimeFamily::Vllm => vec![
                ("reasoning_parser", flags.contains("reasoning-parser")),
                (
                    "template_arguments",
                    flags.contains("default-chat-template-kwargs"),
                ),
            ],
            RuntimeFamily::Sglang | RuntimeFamily::Custom => Vec::new(),
        }
    }

    /// Enumerate only mechanisms whose full CLI contract is visible. Missing
    /// flags remain unknown to callers; they are not negative findings.
    pub fn advertised_features(&self, help: &str) -> Vec<(&'static str, &'static [&'static str])> {
        let flags = flag_set(help);
        let candidates: &[(&str, &[&str])] = match self.family {
            RuntimeFamily::LlamaCpp => &[
                ("image_projector", &["mmproj"]),
                ("reasoning_budget", &["reasoning-budget"]),
                ("reasoning_output_format", &["reasoning-format"]),
                ("template_arguments", &["chat-template-kwargs"]),
                ("speculative_decoding", &["spec-type"]),
                ("native_fit", &["fit"]),
                ("device_selection", &["device"]),
                (
                    "native_pool",
                    &["models-preset", "models-autoload", "models-max"],
                ),
            ],
            RuntimeFamily::Vllm => &[
                ("reasoning_parser", &["reasoning-parser"]),
                ("template_arguments", &["default-chat-template-kwargs"]),
            ],
            RuntimeFamily::Sglang | RuntimeFamily::Custom => &[],
        };
        candidates
            .iter()
            .filter(|(_, required)| required.iter().all(|flag| flags.contains(flag)))
            .map(|(name, required)| (*name, *required))
            .collect()
    }
}

fn flag_set(help: &str) -> std::collections::BTreeSet<&str> {
    help.split_whitespace()
        .filter_map(|token| token.strip_prefix("--"))
        .map(|token| token.split(['=', ',', ' ']).next().unwrap_or(token))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_protocols_keep_family_and_supplier_independent() {
        let protocol = RuntimeProtocol::for_family(RuntimeFamily::LlamaCpp);
        assert_eq!(protocol.formats, &["gguf"]);
        assert_eq!(protocol.help_args, &["--help"]);
        assert_eq!(
            protocol
                .advertised_mechanisms("--models-preset --models-autoload --models-max --device"),
            vec![
                ("native_fit", false),
                ("native_idle_sleep", false),
                ("native_pool", true),
                ("router_memory", false),
                ("device_selection", true),
            ]
        );
        assert_eq!(
            protocol
                .advertised_features("--mmproj --reasoning-budget --chat-template-kwargs --fit"),
            vec![
                ("image_projector", &["mmproj"][..]),
                ("reasoning_budget", &["reasoning-budget"][..]),
                ("template_arguments", &["chat-template-kwargs"][..]),
                ("native_fit", &["fit"][..]),
            ]
        );
    }

    #[test]
    fn external_runtime_protocols_keep_their_own_cli_boundaries() {
        assert_eq!(
            RuntimeProtocol::for_family(RuntimeFamily::Vllm).help_args,
            &["serve", "--help=all"]
        );
        assert_eq!(
            RuntimeProtocol::for_family(RuntimeFamily::Sglang).formats,
            &["safetensors"]
        );
        assert!(
            RuntimeProtocol::for_family(RuntimeFamily::Custom)
                .properties_path
                .is_none()
        );
    }
}
