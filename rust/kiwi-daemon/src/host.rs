//! What a computer's card says about it: port of the host half of `detectCard` in
//! src/card.ts (OS, CPU, memory, tools on PATH). Only coarse facts. Which harness asked
//! is kiwi-harness's `detect_harness`.
//! Linux reads /proc; macOS asks `sysctl`; Windows is asked directly.

use crate::hooks::procs::Env;
use kiwi_core::wire::Card;
use kiwi_harness::Quiet;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::Duration;

/// card.ts TOOLS: the tag shown, and the program looked for on PATH.
const TOOLS: &[(&str, &str)] = &[
    ("git", "git"),
    ("docker", "docker"),
    ("node", "node"),
    ("bun", "bun"),
    ("deno", "deno"),
    ("python", "python3"),
    ("go", "go"),
    ("rust", "cargo"),
    ("java", "java"),
    ("dotnet", "dotnet"),
    ("swift", "swift"),
    ("xcode", "xcodebuild"),
];

/// The card's host fields.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostFacts {
    /// `macos`, `windows`, `linux`, or the platform's own name.
    pub os: String,
    /// Node's `process.arch`: `x64`, `arm64`, …
    pub arch: String,
    /// `8 cores · Apple M2`, or `8 cores` when the chip has no name.
    pub cpu: String,
    /// Total memory in whole GB: `16 GB`.
    pub memory: Option<String>,
    /// The TOOLS tags found on PATH, in TOOLS order.
    pub tools: Vec<String>,
}

fn os_name() -> String {
    match std::env::consts::OS {
        "macos" => "macos".into(),
        "windows" => "windows".into(),
        "linux" => "linux".into(),
        other => other.into(),
    }
}

fn arch_name() -> String {
    match std::env::consts::ARCH {
        "x86_64" => "x64".into(),
        "aarch64" => "arm64".into(),
        "x86" => "ia32".into(),
        "arm" => "arm".into(),
        other => other.into(),
    }
}

fn run(cmd: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(cmd)
        .quiet()
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// (logical cores, chip name, total bytes), read once: they don't change while running.
fn machine() -> &'static (usize, Option<String>, u64) {
    static M: OnceLock<(usize, Option<String>, u64)> = OnceLock::new();
    M.get_or_init(|| {
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
        let (chip, mem) = match std::env::consts::OS {
            "linux" => linux_machine(),
            "macos" => (
                run("sysctl", &["-n", "machdep.cpu.brand_string"]),
                run("sysctl", &["-n", "hw.memsize"])
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(0),
            ),
            "windows" => windows_machine(),
            _ => (None, 0),
        };
        let cores = match std::env::consts::OS {
            "linux" => linux_cores().unwrap_or(cores),
            "macos" => run("sysctl", &["-n", "hw.ncpu"])
                .and_then(|s| s.parse().ok())
                .unwrap_or(cores),
            _ => cores,
        };
        let chip = chip
            .map(|c| c.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|c| !c.is_empty());
        (cores, chip, mem)
    })
}

fn linux_cores() -> Option<usize> {
    let info = std::fs::read_to_string("/proc/cpuinfo").ok()?;
    let n = info.lines().filter(|l| l.starts_with("processor")).count();
    (n > 0).then_some(n)
}

fn linux_machine() -> (Option<String>, u64) {
    let info = std::fs::read_to_string("/proc/cpuinfo").unwrap_or_default();
    let chip = info.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        matches!(k.trim(), "model name" | "Model" | "cpu model").then(|| v.trim().to_string())
    });
    let mem = std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|m| {
            m.lines().find_map(|l| {
                let kb = l.strip_prefix("MemTotal:")?.trim().strip_suffix("kB")?;
                kb.trim().parse::<u64>().ok()
            })
        })
        .map_or(0, |kb| kb * 1024);
    (chip, mem)
}

#[cfg(windows)]
fn windows_machine() -> (Option<String>, u64) {
    (crate::win::chip(), crate::win::memory().unwrap_or(0))
}

