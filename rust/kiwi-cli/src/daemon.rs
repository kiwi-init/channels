//! Starting and stopping the daemon from the CLI. `channels daemon start` does it by name, and any
//! command that needs a daemon and finds none does it on its own. It runs `channels daemon run` in
//! the background, detached from this terminal, and waits until it answers.
//!
//! Commands that find no daemon at the same moment take turns on `daemon.spawning`, so one of them
//! starts it and the rest wait for that one.

use crate::client::{self, Conn, Error};
use serde_json::Map;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

/// How long a command waits for the daemon it started, or that another one is starting.
const READY_WAIT: Duration = Duration::from_secs(15);
const STOP_WAIT: Duration = Duration::from_secs(5);
/// How soon after its start a daemon holds `daemon.lock`.
const LOCKS_WITHIN: Duration = Duration::from_secs(2);
const PAUSE: Duration = Duration::from_millis(20);

/// The kiwi to start: `<x>/bin/kiwi` when this one is `<x>/versions/<v>/kiwi`,
/// so the daemon keeps running across updates (the link moves, the path holds).
pub fn stable_exe(exe: &Path) -> PathBuf {
    let name = exe.file_name();
    let versions = exe.parent().and_then(Path::parent);
    if let (Some(name), Some(versions)) = (name, versions)
        && versions.file_name().is_some_and(|n| n == "versions")
        && let Some(root) = versions.parent()
    {
        let link = root.join("bin").join(name);
        if link.exists() {
            return link;
        }
    }
    exe.to_path_buf()
}

/// Is a daemon answering on this computer?
pub fn answering() -> bool {
    Conn::open(Some(Duration::from_secs(2)))
        .and_then(|mut c| c.call("hello", &Map::new()))
        .is_ok()
}

/// Connect to the daemon, starting it first when none is running.
pub fn open() -> Result<Conn, Error> {
    match Conn::open(None) {
        Err(Error::NoDaemon(_)) => {
            start_in(Some(&client::home()))?;
            Conn::open(None)
        }
        r => r,
    }
}

/// Start it unless it's already up. Ok(true) when this call started it. It picks its own home, and
/// folds `~/.kiwi` into `~/.channels`.
pub fn start() -> Result<bool, Error> {
    start_in(None)
}

/// As [`start`], on the home this command just looked in. The app may be starting its own daemon
/// on `~/.kiwi` at that moment, so a command it runs must not move that folder away.
pub fn start_in(on: Option<&Path>) -> Result<bool, Error> {
    if answering() {
        return Ok(false);
    }
    let home = client::home();
    let _ = std::fs::create_dir_all(&home);
    let (since, until) = (SystemTime::now(), Instant::now() + READY_WAIT);
    let mark = home.join("daemon.spawning");
    let turn = loop {
        match kiwi_ipc::try_exclusive(&mark) {
            Ok(Some(f)) => break Some(f),
            Ok(None) => {}
            // A home that can't hold the mark still gets a daemon: `daemon.lock` keeps it to one.
            Err(_) => break None,
        }
        if answering() {
            return Ok(false);
        }
        if Instant::now() > until {
            return Err(didnt_start(&home));
        }
        std::thread::sleep(PAUSE);
    };
    if answering() {
        return Ok(false);
    }
    // Someone else's turn started one while this call waited for its own: a second would fail the
    // same way, so this call only waits for that one.
    let tried = turn.as_ref().and_then(|f| spawned_at(f, since));
    let mut child = None;
    if tried.is_none() {
        if let Some(f) = &turn {
            stamp(f);
        }
        child = Some(spawn(&home, on)?);
    }
    loop {
        let gone = match (&mut child, tried) {
            (Some(c), _) => matches!(c.try_wait(), Ok(Some(_))),
            (None, Some(at)) => at.elapsed().is_ok_and(|age| age > LOCKS_WITHIN),
            (None, None) => true,
        };
        if answering() {
            let started = child.is_some();
            if let Some(c) = child {
                reap(c);
            }
            return Ok(started);
        }
        // One that ended because another daemon holds the home leaves that one to wait for.
        if Instant::now() > until || (gone && !client::home().join("daemon.lock").exists()) {
            return Err(didnt_start(&home));
        }
        std::thread::sleep(PAUSE);
    }
}

/// When the last daemon was started through this mark, if that was after `since`.
fn spawned_at(mark: &File, since: SystemTime) -> Option<SystemTime> {
    let m = mark.metadata().ok()?;
    m.modified().ok().filter(|at| m.len() > 0 && *at >= since)
}

fn stamp(mut mark: &File) {
    let _ = mark.set_len(0);
    let _ = mark.write_all(std::process::id().to_string().as_bytes());
    let _ = mark.set_modified(SystemTime::now());
}

