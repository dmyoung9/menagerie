#![cfg(target_os = "linux")]

use std::{
    ffi::OsString,
    path::Path,
    process,
    sync::{Arc, Barrier},
    thread,
    time::{Duration, Instant},
};

use menagerie_daemon::{
    lifecycle::{Denied, Owner, Phase, ResidentPolicy, Safeguards},
    process_group::ProcessGroup,
};

const LIMIT: Duration = Duration::from_secs(5);

fn spawn(directory: &Path, body: &str) -> ProcessGroup {
    ProcessGroup::spawn(
        Path::new("/bin/sh"),
        &[OsString::from("-c"), OsString::from(body)],
        directory,
    )
    .unwrap()
}

fn wait_for<T>(mut observe: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + LIMIT;
    loop {
        if let Some(observed) = observe() {
            return observed;
        }
        assert!(Instant::now() < deadline, "fixture observation timed out");
        thread::sleep(Duration::from_millis(5));
    }
}

fn birth(directory: &Path) -> String {
    wait_for(|| {
        let birth = std::fs::read_to_string(directory.join("child")).ok()?;
        birth.ends_with('\n').then(|| birth.trim().to_owned())
    })
}

fn child_gone(pid: &str) -> bool {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat
            .rsplit_once(") ")
            .is_some_and(|(_, tail)| tail.starts_with('Z')),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

#[test]
fn contending_starts_and_stops_own_at_most_one_real_tree() {
    let root = tempfile::tempdir().unwrap();
    let owner = Owner::new(2, 2);
    let gate = Arc::new(Barrier::new(2));
    let started = thread::scope(|scope| {
        let start = || {
            gate.wait();
            let key = owner.reserve(
                "native-pool".into(),
                ResidentPolicy::default(),
                Safeguards::default(),
                Instant::now(),
            )?;
            let group = spawn(root.path(), "/bin/sleep 60 & echo $! >>child; wait");
            Ok((key, group))
        };
        [scope.spawn(start), scope.spawn(start)].map(|worker| worker.join().unwrap())
    });
    let [one, two] = started;
    let (key, mut group) = match (one, two) {
        (Ok(owned), Err(Denied::AlreadyOwned)) | (Err(Denied::AlreadyOwned), Ok(owned)) => owned,
        _ => panic!("expected one admission"),
    };
    let child = birth(root.path());
    assert_eq!(
        std::fs::read_to_string(root.path().join("child"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    owner.health(&key, true, Instant::now()).unwrap();
    let unrelated_root = tempfile::tempdir().unwrap();
    let mut unrelated = spawn(unrelated_root.path(), "exec /bin/sleep 60");
    let stops = thread::scope(|scope| {
        let stop = || {
            gate.wait();
            owner.stop_idle(&key).unwrap()
        };
        [scope.spawn(stop), scope.spawn(stop)].map(|worker| worker.join().unwrap())
    });
    assert_ne!(stops[0], stops[1]);
    assert!(
        group
            .stop(Duration::from_millis(50), Instant::now() + LIMIT)
            .unwrap()
            .is_some()
    );
    wait_for(|| child_gone(&child).then_some(()));
    owner.cleaned(&key).unwrap();
    assert!(!unrelated.root_exited().unwrap());
    unrelated
        .stop(Duration::ZERO, Instant::now() + LIMIT)
        .unwrap();
}

#[test]
fn root_exit_before_readiness_still_allows_owned_group_cleanup() {
    let root = tempfile::tempdir().unwrap();
    let owner = Owner::new(1, 1);
    let key = owner
        .reserve(
            "pool".into(),
            ResidentPolicy::default(),
            Safeguards::default(),
            Instant::now(),
        )
        .unwrap();
    let mut group = spawn(root.path(), "/bin/sleep 60 & echo $! >child; exit 7");
    let child = birth(root.path());
    wait_for(|| group.root_exited().unwrap().then_some(()));
    owner.failed(&key).unwrap();
    assert_eq!(owner.phase(&key), Ok(Phase::Failed));
    assert!(!child_gone(&child));
    let status: process::ExitStatus = group
        .stop(Duration::ZERO, Instant::now() + LIMIT)
        .unwrap()
        .unwrap();
    assert_eq!(status.code(), Some(7));
    wait_for(|| child_gone(&child).then_some(()));
    assert!(
        group
            .stop(Duration::ZERO, Instant::now() + LIMIT)
            .unwrap()
            .is_none()
    );
    owner.cleaned(&key).unwrap();
}

#[test]
fn shutdown_during_activation_escalates_even_if_root_ignores_term() {
    use std::os::unix::process::ExitStatusExt;

    let root = tempfile::tempdir().unwrap();
    let owner = Owner::new(1, 1);
    let key = owner
        .reserve(
            "pool".into(),
            ResidentPolicy::default(),
            Safeguards::default(),
            Instant::now(),
        )
        .unwrap();
    let mut group = spawn(
        root.path(),
        "trap '' TERM; /bin/sleep 60 & echo $! >child; wait",
    );
    let child = birth(root.path());
    assert_eq!(owner.shutdown().len(), 1);
    assert_eq!(
        owner.health(&key, true, Instant::now()),
        Err(Denied::NotReady)
    );
    assert!(!owner.stop_idle(&key).unwrap());
    let status = group
        .stop(Duration::from_millis(30), Instant::now() + LIMIT)
        .unwrap()
        .unwrap();
    assert_eq!(
        status.signal(),
        Some(rustix::process::Signal::KILL.as_raw())
    );
    wait_for(|| child_gone(&child).then_some(()));
    owner.cleaned(&key).unwrap();
}
