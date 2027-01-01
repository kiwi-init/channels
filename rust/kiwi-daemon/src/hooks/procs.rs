//! Port of src/pid.ts and src/ancestry.ts: what the daemon can learn about a hook's
//! process and the processes above it. A hook asks from its own process; the daemon asks
//! about the hook's process (its peer on the socket), so every walk starts from a pid given.

use std::path::Path;
use std::process::{Command, Stdio};

/// One process: its parent and short name (comm).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcInfo {
    pub ppid: u32,
    pub name: String,
}

/// How the walks read processes; tests give their own.
pub trait Procs: Sync {
    fn info(&self, pid: u32) -> Option<ProcInfo>;
    fn args(&self, pid: u32) -> Option<Vec<String>>;
    fn start(&self, pid: u32) -> Option<String>;
    fn alive(&self, pid: u32) -> bool;
    fn state(&self, pid: u32) -> crate::lock::Alive {
        match self.alive(pid) {
            true => crate::lock::Alive::Runs,
            false => crate::lock::Alive::Gone,
        }
    }
    /// Environment variable names of a process (Linux only; None elsewhere).
    fn env_names(&self, pid: u32) -> Option<Vec<String>>;
}

/// This machine's processes.
pub struct System;

/// One `ps` field of one process. `ps` is the only way to read processes outside Linux, and
/// the daemon asks it about many processes for every command (each hop of an ancestry walk
/// is several asks), so it reads every process's field at once and keeps that for a moment:
/// one `ps` per field rather than one per process and field.
fn ps(pid: u32, field: &str) -> Option<String> {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    type Table = HashMap<u32, String>;
    static SEEN: Mutex<Option<HashMap<String, (Instant, Table)>>> = Mutex::new(None);
    const FRESH: Duration = Duration::from_millis(300);
    let cached = |fresh: Duration| -> Option<Option<String>> {
        let seen = SEEN.lock().ok()?;
        let (at, table) = seen.as_ref()?.get(field)?;
        (at.elapsed() < fresh).then(|| table.get(&pid).cloned())
    };
    // A hit, or a miss in a table read just now, answers; a miss in an older table reads again
    // (the process may have started since).
    match cached(FRESH) {
        Some(Some(hit)) => return Some(hit),
        Some(None) if cached(Duration::from_millis(25)).is_some() => return None,
        _ => {}
    }
    let table = ps_all(field)?;
    let hit = table.get(&pid).cloned();
    if let Ok(mut seen) = SEEN.lock() {
        seen.get_or_insert_with(HashMap::new)
            .insert(field.to_string(), (Instant::now(), table));
    }
    hit
}

/// `field` of every process, by pid (`ps -A -o pid=,<field>`).
fn ps_all(field: &str) -> Option<std::collections::HashMap<u32, String>> {
    let out = Command::new("ps")
        .args(["-A", "-o", &format!("pid=,{field}")])
        .env("LC_ALL", "C")
        .env("TZ", "UTC0")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|line| {
                let line = line.trim_start();
                let (pid, rest) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
                Some((pid.parse().ok()?, format!("{}\n", rest.trim_start())))
            })
            .collect(),
    )
}

fn ps_now(pid: u32, field: &str) -> Option<String> {
    ps_all(field)?.remove(&pid)
}

fn linux() -> bool {
    Path::new("/proc/self/stat").exists()
}

/// The fields of /proc/<pid>/stat after the command name, from the state field on.
fn stat_fields(pid: u32) -> Option<(String, Vec<String>)> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    if close < open {
        return None;
    }
    let name = stat[open + 1..close].to_string();
    let rest = stat.get(close + 2..)?;
    Some((name, rest.split(' ').map(str::to_string).collect()))
}

#[cfg(windows)]
fn win_start(pid: u32) -> Option<String> {
    crate::win::started(pid).map(|at| format!("win:{at}"))
}

#[cfg(not(windows))]
fn win_start(_pid: u32) -> Option<String> {
    None
}

fn start_by(pid: u32, ps: fn(u32, &str) -> Option<String>) -> Option<String> {
    if linux() {
        let (_, f) = stat_fields(pid)?;
        let ticks = f.get(19)?.clone();
        let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
        let boot = boot.trim();
        return (!ticks.is_empty() && !boot.is_empty()).then(|| format!("{boot}:{ticks}"));
    }
    if cfg!(windows) {
        return win_start(pid);
    }
    let s = ps(pid, "lstart=")?;
    let s = s.trim();
    (!s.is_empty()).then(|| s.to_string())
}

