#![cfg(target_os = "linux")]

use std::{
    ffi::OsString,
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Barrier},
    thread,
    time::{Duration, Instant},
};

use menagerie_core::{
    engine_catalog::{Backend, EngineRecipe, EngineSourceId, Platform},
    engine_evidence::EngineEvidenceProvider,
};
use menagerie_daemon::{
    engine_install::VerifiedExecutable,
    engine_manager::EngineManager,
    engine_store::EngineStore,
    lifecycle::{Cleaned, Denied, DeviceMeasurement, ResidentPolicy, Safeguards},
    registry::Registry,
    runtime_supervisor::{LaunchFailure, ResolvedLaunch, Supervisor},
};
use sha2::{Digest, Sha256};

const DAEMON: &str = env!("CARGO_BIN_EXE_menagerie-daemon");
const ROOT_ENV: &str = "MENAGERIE_RUNTIME_SUPERVISOR_FIXTURE";
const NODE: &str = "fixture-node";

// A fake server: a child lives in the same group and writes a monotonically
// increasing output while a request is held. The failing mode spawns no child.
const FIXTURE: &[u8] = br#"#!/bin/sh
if [ "$1" = fail ]; then exit 9; fi
(
    n=0
    while :; do
        n=$((n+1))
        echo "$n" >> "$1"
        /bin/sleep 0.02
    done
) &
echo "$!" > "$1.pid"
wait
"#;

fn until<T>(mut condition: impl FnMut() -> Option<T>) -> T {
    let end = Instant::now() + Duration::from_secs(8);
    loop {
        if let Some(result) = condition() {
            return result;
        }
        assert!(Instant::now() < end, "runtime fixture deadline");
        thread::sleep(Duration::from_millis(10));
    }
}

fn birth(file: &Path) -> u32 {
    until(|| {
        let input = fs::read_to_string(file).ok()?;
        input.strip_suffix('\n')?.parse().ok()
    })
}

