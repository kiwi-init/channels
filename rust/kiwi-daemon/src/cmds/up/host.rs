//! What `up` asks of this computer: process and boot facts, the login shell, tmux, Claude
//! Code's transcripts and MiniMax Code's saved sessions. Ported from src/pid.ts,
//! src/login-shell.ts, src/up/launch.ts (tmuxLauncher), src/up/pane.ts (paneFor) and
//! src/tmux-pane.ts.

use crate::hooks::procs::{Procs, System};
use kiwi_core::up::all::{Launcher, Opened};
use kiwi_core::up::liveness::Probe;
use kiwi_core::up::plan::SeatAt;
use kiwi_harness::Quiet;
use serde_json::{Map, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub type Env = Map<String, Value>;

pub fn var<'a>(env: &'a Env, k: &str) -> Option<&'a str> {
    env.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// `process.platform`.
pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// When this computer started, Unix ms (`bootTime`).
pub fn boot_time() -> Option<i64> {
    match platform() {
        "linux" => {
            let stat = std::fs::read_to_string("/proc/stat").ok()?;
            let secs: i64 = stat
                .lines()
                .find_map(|l| l.strip_prefix("btime "))?
                .trim()
                .parse()
                .ok()?;
            (secs > 0).then_some(secs * 1000)
        }
        "darwin" => {
            let out = Command::new("sysctl")
                .args(["-n", "kern.boottime"])
                .stderr(Stdio::null())
                .output()
                .ok()?;
            let text = String::from_utf8_lossy(&out.stdout);
            let at = text.find("sec = ")? + 6;
            let secs: i64 = text[at..]
                .chars()
                .take_while(char::is_ascii_digit)
                .collect::<String>()
                .parse()
                .ok()?;
            (out.status.success() && secs > 0).then_some(secs * 1000)
        }
        "win32" => win_boot(),
        _ => None,
    }
}

#[cfg(windows)]
fn win_boot() -> Option<i64> {
    crate::win::booted()
}

#[cfg(not(windows))]
fn win_boot() -> Option<i64> {
    None
}

#[cfg(windows)]
fn win_created(pid: u32) -> Option<i64> {
    crate::win::created(pid)
}

#[cfg(not(windows))]
fn win_created(_pid: u32) -> Option<i64> {
    None
}

const TICKS_A_SECOND: i64 = 100;

pub fn began(pid: u32) -> Option<i64> {
    match platform() {
        "linux" => {
            let start = System.start(pid)?;
            let ticks: i64 = start.rsplit(':').next()?.parse().ok()?;
            Some(boot_time()? + ticks * 1000 / TICKS_A_SECOND)
        }
        "win32" => win_created(pid),
        _ => Some(crate::store::now_ms() - crate::hooks::procs::runs_for(pid)? * 1000),
    }
}

/// This boot, told apart from any other (`bootId`).
/// Windows has none: its boot time is counted back from now, so it moves a few ms between calls.
pub fn boot_id() -> Option<String> {
    if cfg!(windows) {
        return None;
    }
    if platform() != "linux" {
        return boot_time().map(|t| format!("boot-{t}"));
    }
    let id = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    Some(id.trim().to_string()).filter(|s| !s.is_empty())
}

pub struct HostProbe;

impl Probe for HostProbe {
    fn platform(&self) -> &str {
        platform()
    }
    fn alive(&self, pid: i64) -> bool {
        u32::try_from(pid).is_ok_and(|p| System.alive(p))
    }
    fn start(&self, pid: i64) -> Option<String> {
        System.start(u32::try_from(pid).ok()?)
    }
    fn boot(&self) -> Option<i64> {
        boot_time()
    }
    fn created(&self, pid: i64) -> Option<i64> {
        win_created(u32::try_from(pid).ok()?)
    }
}

/// `holderGone`: the hold's holder process ended, or its pid now names another process.
pub fn holder_gone(hold: &Map<String, Value>) -> bool {
    let Some(holder) = hold.get("holder").and_then(Value::as_object) else {
        return false;
    };
    let Some(pid) = holder
        .get("pid")
        .and_then(Value::as_u64)
        .and_then(|p| u32::try_from(p).ok())
    else {
        return true;
    };
    if !System.alive(pid) {
        return true;
    }
    match System.start(pid) {
        Some(started) => Some(started.as_str()) != holder.get("started").and_then(Value::as_str),
        None => false,
    }
}

