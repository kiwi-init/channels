//! `daemon.lock`: one daemon per kiwi home. Same file and rules as src/daemon/lock.ts,
//! so a TypeScript daemon and a Rust one never both run on the same home.

use crate::hooks::procs::{Procs, System};
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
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
        Self::take_with(path, &holder_is_daemon, &stop)
    }

    fn take_with(
        path: &Path,
        is_ours: &dyn Fn(u32) -> bool,
        stop: &dyn Fn(u32) -> bool,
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
            if busy(h) {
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
                if running(pid) && is_ours(pid) && !stop(pid) {
                    return Err(std::io::Error::new(
                        ErrorKind::WouldBlock,
                        format!(
                            "another kiwi daemon (pid {pid}) holds {} and did not stop",
                            path.display()
                        ),
                    ));
                }
            }
            if !clear(path, h) {
                std::thread::sleep(Duration::from_millis(100));
            }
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

/// Beats the lock from its own thread until dropped.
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

fn busy(h: Option<(Option<u32>, Duration)>) -> bool {
    match h {
        None => false,
        Some((None, age)) => age < UNWRITTEN,
        Some((Some(pid), age)) => running(pid) && age < STALE,
    }
}

fn clear(path: &Path, seen: Option<(Option<u32>, Duration)>) -> bool {
    static TAKING: AtomicU64 = AtomicU64::new(0);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let moved = path.with_file_name(format!(
        "{name}.{}.{}.taking",
        std::process::id(),
        TAKING.fetch_add(1, Ordering::Relaxed)
    ));
    if fs::rename(path, &moved).is_err() {
        return false;
    }
    let now = holder(&moved);
    let cleared = now.map(|h| h.0) == seen.map(|h| h.0) && !busy(now);
    if !cleared {
        let _ = fs::hard_link(&moved, path);
    }
    let _ = fs::remove_file(&moved);
    cleared
}

fn holder_is_daemon(pid: u32) -> bool {
    if cfg!(windows) {
        return tasklist_image(pid).is_some_and(|image| is_own_image(&image));
    }
    System.args(pid).is_some_and(|argv| is_daemon(&argv))
}

fn tasklist_image(pid: u32) -> Option<String> {
    let out = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    image_in(&String::from_utf8_lossy(&out.stdout), pid)
}

fn image_in(tasklist: &str, pid: u32) -> Option<String> {
    tasklist.lines().find_map(|line| {
        let fields: Vec<&str> = line.trim().strip_prefix('"')?.split("\",\"").collect();
        let (image, listed) = (fields.first()?, fields.get(1)?);
        (listed.trim_end_matches('"') == pid.to_string()).then(|| image.to_string())
    })
}

fn is_own_image(image: &str) -> bool {
    matches!(
        image.to_ascii_lowercase().as_str(),
        "channels.exe" | "chn.exe" | "kiwi.exe"
    )
}

fn is_daemon(argv: &[String]) -> bool {
    let stem = |arg: &String| {
        let name = arg.rsplit(['/', '\\']).next().unwrap_or(arg);
        name.strip_suffix(".exe").unwrap_or(name).to_string()
    };
    let args = match argv.first().map(stem).as_deref() {
        Some("kiwi" | "channels" | "chn") => argv.get(1..),
        Some("bun" | "node")
            if argv
                .get(1)
                .map(stem)
                .is_some_and(|s| matches!(s.as_str(), "main.ts" | "kiwi.js" | "kiwi")) =>
        {
            argv.get(2..)
        }
        _ => None,
    };
    args.is_some_and(runs_daemon)
}

fn runs_daemon(args: &[String]) -> bool {
    if args.first().map(String::as_str) != Some("daemon") {
        return false;
    }
    match args.get(1).map(String::as_str) {
        None | Some("run") => true,
        Some(flag) => flag.starts_with('-') && !matches!(flag, "--help" | "-h" | "--json"),
    }
}

fn stop(pid: u32) -> bool {
    kill(pid);
    let until = Instant::now() + KILL_WAIT;
    while !gone(pid) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
    }
    gone(pid)
}

fn gone(pid: u32) -> bool {
    !running(pid) || zombie(pid)
}