fn gone(pid: u32) -> bool {
    match fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat
            .rsplit_once(") ")
            .is_some_and(|(_, tail)| tail.starts_with('Z')),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

fn fixture_install(state: &Path) -> String {
    let root = state.join("engines");
    let store = EngineStore::open(&root).unwrap();
    let staging = root.join(".stage-runtime-fixture");
    fs::create_dir(&staging).unwrap();
    let path = staging.join("llama-server");
    fs::write(&path, FIXTURE).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    store
        .commit_verified(
            &EngineRecipe {
                source: EngineSourceId::LlamaCpp,
                engine_family: "llama.cpp",
                release: "fixture".into(),
                platform: Platform::current().unwrap(),
                backend: Backend::Cpu,
                archive_format: "tar.gz",
                requirements: "synthetic".into(),
                assets: Vec::new(),
            },
            [1; 32],
            &staging,
            VerifiedExecutable {
                path,
                version: Some("fixture".into()),
                advertised_mechanisms: vec!["native_fit".into()],
                executable_sha256: Sha256::digest(FIXTURE).into(),
                companions: Vec::new(),
            },
            None,
        )
        .unwrap()
        .build_id
}

fn launch_spec(
    engine: &EngineManager,
    id: &str,
    directory: &Path,
    pool: &str,
    script_argument: &str,
) -> ResolvedLaunch {
    let build = engine.get(id).unwrap().unwrap();
    let manifest = engine
        .execution_provider(NODE, 1, &build)
        .unwrap()
        .snapshot()
        .unwrap()
        .manifest;
    ResolvedLaunch {
        pool: pool.into(),
        generation: 1,
        build_id: id.into(),
        reviewed_manifest: manifest,
        arguments: vec![OsString::from(script_argument)],
        directory: directory.into(),
        policy: ResidentPolicy {
            device_id: Some("fixture-gpu".into()),
            ..ResidentPolicy::default()
        },
    }
}

#[test]
fn verified_process_race_reclaim_and_failed_replacement() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let id = fixture_install(dir);
    let engines = Arc::new(EngineManager::open(dir.join("engines")).unwrap());
    let owner = Supervisor::open(dir, NODE.into(), engines.clone(), DAEMON.into()).unwrap();
    let barrier = Barrier::new(2);
    let pair = thread::scope(|scope| {
        let launch = || {
            let spec = launch_spec(&engines, &id, dir, "same-pool", "busy");
            barrier.wait();
            owner.launch(spec, Safeguards::default())
        };
        [scope.spawn(launch), scope.spawn(launch)].map(|call| call.join().unwrap())
    });
    let busy = match pair {
        [Ok(key), Err(LaunchFailure::Admission(Denied::AlreadyOwned))]
        | [Err(LaunchFailure::Admission(Denied::AlreadyOwned)), Ok(key)] => key,
        other => panic!("expected one allocation; got {other:?}"),
    };
    let busy_pid = birth(&dir.join("busy.pid"));
    until(|| owner.health(&busy, true).ok());
    let lease = owner.admit(&busy).unwrap();
    let idle = owner
        .launch(
            launch_spec(&engines, &id, dir, "idle", "idle"),
            Safeguards::default(),
        )
        .unwrap();
    let idle_pid = birth(&dir.join("idle.pid"));
    until(|| owner.health(&idle, true).ok());
    let measured = Safeguards {
        device: Some(DeviceMeasurement {
            id: "fixture-gpu".into(),
            available_mib: Some(1),
            temperature_c: None,
            device_floor_mib: 2,
            temperature_ceiling_c: None,
        }),
        ..Safeguards::default()
    };
    let claimed = owner
        .reclaim(&[busy.clone(), idle.clone()], measured)
        .unwrap();
    assert_eq!(claimed.pool(), idle.pool());
    until(|| {
        owner.tick().unwrap();
        (owner.phase(&idle) == Err(Denied::StaleAllocation)).then_some(())
    });
    assert!(gone(idle_pid));
    assert_eq!(idle.cleanup(), Some(Cleaned::Stopped));
    let sent = fs::metadata(dir.join("busy")).unwrap().len();
    until(|| (fs::metadata(dir.join("busy")).unwrap().len() > sent).then_some(()));
    assert!(!gone(busy_pid));
    assert_eq!(owner.stop_idle(&busy), Err(Denied::Busy));
    drop(lease);
    let stops = thread::scope(|scope| {
        let stop = || {
            barrier.wait();
            owner.stop_idle(&busy).unwrap()
        };
        [scope.spawn(stop), scope.spawn(stop)].map(|call| call.join().unwrap())
    });
    assert_ne!(stops[0], stops[1]);
    until(|| {
        owner.tick().unwrap();
        (owner.phase(&busy) == Err(Denied::StaleAllocation)).then_some(())
    });
    let failed = owner
        .launch(
            launch_spec(&engines, &id, dir, "same-pool", "fail"),
            Safeguards::default(),
        )
        .unwrap();
    until(|| {
        owner.tick().unwrap();
        (owner.phase(&failed) == Err(Denied::StaleAllocation)).then_some(())
    });
    assert!(matches!(owner.admit(&failed), Err(Denied::StaleAllocation)));
    assert_eq!(failed.cleanup(), Some(Cleaned::Failed));
    assert_eq!(owner.health(&busy, true), Err(Denied::StaleAllocation));
    assert!(engines.get(&id).unwrap().unwrap().references.is_empty());
    let cancelling = owner
        .launch(
            launch_spec(&engines, &id, dir, "cancel", "cancelling"),
            Safeguards::default(),
        )
        .unwrap();
    let cancelling_pid = birth(&dir.join("cancelling.pid"));
    assert!(owner.stop_idle(&cancelling).unwrap());
    assert_eq!(owner.health(&cancelling, true), Err(Denied::NotReady));
    until(|| {
        owner.tick().unwrap();
        (cancelling.cleanup() == Some(Cleaned::Stopped)).then_some(())
    });
    assert!(gone(cancelling_pid));
    owner.shutdown().unwrap();
}

#[test]
fn changed_executable_never_spawns() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let id = fixture_install(dir);
    let engines = Arc::new(EngineManager::open(dir.join("engines")).unwrap());
    let owner = Supervisor::open(dir, NODE.into(), engines.clone(), DAEMON.into()).unwrap();
    let spec = launch_spec(&engines, &id, dir, "pool", "unexpected");
    let root = dir.join("engines");
    let installation = fs::read_dir(&root)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.join("llama-server").is_file())
        .unwrap();
    fs::write(installation.join("llama-server"), b"#!/bin/sh\nexit 0\n").unwrap();
    assert!(matches!(
        owner.launch(spec, Safeguards::default()),
        Err(LaunchFailure::BuildChanged)
    ));
    assert!(!dir.join("unexpected.pid").exists());
    assert!(engines.get(&id).unwrap().unwrap().references.is_empty());
}

