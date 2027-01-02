//! Starting and stopping the daemon from the CLI. `channels daemon start` does it by name, and any
//! command that needs a daemon and finds none does it on its own. It runs `channels daemon run` in
//! the background, detached from this terminal, and waits until it answers. A daemon older than this
//! binary is replaced the same way, once it says nothing would be lost with it.
//!
//! Commands that find no daemon, or an older one, at the same moment take turns on
//! `daemon.spawning`, so one of them starts it and the rest wait for that one.

use crate::client::{self, Conn, Error};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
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
const BUSY_WAIT: Duration = Duration::from_millis(1500);

/// The kiwi to start: `<x>/bin/kiwi` when this one is `<x>/versions/<v>/kiwi`,
/// so the daemon keeps running across updates (the link moves, the path holds). A link to an
/// older kiwi isn't it: that daemon would be replaced by the next command.
pub fn stable_exe(exe: &Path) -> PathBuf {
    let name = exe.file_name();
    let versions = exe.parent().and_then(Path::parent);
    if let (Some(name), Some(versions)) = (name, versions)
        && versions.file_name().is_some_and(|n| n == "versions")
        && let Some(root) = versions.parent()
    {
        let link = root.join("bin").join(name);
        if starts_no_older(&link, exe) {
            return link;
        }
    }
    exe.to_path_buf()
}

fn starts_no_older(link: &Path, exe: &Path) -> bool {
    let (Ok(to), Ok(own)) = (link.canonicalize(), exe.canonicalize()) else {
        return false;
    };
    to == own
        || match (version_dir(&to), version_dir(&own)) {
            (Some(to), Some(own)) => {
                kiwi_core::versions::compare_versions(&to, &own) != Ordering::Less
            }
            _ => same_file(&to, &own),
        }
}

fn version_dir(exe: &Path) -> Option<String> {
    let v = exe.parent()?;
    let named = v.parent()?.file_name()? == "versions";
    named.then(|| v.file_name().map(|n| n.to_string_lossy().into_owned()))?
}

fn same_file(a: &Path, b: &Path) -> bool {
    let len = |p: &Path| std::fs::metadata(p).map(|m| m.len()).ok();
    len(a).is_some()
        && len(a) == len(b)
        && matches!((std::fs::read(a), std::fs::read(b)), (Ok(a), Ok(b)) if a == b)
}

/// Is a daemon answering on this computer?
pub fn answering() -> bool {
    Conn::open(Some(Duration::from_secs(2)))
        .and_then(|mut c| c.call("hello", &Map::new()))
        .is_ok()
}

/// Connect to the daemon, starting it first when none is running or an older one can go.
pub fn open() -> Result<Conn, Error> {
    bring_up(Some(&client::home())).map(|(c, _)| c)
}

/// Start it unless it's already up. It picks its own home, and folds `~/.kiwi` into `~/.channels`.
pub fn start() -> Result<Begun, Error> {
    bring_up(None).map(|(_, b)| b)
}

pub fn connect() -> Result<Conn, Error> {
    match look()? {
        Found::Current(c) | Found::Older(c, _) => Ok(c),
        Found::Nothing => Err(Error::NoDaemon(kiwi_ipc::socket_path(&client::home()))),
    }
}

/// For what puts this command's names in place: an older daemon counts from its own version, and
/// would put an older one there. So that one counts as none.
pub(crate) fn connect_unless_older() -> Result<Conn, Error> {
    match look()? {
        Found::Current(c) => Ok(c),
        Found::Older(..) | Found::Nothing => {
            Err(Error::NoDaemon(kiwi_ipc::socket_path(&client::home())))
        }
    }
}

pub(crate) fn that_checks_seen(mut c: Conn) -> Result<Conn, Error> {
    let said = c.call("hello", &Map::new())?;
    if said.get(kiwi_ipc::CHECKS_SEEN) == Some(&Value::Bool(true)) {
        return Ok(c);
    }
    Err(Error::Refused {
        error: "the running daemon is older than this command and can't check what `--seen` names, so nothing was sent".into(),
        fix: Some("channels daemon restart".into()),
        exit: None,
        ask: None,
    })
}