fn seconds_of(etime: &str) -> Option<i64> {
    let (days, clock) = match etime.trim().split_once('-') {
        Some((days, clock)) => (days.parse::<i64>().ok()?, clock),
        None => (0, etime.trim()),
    };
    clock
        .split(':')
        .try_fold(0, |sum, part| Some(sum * 60 + part.parse::<i64>().ok()?))
        .map(|secs| days * 86_400 + secs)
}

pub fn runs_for(pid: u32) -> Option<i64> {
    seconds_of(&ps(pid, "etime=")?)
}

pub fn start_now(pid: u32) -> Option<String> {
    start_by(pid, ps_now)
}

pub fn ended(pid: u32) -> bool {
    if linux() || cfg!(windows) {
        return crate::lock::zombie(pid);
    }
    ps_now(pid, "state=").is_some_and(|s| s.trim().starts_with('Z'))
}

impl Procs for System {
    fn info(&self, pid: u32) -> Option<ProcInfo> {
        if cfg!(target_os = "linux") {
            let (name, f) = stat_fields(pid)?;
            let ppid = f.get(1)?.parse().ok()?;
            return Some(ProcInfo { ppid, name });
        }
        if cfg!(windows) {
            return None;
        }
        let line = ps(pid, "ppid=,comm=")?;
        let line = line.trim();
        let (ppid, comm) = line.split_once(char::is_whitespace)?;
        let comm = comm.trim();
        Some(ProcInfo {
            ppid: ppid.trim().parse().ok()?,
            name: Path::new(comm)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| comm.to_string()),
        })
    }

    fn args(&self, pid: u32) -> Option<Vec<String>> {
        if cfg!(target_os = "linux") {
            let raw = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
            return Some(
                raw.split(|b| *b == 0)
                    .filter(|a| !a.is_empty())
                    .map(|a| String::from_utf8_lossy(a).into_owned())
                    .collect(),
            );
        }
        if cfg!(windows) {
            return None;
        }
        Some(
            ps(pid, "args=")?
                .split_whitespace()
                .map(str::to_string)
                .collect(),
        )
    }

    fn start(&self, pid: u32) -> Option<String> {
        start_by(pid, ps)
    }

    fn alive(&self, pid: u32) -> bool {
        crate::lock::running(pid)
    }

    fn state(&self, pid: u32) -> crate::lock::Alive {
        crate::lock::alive(pid)
    }

    fn env_names(&self, pid: u32) -> Option<Vec<String>> {
        if !cfg!(target_os = "linux") {
            return None;
        }
        let raw = std::fs::read(format!("/proc/{pid}/environ")).ok()?;
        Some(
            raw.split(|b| *b == 0)
                .filter_map(|pair| {
                    let at = pair.iter().position(|b| *b == b'=')?;
                    (at > 0).then(|| String::from_utf8_lossy(&pair[..at]).into_owned())
                })
                .collect(),
        )
    }
}

pub async fn alive_off_thread(pid: u32) -> bool {
    crate::codex_queue::on_blocking_pool(move || System.alive(pid))
        .await
        .unwrap_or(true)
}

pub async fn start_off_thread(pid: u32) -> Result<Option<String>, String> {
    crate::codex_queue::on_blocking_pool(move || System.start(pid)).await
}

const HARNESS_PROCESSES: &[&str] = &[
    "claude",
    "codex",
    "opencode",
    "grok",
    "gemini",
    "cursor-agent",
    "mimo",
    "kimi-code",
    "kimi",
    "zcode-cli",
    "agy",
    "minimax-code",
    "mcode",
];
const KIMI_PROCESSES: &[&str] = &["kimi-code", "kimi"];
const MCODE_PROCESSES: &[&str] = &["minimax-code", "mcode"];
const GEMINI_PROCESSES: &[&str] = &["gemini", "node"];

/// Where a walk starts: the hook's own process (`pid`) and its parent (`ppid`).
pub struct Tree<'a> {
    pub procs: &'a dyn Procs,
    /// The hook process (TS `process.pid`).
    pub pid: Option<u32>,
}

impl Tree<'_> {
    fn ppid(&self) -> Option<u32> {
        self.procs.info(self.pid?).map(|i| i.ppid)
    }
}

/// Whether the hook's process descends from `ancestor` (TS descendsFrom).
pub fn descends_from(ancestor: u32, tree: &Tree) -> bool {
    let Some(mut pid) = tree.pid else {
        return false;
    };
    for _ in 0..64 {
        if pid <= 1 {
            return false;
        }
        if pid == ancestor {
            return true;
        }
        match tree.procs.info(pid) {
            Some(i) => pid = i.ppid,
            None => return false,
        }
    }
    false
}

enum Nearest {
    Harness(u32, String),
    Pid,
    Unknown,
}

