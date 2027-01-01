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

    pub(crate) fn group_id(&self) -> i32 {
        self.group.as_raw_nonzero().get()
    }

    /// Observe absence only. This deliberately cannot create or signal a
    /// group handle; a reused group number is treated as still occupied.
    pub(crate) fn has_live_members(expected: i32) -> io::Result<bool> {
        if expected <= 1 {
            return Err(io::Error::other("invalid process group observation"));
        }
        for entry in std::fs::read_dir("/proc")? {
            let entry = entry?;
            if !entry
                .file_name()
                .as_encoded_bytes()
                .iter()
                .all(u8::is_ascii_digit)
            {
                continue;
            }
            let stat = match std::fs::read(entry.path().join("stat")) {
                Ok(stat) => stat,
                Err(err)
                    if matches!(
                        err.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                    ) =>
                {
                    continue;
                }
                Err(err) if err.raw_os_error() == Some(Errno::SRCH.raw_os_error()) => continue,
                Err(err) => return Err(err),
            };
            // comm can contain spaces, closing parentheses and non-UTF-8 bytes.
            let end = stat
                .iter()
                .rposition(|byte| *byte == b')')
                .ok_or_else(|| io::Error::other("invalid process group observation"))?;
            let mut fields = stat[(end + 1)..]
                .split(|byte| byte.is_ascii_whitespace())
                .filter(|field| !field.is_empty());
            let status = fields.next();
            let group = fields
                .nth(1)
                .and_then(|field| std::str::from_utf8(field).ok())
                .and_then(|field| field.parse::<i32>().ok());
            if group == Some(expected) && !matches!(status, Some(b"Z" | b"X" | b"x")) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Stop the owned group and reap its root only after no live member is
    /// visible. This does not attest to descendants that escaped the group.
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
            if self.root_exited()? && !Self::has_live_members(self.group_id())? {
                let result = self.child.as_mut().expect("exclusive child").wait()?;
                self.child = None;
                return Ok(Some(result));
            }
            self.signal(Signal::KILL)?;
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
