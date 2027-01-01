use std::{
    error::Error,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn policy() -> Result<()> {
    let output = Command::new("cargo")
        .args(["metadata", "--locked", "--format-version", "1"])
        .output()?;
    if !output.status.success() {
        return Err("cargo metadata failed".into());
    }
    let metadata: serde_json::Value = serde_json::from_slice(&output.stdout)?;
    check_policy(&metadata)?;
    println!("workspace dependency direction, source, license and safety policy passed");
    Ok(())
}

fn allowed_dependencies(name: &str) -> Result<&'static [&'static str]> {
    // Adding a layer requires an explicit dependency-policy review.
    let layers: &[(&str, &[&str])] = &[
        ("menagerie-core", &[]),
        ("menagerie-protocol", &["menagerie-core", "serde"]),
        (
            "menagerie-daemon",
            &[
                "menagerie-core",
                "menagerie-protocol",
                "axum",
                "flate2",
                "futures-util",
                "getrandom",
                "hmac",
                "hyper",
                "hyper-util",
                "reqwest",
                "rusqlite",
                "rustix",
                "serde",
                "serde_json",
                "serde_json_canonicalizer",
                "sha2",
                "serial_test",
                "tar",
                "tempfile",
                "time",
                "tokio",
                "tower-service",
                "zip",
            ],
        ),
        (
            "menagerie-http",
            &["menagerie-protocol", "reqwest", "serde_json", "tokio"],
        ),
        ("workspace-check", &["serde_json", "tempfile", "toml"]),
    ];
    layers
        .iter()
        .find(|(layer, _)| *layer == name)
        .map(|(_, allowed)| *allowed)
        .ok_or_else(|| format!("unreviewed workspace package: {name}").into())
}

fn check_workspace_dependencies(name: &str, dependencies: &[serde_json::Value]) -> Result<()> {
    let allowed = allowed_dependencies(name)?;
    for dependency in dependencies {
        let dependency = dependency["name"].as_str().ok_or("dependency name")?;
        if !allowed.contains(&dependency) {
            return Err(format!("{name} cannot depend on {dependency}").into());
        }
    }
    Ok(())
}

fn check_shared_dependencies(name: &str, manifest: &toml::Value) -> Result<()> {
    fn check_groups(name: &str, tables: &toml::Value) -> Result<()> {
        for kind in ["dependencies", "dev-dependencies", "build-dependencies"] {
            let Some(group) = tables.get(kind) else {
                continue;
            };
            for (dependency, declaration) in group.as_table().ok_or("dependency table")? {
                if declaration.get("workspace").and_then(toml::Value::as_bool) != Some(true) {
                    return Err(format!(
                        "{name}: {kind}.{dependency} must use a workspace declaration"
                    )
                    .into());
                }
            }
        }
        Ok(())
    }

    check_groups(name, manifest)?;
    if let Some(targets) = manifest.get("target") {
        for (target, tables) in targets.as_table().ok_or("target table")? {
            check_groups(&format!("{name} target {target}"), tables)?;
        }
    }
    Ok(())
}

fn check_policy(metadata: &serde_json::Value) -> Result<()> {
    let packages = metadata["packages"].as_array().ok_or("missing packages")?;
    let members = metadata["workspace_members"].as_array().ok_or("members")?;
    for package in packages {
        let name = package["name"].as_str().ok_or("missing package name")?;
        if !members.contains(&package["id"]) {
            check_external_package(package)?;
            continue;
        }
        check_workspace_dependencies(
            name,
            package["dependencies"].as_array().ok_or("dependencies")?,
        )?;
        let manifest = PathBuf::from(package["manifest_path"].as_str().ok_or("manifest")?);
        let manifest: toml::Value = toml::from_str(&std::fs::read_to_string(&manifest)?)?;
        if manifest["lints"]["workspace"].as_bool() != Some(true) {
            return Err(format!("{name} must inherit workspace lints").into());
        }
        check_shared_dependencies(name, &manifest)?;
    }
    let root = PathBuf::from(
        metadata["workspace_root"]
            .as_str()
            .ok_or("workspace root")?,
    );
    let manifest: toml::Value = toml::from_str(&std::fs::read_to_string(root.join("Cargo.toml"))?)?;
    let lints = &manifest["workspace"]["lints"];
    if lints["rust"]["unsafe_code"].as_str() != Some("forbid")
        || lints["rust"]["unused_must_use"].as_str() != Some("deny")
        || lints["clippy"]["undocumented_unsafe_blocks"].as_str() != Some("deny")
    {
        return Err("workspace safety policy was weakened".into());
    }
    Ok(())
}