fn nearest_harness(tree: &Tree, mark: Option<u32>, also: &[&str]) -> Nearest {
    let Some(mut pid) = tree.ppid() else {
        return Nearest::Unknown;
    };
    for _ in 0..12 {
        if pid <= 1 {
            break;
        }
        if Some(pid) == mark {
            return Nearest::Pid;
        }
        let Some(info) = tree.procs.info(pid) else {
            return Nearest::Unknown;
        };
        if HARNESS_PROCESSES.contains(&info.name.as_str()) || also.contains(&info.name.as_str()) {
            return Nearest::Harness(pid, info.name);
        }
        pid = info.ppid;
    }
    Nearest::Unknown
}

fn nearest_named(tree: &Tree, names: &[&str], also: &[&str]) -> Option<u32> {
    match nearest_harness(tree, None, also) {
        Nearest::Harness(pid, name) if names.contains(&name.as_str()) => Some(pid),
        _ => None,
    }
}

pub type Env = std::collections::HashMap<String, String>;

fn var<'a>(env: &'a Env, k: &str) -> Option<&'a str> {
    env.get(k).map(String::as_str).filter(|v| !v.is_empty())
}

pub fn kimi_code_pid(env: &Env, tree: &Tree) -> Option<u32> {
    if env.get("TERM").map(String::as_str) != Some("dumb")
        || env.get("NO_COLOR").map(String::as_str) != Some("1")
    {
        return None;
    }
    kimi_ancestor(tree)
}

pub fn kimi_ancestor(tree: &Tree) -> Option<u32> {
    nearest_named(tree, KIMI_PROCESSES, &[])
}

pub fn mcode_ancestor(tree: &Tree) -> Option<u32> {
    nearest_named(tree, MCODE_PROCESSES, &[])
}

pub fn gemini_ancestor(tree: &Tree) -> Option<u32> {
    nearest_named(tree, GEMINI_PROCESSES, GEMINI_PROCESSES)
}

pub fn codex_ancestor(tree: &Tree) -> Option<u32> {
    nearest_named(tree, &["codex"], &[])
}

pub fn zcode_pid(env: &Env, tree: &Tree) -> Option<u32> {
    var(env, "ZCODE_RUNTIME_ENV")?;
    nearest_named(tree, &["zcode-cli"], &[])
}

pub fn deepcode_ancestor(tree: &Tree) -> Option<u32> {
    let mut pid = tree.ppid()?;
    for _ in 0..12 {
        if pid <= 1 {
            return None;
        }
        let info = tree.procs.info(pid)?;
        if HARNESS_PROCESSES.contains(&info.name.as_str()) {
            return None;
        }
        let args = tree.procs.args(pid).unwrap_or_default();
        if args.iter().take(2).any(|a| {
            Path::new(a)
                .file_name()
                .is_some_and(|n| n == std::ffi::OsStr::new("deepcode"))
        }) {
            return Some(pid);
        }
        pid = info.ppid;
    }
    None
}

/// Antigravity's session, and its process when the nearest harness is agy.
pub fn agy_here(env: &Env, tree: &Tree) -> Option<(String, Option<u32>)> {
    let session = var(env, "ANTIGRAVITY_CONVERSATION_ID")?;
    if env.get("ANTIGRAVITY_AGENT").map(String::as_str) != Some("1") {
        return None;
    }
    match nearest_harness(tree, None, &[]) {
        Nearest::Harness(pid, name) => (name == "agy").then(|| (session.to_string(), Some(pid))),
        _ => Some((session.to_string(), None)),
    }
}

fn int_pid(env: &Env, k: &str) -> Option<u32> {
    env.get(k)
        .and_then(|v| v.trim().parse::<u32>().ok())
        .filter(|p| *p > 1)
}

/// MiMo Code, with its process when known.
pub fn mimo_here(env: &Env, tree: &Tree) -> Option<Option<u32>> {
    var(env, "MIMOCODE")?;
    let Some(pid) = int_pid(env, "MIMOCODE_PID") else {
        return if var(env, "GROK_SESSION_ID").is_some() {
            None
        } else {
            Some(None)
        };
    };
    match nearest_harness(tree, Some(pid), &[]) {
        Nearest::Pid | Nearest::Unknown => Some(Some(pid)),
        Nearest::Harness(p, name) => (name == "mimo").then_some(Some(p)),
    }
}

const OTHER_HARNESS_ENV: &[&str] = &[
    "CLAUDECODE",
    "CODEX_THREAD_ID",
    "GROK_SESSION_ID",
    "OPENCODE_SESSION_ID",
    "GEMINI_CLI",
    "CURSOR_AGENT",
    "MIMOCODE",
    "ANTIGRAVITY_AGENT",
];