fn zombie(pid: u32) -> bool {
    fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|stat| {
            stat.rsplit_once(')')
                .map(|(_, rest)| rest.trim_start().starts_with('Z'))
        })
        .unwrap_or(false)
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

    fn argv(words: &[&str]) -> Vec<String> {
        words.iter().map(|w| w.to_string()).collect()
    }

    fn eventually(check: impl Fn() -> bool) -> bool {
        let until = Instant::now() + Duration::from_secs(5);
        while !check() {
            if Instant::now() > until {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        true
    }

    #[test]
    fn daemon_commands() {
        for (words, daemon) in [
            (&["kiwi", "daemon"][..], true),
            (&["/x/.channels/bin/channels", "daemon", "run"], true),
            (&["chn", "daemon", "--home", "/x"], true),
            (&["channels.exe", "daemon"], true),
            (&["C:\\x\\channels.exe", "daemon"], true),
            (&["bun", "/x/src/main.ts", "daemon"], true),
            (&["/usr/bin/node", "/x/kiwi.js", "daemon"], true),
            (&["bun.exe", "C:\\x\\src\\main.ts", "daemon"], true),
            (&["python", "worker.py", "channels daemon"], false),
            (&["channels", "daemon", "stop"], false),
            (&["channels", "daemon", "start"], false),
            (&["channels", "daemon", "restart"], false),
            (&["kiwi", "daemon", "status"], false),
            (&["channels", "daemon", "--json"], false),
            (&["channels", "daemon", "--help"], false),
            (&["bun", "/x/src/other.ts", "daemon"], false),
            (&["kiwi", "daemon-foo"], false),
            (&["vim", "daemon.rs"], false),
            (&["channels", "listen"], false),
            (&["notkiwi", "daemon"], false),
            (&[], false),
        ] {
            assert_eq!(is_daemon(&argv(words)), daemon, "{words:?}");
        }
    }

    #[test]
    fn tasklist_images() {
        let ours = "\r\n\"channels.exe\",\"4242\",\"Console\",\"1\",\"12,345 K\"\r\n";
        assert_eq!(image_in(ours, 4242).as_deref(), Some("channels.exe"));
        assert!(is_own_image("channels.exe"));
        assert!(is_own_image("CHN.EXE"));
        assert!(is_own_image("kiwi.exe"));
        let other = "\"notepad.exe\",\"4242\",\"Console\",\"1\",\"9,000 K\"";
        assert_eq!(image_in(other, 4242).as_deref(), Some("notepad.exe"));
        assert!(!is_own_image("notepad.exe"));
        assert!(!is_own_image("bun.exe"));
        assert_eq!(image_in(ours, 42), None);
        let none = "INFO: No tasks are running which match the specified criteria.\r\n";
        assert_eq!(image_in(none, 4242), None);
    }

    #[cfg(unix)]
    struct Sleeper {
        pid: u32,
        exited: mpsc::Receiver<std::process::ExitStatus>,
    }

    #[cfg(unix)]
    impl Sleeper {
        fn start() -> Sleeper {
            let mut child = std::process::Command::new("sleep")
                .arg("30")
                .spawn()
                .unwrap();
            let pid = child.id();
            let (tx, exited) = mpsc::channel();
            std::thread::spawn(move || {
                if let Ok(status) = child.wait() {
                    let _ = tx.send(status);
                }
            });
            Sleeper { pid, exited }
        }

        fn alive(&self) -> bool {
            self.exited.try_recv().is_err()
        }
    }

    #[cfg(unix)]
    impl Drop for Sleeper {
        fn drop(&mut self) {
            if self.alive() {
                kill(self.pid);
            }
        }
    }

    #[cfg(unix)]
    fn stale_lock_of(p: &Path, pid: u32) {
        fs::write(p, pid.to_string()).unwrap();
        age_back(p, Duration::from_secs(60));
    }

    #[cfg(unix)]
    #[test]
    fn stale_live_daemon_is_killed_before_the_lock_is_taken() {
        use std::os::unix::process::ExitStatusExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let holder = Sleeper::start();
        stale_lock_of(&p, holder.pid);
        let asked = std::sync::Mutex::new(Vec::new());
        let l = DaemonLock::take_with(
            &p,
            &|pid| {
                asked.lock().unwrap().push(pid);
                true
            },
            &stop,
        )
        .unwrap();
        assert!(l.owned());
        assert_eq!(*asked.lock().unwrap(), vec![holder.pid]);
        let status = holder.exited.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(status.signal(), Some(9));
    }

    #[cfg(unix)]
    #[test]
    fn a_daemon_that_does_not_stop_keeps_its_lock() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let holder = Sleeper::start();
        stale_lock_of(&p, holder.pid);
        let err = DaemonLock::take_with(&p, &|_| true, &|_| false)
            .err()
            .unwrap();
        assert_eq!(err.kind(), ErrorKind::WouldBlock);
        assert!(err.to_string().contains("did not stop"), "{err}");
        assert_eq!(fs::read_to_string(&p).unwrap(), holder.pid.to_string());
        assert!(age(&p) >= STALE);
        assert!(holder.alive());
    }

    #[cfg(unix)]
    #[test]
    fn stale_live_other_program_is_not_killed() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let holder = Sleeper::start();
        stale_lock_of(&p, holder.pid);
        let l = DaemonLock::take(&p).unwrap();
        assert!(l.owned());
        assert!(holder.alive());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_killed_holder_not_yet_reaped_counts_as_stopped() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let stopped = stop(child.id());
        child.kill().ok();
        child.wait().unwrap();
        assert!(stopped);
    }

    #[test]
    fn clearing_removes_only_the_lock_that_was_seen() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        fs::write(&p, "999999").unwrap();
        age_back(&p, Duration::from_secs(60));
        let seen = holder(&p);
        let l = DaemonLock::take(&p).unwrap();
        assert!(!clear(&p, seen));
        assert!(l.owned());
        let names: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![std::ffi::OsString::from("daemon.lock")]);
        drop(l);
        fs::write(&p, "999999").unwrap();
        age_back(&p, Duration::from_secs(60));
        assert!(clear(&p, holder(&p)));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn startup_beat_keeps_the_lock_fresh_until_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let l = Arc::new(DaemonLock::take(&p).unwrap());
        age_back(&p, Duration::from_secs(60));
        let beat = StartupBeat::every(l.clone(), Duration::from_millis(10));
        assert!(eventually(|| age(&p) < STALE));
        drop(beat);
        age_back(&p, Duration::from_secs(60));
        std::thread::sleep(Duration::from_millis(50));
        assert!(age(&p) >= STALE);
        assert!(l.owned());
    }
}
