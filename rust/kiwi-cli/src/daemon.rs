//! `kiwi daemon start` and `restart`: the two commands that can't ask the
//! daemon, because it isn't running yet. They start `kiwi daemon run` in the
//! background, detached from this terminal, and wait until it answers.

use crate::client::{self, Conn, Error};
use serde_json::Map;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const READY_WAIT: Duration = Duration::from_secs(5);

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

/// Start it unless it's already up. Ok(true) when this call started it.
pub fn start() -> Result<bool, Error> {
    if answering() {
        return Ok(false);
    }
    let home = client::home();
    let _ = std::fs::create_dir_all(&home);
    let exe = std::env::current_exe().map_err(|e| Error::Io(e.to_string()))?;
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(home.join("daemon.log"))
        .map_err(|e| Error::Io(e.to_string()))?;
    let log2 = log.try_clone().map_err(|e| Error::Io(e.to_string()))?;
    let mut cmd = Command::new(stable_exe(&exe));
    cmd.args(["daemon", "run"])
        .stdin(Stdio::null())
        .stdout(log)
        .stderr(log2)
        .env_remove(crate::hook::IN_HOOK_ENV)
        .env_remove(crate::hook::IN_HOOK_ENV_OLD);
    detach(&mut cmd);
    cmd.spawn()
        .map_err(|e| Error::Io(format!("couldn't start the daemon: {e}")))?;
    let until = Instant::now() + READY_WAIT;
    while Instant::now() < until {
        if answering() {
            return Ok(true);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Err(Error::Refused {
        error: format!(
            "the daemon started but didn't answer in {}s; its log is {}",
            READY_WAIT.as_secs(),
            home.join("daemon.log").display()
        ),
        fix: Some("channels doctor".into()),
        exit: None,
    })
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
    let until = Instant::now() + READY_WAIT;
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
    let until = Instant::now() + READY_WAIT;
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