struct TestChild(Child);
impl Drop for TestChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn restart_cleans_owned_process_before_ordinary_daemon_is_ready() {
    if let Some(directory) = std::env::var_os(ROOT_ENV) {
        let dir = PathBuf::from(directory);
        let _registry = Registry::resume(&dir).unwrap();
        let engines = Arc::new(EngineManager::open(dir.join("engines")).unwrap());
        let id = engines.installed().unwrap().pop().unwrap().build_id;
        let owner = Supervisor::open(&dir, NODE.into(), engines.clone(), DAEMON.into()).unwrap();
        owner
            .launch(
                launch_spec(&engines, &id, &dir, "pool", "work"),
                Safeguards::default(),
            )
            .unwrap();
        loop {
            thread::park();
        }
    }
    let tmp = tempfile::tempdir().unwrap();
    let state = tmp.path().join("state");
    drop(Registry::create(&state).unwrap());
    fixture_install(&state);
    let mut crashed = TestChild(
        Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "restart_cleans_owned_process_before_ordinary_daemon_is_ready",
            ])
            .env(ROOT_ENV, &state)
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let owned = birth(&state.join("work.pid"));
    let unrelated = TestChild(Command::new("/bin/sleep").arg("60").spawn().unwrap());
    let unrelated_id = unrelated.0.id();
    crashed.0.kill().unwrap();
    crashed.0.wait().unwrap();
    let stdout = state.join("ready-output");
    let mut resumed = TestChild(
        Command::new(DAEMON)
            .arg("--resume-state")
            .arg(&state)
            .args(["--listen", "127.0.0.1:0", "--shutdown-stdin"])
            .stdin(Stdio::piped())
            .stdout(fs::File::create(&stdout).unwrap())
            .spawn()
            .unwrap(),
    );
    until(|| {
        let result = fs::read_to_string(&stdout).ok()?;
        serde_json::from_str::<serde_json::Value>(&result).ok()
    });
    assert!(gone(owned));
    assert!(!gone(unrelated_id));
    assert!(
        fs::read_dir(state.join("runtime-ownership"))
            .unwrap()
            .next()
            .is_none()
    );
    drop(resumed.0.stdin.take());
    assert!(resumed.0.wait().unwrap().success());
}

#[test]
fn ordinary_daemon_refuses_readiness_when_armed_cleanup_is_unconfirmed() {
    let temp = tempfile::tempdir().unwrap();
    let state = temp.path().join("state");
    drop(Registry::create(&state).unwrap());
    let id = fixture_install(&state);
    let record = state
        .join("runtime-ownership")
        .join("10000000000000000000000000000000");
    fs::create_dir_all(&record).unwrap();
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
    fs::write(
        record.join("launch.json"),
        serde_json::to_vec(&serde_json::json!({
            "boot": boot.trim(), "build": id,
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(record.join("armed"), b"1\n").unwrap();
    let output = Command::new(DAEMON)
        .arg("--resume-state")
        .arg(&state)
        .args(["--listen", "127.0.0.1:0"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("runtime cleanup unconfirmed"));
    assert!(record.join("armed").is_file());
}

#[test]
fn same_boot_recovery_observes_absence_without_signaling_a_live_group() {
    use std::os::unix::process::CommandExt;

    let temp = tempfile::tempdir().unwrap();
    let state = temp.path().join("state");
    drop(Registry::create(&state).unwrap());
    let id = fixture_install(&state);
    let record = state
        .join("runtime-ownership")
        .join("20000000000000000000000000000000");
    fs::create_dir_all(&record).unwrap();
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
    let pid_namespace = fs::read_link("/proc/self/ns/pid").unwrap();
    fs::write(
        record.join("launch.json"),
        serde_json::to_vec(&serde_json::json!({
            "boot": boot.trim(), "build": id, "pid_namespace": pid_namespace,
        }))
        .unwrap(),
    )
    .unwrap();

    // This group belongs to the test, not the replacement daemon. Treat it
    // as an ambiguous occupied number, then explicitly reap it ourselves.
    let mut group = TestChild(
        Command::new("/bin/sleep")
            .arg("60")
            .process_group(0)
            .spawn()
            .unwrap(),
    );
    fs::write(record.join("armed"), b"1\n").unwrap();
    fs::write(record.join("spawned"), format!("{}\n", group.0.id())).unwrap();
    let daemon = || {
        let mut command = Command::new(DAEMON);
        command
            .arg("--resume-state")
            .arg(&state)
            .args(["--listen", "127.0.0.1:0"]);
        command
    };
    let refused = daemon().output().unwrap();
    assert!(!refused.status.success());
    assert!(refused.stdout.is_empty());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("runtime cleanup unconfirmed"));
    assert!(group.0.try_wait().unwrap().is_none());
    group.0.kill().unwrap();
    group.0.wait().unwrap();

    let output = daemon()
        .arg("--shutdown-stdin")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(!record.exists());
}
