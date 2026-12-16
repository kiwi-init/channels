//! Which harness the current process runs under, from the markers each harness sets for its shell
//! commands and from the process tree. Port of `detectHarness` (`src/card.ts`) and the ancestry
//! checks it uses (`src/ancestry.ts`), with the same order and the same answers.
//!
//! Pure: the environment, the process tree and the host name are passed in. [`OsTree`] reads the
//! real tree (`/proc` on Linux, `ps` elsewhere); tests pass their own.

use std::collections::HashMap;

/// A process's parent and program name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcInfo {
    pub ppid: u32,
    pub name: String,
}

/// The process tree as seen from one process.
pub trait ProcessTree {
    /// Where the walk up the tree starts: the parent of the asking process.
    fn start(&self) -> u32;
    /// A process's parent and name, or `None` when it can't be read.
    fn info(&self, pid: u32) -> Option<ProcInfo>;
}

/// A tree that can't be read: every harness check that needs it says "unknown".
pub struct NoTree;

impl ProcessTree for NoTree {
    fn start(&self) -> u32 {
        0
    }
    fn info(&self, _pid: u32) -> Option<ProcInfo> {
        None
    }
}

/// A tree from a closure, as the TypeScript tests' `{ from, lookup }`.
pub struct FnTree<F: Fn(u32) -> Option<ProcInfo>> {
    pub from: u32,
    pub lookup: F,
}

impl<F: Fn(u32) -> Option<ProcInfo>> ProcessTree for FnTree<F> {
    fn start(&self) -> u32 {
        self.from
    }
    fn info(&self, pid: u32) -> Option<ProcInfo> {
        (self.lookup)(pid)
    }
}

/// This machine's process tree, from this process's parent up. Windows can't be read: no harness
/// there is found from its tree.
pub struct OsTree;

#[cfg(not(unix))]
impl ProcessTree for OsTree {
    fn start(&self) -> u32 {
        0
    }
    fn info(&self, _pid: u32) -> Option<ProcInfo> {
        None
    }
}