pub(crate) fn tell_printed(token: &str) {
    let said = Map::from_iter([("token".into(), Value::String(token.into()))]);
    let _ =
        Conn::open(Some(Duration::from_secs(2))).and_then(|mut c| c.call(kiwi_ipc::PRINTED, &said));
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Begun {
    Started,
    Running,
    KeptOlder(String),
}

enum Found {
    Nothing,
    Current(Conn),
    Older(Conn, Hello),
}

struct Hello {
    version: String,
    pid: Option<u64>,
    rust: bool,
}

fn look() -> Result<Found, Error> {
    let mut c = match Conn::open(None) {
        Err(Error::NoDaemon(_)) => return Ok(Found::Nothing),
        r => r?,
    };
    let said = match c.call("hello", &Map::new()) {
        Ok(said) => said,
        Err(Error::Refused { .. }) => return Ok(Found::Current(c)),
        Err(_) => return Ok(Found::Nothing),
    };
    let text = |k: &str| said.get(k).and_then(Value::as_str);
    Ok(match text("version") {
        Some(v) if is_older(v) => {
            let hello = Hello {
                version: v.to_string(),
                pid: said.get("pid").and_then(Value::as_u64),
                rust: text("runtime") == Some("rust"),
            };
            Found::Older(c, hello)
        }
        _ => Found::Current(c),
    })
}

fn is_older(version: &str) -> bool {
    kiwi_core::versions::compare_versions(version, crate::VERSION) == Ordering::Less
}

fn bring_up(on: Option<&Path>) -> Result<(Conn, Begun), Error> {
    let until = Instant::now() + READY_WAIT;
    loop {
        match look()? {
            Found::Current(c) => return Ok((c, Begun::Running)),
            Found::Older(c, _) => {
                drop(c);
                return replace(on);
            }
            Found::Nothing => {}
        }
        if start_in(on)? {
            return begin(true);
        }
        if Instant::now() > until {
            return Err(didnt_start(&client::home()));
        }
        std::thread::sleep(PAUSE);
    }
}

fn begin(started: bool) -> Result<(Conn, Begun), Error> {
    let until = Instant::now() + READY_WAIT;
    loop {
        let (c, begun) = match look()? {
            Found::Current(c) => (c, Begun::Running),
            Found::Older(c, old) => (c, Begun::KeptOlder(old.version)),
            Found::Nothing if Instant::now() > until => {
                return Err(didnt_start(&client::home()));
            }
            Found::Nothing => {
                std::thread::sleep(PAUSE);
                continue;
            }
        };
        return Ok((c, if started { Begun::Started } else { begun }));
    }
}

fn replace(on: Option<&Path>) -> Result<(Conn, Begun), Error> {
    let home = client::home();
    let (since, until) = (SystemTime::now(), Instant::now() + READY_WAIT);
    let turn = match take_turn(&home, until, || false) {
        Turn::Mine(f) => f,
        Turn::NotNeeded | Turn::TooLate => return begin(false),
    };
    let (mut c, old) = match look()? {
        Found::Current(c) => return Ok((c, Begun::Running)),
        Found::Nothing => return begin(launch(&home, turn, since, until, on)?),
        Found::Older(c, old) => (c, old),
    };
    if !gives_way(&mut c, &old, &home) {
        return Ok((c, Begun::KeptOlder(old.version)));
    }
    drop(c);
    wait_gone(&home);
    let (since, until) = (SystemTime::now(), Instant::now() + READY_WAIT);
    begin(launch(&home, turn, since, until, on)?)
}

fn gives_way(c: &mut Conn, old: &Hello, home: &Path) -> bool {
    if !old.rust {
        return c.call("stop", &Map::new()).is_ok();
    }
    let until = Instant::now() + BUSY_WAIT;
    loop {
        match c.call("give-way", &Map::new()) {
            Ok(r) if r.get("stopping") == Some(&Value::Bool(true)) => return true,
            Ok(r) if r.get("soon") == Some(&Value::Bool(true)) && Instant::now() < until => {
                std::thread::sleep(PAUSE);
            }
            Ok(_) => return false,
            Err(Error::Refused { .. }) => {
                return hosts_nothing(c, old, home) && c.call("stop", &Map::new()).is_ok();
            }
            Err(_) => return false,
        }
    }
}

fn hosts_nothing(c: &mut Conn, old: &Hello, home: &Path) -> bool {
    let unheard = c.call("listeners", &Map::new()).is_ok_and(|r| {
        r.get("listeners")
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty)
    });
    let list = json!({ "path": ["agent"], "args": {}, "cwd": home, "env": {}, "json": true });
    let mut hosts_none = || {
        list.as_object()
            .and_then(|p| c.call("cmd", p).ok())
            .and_then(|r| r.get("data").and_then(Value::as_array).cloned())
            .is_some_and(|all| all.iter().all(|a| a["harness"] == "none"))
    };
    let holds_none = || match std::fs::read_to_string(home.join("config.json")) {
        Ok(text) => serde_json::from_str(&text).is_ok_and(|cfg| !held_by(&cfg, old.pid)),
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    };
    unheard && holds_none() && hosts_none()
}

