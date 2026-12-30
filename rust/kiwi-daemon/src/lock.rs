//! `daemon.lock`: one daemon per kiwi home. Same file and rules as src/daemon/lock.ts,
//! so a TypeScript daemon and a Rust one never both run on the same home.

use crate::hooks::procs::{Procs, System, start_now};
use kiwi_harness::Quiet;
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
        Self::take_with(path, &alive, &holder_is_daemon, &start_now, &stop, &|| {})
    }

    fn take_with(
        path: &Path,
        alive: &dyn Fn(u32) -> Alive,
        is_ours: &dyn Fn(u32) -> bool,
        start_of: &dyn Fn(u32) -> Option<String>,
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
                    if let Err(e) = f.write_all(me.to_string().as_bytes()) {
                        drop(f);
                        let unwritten = fs::read_to_string(path)
                            .is_ok_and(|t| t.is_empty() || t == me.to_string());
                        if unwritten {
                            let _ = fs::remove_file(path);
                        }
                        return Err(e);
                    }
                    return Self::settled(path, record_start(path, start_of));
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
            let h = holder(path);
            if let Some((Some(pid), _)) = h {
                if pid == me {
                    return Self::settled(
                        path,
                        freshen(path).and_then(|()| record_start(path, start_of)),
                    );
                }
            }
            if busy(h, alive) {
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
                let at_pid = match alive(pid) {
                    Alive::Runs if is_ours(pid) => process_at(path, pid, start_of),
                    Alive::Runs | Alive::Gone => AtPid::NotHolder,
                    Alive::Unknown => AtPid::Unknown,
                };
                match at_pid {
                    AtPid::NotHolder => {}
                    AtPid::Holder => {
                        if !stop(pid) {
                            return Err(std::io::Error::new(
                                ErrorKind::WouldBlock,
                                format!(
                                    "another kiwi daemon (pid {pid}) holds {} and did not stop",
                                    path.display()
                                ),
                            ));
                        }
                    }
                    AtPid::Unknown => {
                        drop(held);
                        if Instant::now() > until {
                            return Err(std::io::Error::new(
                                ErrorKind::WouldBlock,
                                format!(
                                    "can't tell whether pid {pid} is still the kiwi daemon that holds {0}. Try again; if it stays this way, end pid {pid}, or delete {0} if that process is gone or something else",
                                    path.display()
                                ),
                            ));
                        }
                        std::thread::sleep(Duration::from_millis(100));
                        continue;
                    }
                }
            }
            if busy(holder(path), alive) {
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

    fn settled(path: &Path, done: std::io::Result<()>) -> std::io::Result<DaemonLock> {
        let lock = DaemonLock {
            path: path.to_owned(),
        };
        done.map(|()| lock)
    }

    /// Touch the lock so other daemons see it is alive. False once it isn't ours.
    pub fn beat(&self) -> bool {
        if !self.owned() {
            return false;
        }
        let _ = freshen(&self.path);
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

fn freshen(path: &Path) -> std::io::Result<()> {
    let lock = fs::OpenOptions::new().append(true).open(path)?;
    lock.set_modified(SystemTime::now())
}

fn record_start(path: &Path, start_of: &dyn Fn(u32) -> Option<String>) -> std::io::Result<()> {
    let at = started_path(path);
    let me = std::process::id();
    if let Some(start) = start_of(me) {
        if fs::write(&at, format!("{me} {start}\n")).is_ok() {
            return Ok(());
        }
    }
    match fs::remove_file(&at) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(std::io::Error::new(
            e.kind(),
            format!(
                "can't replace {}: {e}. Delete it and start again",
                at.display()
            ),
        )),
        _ => Ok(()),
    }
}

enum AtPid {
    Holder,
    NotHolder,
    Unknown,
}

fn process_at(path: &Path, pid: u32, start_of: &dyn Fn(u32) -> Option<String>) -> AtPid {
    let text = match fs::read_to_string(started_path(path)) {
        Ok(text) => text,
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::InvalidData) => {
            return AtPid::Holder;
        }
        Err(_) => return AtPid::Unknown,
    };
    let whole = text.strip_suffix('\n').and_then(|w| w.split_once(' '));
    let Some((_, recorded)) = whole.filter(|(of, _)| *of == pid.to_string()) else {
        return AtPid::Holder;
    };
    match start_of(pid) {
        Some(now) if now == recorded => AtPid::Holder,
        Some(_) => AtPid::NotHolder,
        None => AtPid::Unknown,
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

fn busy(h: Option<(Option<u32>, Duration)>, alive: &dyn Fn(u32) -> Alive) -> bool {
    match h {
        None => false,
        Some((None, age)) => age < UNWRITTEN,
        Some((Some(pid), age)) => alive(pid) != Alive::Gone && age < STALE,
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
        .quiet()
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
    alive(pid) == Alive::Gone || zombie(pid)
}

pub fn zombie(pid: u32) -> bool {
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
            .quiet()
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
    alive(pid) == Alive::Runs
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Alive {
    Runs,
    Gone,
    Unknown,
}

pub fn alive(pid: u32) -> Alive {
    #[cfg(unix)]
    {
        use rustix::io::Errno;
        let Some(p) = i32::try_from(pid)
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        else {
            return Alive::Gone;
        };
        match rustix::process::test_kill_process(p) {
            Ok(()) | Err(Errno::PERM) => Alive::Runs,
            Err(Errno::SRCH) => Alive::Gone,
            Err(_) => Alive::Unknown,
        }
    }
    #[cfg(windows)]
    {
        crate::win::alive(pid)
    }
}

#[cfg(test)]
pub(crate) fn brief_process() -> std::process::Child {
    std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--help")
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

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

    #[test]
    fn a_process_runs_until_it_has_ended() {
        assert_eq!(alive(std::process::id()), Alive::Runs);
        let mut ended = brief_process();
        ended.wait().unwrap();
        assert_eq!(alive(ended.id()), Alive::Gone);
        assert!(!running(ended.id()));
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
        child: Arc<Mutex<std::process::Child>>,
    }

    impl Sleeper {
        fn start() -> Sleeper {
            let sleep = if cfg!(windows) {
                &["ping", "-n", "30", "127.0.0.1"][..]
            } else {
                &["sleep", "30"]
            };
            let child = std::process::Command::new(sleep[0])
                .args(&sleep[1..])
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let pid = child.id();
            let child = Arc::new(Mutex::new(child));
            let watched = child.clone();
            std::thread::spawn(move || {
                while matches!(watched.lock().unwrap().try_wait(), Ok(None)) {
                    std::thread::sleep(Duration::from_millis(10));
                }
            });
            Sleeper { pid, child }
        }

        fn alive(&self) -> bool {
            matches!(self.child.lock().unwrap().try_wait(), Ok(None))
        }
    }

    impl Drop for Sleeper {
        fn drop(&mut self) {
            let _ = self.child.lock().unwrap().kill();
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
        let asked = Mutex::new(Vec::new());
        let l = DaemonLock::take_with(
            &p,
            &alive,
            &|pid| {
                asked.lock().unwrap().push(pid);
                true
            },
            &start_now,
            &stop,
            &|| {},
        )
        .unwrap();
        assert!(l.owned());
        assert_eq!(*asked.lock().unwrap(), vec![holder.pid]);
        assert!(eventually(|| !holder.alive()));
        let status = holder.child.lock().unwrap().wait().unwrap();
        assert_eq!(status.signal(), Some(9));
    }

    fn stopped_by_taking(p: &Path) -> Vec<u32> {
        let stopped = Mutex::new(Vec::new());
        let stop = |pid| {
            stopped.lock().unwrap().push(pid);
            true
        };
        let l = DaemonLock::take_with(p, &alive, &|_| true, &start_now, &stop, &|| {}).unwrap();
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
        let start = start_now(holder.pid).unwrap();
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
        let start = start_now(me).unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), me.to_string());
        assert_eq!(
            fs::read_to_string(started_path(&p)).unwrap(),
            format!("{me} {start}\n")
        );
        drop(l);
        assert!(!p.exists() && !started_path(&p).exists());

        stale_lock_of(&p, me);
        fs::write(started_path(&p), format!("{me} the daemon before it\n")).unwrap();
        let _l = DaemonLock::take(&p).unwrap();
        assert!(
            busy(holder(&p), &alive),
            "the lock is fresh before the first beat"
        );
        assert_eq!(
            fs::read_to_string(started_path(&p)).unwrap(),
            format!("{me} {start}\n"),
            "a crashed daemon had the same pid"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_start_that_cannot_be_written_takes_the_old_one_away() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let me = std::process::id();
        stale_lock_of(&p, me);
        fs::write(started_path(&p), format!("{me} the daemon before it\n")).unwrap();
        fs::set_permissions(started_path(&p), fs::Permissions::from_mode(0o444)).unwrap();
        let l = DaemonLock::take(&p).unwrap();
        assert!(busy(holder(&p), &alive));
        let left = fs::read_to_string(started_path(&p)).unwrap_or_default();
        assert!(!left.contains("the daemon before it"), "{left}");
        assert!(l.owned());
    }

    #[test]
    fn an_unknown_start_takes_the_old_one_away() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let me = std::process::id();
        stale_lock_of(&p, me);
        fs::write(started_path(&p), format!("{me} the daemon before it\n")).unwrap();
        let _l =
            DaemonLock::take_with(&p, &alive, &|_| true, &|_| None, &|_| false, &|| {}).unwrap();
        assert!(busy(holder(&p), &alive));
        assert!(!started_path(&p).exists());
    }

    #[test]
    fn the_lock_is_not_taken_while_an_old_start_stays() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        fs::create_dir(started_path(&p)).unwrap();
        for same_pid in [false, true] {
            if same_pid {
                stale_lock_of(&p, std::process::id());
            }
            let err = DaemonLock::take(&p).err().unwrap();
            assert!(err.to_string().contains("can't replace"), "{err}");
            assert!(!p.exists());
        }
        fs::remove_dir(started_path(&p)).unwrap();
        assert!(DaemonLock::take(&p).unwrap().owned());
    }

    #[test]
    fn a_lock_someone_else_took_meanwhile_stays_when_taking_it_fails() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        fs::create_dir(started_path(&p)).unwrap();
        let another = std::process::id() + 1;
        let replaced = |_| {
            fs::write(&p, another.to_string()).unwrap();
            None
        };
        let err = DaemonLock::take_with(&p, &alive, &|_| true, &replaced, &|_| false, &|| {})
            .err()
            .unwrap();
        assert!(err.to_string().contains("can't replace"), "{err}");
        assert_eq!(fs::read_to_string(&p).unwrap(), another.to_string());
    }

    #[test]
    fn a_holder_whose_start_is_unknown_is_neither_stopped_nor_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let holder = Sleeper::start();
        stale_lock_of(&p, holder.pid);
        let record = format!("{} its start\n", holder.pid);
        fs::write(started_path(&p), &record).unwrap();
        let asked = Mutex::new(0);
        let unknown = |_| {
            *asked.lock().unwrap() += 1;
            None
        };
        let stop = |_| -> bool { panic!("stopped a process nobody could name") };
        let cleared = || panic!("cleared a lock that may be held");
        let err = DaemonLock::take_with(&p, &alive, &|_| true, &unknown, &stop, &cleared)
            .err()
            .unwrap();
        assert_eq!(err.kind(), ErrorKind::WouldBlock);
        assert!(err.to_string().contains(&format!("end pid {}", holder.pid)));
        assert!(*asked.lock().unwrap() > 1);
        assert_eq!(fs::read_to_string(&p).unwrap(), holder.pid.to_string());
        assert_eq!(fs::read_to_string(started_path(&p)).unwrap(), record);
        assert!(holder.alive());
    }

    #[test]
    fn a_holder_nobody_can_ask_about_keeps_its_lock() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let other = std::process::id() + 1;
        for (old, says) in [(false, "holds"), (true, "can't tell whether pid")] {
            fs::write(&p, other.to_string()).unwrap();
            if old {
                stale_lock_of(&p, other);
            }
            let asked = Mutex::new(0);
            let unknown = |_| {
                *asked.lock().unwrap() += 1;
                Alive::Unknown
            };
            let stop = |_| -> bool { panic!("stopped a process nobody could ask about") };
            let cleared = || panic!("cleared a lock that may be held");
            let err = DaemonLock::take_with(&p, &unknown, &|_| true, &start_now, &stop, &cleared)
                .err()
                .unwrap();
            assert_eq!(err.kind(), ErrorKind::WouldBlock);
            assert!(err.to_string().contains(says), "{err}");
            assert!(err.to_string().contains(&format!("pid {other}")), "{err}");
            assert!(*asked.lock().unwrap() > 1);
            assert_eq!(fs::read_to_string(&p).unwrap(), other.to_string());
        }
    }

    #[test]
    fn a_holder_that_turns_out_to_be_gone_is_cleared() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        stale_lock_of(&p, std::process::id() + 1);
        let asked = Mutex::new(0);
        let late = |_| {
            let mut n = asked.lock().unwrap();
            *n += 1;
            if *n > 5 { Alive::Gone } else { Alive::Unknown }
        };
        let stop = |_| -> bool { panic!("stopped a process that is gone") };
        let l = DaemonLock::take_with(&p, &late, &|_| true, &start_now, &stop, &|| {}).unwrap();
        assert!(l.owned());
        assert!(*asked.lock().unwrap() > 5);
    }

    #[test]
    fn a_start_that_becomes_known_settles_it() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let other = Sleeper::start();
        stale_lock_of(&p, other.pid);
        fs::write(started_path(&p), format!("{} before\n", other.pid)).unwrap();
        let asked = Mutex::new(0);
        let late = |_| {
            let mut n = asked.lock().unwrap();
            *n += 1;
            (*n > 2).then(|| "after".to_string())
        };
        let stop = |_| -> bool { panic!("stopped another process") };
        let l = DaemonLock::take_with(&p, &alive, &|_| true, &late, &stop, &|| {}).unwrap();
        assert!(l.owned() && other.alive());
    }

    #[cfg(unix)]
    #[test]
    fn a_daemon_that_does_not_stop_keeps_its_lock() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("daemon.lock");
        let holder = Sleeper::start();
        stale_lock_of(&p, holder.pid);
        let err = DaemonLock::take_with(&p, &alive, &|_| true, &start_now, &|_| false, &|| {})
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
                        DaemonLock::take_with(
                            &p,
                            &alive,
                            &|_| false,
                            &start_now,
                            &|_| true,
                            &|| {
                                cleared.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                std::thread::sleep(Duration::from_millis(50));
                            },
                        )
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