fn check_external_package(package: &serde_json::Value) -> Result<()> {
    // Exact reviewed expressions avoid implementing a permissive SPDX parser.
    // OR expressions below permit selecting a compatible permissive license.
    const LICENSES: &[&str] = &[
        "MIT",
        "0BSD OR MIT OR Apache-2.0",
        "Apache-2.0",
        "CC0-1.0 OR MIT-0 OR Apache-2.0",
        "MIT OR Apache-2.0",
        "MIT OR Zlib OR Apache-2.0",
        "MIT/Apache-2.0",
        "Apache-2.0 OR MIT",
        "Apache-2.0 OR BSL-1.0",
        "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT",
        "(MIT OR Apache-2.0) AND Unicode-3.0",
        "MIT AND BSD-3-Clause",
        "MIT OR Apache-2.0 OR LGPL-2.1-or-later",
        "Unlicense OR MIT",
        "Unicode-3.0",
        "Zlib",
    ];
    if package["source"].as_str() != Some("registry+https://github.com/rust-lang/crates.io-index") {
        return Err(format!("unreviewed dependency source: {}", package["name"]).into());
    }
    let license = package["license"].as_str().ok_or("missing license")?;
    if !LICENSES.contains(&license) {
        return Err(format!("unreviewed license for {}: {license}", package["name"]).into());
    }
    let link = package["links"].as_str();
    let approved_link = matches!(
        (package["name"].as_str(), link),
        (_, None)
            | (Some("libsqlite3-sys"), Some("sqlite3"))
            // Target-conditional entries in the lock graph, not native support claims.
            | (Some("sqlite-wasm-rs"), Some("wsqlite3"))
            | (Some("wasm-bindgen-shared"), Some("wasm_bindgen"))
    );
    if !approved_link {
        return Err(format!("unreviewed native linking: {}", package["name"]).into());
    }
    Ok(())
}

// Always reap children, including failure paths. No process survives the smoke.
struct Process(Child);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn binary(directory: &Path, name: &str) -> PathBuf {
    directory.join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
}

fn build_paths() -> Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for variable in ["HOME", "USERPROFILE", "CARGO_HOME"] {
        if let Some(value) = std::env::var_os(variable).filter(|value| !value.is_empty()) {
            paths.push(PathBuf::from(value));
        }
    }
    paths.push(std::env::current_dir()?);
    Ok(paths)
}

fn release_build(target: Option<&std::ffi::OsStr>) -> Result<()> {
    // Encoded flags preserve paths with spaces on all native targets.
    let mut flags: Vec<String> = if let Ok(flags) = std::env::var("CARGO_ENCODED_RUSTFLAGS") {
        flags.split('\x1f').map(str::to_owned).collect()
    } else {
        std::env::var("RUSTFLAGS")
            .unwrap_or_default()
            .split_whitespace()
            .map(str::to_owned)
            .collect()
    };
    for (index, path) in build_paths()?.iter().enumerate() {
        flags.push(format!(
            "--remap-path-prefix={}=/build/source-{index}",
            path.to_str().ok_or("build path must be UTF-8")?
        ));
    }
    let mut command = Command::new("cargo");
    command
        .args(["build", "--locked", "--release", "--workspace"])
        .env(
            "CARGO_ENCODED_RUSTFLAGS",
            flags
                .into_iter()
                .filter(|flag| !flag.is_empty())
                .collect::<Vec<_>>()
                .join("\x1f"),
        );
    if let Some(target) = target {
        command.arg("--target").arg(target);
    }
    if !command.status()?.success() {
        return Err("release build failed".into());
    }
    Ok(())
}

