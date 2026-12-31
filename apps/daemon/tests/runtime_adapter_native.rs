//! Native fake executable coverage; no inference or installed runtime.

use std::{fs, process::Command, time::Duration};

use menagerie_core::runtime_protocol::{RuntimeFamily, RuntimeProtocol};
use menagerie_daemon::runtime_probe::probe;

#[tokio::test]
async fn native_probes_preserve_3x_advertisements_without_claiming_execution() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("fixture.rs");
    let binary = directory
        .path()
        .join(format!("engine-fixture{}", std::env::consts::EXE_SUFFIX));
    fs::write(
        &source,
        r#"
fn main() {
    let mut argv = std::env::args();
    let executable = argv.next().unwrap();
    let args: Vec<_> = argv.collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["--version"] if executable.contains("help-only") => std::process::exit(2),
        ["--version"] => eprintln!("fixture-1"),
        ["--help"] => println!("--fit --device --mmproj --models-preset --models-autoload --models-max"),
        ["serve", "--help=all"] => println!("--reasoning-parser --default-chat-template-kwargs"),
        _ => std::process::exit(2),
    }
}
"#,
    )
    .unwrap();
    let compiler = std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
    assert!(
        Command::new(compiler)
            .arg(source)
            .arg("-o")
            .arg(&binary)
            .status()
            .unwrap()
            .success()
    );
    let help_only = directory
        .path()
        .join(format!("help-only{}", std::env::consts::EXE_SUFFIX));
    fs::copy(&binary, &help_only).unwrap();
    // These keys and CLI prerequisites match controlplane/runtime_protocol.py.
    for (family, expected) in [
        (
            RuntimeFamily::LlamaCpp,
            &[
                "image_projector",
                "native_fit",
                "device_selection",
                "native_pool",
            ][..],
        ),
        (
            RuntimeFamily::Vllm,
            &["reasoning_parser", "template_arguments"][..],
        ),
        (RuntimeFamily::Sglang, &[][..]),
    ] {
        let adapter = RuntimeProtocol::for_family(family);
        let executable = if family == RuntimeFamily::Sglang {
            &help_only
        } else {
            &binary
        };
        let result = probe(executable, adapter, Duration::from_secs(5))
            .await
            .unwrap();
        if family == RuntimeFamily::Sglang {
            assert!(result.version.is_none());
            assert!(result.flags.contains("device"));
        }
        assert_eq!(
            adapter
                .advertised_features(&result.help)
                .into_iter()
                .map(|(name, _)| name)
                .collect::<Vec<_>>(),
            expected
        );
    }
}
