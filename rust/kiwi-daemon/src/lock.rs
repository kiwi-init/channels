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
    /// stopped beating (30 s) is cleared.
    pub fn take(path: &Path) -> std::io::Result<DaemonLock> {
        Self::take_with(path, &holder_is_daemon, &stop, &|| {})
    }

    fn take_with(
        path: &Path,
        is_ours: &dyn Fn(u32) -> bool,
        stop: &dyn Fn(u32) -> bool,
        clearing: &dyn Fn(),
    ) -> std::io::Result<DaemonLock> {
        let until = Instant::now() + WAIT;
        let me = std::process::id();
        loop {
            let Some(held) = guard(path)? else {
                if Instant::now() > until {
                    return Err(std::io::Error::new(
                        ErrorKind::WouldBlock,
                        format!("another kiwi daemon is taking {}", path.display()),
                    ));
                }
                std::thread::sleep(Duration::from_millis(100));
                continue;
            };
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
            {
                Ok(mut f) => {
                    f.write_all(me.to_string().as_bytes())?;
                    write_start(path, me);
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
                    write_start(path, me);
                    return Ok(DaemonLock {
                        path: path.to_owned(),
                    });
                }
            }
            if busy(h) {
                drop(held);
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
                if running(pid) && !pid_reused(path, pid) && is_ours(pid) && !stop(pid) {
                    return Err(std::io::Error::new(
                        ErrorKind::WouldBlock,
                        format!(
                            "another kiwi daemon (pid {pid}) holds {} and did not stop",
                            path.display()
                        ),
                    ));
                }
            }
            if busy(holder(path)) {
                continue;
            }
            clearing();
            if let Err(e) = fs::remove_file(path) {
                if e.kind() != ErrorKind::NotFound {
                    drop(held);
                    std::thread::sleep(Duration::from_millis(100));
                }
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
            let _ = fs::remove_file(started_path(&self.path));
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn guard(path: &Path) -> std::io::Result<Option<fs::File>> {
    let at = guard_path(path);
    kiwi_ipc::try_exclusive(&at)
        .map_err(|e| std::io::Error::new(e.kind(), format!("can't lock {}: {e}", at.display())))
}

fn guard_path(path: &Path) -> PathBuf {
    beside(path, ".guard")
}

fn started_path(path: &Path) -> PathBuf {
    beside(path, ".started")
}

fn write_start(path: &Path, me: u32) {
    let at = started_path(path);
    let _ = match System.start(me) {
        Some(start) => fs::write(at, format!("{me} {start}\n")),
        None => fs::remove_file(at),
    };
}

fn pid_reused(path: &Path, pid: u32) -> bool {
    let Ok(text) = fs::read_to_string(started_path(path)) else {
        return false;
    };
    let whole = text.strip_suffix('\n');
    match whole.and_then(|w| w.split_once(' ')) {
        Some((of, start)) if of == pid.to_string() => {
            System.start(pid).is_some_and(|now| now != start)
        }
        _ => false,
    }
}

fn beside(path: &Path, ending: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(ending);
    PathBuf::from(name)
}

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

fn holder_is_daemon(pid: u32) -> bool {
    if cfg!(windows) {
        return tasklist(pid)
            .and_then(|out| image_in(&out, pid))
            .is_some_and(|image| is_own_image(&image));
    }
    System.args(pid).is_some_and(|argv| is_daemon(&argv))
}

fn tasklist(pid: u32) -> Option<String> {
    let out = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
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
    if cfg!(windows) {
        return tasklist(pid).is_some_and(|out| image_in(&out, pid).is_none());
    }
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
    #[cfg(windows)]
    {
        crate::win::running(pid)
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

    struct Sleeper {
        pid: u32,
        exited: mpsc::Receiver<std::process::ExitStatus>,
    }

    impl Sleeper {
        fn start() -> Sleeper {
            let sleep = if cfg!(windows) {
                &["ping", "-n", "30", "127.0.0.1"][..]
            } else {
                &["sleep", "30"]
            };
            let mut child = std::process::Command::new(sleep[0])
                .args(&sleep[1..])
                .stdout(std::process::Stdio::null())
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
            matches!(self.exited.try_recv(), Err(mpsc::TryRecvError::Empty))
        }
    }

    impl Drop for Sleeper {
        fn drop(&mut self) {
            if self.alive() {
                kill(self.pid);
            }
        }
    }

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
            &|| {},
        )
        .unwrap();
        assert!(l.owned());
        assert_eq!(*asked.lock().unwrap(), vec![holder.pid]);
        let status = holder.exited.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(status.signal(), Some(9));
    }

    fn stopped_by_taking(p: &Path) -> Vec<u32> {
        let stopped = std::sync::Mutex::new(Vec::new());
        let stop = |pid| {
            stopped.lock().unwrap().push(pid);
            true
        };
        let l = DaemonLock::take_with(p, &|_| true, &stop, &|| {}).unwrap();
        assert!(l.owned());
        stopped.into_inner().unwrap()
    }

    #[test]
    fn a_process_that_got_the_holders_pid_is_not_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let other = Sleeper::start();
        stale_lock_of(&p, other.pid);
        let before = format!("{} the daemon before it\n", other.pid);
        fs::write(started_path(&p), before).unwrap();
        assert_eq!(stopped_by_taking(&p), Vec::<u32>::new());
        assert!(other.alive());
    }

    #[test]
    fn a_holder_is_stopped_when_its_start_matches_or_nobody_wrote_it() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let holder = Sleeper::start();
        let start = System.start(holder.pid).unwrap();
        let of_another = holder.pid + 1;
        for written in [
            Some(format!("{} {start}\n", holder.pid)),
            Some(format!("{} {}", holder.pid, &start[..start.len() / 2])),
            Some(format!("{of_another} the daemon before it\n")),
            Some(holder.pid.to_string()),
            Some(String::new()),
            None,
        ] {
            stale_lock_of(&p, holder.pid);
            let _ = fs::remove_file(started_path(&p));
            if let Some(text) = &written {
                fs::write(started_path(&p), text).unwrap();
            }
            assert_eq!(stopped_by_taking(&p), vec![holder.pid], "{written:?}");
        }
    }

    #[test]
    fn a_holder_writes_its_start_beside_the_lock_and_takes_it_away_again() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let l = DaemonLock::take(&p).unwrap();
        let me = std::process::id();
        let start = System.start(me).unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), me.to_string());
        assert_eq!(
            fs::read_to_string(started_path(&p)).unwrap(),
            format!("{me} {start}\n")
        );
        drop(l);
        assert!(!p.exists() && !started_path(&p).exists());

        fs::write(&p, me.to_string()).unwrap();
        fs::write(started_path(&p), format!("{me} the daemon before it\n")).unwrap();
        let _l = DaemonLock::take(&p).unwrap();
        assert_eq!(
            fs::read_to_string(started_path(&p)).unwrap(),
            format!("{me} {start}\n"),
            "a crashed daemon had the same pid"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_daemon_that_does_not_stop_keeps_its_lock() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let holder = Sleeper::start();
        stale_lock_of(&p, holder.pid);
        let err = DaemonLock::take_with(&p, &|_| true, &|_| false, &|| {})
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
    fn one_taker_at_a_time_clears_a_stale_lock() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        fs::write(&p, "999999").unwrap();
        age_back(&p, Duration::from_secs(60));
        let cleared = std::sync::atomic::AtomicUsize::new(0);
        let start = std::sync::Barrier::new(4);
        let locks: Vec<DaemonLock> = std::thread::scope(|s| {
            let takers: Vec<_> = (0..4)
                .map(|_| {
                    s.spawn(|| {
                        start.wait();
                        DaemonLock::take_with(&p, &|_| false, &|_| true, &|| {
                            cleared.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            std::thread::sleep(Duration::from_millis(50));
                        })
                        .unwrap()
                    })
                })
                .collect();
            takers.into_iter().map(|t| t.join().unwrap()).collect()
        });
        assert_eq!(cleared.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(
            fs::read_to_string(&p).unwrap(),
            std::process::id().to_string()
        );
        let mut names: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec!["daemon.lock", "daemon.lock.guard", "daemon.lock.started"]
        );
        drop(locks);
    }

    #[test]
    fn a_held_guard_bounds_the_wait() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        fs::write(&p, "999999").unwrap();
        age_back(&p, Duration::from_secs(60));
        let held = guard(&p).ok().flatten();
        assert!(held.is_some());
        let started = Instant::now();
        let err = DaemonLock::take(&p).err().unwrap();
        assert_eq!(err.kind(), ErrorKind::WouldBlock);
        assert!(err.to_string().contains("is taking"), "{err}");
        assert!(started.elapsed() < WAIT * 3);
        assert_eq!(fs::read_to_string(&p).unwrap(), "999999");
    }

    #[test]
    fn a_guard_that_cannot_be_locked_fails_the_take() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        fs::write(&p, "999999").unwrap();
        age_back(&p, Duration::from_secs(60));
        fs::create_dir(guard_path(&p)).unwrap();
        let err = DaemonLock::take(&p).err().unwrap();
        assert!(err.to_string().starts_with("can't lock "), "{err}");
        assert!(err.to_string().contains("daemon.lock.guard"), "{err}");
        assert_eq!(fs::read_to_string(&p).unwrap(), "999999");
        assert!(age(&p) >= STALE);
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