/// Pi, with its process when known.
pub fn pi_here(env: &Env, tree: &Tree) -> Option<Option<u32>> {
    if env.get("PI_CODING_AGENT").map(String::as_str) != Some("true") {
        return None;
    }
    let Some(pid) = int_pid(env, "KIWI_PI_PID") else {
        return if OTHER_HARNESS_ENV.iter().any(|k| var(env, k).is_some()) {
            None
        } else {
            Some(None)
        };
    };
    match nearest_harness(tree, Some(pid), &[]) {
        Nearest::Harness(..) => None,
        _ => Some(Some(pid)),
    }
}

#[cfg(test)]
pub mod fake {
    use super::*;
    use std::collections::HashMap;

    /// A made-up process table: pid -> (ppid, name, args, start).
    #[derive(Default)]
    pub struct FakeProcs {
        pub table: HashMap<u32, (u32, String, Vec<String>, Option<String>)>,
    }

    impl FakeProcs {
        pub fn with(mut self, pid: u32, ppid: u32, name: &str) -> Self {
            self.table.insert(
                pid,
                (
                    ppid,
                    name.into(),
                    vec![name.into()],
                    Some(format!("s{pid}")),
                ),
            );
            self
        }
    }

    impl Procs for FakeProcs {
        fn info(&self, pid: u32) -> Option<ProcInfo> {
            self.table.get(&pid).map(|(ppid, name, ..)| ProcInfo {
                ppid: *ppid,
                name: name.clone(),
            })
        }
        fn args(&self, pid: u32) -> Option<Vec<String>> {
            self.table.get(&pid).map(|t| t.2.clone())
        }
        fn start(&self, pid: u32) -> Option<String> {
            self.table.get(&pid).and_then(|t| t.3.clone())
        }
        fn alive(&self, pid: u32) -> bool {
            self.table.contains_key(&pid)
        }
        fn env_names(&self, _: u32) -> Option<Vec<String>> {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::FakeProcs;
    use super::*;

    #[test]
    fn how_long_a_process_runs_is_read_from_ps() {
        assert_eq!(seconds_of("   00:07"), Some(7));
        assert_eq!(seconds_of("02:10:07"), Some(7_807));
        assert_eq!(seconds_of("3-02:10:07"), Some(267_007));
        assert_eq!(seconds_of("?"), None);
    }

    #[cfg(unix)]
    #[test]
    fn ps_reads_one_process_out_of_every_process() {
        let me = std::process::id();
        let line = ps(me, "ppid=,comm=").expect("ps knows this process");
        let (ppid, comm) = line.trim().split_once(char::is_whitespace).unwrap();
        assert_eq!(
            ppid.trim().parse::<u32>().ok(),
            Some(std::os::unix::process::parent_id())
        );
        assert!(!comm.trim().is_empty());
        // A second ask comes from the same read; a pid no process has is none.
        assert_eq!(ps(me, "ppid=,comm="), Some(line));
        assert_eq!(ps(u32::MAX - 1, "ppid=,comm="), None);
        assert!(ps(me, "lstart=").is_some_and(|s| s.trim().len() >= 20));
        assert_eq!(ps_now(me, "lstart="), ps(me, "lstart="));
    }

    #[cfg(unix)]
    #[test]
    fn a_process_started_just_now_has_a_start_at_once() {
        let _ = ps(std::process::id(), "lstart=");
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        let read = ps_now(child.id(), "lstart=");
        let start = start_now(child.id());
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(read.is_some() && start.is_some());
    }

    #[test]
    fn walks_from_the_hooks_parent() {
        // 10 claude -> 20 sh -> 30 hook
        let p = FakeProcs::default()
            .with(10, 1, "claude")
            .with(20, 10, "sh")
            .with(30, 20, "channels");
        let t = Tree {
            procs: &p,
            pid: Some(30),
        };
        assert!(descends_from(10, &t));
        assert!(!descends_from(11, &t));
        assert_eq!(kimi_ancestor(&t), None);
        let p = FakeProcs::default()
            .with(10, 1, "kimi")
            .with(20, 10, "sh")
            .with(30, 20, "channels");
        let t = Tree {
            procs: &p,
            pid: Some(30),
        };
        assert_eq!(kimi_ancestor(&t), Some(10));
        let mut env = Env::new();
        assert_eq!(kimi_code_pid(&env, &t), None);
        env.insert("TERM".into(), "dumb".into());
        env.insert("NO_COLOR".into(), "1".into());
        assert_eq!(kimi_code_pid(&env, &t), Some(10));
    }

    #[test]
    fn system_reads_this_process() {
        let me = std::process::id();
        if cfg!(unix) {
            assert!(System.alive(me));
            assert!(System.info(me).is_some());
            assert!(System.start(me).is_some());
        }
    }
}
