//! Linux process-group ownership while the spawning daemon is alive.
//!
//! Only this handle may wait for the root. Keeping an exited root unreaped
//! pins the PID/group number until the last group signal has been sent.
//! Process groups do not contain descendants that leave the group and this
//! handle cannot be reconstructed from a PID after restart.

use std::{
    io,
    os::unix::process::CommandExt,
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    time::{Duration, Instant},
};

use rustix::{
    io::Errno,
    process::{Pid, Signal, WaitId, WaitIdOptions, kill_process_group, waitid},
};

pub struct ProcessGroup {
    child: Option<Child>,
    group: Pid,
}

impl ProcessGroup {
    /// The caller supplies a verified local executable and argument vector,
    /// never a coordinator command line. Output is discarded by default.
    pub fn spawn(
        executable: &Path,
        arguments: &[std::ffi::OsString],
        directory: &Path,
    ) -> io::Result<Self> {
        if !executable.is_absolute() || !directory.is_absolute() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "an absolute executable and working directory are required",
            ));
        }
        let mut child = Command::new(executable)
            .args(arguments)
            .current_dir(directory)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()?;
        let group = Pid::from_child(&child);
        if group.as_raw_nonzero().get() <= 1 {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::Error::other("invalid process group leader"));
        }
        Ok(Self {
            child: Some(child),
            group,
        })
    }

    /// Detect exit without freeing the group identity.
    pub fn root_exited(&self) -> io::Result<bool> {
        if self.child.is_none() {
            return Ok(true);
        }
        Ok(waitid(
            WaitId::Pid(self.group),
            WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT,
        )?
        .is_some())
    }

    fn signal(&self, signal: Signal) -> io::Result<()> {
        // Verify we still have a direct, waitable child even if it has
        // exited. Never escalate by a stored numeric group after reaping.
        self.root_exited()?;
        match kill_process_group(self.group, signal) {
            Ok(()) | Err(Errno::SRCH) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    /// Stop the owned group and reap its root. This reports only the root's
    /// wait result; callers must separately verify endpoint/tree cleanup
    /// before advertising that the allocation is gone.
    pub fn stop(&mut self, grace: Duration, deadline: Instant) -> io::Result<Option<ExitStatus>> {
        if self.child.is_none() {
            return Ok(None);
        }
        self.signal(Signal::TERM)?;
        let term_started = Instant::now();
        while term_started.elapsed() < grace && Instant::now() < deadline && !self.root_exited()? {
            std::thread::sleep(Duration::from_millis(5));
        }
        self.signal(Signal::KILL)?;
        loop {
            let child = self.child.as_mut().expect("exclusive child");
            if let Some(status) = child.try_wait()? {
                self.child = None;
                return Ok(Some(status));
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "engine root did not exit",
                ));
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if self.child.is_some()
            && self.signal(Signal::KILL).is_ok()
            && let Some(mut child) = self.child.take()
        {
            // Drop is a last resort, not an observation of clean teardown.
            // Don't block a daemon executor on a process stuck in the kernel.
            let _ = std::thread::Builder::new().spawn(move || {
                let _ = child.wait();
            });
        }
    }
}