fn held_by(v: &Value, pid: Option<u64>) -> bool {
    match v {
        Value::Object(m) => {
            m.get("holder")
                .and_then(|h| h.get("pid"))
                .is_some_and(|p| p.as_u64() == pid)
                || m.values().any(|v| held_by(v, pid))
        }
        Value::Array(a) => a.iter().any(|v| held_by(v, pid)),
        _ => false,
    }
}

fn wait_gone(home: &Path) {
    let until = Instant::now() + STOP_WAIT;
    while Instant::now() < until
        && (home.join("daemon.lock").exists()
            || !matches!(Conn::open(Some(PAUSE)), Err(Error::NoDaemon(_))))
    {
        std::thread::sleep(PAUSE);
    }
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
    let turn = match take_turn(&home, until, answering) {
        Turn::Mine(f) => f,
        Turn::NotNeeded => return Ok(false),
        Turn::TooLate => return Err(didnt_start(&home)),
    };
    if answering() {
        return Ok(false);
    }
    launch(&home, turn, since, until, on)
}

enum Turn {
    Mine(Option<File>),
    NotNeeded,
    TooLate,
}

fn take_turn(home: &Path, until: Instant, settled: impl Fn() -> bool) -> Turn {
    let mark = home.join("daemon.spawning");
    loop {
        match kiwi_ipc::try_exclusive(&mark) {
            Ok(Some(f)) => return Turn::Mine(Some(f)),
            Ok(None) => {}
            // A home that can't hold the mark still gets a daemon: `daemon.lock` keeps it to one.
            Err(_) => return Turn::Mine(None),
        }
        if settled() {
            return Turn::NotNeeded;
        }
        if Instant::now() > until {
            return Turn::TooLate;
        }
        std::thread::sleep(PAUSE);
    }
}

fn launch(
    home: &Path,
    turn: Option<File>,
    since: SystemTime,
    until: Instant,
    on: Option<&Path>,
) -> Result<bool, Error> {
    // Someone else's turn started one while this call waited for its own: a second would fail the
    // same way, so this call only waits for that one.
    let tried = turn.as_ref().and_then(|f| spawned_at(f, since));
    let mut child = None;
    if tried.is_none() {
        if let Some(f) = &turn {
            stamp(f);
        }
        child = Some(spawn(home, on)?);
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
            return Err(didnt_start(home));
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
        ask: None,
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
        std::fs::write(&exe, "new").unwrap();
        let link = root.join("bin").join("kiwi");
        std::fs::write(&link, "new").unwrap();
        assert_eq!(stable_exe(&exe), link);
        std::fs::write(&link, "old").unwrap();
        assert_eq!(stable_exe(&exe), exe, "the link starts another kiwi");
        assert_eq!(
            stable_exe(Path::new("/usr/local/bin/kiwi")),
            Path::new("/usr/local/bin/kiwi")
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_an_older_version_is_not_started() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let link = root.join("bin").join("kiwi");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        let exe = |v: &str| {
            let dir = root.join("versions").join(v);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("kiwi"), v).unwrap();
            dir.join("kiwi")
        };
        let (old, mid, new) = (exe("1.9.0"), exe("1.10.0-rc.2"), exe("1.10.0"));
        std::os::unix::fs::symlink(&mid, &link).unwrap();
        assert_eq!(stable_exe(&old), link, "the link starts a newer one");
        assert_eq!(stable_exe(&mid), link);
        assert_eq!(stable_exe(&new), new);
    }

    #[test]
    fn seats_held_by_the_daemon_are_found_in_the_config() {
        let cfg = json!({ "bindings": { "/w": [
            { "as": "a" },
            { "as": "b", "hold": { "key": "k", "holder": { "pid": 42, "started": "x" } } },
        ] } });
        assert!(held_by(&cfg, Some(42)));
        assert!(!held_by(&cfg, Some(43)));
    }
}