/// A program on this PATH (`Bun.which`).
pub fn which(name: &str, path: Option<&str>) -> Option<PathBuf> {
    if name.contains('/') {
        let p = PathBuf::from(name);
        return is_exec(&p).then_some(p);
    }
    let path = path
        .map(str::to_string)
        .or_else(|| std::env::var("PATH").ok())?;
    std::env::split_paths(&path)
        .map(|d| d.join(name))
        .find(|p| is_exec(p))
}

fn is_exec(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        p.is_file()
    }
}

/// The tmux this run uses (KIWI_TMUX, else tmux), when installed.
pub fn tmux_bin(env: &Env) -> Option<PathBuf> {
    which(var(env, "KIWI_TMUX").unwrap_or("tmux"), var(env, "PATH"))
}

pub struct Ran {
    pub ok: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Run a command to its end, at most `ms` (`runNow`).
pub fn run(argv: &[String], ms: u64) -> Ran {
    let failed = |e: String| Ran {
        ok: false,
        code: None,
        stdout: String::new(),
        stderr: e,
    };
    let Some((cmd, rest)) = argv.split_first() else {
        return failed("nothing to run".into());
    };
    let mut child = match Command::new(cmd)
        .quiet()
        .args(rest)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => return failed(e.to_string()),
    };
    let mut out = child.stdout.take();
    let mut err = child.stderr.take();
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(o) = out.as_mut() {
            let _ = o.read_to_string(&mut s);
        }
        s
    });
    let err_reader = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(e) = err.as_mut() {
            let _ = e.read_to_string(&mut s);
        }
        s
    });
    let until = Instant::now() + Duration::from_millis(ms);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let stdout = reader.join().unwrap_or_default();
    let stderr = err_reader.join().unwrap_or_default();
    Ran {
        ok: status.is_some_and(|s| s.success()),
        code: status.and_then(|s| s.code()),
        stdout,
        stderr,
    }
}

const CARRIED: &[&str] = &["CHANNELS_HOME", "KIWI_HOME", "CLAUDE_CONFIG_DIR"];

