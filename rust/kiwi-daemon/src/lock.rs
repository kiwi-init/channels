//! `daemon.lock`: one daemon per kiwi home. Same file and rules as src/daemon/lock.ts,
//! so a TypeScript daemon and a Rust one never both run on the same home.

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

const STALE: Duration = Duration::from_secs(30);
const UNWRITTEN: Duration = Duration::from_secs(2);
const WAIT: Duration = Duration::from_secs(5);

pub struct DaemonLock {
    path: PathBuf,
}

impl DaemonLock {
    /// Take the lock, waiting up to 5 s for a live holder. A holder that is gone or
    /// stopped beating (30 s) is cleared.
    pub fn take(path: &Path) -> std::io::Result<DaemonLock> {
        let until = Instant::now() + WAIT;
        let me = std::process::id();
        loop {
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
            {
                Ok(mut f) => {
                    f.write_all(me.to_string().as_bytes())?;
                    return Ok(DaemonLock {
                        path: path.to_owned(),
                    });
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
            let h = holder(path);
            if let Some((Some(pid), _)) = h {
                if pid == me {
                    return Ok(DaemonLock {
                        path: path.to_owned(),
                    });
                }
            }
            let busy = match h {
                None => false,
                Some((None, age)) => age < UNWRITTEN,
                Some((Some(pid), age)) => running(pid) && age < STALE,
            };
            if busy {
                if Instant::now() > until {
                    let who = h
                        .and_then(|h| h.0)
                        .map(|p| format!(" (pid {p})"))
                        .unwrap_or_default();
                    return Err(std::io::Error::new(
                        ErrorKind::WouldBlock,
                        format!("another kiwi daemon{who} holds {}", path.display()),
                    ));
                }
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            let _ = fs::remove_file(path);
        }
    }

    /// Touch the lock so other daemons see it is alive. False once it isn't ours.
    pub fn beat(&self) -> bool {
        if !self.owned() {
            return false;
        }
        if let Ok(f) = fs::OpenOptions::new().append(true).open(&self.path) {
            let _ = f.set_modified(SystemTime::now());
        }
        true
    }

    pub fn owned(&self) -> bool {
        matches!(holder(&self.path), Some((Some(p), _)) if p == std::process::id())
    }
}

impl Drop for DaemonLock {
    fn drop(&mut self) {
        if self.owned() {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn holder(path: &Path) -> Option<(Option<u32>, Duration)> {
    let meta = fs::metadata(path).ok()?;
    let age = meta
        .modified()
        .ok()
        .and_then(|m| m.elapsed().ok())
        .unwrap_or_default();
    let text = fs::read_to_string(path).ok()?;
    let pid = text.trim().parse::<u32>().ok().filter(|p| *p > 0);
    Some((pid, age))
}

/// Whether a process with this pid exists.
pub fn running(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let Some(p) = i32::try_from(pid)
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        else {
            return false;
        };
        match rustix::process::test_kill_process(p) {
            Ok(()) => true,
            Err(e) => e == rustix::io::Errno::PERM,
        }
    }
    #[cfg(not(unix))]
    {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output();
        matches!(out, Ok(o) if String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_holder_then_stale_cleared() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let l = DaemonLock::take(&p).unwrap();
        assert!(l.owned());
        assert!(l.beat());
        drop(l);
        assert!(!p.exists());
        // A dead pid's lock is cleared.
        fs::write(&p, "999999").unwrap();
        let l = DaemonLock::take(&p).unwrap();
        assert!(l.owned());
    }
}
