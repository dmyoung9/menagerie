//! Bounded, shell-free probes of installed runtime executables.

use std::{collections::BTreeSet, io, path::Path, time::Duration};

use menagerie_core::runtime_protocol::RuntimeProtocol;
use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
};

const MAX_OUTPUT_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuntimeProbeResult {
    pub version: Option<String>,
    pub help: String,
    pub flags: BTreeSet<String>,
}

pub async fn probe(
    executable: impl AsRef<Path>,
    protocol: RuntimeProtocol,
    timeout: Duration,
) -> io::Result<RuntimeProbeResult> {
    let executable = executable.as_ref();
    let version = if protocol.version_args.is_empty() {
        None
    } else {
        Some(run(executable, protocol.version_args, timeout).await?)
    };
    let help = run(executable, protocol.help_args, timeout).await?;
    let flags = help
        .split_whitespace()
        .filter_map(|token| token.strip_prefix("--"))
        .map(|token| {
            token
                .split(['=', ',', ' '])
                .next()
                .unwrap_or(token)
                .to_owned()
        })
        .collect();
    Ok(RuntimeProbeResult {
        version,
        help,
        flags,
    })
}

pub(crate) async fn run(
    executable: &Path,
    arguments: &[&str],
    timeout: Duration,
) -> io::Result<String> {
    let mut command = Command::new(executable);
    command.args(arguments);
    let output = run_command(command, timeout).await?;
    if output.is_empty() {
        return Err(io::Error::other(
            "runtime executable probe returned no output",
        ));
    }
    Ok(output)
}

pub(crate) async fn run_command(command: Command, timeout: Duration) -> io::Result<String> {
    run_command_until_cancelled(command, timeout, None).await
}

pub(crate) async fn run_command_until_cancelled(
    mut command: Command,
    timeout: Duration,
    mut cancelled: Option<&mut tokio::sync::watch::Receiver<bool>>,
) -> io::Result<String> {
    if cancelled.as_ref().is_some_and(|flag| *flag.borrow()) {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "installation cancelled",
        ));
    }
    command
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let deadline = tokio::time::Instant::now() + timeout;
    let mut backoff = Duration::from_millis(5);
    let mut child = loop {
        match command.spawn() {
            Ok(child) => break child,
            // A concurrent fork can briefly inherit a just-closed writer on
            // Linux. ETXTBSY means exec did not occur, so retrying it cannot
            // run a probe twice. Persistent writers still fail the probe.
            Err(error)
                if error.kind() == io::ErrorKind::ExecutableFileBusy
                    && backoff <= Duration::from_millis(80)
                    && tokio::time::Instant::now() + backoff < deadline =>
            {
                tokio::select! {
                    biased;
                    () = wait_cancelled(cancelled.as_deref_mut()) => return Err(io::Error::new(
                        io::ErrorKind::Interrupted, "installation cancelled",
                    )),
                    () = tokio::time::sleep(backoff) => {},
                }
                backoff *= 2;
            }
            Err(error) => return Err(error),
        }
    };
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("runtime probe stdout unavailable"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| io::Error::other("runtime probe stderr unavailable"))?;
    let outcome = tokio::select! {
        biased;
        () = wait_cancelled(cancelled) => None,
        outcome = tokio::time::timeout_at(deadline, async {
            tokio::try_join!(child.wait(), read_capped(stdout), read_capped(stderr))
        }) => Some(outcome),
    };
    let (status, stdout, stderr) = match outcome {
        None => {
            terminate(&mut child).await;
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "installation cancelled",
            ));
        }
        Some(Ok(Ok(result))) => result,
        Some(Ok(Err(error))) => {
            terminate(&mut child).await;
            return Err(error);
        }
        Some(Err(_)) => {
            terminate(&mut child).await;
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "runtime executable probe timed out",
            ));
        }
    };
    if !status.success() {
        return Err(io::Error::other(format!(
            "runtime executable probe exited with {status}: {}",
            String::from_utf8_lossy(&stderr).trim()
        )));
    }
    let mut output = stdout;
    if output.len().saturating_add(stderr.len()) > MAX_OUTPUT_BYTES {
        return Err(io::Error::other("runtime probe output exceeds 1 MiB"));
    }
    output.extend_from_slice(&stderr);
    Ok(String::from_utf8_lossy(&output).into_owned())
}

async fn wait_cancelled(cancelled: Option<&mut tokio::sync::watch::Receiver<bool>>) {
    match cancelled {
        Some(flag) => {
            let _ = flag.wait_for(|value| *value).await;
        }
        None => std::future::pending().await,
    }
}

async fn read_capped<R>(mut reader: R) -> io::Result<Vec<u8>>
where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut output = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        let read = reader.read(&mut buffer).await?;
        if read == 0 {
            return Ok(output);
        }
        if output.len().saturating_add(read) > MAX_OUTPUT_BYTES {
            return Err(io::Error::other("runtime probe output exceeds 1 MiB"));
        }
        output.extend_from_slice(&buffer[..read]);
    }
}

async fn terminate(child: &mut Child) {
    let _ = child.kill().await;
    let _ = child.wait().await;
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use menagerie_core::runtime_protocol::{RuntimeFamily, RuntimeProtocol};
    use std::path::PathBuf;

    fn script(path: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path.to_owned()
    }

    #[tokio::test]
    async fn probe_uses_protocol_argv_and_collects_advertised_flags() {
        let temp = tempfile::tempdir().unwrap();
        let path = script(
            &temp.path().join("fake-engine"),
            "if [ \"$1\" = \"--version\" ]; then echo fixture-1; else echo '--device --models-preset'; fi",
        );
        let result = probe(
            path,
            RuntimeProtocol::for_family(RuntimeFamily::LlamaCpp),
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        assert_eq!(result.version.as_deref(), Some("fixture-1\n"));
        assert!(result.flags.contains("device"));
        assert!(result.flags.contains("models-preset"));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn probe_recovers_if_a_writer_releases_the_executable_before_deadline() {
        let temp = tempfile::tempdir().unwrap();
        let path = script(&temp.path().join("busy-engine"), "echo fixture");
        let writer = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        let mut command = Command::new(path);
        assert_eq!(
            command.spawn().unwrap_err().kind(),
            io::ErrorKind::ExecutableFileBusy
        );
        let (result, ()) = tokio::join!(run_command(command, Duration::from_secs(1)), async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            drop(writer);
        });
        assert_eq!(result.unwrap().trim(), "fixture");
    }

    #[tokio::test]
    async fn timed_out_probe_is_killed() {
        let temp = tempfile::tempdir().unwrap();
        let path = script(&temp.path().join("hang"), "sleep 5; echo late");
        let result = probe(
            path,
            RuntimeProtocol::for_family(RuntimeFamily::Custom),
            Duration::from_millis(20),
        )
        .await;
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
    }

    #[tokio::test]
    async fn probe_deadline_includes_inherited_output_pipes() {
        let temp = tempfile::tempdir().unwrap();
        let path = script(&temp.path().join("held-pipe"), "sleep 1 & echo ready");
        let result = tokio::time::timeout(
            Duration::from_millis(500),
            probe(
                path,
                RuntimeProtocol::for_family(RuntimeFamily::Custom),
                Duration::from_millis(50),
            ),
        )
        .await
        .expect("the probe must not wait for inherited pipes after its deadline");
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
    }
}