pub fn carried(env: &Env) -> Vec<(String, String)> {
    CARRIED
        .iter()
        .filter_map(|k| Some((k.to_string(), var(env, k)?.to_string())))
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Life {
    Runs,
    Gone,
    Unknown,
}

pub fn life_of(pid: u32) -> Life {
    use crate::lock::Alive;
    match System.state(pid) {
        Alive::Runs if crate::hooks::procs::ended(pid) => Life::Gone,
        Alive::Runs => Life::Runs,
        Alive::Gone => Life::Gone,
        Alive::Unknown => Life::Unknown,
    }
}

#[cfg(test)]
thread_local! {
    pub(super) static UNREADABLE: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

fn start_of(pid: u32) -> Option<String> {
    #[cfg(test)]
    if UNREADABLE.get() == pid {
        return None;
    }
    crate::hooks::procs::start_now(pid)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Process {
    pub pid: u32,
    pub started: String,
}

impl Process {
    pub fn of(pid: u32) -> Option<Process> {
        let started = start_of(pid)?;
        Some(Process { pid, started })
    }

    pub fn life(&self) -> Life {
        match (life_of(self.pid), start_of(self.pid)) {
            (Life::Runs, Some(started)) if started != self.started => Life::Gone,
            (Life::Runs, None) if life_of(self.pid) != Life::Gone => Life::Unknown,
            (Life::Runs, None) => Life::Gone,
            (life, _) => life,
        }
    }
}

pub fn send(pid: u32, kill: bool) {
    #[cfg(unix)]
    {
        use rustix::process::{Pid, Signal, kill_process};
        let raw = i32::try_from(pid).ok().and_then(Pid::from_raw);
        if let Some(pid) = raw {
            let _ = kill_process(pid, if kill { Signal::Kill } else { Signal::Term });
        }
    }
    #[cfg(not(unix))]
    let _ = (pid, kill);
}

pub struct Group {
    known: Vec<Process>,
    unread: Vec<u32>,
}

impl Group {
    pub fn of(pids: Vec<u32>) -> Group {
        let mut group = Group {
            known: vec![],
            unread: vec![],
        };
        for pid in pids {
            match Process::of(pid) {
                Some(process) => group.known.push(process),
                None => group.unread.push(pid),
            }
        }
        group
    }

    pub fn add(&mut self, process: &Process) {
        if !self.known.contains(process) {
            self.known.push(process.clone());
        }
    }

    pub fn signal(&self, kill: bool) {
        for process in self.known.iter().filter(|p| p.life() == Life::Runs) {
            send(process.pid, kill);
        }
    }

    pub fn gone(&self) -> bool {
        self.known.iter().all(|p| p.life() == Life::Gone)
            && self.unread.iter().all(|pid| life_of(*pid) == Life::Gone)
    }
}

#[cfg(target_os = "linux")]
fn at_a_prompt(tty: &str) -> bool {
    use rustix::fs::{Mode, OFlags};
    let flags = OFlags::RDONLY | OFlags::NOCTTY | OFlags::NONBLOCK | OFlags::CLOEXEC;
    rustix::fs::open(tty, flags, Mode::empty())
        .and_then(rustix::termios::tcgetattr)
        .is_ok_and(|t| !t.local_modes.contains(rustix::termios::LocalModes::ICANON))
}

#[cfg(not(target_os = "linux"))]
fn at_a_prompt(_tty: &str) -> bool {
    false
}

fn shown(socket: &str, pane: &str, format: &str, env: &Env) -> Option<String> {
    let tmux = tmux_bin(env)?.to_string_lossy().into_owned();
    let argv = [
        tmux.as_str(),
        "-u",
        "-S",
        socket,
        "display-message",
        "-p",
        "-t",
        pane,
        format,
    ];
    let said = run(&argv.map(str::to_string), 5_000);
    Some(said.stdout.trim().to_string()).filter(|t| said.ok && !t.is_empty())
}

pub fn own_place(env: &Env) -> Option<String> {
    let socket = var(env, "TMUX")?.split(',').next()?;
    let pane = var(env, "TMUX_PANE")?;
    shown(socket, pane, "#{session_name}:#{window_index}", env)
}

pub fn pane_title(tmux: &Value, env: &Env) -> Option<String> {
    let part = |k: &str| tmux.get(k).and_then(Value::as_str);
    shown(part("socket")?, part("pane")?, "#{pane_title}", env)
}

const TMUX_SESSION: &str = "kiwi";

/// `tmuxLauncher`: one tmux window per seat, in the current session inside tmux, else in a
/// detached `kiwi` session.
pub struct TmuxLauncher {
    pub bin: String,
    pub inside: bool,
    pub carried: Vec<(String, String)>,
}

impl Launcher for TmuxLauncher {
    fn name(&self) -> &str {
        "tmux"
    }

    fn open(&self, at: &SeatAt, argv: &[String], env: &[(String, String)]) -> Opened {
        let s = |x: &str| x.to_string();
        let mut cmd = vec![self.bin.clone()];
        if self.inside {
            cmd.extend([s("new-window"), s("-d")]);
        } else {
            let fresh = !run(
                &[
                    self.bin.clone(),
                    s("has-session"),
                    s("-t"),
                    format!("={TMUX_SESSION}"),
                ],
                5_000,
            )
            .ok;
            if fresh {
                cmd.extend([s("new-session"), s("-d"), s("-s"), s(TMUX_SESSION)]);
            } else {
                cmd.extend([
                    s("new-window"),
                    s("-d"),
                    s("-t"),
                    format!("={TMUX_SESSION}:"),
                ]);
            }
        }
        cmd.extend([
            s("-P"),
            s("-F"),
            s("#{window_id}\t#{session_name}:#{window_index}"),
            s("-c"),
            at.dir.clone(),
            s("-n"),
            at.as_.clone(),
        ]);
        for (k, v) in self.carried.iter().chain(env) {
            cmd.extend([s("-e"), format!("{k}={v}")]);
        }
        cmd.extend(argv.iter().cloned());
        let r = run(&cmd, 10_000);
        if !r.ok {
            let why = r.stderr.trim().to_string();
            return Opened::Failed(if why.is_empty() {
                format!(
                    "tmux exited with {}",
                    r.code.map_or("a signal".to_string(), |c| c.to_string())
                )
            } else {
                why
            });
        }
        let out = r.stdout.trim().to_string();
        let mut parts = out.split('\t');
        let window = parts.next().unwrap_or("");
        let place = parts.next().unwrap_or("");
        if !window.is_empty() {
            run(
                &[
                    self.bin.clone(),
                    s("set-option"),
                    s("-w"),
                    s("-t"),
                    s(window),
                    s("remain-on-exit"),
                    s("failed"),
                ],
                5_000,
            );
        }
        Opened::Opened(Some(place.to_string()).filter(|p| !p.is_empty()))
    }
}

/// Start a process on its own, detached from the daemon (`detach`). The error, if it couldn't.
pub fn detach(argv: &[String], env: &[(String, String)]) -> Option<String> {
    let Some((cmd, rest)) = argv.split_first() else {
        return Some("nothing to start".into());
    };
    let mut c = Command::new(cmd);
    c.quiet();
    c.args(rest)
        .envs(env.iter().cloned())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    match c.spawn() {
        Ok(mut child) => {
            // Reap it when it ends, so the daemon keeps no zombie.
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            None
        }
        Err(e) => Some(e.to_string()),
    }
}

// ---- login shell --------------------------------------------------------------------------

const POSIX: &[&str] = &["sh", "bash", "zsh", "ksh", "mksh", "dash", "yash"];

fn base(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

/// `loginShell`: $SHELL when absolute, else the account's shell, else the platform default.
pub fn login_shell(env: &Env) -> String {
    if let Some(said) = var(env, "SHELL")
        .map(str::trim)
        .filter(|s| s.starts_with('/'))
    {
        return said.to_string();
    }
    if let Ok(said) = std::env::var("SHELL") {
        if said.starts_with('/') {
            return said;
        }
    }
    let user = var(env, "USER")
        .map(str::to_string)
        .or_else(|| std::env::var("USER").ok());
    if let Some(user) = user {
        let r = if platform() == "darwin" {
            run(
                &[
                    "/usr/bin/dscl".into(),
                    ".".into(),
                    "-read".into(),
                    format!("/Users/{user}"),
                    "UserShell".into(),
                ],
                2_000,
            )
        } else {
            run(&["/usr/bin/getent".into(), "passwd".into(), user], 2_000)
        };
        let shell = if platform() == "darwin" {
            r.stdout
                .lines()
                .find_map(|l| l.strip_prefix("UserShell:"))
                .map(|s| s.trim().to_string())
        } else {
            r.stdout.trim().split(':').nth(6).map(str::to_string)
        };
        if let Some(sh) = shell.filter(|s| r.ok && s.starts_with('/')) {
            return sh;
        }
    }
    if platform() == "darwin" {
        "/bin/zsh".into()
    } else {
        "/bin/sh".into()
    }
}

/// `launchShell`: fish and POSIX shells as they are, anything else /bin/sh.
pub fn launch_shell(shell: &str) -> String {
    let name = base(shell);
    if name == "fish" || POSIX.contains(&name) {
        shell.to_string()
    } else {
        "/bin/sh".into()
    }
}

const PROBE_MARK: &str = "__kiwi_login_probe__";
const PROBE_END: &str = "__kiwi_login_probe_end__";
const READ_MS: u64 = 5_000;

fn strip_ansi(s: &str) -> String {
    let b: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] != '\x1b' {
            out.push(b[i]);
            i += 1;
            continue;
        }
        i += 1;
        let Some(&c) = b.get(i) else { break };
        if matches!(c, ']' | 'k' | 'P' | 'X' | '^' | '_') {
            i += 1;
            while i < b.len() && b[i] != '\x07' && b[i] != '\x1b' {
                i += 1;
            }
            if b.get(i) == Some(&'\x07') {
                i += 1;
            } else if b.get(i) == Some(&'\x1b') && b.get(i + 1) == Some(&'\\') {
                i += 2;
            }
        } else if c == '[' {
            i += 1;
            while i < b.len() && (b[i].is_ascii_digit() || b[i] == ';' || b[i] == '?') {
                i += 1;
            }
            while i < b.len() && (' '..='/').contains(&b[i]) {
                i += 1;
            }
            if i < b.len() && ('@'..='~').contains(&b[i]) {
                i += 1;
            }
        } else if ('@'..='Z').contains(&c) || ('\\'..='_').contains(&c) {
            i += 1;
        }
    }
    out
}

/// `probeLines`: the lines between the probe's marks.
pub fn probe_lines(out: &str) -> Option<Vec<String>> {
    let lines: Vec<String> = out
        .split('\n')
        .map(|l| strip_ansi(l).replace('\r', "").trim().to_string())
        .collect();
    let at = lines.iter().rposition(|l| l == PROBE_MARK)?;
    let end = lines
        .iter()
        .rposition(|l| l == PROBE_END)
        .filter(|e| *e > at)
        .unwrap_or(lines.len());
    Some(
        lines[at + 1..end]
            .iter()
            .filter(|l| !l.is_empty())
            .cloned()
            .collect(),
    )
}

fn quoted(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// `loginEnvNames`: the variable names a login shell in `dir` sets, typed into it on a
/// terminal as a person's would be. None when they couldn't be read.
pub fn login_env_names(shell: &str, dir: &str, env: &Env) -> Option<Vec<String>> {
    let typed = format!(
        " unset HISTFILE; echo {PROBE_MARK}; awk 'BEGIN {{ for (k in ENVIRON) print k }}'; echo {PROBE_END}; exit\n"
    );
    let mut sh = vec![shell.to_string(), "-il".to_string()];
    if base(shell) == "zsh" {
        sh.extend(["-o".to_string(), "histignorespace".to_string()]);
    }
    let argv: Vec<String> = if platform() == "darwin" {
        let mut v = vec!["script".to_string(), "-q".into(), "/dev/null".into()];
        v.extend(sh);
        v
    } else {
        vec![
            "script".into(),
            "-q".into(),
            "-e".into(),
            "-c".into(),
            sh.iter().map(|w| quoted(w)).collect::<Vec<_>>().join(" "),
            "/dev/null".into(),
        ]
    };
    let term = var(env, "TERM")
        .filter(|t| *t != "dumb")
        .unwrap_or("xterm-256color")
        .to_string();
    let mut c = Command::new(&argv[0]);
    c.quiet();
    c.args(&argv[1..])
        .current_dir(dir)
        .env("HISTFILE", "/dev/null")
        .env("HISTCONTROL", "ignorespace")
        .env("SHELL", "/bin/sh")
        .env("TERM", term)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    let mut child = c.spawn().ok()?;
    if let Some(mut i) = child.stdin.take() {
        let _ = i.write_all(typed.as_bytes());
    }
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });
    let until = Instant::now() + Duration::from_millis(READ_MS);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                #[cfg(unix)]
                if let Some(pg) = i32::try_from(child.id())
                    .ok()
                    .and_then(rustix::process::Pid::from_raw)
                {
                    let _ = rustix::process::kill_process_group(pg, rustix::process::Signal::Kill);
                }
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let lines = probe_lines(&reader.join().ok()?)?;
    let names: Vec<String> = lines
        .into_iter()
        .filter(|n| kiwi_core::up::launch_record::env_name(n))
        .collect();
    names.iter().any(|n| n == "PATH").then_some(names)
}

// ---- Claude Code, MiniMax Code ------------------------------------------------------------

fn claude_dir(env: &Env) -> PathBuf {
    match var(env, "CLAUDE_CONFIG_DIR") {
        Some(d) => PathBuf::from(d),
        None => PathBuf::from(
            var(env, "HOME")
                .map(str::to_string)
                .or_else(|| std::env::var("HOME").ok())
                .unwrap_or_default(),
        )
        .join(".claude"),
    }
}

/// `claudeTranscriptAt`: when the session's newest transcript last changed, Unix ms.
pub fn claude_transcript_at(session: &str, env: &Env) -> Option<i64> {
    let ok = (1..=128).contains(&session.len())
        && session
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !ok {
        return None;
    }
    let projects = claude_dir(env).join("projects");
    std::fs::read_dir(projects)
        .ok()?
        .flatten()
        .filter_map(|p| {
            let m = std::fs::metadata(p.path().join(format!("{session}.jsonl"))).ok()?;
            let at = m
                .modified()
                .ok()?
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?;
            Some(at.as_millis() as i64)
        })
        .max()
}

/// `savedMcodeSession` + `mcodeInFolder`: on Linux, the saved MiniMax Code session is live
/// in its data folder and its workspace is this folder.
pub fn mcode_here(session: &Value, dir: &str) -> bool {
    if platform() != "linux" {
        return false;
    }
    let (Some(id), Some(data)) = (
        session.get("id").and_then(Value::as_str),
        session.get("dataDir").and_then(Value::as_str),
    ) else {
        return false;
    };
    let id_ok = (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !id_ok || !data.starts_with('/') {
        return false;
    }
    let data = Path::new(data);
    let Ok(db) = rusqlite::Connection::open_with_flags(
        data.join("v2/sqlite/runtime-state.sqlite"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) else {
        return false;
    };
    let row: Option<(String, String)> = db
        .query_row(
            "SELECT workspace_dir, history_relative_dir FROM local_runtime_sessions WHERE session_id = ? AND archived = 0",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();
    let Some((workspace, history)) = row else {
        return false;
    };
    let (Ok(sessions), Ok(ws), Ok(here)) = (
        std::fs::canonicalize(data.join("v2/sessions")),
        std::fs::canonicalize(&workspace),
        std::fs::canonicalize(dir),
    ) else {
        return false;
    };
    let Ok(transcript) = std::fs::canonicalize(sessions.join(history).join("messages.jsonl"))
    else {
        return false;
    };
    transcript.starts_with(&sessions)
        && transcript != sessions
        && transcript.is_file()
        && ws == here
}

// ---- panes --------------------------------------------------------------------------------

const PANE_FACTS: &str = "#{pane_id}\t#{pane_pid}\t#{pane_dead}\t#{pane_in_mode}\t#{pane_current_command}\t#{pane_current_path}\t#{session_name}:#{window_index}\t#{start_time}\t#{pane_tty}";

pub(crate) const OLDER_PANE_WHY: &str = "its pane was recorded by an older Kiwi, which can't tell it from a later pane with the same number";

const SESSION_MARKERS: &[&str] = &[
    "AI_AGENT",
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_PROJECT_DIR",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_SSE_PORT",
    "CODEX_THREAD_ID",
    "CODEX_SANDBOX",
    "CODEX_SANDBOX_NETWORK_DISABLED",
    "GROK_SESSION_ID",
    "GEMINI_CLI",
    "CURSOR_AGENT",
    "CURSOR_CONVERSATION_ID",
    "CURSOR_TRACE_ID",
    "OPENCODE",
    "OPENCODE_SESSION_ID",
    "PI_CODING_AGENT",
    "MIMOCODE",
    "MIMOCODE_PID",
    "MIMOCODE_SESSION_ID",
    "ZCODE_RUNTIME_ENV",
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_CONVERSATION_ID",
    "ANTIGRAVITY_TRAJECTORY_ID",
    "KIWI_AS",
    "KIWI_LOOP",
    "KIWI_LOOP_TASK",
    "KIWI_HARNESS",
    "KIWI_HEADLESS",
    "KIWI_MODEL",
    "KIWI_PI_PID",
    "KIWI_PI_SESSION",
    "KIWI_CHANNEL",
    "KIWI_SEAT_TOKEN",
    "KIWI_UP",
    "KIWI_UP_TICKET",
];

struct PaneFacts {
    id: String,
    pid: u32,
    dead: bool,
    in_mode: bool,
    command: String,
    path: String,
    place: String,
    server: String,
    tty: String,
}

fn pane_facts(out: &str) -> Option<PaneFacts> {
    let line = out.strip_suffix('\n').unwrap_or(out);
    let line = line.strip_suffix('\r').unwrap_or(line);
    let f: Vec<&str> = line.split('\t').collect();
    let get = |i: usize| f.get(i).copied().unwrap_or("");
    let id = get(0);
    let pid: u32 = get(1).parse().ok().filter(|p| *p > 1)?;
    let id_ok = id.len() >= 2 && id.starts_with('%') && id[1..].bytes().all(|b| b.is_ascii_digit());
    if !id_ok || get(4).is_empty() || get(5).is_empty() || get(6).is_empty() || get(7).is_empty() {
        return None;
    }
    Some(PaneFacts {
        id: id.into(),
        pid,
        dead: get(2) == "1",
        in_mode: get(3) == "1",
        command: get(4).into(),
        path: get(5).into(),
        place: get(6).into(),
        server: get(7).into(),
        tty: get(8).into(),
    })
}

/// The tmux pane a seat last ran in (`seatPane`): its record and folder.
pub fn seat_pane(
    cfg: &Map<String, Value>,
    alias: &str,
    as_: &str,
) -> Option<(Map<String, Value>, String)> {
    type Seen = (i64, String, Option<Map<String, Value>>);
    let mut best: Option<Seen> = None;
    for (dir, b) in kiwi_core::up::placed(cfg) {
        if kiwi_core::up::s(&b, "alias") != Some(alias) || kiwi_core::up::s(&b, "as") != Some(as_) {
            continue;
        }
        let at = kiwi_core::up::n(&b, "at").unwrap_or(0);
        if best.as_ref().is_none_or(|(a, _, _)| at > *a) {
            best = Some((at, dir, b.get("tmux").and_then(Value::as_object).cloned()));
        }
    }
    let (_, dir, tmux) = best?;
    Some((tmux?, dir))
}

fn children(pid: u32) -> usize {
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return 0;
    };
    let all: Vec<(u32, u32)> = dir
        .flatten()
        .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok())
        .filter_map(|p| Some((p, System.info(p)?.ppid)))
        .collect();
    let mut seen = vec![pid];
    let mut i = 0;
    while i < seen.len() {
        let parent = seen[i];
        seen.extend(all.iter().filter(|(_, pp)| *pp == parent).map(|(p, _)| *p));
        i += 1;
    }
    seen.len() - 1
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaneSpot {
    pub socket: String,
    pub pane: String,
    pub shell: u32,
    pub cwd: String,
    pub place: String,
    pub tty: String,
}

impl PaneSpot {
    pub fn is_back_at_its_prompt(&self) -> bool {
        at_a_prompt(&self.tty) && children(self.shell) == 0
    }
}

/// `paneFor` with the host probe: the seat's pane, when it can be typed into.
pub fn pane_spot(
    rec: Option<&Map<String, Value>>,
    dir: &str,
    tmux: &str,
) -> Result<PaneSpot, String> {
    let Some(rec) = rec else {
        return Err("no tmux pane is recorded for it".into());
    };
    if platform() != "linux" {
        return Err("kiwi up types into an agent's pane only on Linux, where it can find the session it typed".into());
    }
    let socket = rec.get("socket").and_then(Value::as_str).unwrap_or("");
    let pane = rec.get("pane").and_then(Value::as_str).unwrap_or("");
    let facts = |target: &str| {
        let r = run(
            &[
                tmux.into(),
                "-u".into(),
                "-S".into(),
                socket.into(),
                "display-message".into(),
                "-p".into(),
                "-t".into(),
                target.into(),
                PANE_FACTS.into(),
            ],
            5_000,
        );
        if r.ok { pane_facts(&r.stdout) } else { None }
    };
    let Some(where_) = rec.get("where").and_then(Value::as_object) else {
        return Err(OLDER_PANE_WHY.into());
    };
    let server = where_.get("server").and_then(Value::as_str).unwrap_or("");
    let address = where_.get("address").and_then(Value::as_str).unwrap_or("");
    let at = match facts(pane) {
        Some(f) if f.server == server => f,
        _ => match facts(&format!("={address}")) {
            None => return Err("its pane is gone".into()),
            Some(f) if f.server == server => return Err("its pane is gone".into()),
            Some(f) if f.path != dir => {
                return Err(format!(
                    "tmux restarted, and the pane at {address} is in another folder"
                ));
            }
            Some(f) => f,
        },
    };
    if at.dead {
        return Err(format!("its pane {} is dead", at.place));
    }
    if at.in_mode {
        return Err(format!("its pane {} is in copy or view mode", at.place));
    }
    let shell_of = |c: &str| base(c.strip_prefix('-').unwrap_or(c)).to_string();
    let shell = shell_of(&at.command);
    let own = System.args(at.pid).and_then(|a| a.first().cloned());
    if own.as_deref().map(shell_of).as_deref() != Some(shell.as_str()) {
        return Err(format!("its pane {} is running {}", at.place, at.command));
    }
    if !POSIX.contains(&shell.as_str()) {
        return Err(format!(
            "its pane {} runs {shell}, which kiwi up doesn't type into",
            at.place
        ));
    }
    if children(at.pid) > 0 {
        return Err(format!(
            "the shell in its pane {} is running something",
            at.place
        ));
    }
    if !at_a_prompt(&at.tty) {
        return Err(format!(
            "the shell in its pane {} isn't waiting at a prompt that Kiwi can tell from a program's question",
            at.place
        ));
    }
    let Some(names) = System.env_names(at.pid) else {
        return Err(format!(
            "the environment of the shell in its pane {} can't be read",
            at.place
        ));
    };
    if names.iter().any(|n| SESSION_MARKERS.contains(&n.as_str())) {
        return Err(format!(
            "the shell in its pane {} runs inside an agent's session",
            at.place
        ));
    }
    Ok(PaneSpot {
        socket: socket.into(),
        pane: at.id,
        shell: at.pid,
        cwd: at.path,
        place: at.place,
        tty: at.tty,
    })
}

// ---- what a launcher names ------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandKind {
    Executable,
    Function,
    Alias,
    Builtin,
    Missing,
}

impl CommandKind {
    pub fn as_str(self) -> &'static str {
        match self {
            CommandKind::Executable => "executable",
            CommandKind::Function => "function",
            CommandKind::Alias => "alias",
            CommandKind::Builtin => "builtin",
            CommandKind::Missing => "missing",
        }
    }
}

/// `commandKindFrom`: what the shell said the command is.
pub fn command_kind_from(shell: &str, said: &[String]) -> CommandKind {
    let line = said.first().map(|l| l.trim()).unwrap_or("");
    let name = base(shell);
    if name == "zsh" {
        let kind = line[line.rfind(':').map_or(0, |i| i + 1)..].trim();
        return match kind {
            "command" | "hashed" => CommandKind::Executable,
            "function" => CommandKind::Function,
            "alias" => CommandKind::Alias,
            "builtin" | "reserved" => CommandKind::Builtin,
            _ => CommandKind::Missing,
        };
    }
    if name == "bash" || name == "fish" {
        return match line {
            "file" => CommandKind::Executable,
            "function" => CommandKind::Function,
            "alias" => CommandKind::Alias,
            "builtin" | "keyword" => CommandKind::Builtin,
            _ => CommandKind::Missing,
        };
    }
    if line.is_empty() {
        return CommandKind::Missing;
    }
    if line.starts_with('/') {
        return CommandKind::Executable;
    }
    if line.starts_with("alias ") {
        CommandKind::Alias
    } else {
        CommandKind::Function
    }
}

/// `commandKind`: ask the login shell what `command` is. None when it didn't answer.
pub fn command_kind(shell: &str, command: &str, _env: &Env) -> Option<CommandKind> {
    let name = base(shell);
    let script = match name {
        "zsh" => "whence -w -- \"$1\"",
        "bash" => "type -t -- \"$1\"",
        "fish" => "type -t -- $argv[1]",
        _ => "command -v -- \"$1\"",
    };
    let mut argv = vec![
        shell.to_string(),
        "-ilc".into(),
        format!("echo {PROBE_MARK}; {script}"),
    ];
    if name != "fish" {
        argv.push("kiwi-probe".into());
    }
    argv.push(command.into());
    let mut c = Command::new(&argv[0]);
    c.quiet();
    c.args(&argv[1..])
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    let mut child = c.spawn().ok()?;
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });
    let until = Instant::now() + Duration::from_millis(READ_MS);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                #[cfg(unix)]
                if let Some(pg) = i32::try_from(child.id())
                    .ok()
                    .and_then(rustix::process::Pid::from_raw)
                {
                    let _ = rustix::process::kill_process_group(pg, rustix::process::Signal::Kill);
                }
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let lines = probe_lines(&reader.join().ok()?)?;
    Some(command_kind_from(shell, &lines))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_lines_between_marks() {
        let out = format!(
            "motd\r\n\x1b[32m{PROBE_MARK}\x1b[0m\r\nPATH\r\nHOME\r\n{PROBE_END}\r\nlogout\r\n"
        );
        assert_eq!(
            probe_lines(&out).unwrap(),
            vec!["PATH".to_string(), "HOME".to_string()]
        );
        assert_eq!(probe_lines("nothing"), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_signal_reaches_only_the_process_it_was_meant_for() {
        let mut child = Command::new("sleep").arg("60").spawn().unwrap();
        let process = Process::of(child.id()).unwrap();
        let earlier = Process {
            started: "another start".into(),
            ..process.clone()
        };
        let only = |process: &Process| {
            let mut group = Group::of(vec![]);
            group.add(process);
            group
        };
        assert_eq!(process.life(), Life::Runs);
        assert!(only(&earlier).gone() && !only(&process).gone());
        only(&earlier).signal(true);
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(child.try_wait().unwrap().is_none());
        only(&process).signal(true);
        child.wait().unwrap();
        assert!(only(&process).gone());
    }

    #[test]
    fn pane_facts_read() {
        let f = pane_facts("%3\t1234\t0\t0\tbash\t/w\tkiwi:1\t1700000000\n").unwrap();
        assert_eq!(
            (f.id.as_str(), f.pid, f.place.as_str()),
            ("%3", 1234, "kiwi:1")
        );
        assert!(pane_facts("3\t1234\t0\t0\tbash\t/w\tkiwi:1\t1").is_none());
    }
}