fn expect_failure(label: &str, command: &mut Command) -> Result<()> {
    let mut child = Process(
        command
            .env_clear()
            .env(
                "SystemRoot",
                std::env::var_os("SystemRoot").unwrap_or_default(),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?,
    );
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(status) = child.0.try_wait()? {
            if status.success() {
                return Err(format!("{label}: boundary violation unexpectedly succeeded").into());
            }
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!("{label}: boundary refusal timed out").into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn smoke(directory: &Path) -> Result<()> {
    let temporary = tempfile::tempdir()?;
    let daemon = binary(directory, "menagerie-daemon");
    let cli = binary(directory, "menagerie-http");
    let retained = temporary.path().join("retained");
    std::fs::create_dir(&retained)?;
    std::fs::write(retained.join("synthetic.txt"), b"retain this fixture")?;
    expect_failure(
        "existing state",
        Command::new(&daemon)
            .arg("--state")
            .arg(&retained)
            .args(["--listen", "127.0.0.1:0"]),
    )?;
    if std::fs::read(retained.join("synthetic.txt"))? != b"retain this fixture"
        || std::fs::read_dir(&retained)?.count() != 1
    {
        return Err("existing state was modified".into());
    }
    let refused = temporary.path().join("refused");
    expect_failure(
        "non-loopback listener",
        Command::new(&daemon)
            .arg("--state")
            .arg(&refused)
            .args(["--listen", "0.0.0.0:0"]),
    )?;
    if refused.exists() {
        return Err("non-loopback refusal created state".into());
    }
    expect_failure(
        "non-loopback CLI",
        Command::new(&cli).args(["ready", "192.0.2.1:1"]),
    )?;
    let occupied = std::net::TcpListener::bind("127.0.0.1:0")?;
    expect_failure(
        "occupied port",
        Command::new(&daemon)
            .arg("--state")
            .arg(temporary.path().join("occupied"))
            .args(["--listen", &occupied.local_addr()?.to_string()]),
    )?;
    drop(occupied);
    let start = Instant::now();
    let mut process = Process(
        Command::new(&daemon)
            .args(["--state"])
            .arg(temporary.path().join("state"))
            .args(["--listen", "127.0.0.1:0", "--shutdown-stdin"])
            .env_clear()
            // Windows loader requires SystemRoot; no interpreter or runtime PATH.
            .env(
                "SystemRoot",
                std::env::var_os("SystemRoot").unwrap_or_default(),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?,
    );
    let stdout = process.0.stdout.take().ok_or("missing daemon stdout")?;
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let result = BufReader::new(stdout).read_line(&mut line);
        let _ = sender.send(result.map(|_| line));
    });
    let line = receiver
        .recv_timeout(Duration::from_secs(30))
        .map_err(|_| "daemon did not announce its listener within 30 seconds")??;
    let event: serde_json::Value = serde_json::from_str(&line)?;
    let address = event["listening"]
        .as_str()
        .ok_or("missing listening address")?;
    let mut client = Process(
        Command::new(&cli)
            .args(["ready", address])
            .env_clear()
            .env(
                "SystemRoot",
                std::env::var_os("SystemRoot").unwrap_or_default(),
            )
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?,
    );
    let deadline = Instant::now() + Duration::from_secs(30);
    let status = loop {
        if let Some(status) = client.0.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            return Err("HTTP CLI timed out".into());
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    let mut result = String::new();
    BufReader::new(client.0.stdout.take().ok_or("client stdout")?).read_line(&mut result)?;
    if !status.success() || serde_json::from_str::<serde_json::Value>(&result)?["ready"] != true {
        return Err("HTTP CLI readiness failed".into());
    }
    let startup = start.elapsed();
    std::thread::sleep(Duration::from_secs(1));
    if process.0.try_wait()?.is_some() {
        return Err("daemon exited before shutdown".into());
    }
    #[cfg(target_os = "linux")]
    {
        let status = std::fs::read_to_string(format!("/proc/{}/status", process.0.id()))?;
        if let Some(rss) = status.lines().find(|line| line.starts_with("VmRSS:")) {
            println!("idle_after_1s_{rss}");
        }
    }
    #[cfg(target_os = "macos")]
    {
        let output = Command::new("/bin/ps")
            .args(["-o", "rss=", "-p", &process.0.id().to_string()])
            .output()?;
        if !output.status.success() {
            return Err("idle RSS inspection failed".into());
        }
        println!(
            "idle_after_1s_rss_kib={}",
            String::from_utf8(output.stdout)?.trim()
        );
    }
    #[cfg(target_os = "windows")]
    {
        let output = Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &format!("(Get-Process -Id {}).WorkingSet64", process.0.id()),
            ])
            .output()?;
        if !output.status.success() {
            return Err("idle working-set inspection failed".into());
        }
        println!(
            "idle_after_1s_working_set_bytes={}",
            String::from_utf8(output.stdout)?.trim()
        );
    }
    process
        .0
        .stdin
        .as_mut()
        .ok_or("missing stdin")?
        .write_all(b"shutdown\n")?;
    // Tokio's blocking stdin reader must see EOF before runtime destruction.
    drop(process.0.stdin.take());
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(status) = process.0.try_wait()? {
            if !status.success() {
                return Err("daemon did not shut down successfully".into());
            }
            break;
        }
        if Instant::now() >= deadline {
            return Err("daemon shutdown timed out".into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    // Closed SQLite handles must permit cleanup, including on Windows.
    temporary.close()?;
    // The owner has released the listener, not just printed an exit line.
    drop(std::net::TcpListener::bind(address)?);
    println!(
        "smoke passed: daemon_bytes={} cli_bytes={} spawn_to_http_ready_ms={}",
        std::fs::metadata(daemon)?.len(),
        std::fs::metadata(cli)?.len(),
        startup.as_millis()
    );
    Ok(())
}

fn inspect(directory: &Path) -> Result<()> {
    for name in ["menagerie-daemon", "menagerie-http"] {
        let path = binary(directory, name);
        let contents = std::fs::read(&path)?;
        for prefix in build_paths()? {
            let prefix = prefix
                .to_str()
                .ok_or("build path must be UTF-8")?
                .as_bytes();
            if !prefix.is_empty() && contents.windows(prefix.len()).any(|part| part == prefix) {
                return Err(format!(
                    "{name} contains an unremapped build path; use the build helper"
                )
                .into());
            }
        }
        #[cfg(target_os = "linux")]
        let output = Command::new("ldd").arg(&path).output()?;
        #[cfg(target_os = "macos")]
        let output = Command::new("otool").arg("-L").arg(&path).output()?;
        #[cfg(target_os = "windows")]
        let output = Command::new("dumpbin.exe")
            .arg("/DEPENDENTS")
            .arg(&path)
            .output()?;
        #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
        return Err("runtime dependency inspection is not implemented for this OS".into());
        #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
        {
            let text = String::from_utf8(output.stdout)?;
            let lower = text.to_lowercase();
            if !output.status.success() || lower.contains("not found") || lower.contains("python") {
                return Err(format!("runtime dependency inspection failed for {name}").into());
            }
            let mut libraries = Vec::new();
            for line in text.lines() {
                let Some(first) = line.split_whitespace().next() else {
                    continue;
                };
                if first.ends_with(".dll")
                    || first.ends_with(".DLL")
                    || first.contains(".so")
                    || first.ends_with(".dylib")
                {
                    libraries.push(
                        Path::new(first)
                            .file_name()
                            .ok_or("dependency name")?
                            .to_string_lossy()
                            .into_owned(),
                    );
                }
            }
            if libraries.is_empty() {
                return Err(format!("no runtime dependency evidence for {name}").into());
            }
            println!("{name} runtime imports: {}", libraries.join(", "));
        }
    }
    Ok(())
}

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    match args.first().and_then(|arg| arg.to_str()) {
        Some("policy") => policy(),
        Some("build") if args.len() <= 2 => release_build(args.get(1).map(|arg| arg.as_os_str())),
        Some("smoke") if args.len() == 2 => smoke(Path::new(&args[1])),
        Some("inspect") if args.len() == 2 => inspect(Path::new(&args[1])),
        _ => Err(
            "usage: workspace-check policy | build [TARGET] | smoke BINARY_DIRECTORY | inspect BINARY_DIRECTORY"
                .into(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_dependency_tables_require_shared_declarations() -> Result<()> {
        for prefix in [
            "",
            "target.'cfg(windows)'.",
            "target.x86_64-unknown-linux-gnu.",
        ] {
            for kind in ["dependencies", "dev-dependencies", "build-dependencies"] {
                let section = format!("[{prefix}{kind}]");
                let inherited: toml::Value =
                    toml::from_str(&format!("{section}\nserde.workspace = true\n"))?;
                assert!(check_shared_dependencies("synthetic", &inherited).is_ok());
                for declaration in [
                    "\"1.0\"",
                    "{ version = \"1.0\" }",
                    "{ path = \"../synthetic\" }",
                    "{ workspace = false }",
                ] {
                    let local: toml::Value =
                        toml::from_str(&format!("{section}\nserde = {declaration}\n"))?;
                    let error = check_shared_dependencies("synthetic", &local)
                        .expect_err("local dependency declarations must be rejected");
                    assert!(error.to_string().contains(&format!("{kind}.serde")));
                }
            }
        }
        Ok(())
    }

    #[test]
    fn domain_and_client_cannot_import_concrete_owners() {
        assert!(check_workspace_dependencies("menagerie-core", &[]).is_ok());
        for dependency in ["axum", "rusqlite", "tokio", "synthetic-accelerator-sdk"] {
            assert!(
                check_workspace_dependencies(
                    "menagerie-core",
                    &[serde_json::json!({"name": dependency})]
                )
                .is_err()
            );
        }
        assert!(
            check_workspace_dependencies(
                "menagerie-http",
                &[serde_json::json!({"name": "menagerie-daemon"})]
            )
            .is_err()
        );
        assert!(allowed_dependencies("unreviewed-adapter").is_err());
    }

    #[test]
    fn unknown_license_and_non_registry_sources_fail() {
        let mut package = serde_json::json!({
            "name": "synthetic",
            "source": "registry+https://github.com/rust-lang/crates.io-index",
            "license": "MIT",
            "links": null
        });
        assert!(check_external_package(&package).is_ok());
        package["license"] = "LicenseRef-Unreviewed".into();
        assert!(check_external_package(&package).is_err());
        package["license"] = "MIT".into();
        package["source"] = "git+https://example.invalid/synthetic".into();
        assert!(check_external_package(&package).is_err());
    }

    #[test]
    fn unreviewed_native_link_fails() {
        let package = serde_json::json!({
            "name": "synthetic",
            "source": "registry+https://github.com/rust-lang/crates.io-index",
            "license": "MIT",
            "links": "external"
        });
        assert!(check_external_package(&package).is_err());
    }

    #[test]
    fn inherited_safety_policy_rejects_unsafe_and_unchecked_results() -> Result<()> {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let manifest: toml::Value =
            toml::from_str(&std::fs::read_to_string(root.join("Cargo.toml"))?)?;
        let lints = &manifest["workspace"]["lints"];
        let temporary = tempfile::tempdir()?;
        std::fs::create_dir(temporary.path().join("src"))?;
        let mut fixture: toml::Value = toml::from_str(
            "[package]\nname = \"safety-probe\"\nversion = \"0.0.0\"\nedition = \"2024\"\n\
             [workspace]\n[lints]\nworkspace = true\n",
        )?;
        fixture["workspace"]
            .as_table_mut()
            .ok_or("workspace table")?
            .insert("lints".into(), lints.clone());
        std::fs::write(
            temporary.path().join("Cargo.toml"),
            toml::to_string(&fixture)?,
        )?;
        for (source, diagnostic) in [
            ("fn main() { unsafe {} }", "unsafe"),
            (
                "fn main() { std::fs::read(\"synthetic-missing-file\"); }",
                "unused",
            ),
        ] {
            std::fs::write(temporary.path().join("src/main.rs"), source)?;
            let output = Command::new("cargo")
                .args(["check", "--offline", "--manifest-path"])
                .arg(temporary.path().join("Cargo.toml"))
                .env("CARGO_TARGET_DIR", temporary.path().join("target"))
                .output()?;
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(!output.status.success(), "policy allowed {source}");
            assert!(stderr.contains(diagnostic), "{stderr}");
        }
        temporary.close()?;
        Ok(())
    }
}