#[cfg(not(windows))]
fn windows_machine() -> (Option<String>, u64) {
    (None, 0)
}

/// `Bun.which`: whether `bin` is an executable file in one of `path`'s folders.
fn on_path(bin: &str, path: &str, exts: &[String]) -> bool {
    std::env::split_paths(path).any(|dir| {
        if dir.as_os_str().is_empty() {
            return false;
        }
        exts.iter()
            .any(|ext| executable(&dir.join(format!("{bin}{ext}"))))
    })
}

fn executable(p: &Path) -> bool {
    let Ok(m) = std::fs::metadata(p) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        m.is_file() && m.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        m.is_file()
    }
}

/// The TOOLS tags whose program is on `path`.
pub fn tools_on(path: &str, env: &Env) -> Vec<String> {
    let exts: Vec<String> = if cfg!(windows) {
        let pathext = env
            .get("PATHEXT")
            .cloned()
            .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".into());
        std::iter::once(String::new())
            .chain(
                pathext
                    .split(';')
                    .filter(|e| !e.is_empty())
                    .map(str::to_lowercase),
            )
            .collect()
    } else {
        vec![String::new()]
    };
    TOOLS
        .iter()
        .filter(|(_, bin)| on_path(bin, path, &exts))
        .map(|(tag, _)| (*tag).to_string())
        .collect()
}

/// This computer's card facts, for a caller with environment `env` (its PATH decides
/// the tools).
pub fn host_facts(env: &Env) -> HostFacts {
    let path = env.get("PATH").map_or("", String::as_str);
    facts_of(tools_on(path, env), machine())
}

pub fn warm_machine() {
    machine();
}

const FACTS_WAIT: Duration = Duration::from_secs(10);

pub async fn host_facts_soon(env: Env) -> Result<HostFacts, String> {
    let look = crate::codex_queue::on_blocking_pool(move || host_facts(&env));
    match tokio::time::timeout(FACTS_WAIT, look).await {
        Ok(Ok(facts)) => Ok(facts),
        _ => Err(format!(
            "couldn't read what this computer has within {} s: try again in a moment",
            FACTS_WAIT.as_secs()
        )),
    }
}

pub fn facts_at_hand() -> HostFacts {
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let cores = linux_cores().unwrap_or(cores);
    facts_of(Vec::new(), &(cores, None, 0))
}

fn facts_of(tools: Vec<String>, (cores, chip, mem): &(usize, Option<String>, u64)) -> HostFacts {
    HostFacts {
        os: os_name(),
        arch: arch_name(),
        cpu: match chip {
            Some(c) => format!("{cores} cores · {c}"),
            None => format!("{cores} cores"),
        },
        memory: (*mem > 0)
            .then(|| format!("{} GB", (*mem as f64 / (1u64 << 30) as f64).round() as u64)),
        tools,
    }
}

impl HostFacts {
    pub fn card(self) -> Card {
        Card {
            os: Some(self.os),
            arch: Some(self.arch),
            cpu: Some(self.cpu),
            memory: self.memory,
            tools: (!self.tools.is_empty()).then_some(self.tools),
            ..Card::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn this_machine() {
        let env: Env = std::env::vars().collect();
        let f = host_facts(&env);
        assert!(f.cpu.contains(" cores"), "{}", f.cpu);
        assert!(f.memory.is_some_and(|m| m.ends_with(" GB") && m != "0 GB"));
        assert!(!f.os.is_empty() && !f.arch.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn tools_need_an_executable_on_path() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        for (name, mode) in [("git", 0o755), ("bun", 0o644), ("cargo", 0o755)] {
            let p = d.path().join(name);
            std::fs::write(&p, "").unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(mode)).unwrap();
        }
        let path = std::env::join_paths([Path::new("/nonexistent-kiwi"), d.path()])
            .unwrap()
            .into_string()
            .unwrap();
        assert_eq!(tools_on(&path, &Env::new()), ["git", "rust"]);
    }
}