#[cfg(unix)]
impl ProcessTree for OsTree {
    fn start(&self) -> u32 {
        std::os::unix::process::parent_id()
    }
    fn info(&self, pid: u32) -> Option<ProcInfo> {
        if cfg!(target_os = "linux") {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            let open = stat.find('(')?;
            let close = stat.rfind(')')?;
            let ppid = stat.get(close + 2..)?.split(' ').nth(1)?.parse().ok()?;
            Some(ProcInfo {
                ppid,
                name: stat[open + 1..close].to_owned(),
            })
        } else {
            let out = std::process::Command::new("ps")
                .args(["-o", "ppid=,comm=", "-p", &pid.to_string()])
                .output()
                .ok()?;
            let text = String::from_utf8_lossy(&out.stdout);
            let (ppid, comm) = text.trim().split_once(char::is_whitespace)?;
            let name = comm.trim().rsplit('/').next()?.to_owned();
            Some(ProcInfo {
                ppid: ppid.trim().parse().ok()?,
                name,
            })
        }
    }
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

enum Nearest {
    Harness { name: String },
    Pid,
    Unknown,
}

/// The nearest harness process above us, stopping at `mark` (a pid a harness said is its own).
fn nearest(tree: &dyn ProcessTree, mark: Option<u32>) -> Nearest {
    let mut pid = tree.start();
    for _ in 0..12 {
        if pid <= 1 {
            break;
        }
        if Some(pid) == mark {
            return Nearest::Pid;
        }
        let Some(info) = tree.info(pid) else {
            return Nearest::Unknown;
        };
        if HARNESS_PROCESSES.contains(&info.name.as_str()) {
            return Nearest::Harness { name: info.name };
        }
        pid = info.ppid;
    }
    Nearest::Unknown
}

fn nearest_named(tree: &dyn ProcessTree, names: &[&str]) -> bool {
    matches!(nearest(tree, None), Nearest::Harness { name, .. } if names.contains(&name.as_str()))
}

type Env<'a> = HashMap<&'a str, &'a str>;

fn set(env: &Env, key: &str) -> bool {
    env.get(key).is_some_and(|v| !v.is_empty())
}

fn pid_var(env: &Env, key: &str) -> Option<u32> {
    env.get(key)
        .and_then(|v| v.trim().parse::<u32>().ok())
        .filter(|p| *p > 1)
}

fn pi_here(env: &Env, tree: &dyn ProcessTree) -> bool {
    if env.get("PI_CODING_AGENT") != Some(&"true") {
        return false;
    }
    match pid_var(env, "KIWI_PI_PID") {
        None => !OTHER_HARNESS_ENV.iter().any(|k| set(env, k)),
        Some(pid) => !matches!(nearest(tree, Some(pid)), Nearest::Harness { .. }),
    }
}

fn mimo_here(env: &Env, tree: &dyn ProcessTree) -> bool {
    if !set(env, "MIMOCODE") {
        return false;
    }
    match pid_var(env, "MIMOCODE_PID") {
        None => !set(env, "GROK_SESSION_ID"),
        Some(pid) => match nearest(tree, Some(pid)) {
            Nearest::Pid | Nearest::Unknown => true,
            Nearest::Harness { name, .. } => name == "mimo",
        },
    }
}

fn kimi_code(env: &Env, tree: &dyn ProcessTree) -> bool {
    env.get("TERM") == Some(&"dumb")
        && env.get("NO_COLOR") == Some(&"1")
        && nearest_named(tree, KIMI_PROCESSES)
}

fn zcode(env: &Env, tree: &dyn ProcessTree) -> bool {
    set(env, "ZCODE_RUNTIME_ENV") && nearest_named(tree, &["zcode-cli"])
}

fn agy_here(env: &Env, tree: &dyn ProcessTree) -> bool {
    if env.get("ANTIGRAVITY_AGENT") != Some(&"1") || !set(env, "ANTIGRAVITY_CONVERSATION_ID") {
        return false;
    }
    match nearest(tree, None) {
        Nearest::Harness { name, .. } => name == "agy",
        _ => true,
    }
}

/// Whether this is a Grok Bot VM, from its host name alone.
pub fn grok_bot_host(host: &str) -> bool {
    host.starts_with("grok-bot-vm-")
}

/// The harness running this process, by the name the channel card shows (`claude-code`, `codex`,
/// `kimi-code`, …). `env` is the process's environment, `host` its host name.
pub fn detect_harness<'a>(
    env: impl IntoIterator<Item = (&'a str, &'a str)>,
    tree: &dyn ProcessTree,
    host: &str,
) -> Option<&'static str> {
    let env: Env = env.into_iter().collect();
    let found = if pi_here(&env, tree) {
        "pi"
    } else if mimo_here(&env, tree) {
        "mimocode"
    } else if kimi_code(&env, tree) {
        "kimi-code"
    } else if zcode(&env, tree) {
        "zcode"
    } else if agy_here(&env, tree) {
        "antigravity"
    } else if nearest_named(tree, MCODE_PROCESSES) {
        "mcode"
    } else if set(&env, "GROK_SESSION_ID") {
        "grok"
    } else if set(&env, "CLAUDECODE") {
        "claude-code"
    } else if set(&env, "CODEX_THREAD_ID") || set(&env, "CODEX_SANDBOX") {
        "codex"
    } else if set(&env, "GEMINI_CLI") {
        "gemini"
    } else if grok_bot_host(host) {
        "grok-bot"
    } else if set(&env, "CURSOR_AGENT") || set(&env, "CURSOR_TRACE_ID") {
        "cursor"
    } else if set(&env, "OPENCODE_SESSION_ID") {
        "opencode"
    } else {
        return None;
    };
    Some(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn named(name: &'static str) -> FnTree<impl Fn(u32) -> Option<ProcInfo>> {
        FnTree {
            from: 9,
            lookup: move |_| {
                Some(ProcInfo {
                    ppid: 1,
                    name: name.into(),
                })
            },
        }
    }

    fn d(env: &[(&str, &str)], tree: &dyn ProcessTree) -> Option<&'static str> {
        detect_harness(env.iter().copied(), tree, "laptop")
    }

    /// `test/routing.test.ts`: "the harness from its markers".
    #[test]
    fn the_harness_from_its_markers() {
        assert_eq!(d(&[("CLAUDECODE", "1")], &NoTree), Some("claude-code"));
        assert_eq!(d(&[("GROK_SESSION_ID", "g1")], &NoTree), Some("grok"));
        assert_eq!(
            d(&[("CLAUDECODE", "1"), ("GROK_SESSION_ID", "g1")], &NoTree),
            Some("grok")
        );
        assert_eq!(d(&[("CODEX_THREAD_ID", "x")], &NoTree), Some("codex"));
        assert_eq!(
            d(&[("MIMOCODE", "1"), ("CLAUDECODE", "1")], &NoTree),
            Some("mimocode")
        );
        assert_eq!(d(&[("PI_CODING_AGENT", "true")], &NoTree), Some("pi"));
        let none = FnTree {
            from: 9,
            lookup: |_| None,
        };
        assert_eq!(
            d(
                &[
                    ("PI_CODING_AGENT", "true"),
                    ("KIWI_PI_PID", "9"),
                    ("CLAUDECODE", "1")
                ],
                &none
            ),
            Some("pi")
        );
        assert_eq!(
            d(
                &[("TERM", "dumb"), ("NO_COLOR", "1"), ("CLAUDECODE", "1")],
                &named("kimi-code")
            ),
            Some("kimi-code")
        );
        assert_eq!(
            d(
                &[("ZCODE_RUNTIME_ENV", "production"), ("CLAUDECODE", "1")],
                &named("zcode-cli")
            ),
            Some("zcode")
        );
        assert_eq!(
            d(
                &[("ZCODE_RUNTIME_ENV", "production"), ("CLAUDECODE", "1")],
                &named("claude")
            ),
            Some("claude-code")
        );
        let agy = [
            ("ANTIGRAVITY_AGENT", "1"),
            ("ANTIGRAVITY_CONVERSATION_ID", "c-1"),
            ("CLAUDECODE", "1"),
        ];
        assert_eq!(d(&agy, &named("agy")), Some("antigravity"));
        assert_eq!(d(&agy, &named("claude")), Some("claude-code"));
        assert_eq!(
            d(
                &[("ANTIGRAVITY_AGENT", "1"), ("CLAUDECODE", "1")],
                &named("agy")
            ),
            Some("claude-code")
        );
        assert_eq!(d(&[], &named("minimax-code")), Some("mcode"));
        assert_eq!(
            d(&[("CLAUDECODE", "1")], &named("minimax-code")),
            Some("mcode")
        );
        assert_eq!(
            d(&[("CLAUDECODE", "1")], &named("claude")),
            Some("claude-code")
        );
        assert_eq!(d(&[], &NoTree), None);
    }

    /// `test/routing.test.ts`: "a Grok Bot from its VM's hostname, which no other harness marker overrides".
    #[test]
    fn a_grok_bot_from_its_vms_hostname() {
        let host = "grok-bot-vm-53703001";
        assert_eq!(detect_harness([], &NoTree, host), Some("grok-bot"));
        assert_eq!(
            detect_harness([("CLAUDECODE", "1")], &NoTree, host),
            Some("claude-code")
        );
        assert_eq!(
            detect_harness(
                [("CURSOR_AGENT", "1"), ("CURSOR_TRACE_ID", "x")],
                &NoTree,
                host
            ),
            Some("grok-bot")
        );
        assert_eq!(detect_harness([], &NoTree, "my-grok-bot-vm-laptop"), None);
    }

    #[test]
    fn mimo_with_a_pid_trusts_the_tree_unless_another_harness_sits_between() {
        assert_eq!(
            d(&[("MIMOCODE", "1"), ("MIMOCODE_PID", "50")], &named("mimo")),
            Some("mimocode")
        );
        assert_eq!(
            d(
                &[
                    ("MIMOCODE", "1"),
                    ("MIMOCODE_PID", "50"),
                    ("CLAUDECODE", "1")
                ],
                &named("claude")
            ),
            Some("claude-code")
        );
        assert_eq!(
            d(&[("MIMOCODE", "1"), ("GROK_SESSION_ID", "g")], &NoTree),
            Some("grok")
        );
    }

    #[test]
    fn the_real_tree_reads_without_failing() {
        let _ = detect_harness(
            std::env::vars()
                .collect::<Vec<_>>()
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str())),
            &OsTree,
            "host",
        );
    }
}