fn didnt_start(home: &Path) -> Error {
    Error::Refused {
        error: format!(
            "the channels daemon didn't start; its log is {}",
            home.join("daemon.log").display()
        ),
        fix: Some("channels daemon run".into()),
        exit: Some(5),
    }
}

fn spawn(home: &Path, on: Option<&Path>) -> Result<Child, Error> {
    let exe = std::env::current_exe().map_err(|e| Error::Io(e.to_string()))?;
    let mut cmd = Command::new(stable_exe(&exe));
    cmd.args(["daemon", "run"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env_remove(crate::hook::IN_HOOK_ENV)
        .env_remove(crate::hook::IN_HOOK_ENV_OLD);
    // No log is better than no daemon.
    if let Ok(log) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(home.join("daemon.log"))
        && let Ok(log2) = log.try_clone()
    {
        cmd.stdout(log).stderr(log2);
    }
    // It outlives this command, so it must not hold the folder this one ran in. A relative home
    // only means the same folder from here.
    if home.is_absolute() {
        cmd.current_dir(home);
    }
    if let Some(on) = on.filter(|h| h.is_absolute()) {
        cmd.env_remove("CHANNELS_HOME").env("KIWI_HOME", on);
    }
    detach(&mut cmd);
    cmd.spawn()
        .map_err(|e| Error::Io(format!("couldn't start the daemon: {e}")))
}

/// A `listen` or a `loop` can outlive the daemon it started: collected when it ends, a dead daemon
/// doesn't linger as a process that looks alive to the next one.
fn reap(mut child: Child) {
    std::thread::spawn(move || child.wait());
}

/// Ask it to stop, then wait until it's gone.
pub fn stop() -> Result<(), Error> {
    let mut c = match Conn::open(Some(Duration::from_secs(5))) {
        Ok(c) => c,
        Err(Error::NoDaemon(_)) => return Ok(()),
        Err(e) => return Err(e),
    };
    let mut p = Map::new();
    p.insert("path".into(), serde_json::json!(["daemon", "stop"]));
    p.insert("args".into(), serde_json::json!({}));
    let cwd = std::env::current_dir().unwrap_or_else(|_| client::home());
    p.insert("cwd".into(), serde_json::json!(cwd));
    p.insert("env".into(), serde_json::json!({}));
    p.insert("json".into(), serde_json::json!(false));
    if let Err(Error::Refused { ref error, .. }) = c.call("cmd", &p)
        && error.starts_with("unknown verb \"cmd\"")
    {
        let _ = stop_legacy();
        return Ok(());
    }
    let until = Instant::now() + STOP_WAIT;
    while Instant::now() < until && answering() {
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(())
}

pub fn stop_legacy() -> Result<(), Error> {
    let mut c = match Conn::open(Some(Duration::from_secs(5))) {
        Ok(c) => c,
        Err(Error::NoDaemon(_)) => return Ok(()),
        Err(e) => return Err(e),
    };
    let _ = c.call("stop", &Map::new());
    let until = Instant::now() + STOP_WAIT;
    while Instant::now() < until && answering() {
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(())
}

#[cfg(unix)]
fn detach(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;
    // Its own process group: a Ctrl-C in this terminal doesn't reach it.
    cmd.process_group(0);
}

#[cfg(windows)]
fn detach(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    keep_std_handles();
}

/// Windows hands a child every inheritable handle, this command's own output pipes among them. The
/// daemon would hold them open for as long as it runs, and whoever reads this command's output to
/// its end would wait that long.
#[cfg(windows)]
#[allow(unsafe_code)]
fn keep_std_handles() {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};
    for h in [
        std::io::stdin().as_raw_handle(),
        std::io::stdout().as_raw_handle(),
        std::io::stderr().as_raw_handle(),
    ] {
        // SAFETY: it changes one flag of a handle this process owns; a missing one only fails.
        unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versioned_exe_maps_to_the_link() {
        let root = std::env::temp_dir().join(format!("kiwi-stable-{}", std::process::id()));
        let v = root.join("versions").join("2026.12.12-rc.5");
        std::fs::create_dir_all(&v).unwrap();
        std::fs::create_dir_all(root.join("bin")).unwrap();
        let exe = v.join("kiwi");
        assert_eq!(stable_exe(&exe), exe, "no link yet: keep the real path");
        std::fs::write(root.join("bin").join("kiwi"), "").unwrap();
        assert_eq!(stable_exe(&exe), root.join("bin").join("kiwi"));
        assert_eq!(
            stable_exe(Path::new("/usr/local/bin/kiwi")),
            Path::new("/usr/local/bin/kiwi")
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
