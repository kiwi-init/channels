//! `daemon.lock`: one daemon per kiwi home. Same file and rules as src/daemon/lock.ts,
//! so a TypeScript daemon and a Rust one never both run on the same home.

use crate::hooks::procs::{Procs, System};
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant, SystemTime};

const STALE: Duration = Duration::from_secs(30);
const UNWRITTEN: Duration = Duration::from_secs(2);
const WAIT: Duration = Duration::from_secs(5);
const STARTUP_BEAT: Duration = Duration::from_secs(5);
const KILL_WAIT: Duration = Duration::from_secs(2);

pub struct DaemonLock {
    path: PathBuf,
}

impl DaemonLock {
    /// Take the lock, waiting up to 5 s for a live holder. A holder that is gone or
    /// stopped beating (30 s) is cleared; one that still runs as a kiwi daemon is killed first.
    pub fn take(path: &Path) -> std::io::Result<DaemonLock> {
        Self::take_with(path, &|pid| System.args(pid).map(|a| a.join(" ")))
    }

    fn take_with(
        path: &Path,
        command: &dyn Fn(u32) -> Option<String>,
    ) -> std::io::Result<DaemonLock> {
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
            if let Some((Some(pid), _)) = h {
                if running(pid) && command(pid).is_some_and(|c| is_daemon(&c)) {
                    stop(pid);
                }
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

/// Beats the lock from its own thread while the daemon starts, when the runtime thread
/// may be busy for longer than the lock stays fresh. Dropping it stops the beat.
pub struct StartupBeat {
    stop: mpsc::Sender<()>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl StartupBeat {
    pub fn start(lock: Arc<DaemonLock>) -> StartupBeat {
        Self::every(lock, STARTUP_BEAT)
    }

    fn every(lock: Arc<DaemonLock>, interval: Duration) -> StartupBeat {
        let (stop, stopped) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            while let Err(RecvTimeoutError::Timeout) = stopped.recv_timeout(interval) {
                if !lock.beat() {
                    return;
                }
            }
        });
        StartupBeat {
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for StartupBeat {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn is_daemon(command: &str) -> bool {
    let words: Vec<&str> = command.split_whitespace().collect();
    words.windows(2).any(|w| {
        let name = w[0].rsplit(['/', '\\']).next().unwrap_or(w[0]);
        let stem = name
            .strip_suffix(".exe")
            .or_else(|| name.strip_suffix(".js"))
            .unwrap_or(name);
        w[1] == "daemon" && (matches!(stem, "kiwi" | "channels" | "chn") || name == "main.ts")
    })
}

fn stop(pid: u32) {
    kill(pid);
    let until = Instant::now() + KILL_WAIT;
    while running(pid) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn kill(pid: u32) {
    #[cfg(unix)]
    {
        if let Some(p) = i32::try_from(pid)
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        {
            let _ = rustix::process::kill_process(p, rustix::process::Signal::Kill);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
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

    fn age_back(p: &Path, by: Duration) {
        let f = fs::OpenOptions::new().append(true).open(p).unwrap();
        f.set_modified(SystemTime::now() - by).unwrap();
    }

    fn age(p: &Path) -> Duration {
        holder(p).unwrap().1
    }

    #[test]
    fn daemon_commands() {
        for (command, daemon) in [
            ("kiwi daemon", true),
            ("/x/.channels/bin/channels daemon run", true),
            ("chn daemon --home /x", true),
            ("channels.exe daemon", true),
            ("C:\\x\\channels.exe daemon", true),
            ("bun /x/src/main.ts daemon", true),
            ("node /x/kiwi.js daemon", true),
            ("kiwi daemon-foo", false),
            ("vim daemon.rs", false),
            ("channels listen", false),
            ("notkiwi daemon", false),
            ("", false),
        ] {
            assert_eq!(is_daemon(command), daemon, "{command}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn stale_live_daemon_is_killed_before_the_lock_is_taken() {
        use std::os::unix::process::ExitStatusExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = child.id();
        fs::write(&p, pid.to_string()).unwrap();
        age_back(&p, Duration::from_secs(60));
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(child.wait());
        });
        let asked = std::sync::Mutex::new(Vec::new());
        let l = DaemonLock::take_with(&p, &|holder_pid| {
            asked.lock().unwrap().push(holder_pid);
            Some("/x/.channels/bin/channels daemon".to_string())
        })
        .unwrap();
        assert!(l.owned());
        assert_eq!(*asked.lock().unwrap(), vec![pid]);
        let status = rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
        assert_eq!(status.signal(), Some(9));
    }

    #[cfg(unix)]
    #[test]
    fn stale_live_other_program_is_not_killed() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        fs::write(&p, child.id().to_string()).unwrap();
        age_back(&p, Duration::from_secs(60));
        let l = DaemonLock::take(&p).unwrap();
        assert!(l.owned());
        assert!(child.try_wait().unwrap().is_none());
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[test]
    fn startup_beat_keeps_the_lock_fresh_until_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let l = Arc::new(DaemonLock::take(&p).unwrap());
        age_back(&p, Duration::from_secs(60));
        let beat = StartupBeat::every(l.clone(), Duration::from_millis(10));
        std::thread::sleep(Duration::from_millis(200));
        assert!(age(&p) < STALE);
        drop(beat);
        age_back(&p, Duration::from_secs(60));
        std::thread::sleep(Duration::from_millis(200));
        assert!(age(&p) >= STALE);
        assert!(l.owned());
    }
}
