//! The `ops` group of commands: see the table in `cmds/mod.rs`. Owned by the ops porting thread.
//!
//! Ported so far: `agent harnesses` (src/cli/commands/harnesses.ts over harness-inventory.ts).
//! The pure rules (which binary counts, version text, wake, text lines) are in
//! `kiwi_core::harness_inventory`; this file finds the programs on PATH and asks them for a version.
//! Not yet: the login-shell PATH (this uses the daemon's own PATH) and the on-demand kit lookup.

use super::{Out, arg, done, fail, fail_fix, pos};
use crate::Shared;
use kiwi_core::harness_inventory::{
    KNOWN_HARNESSES, Row, binaries, inventory_text, row_json, version_in, vouched, wake_of,
};
use kiwi_ipc::CmdParams;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// `VERSION_MS` in harness-inventory.ts.
const VERSION_LIMIT: Duration = Duration::from_secs(5);

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["agent", "harnesses"] => Some(harnesses().await),
        ["agent", "show"] => Some(show(shared, c)),
        ["agent", "log"] => Some(log(shared, c)),
        ["schedule", "run"] => Some(schedule_run(shared, c)),
        _ => None,
    }
}

/// How many trailing lines `agent log` shows (`TAIL_LINES` in spawn.ts).
const TAIL_LINES: usize = 6;

/// `agent show <name> --channel C`: one running agent's state, as `agent` lists it.
fn show(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let name = pos(c, 0).ok_or_else(|| {
        fail_fix(
            "name the agent: agent show <name> --channel <channel>",
            "kiwi agent show <name> --channel <channel>",
        )
    })?;
    let channel =
        arg(c, "channel").ok_or_else(|| fail("say which channel: --channel <channel>"))?;
    let handle = shared
        .agent(channel, name)
        .ok_or_else(|| fail(format!("{name} isn't running in {channel}")))?;
    let view = handle.view();
    let text = format!(
        "{}  {}  {}  {}",
        view["agent"].as_str().unwrap_or(""),
        view["channel"].as_str().unwrap_or(""),
        view["harness"].as_str().unwrap_or(""),
        view["state"]["link"].as_str().unwrap_or("")
    );
    done(text, view)
}

/// `agent log <name>`: the last lines of the agent's process log, `agents/logs/<name>.log`.
fn log(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let name = pos(c, 0)
        .ok_or_else(|| fail_fix("name the agent: agent log <name>", "kiwi agent log <name>"))?;
    let path = shared
        .home
        .join("agents")
        .join("logs")
        .join(format!("{name}.log"));
    let body = std::fs::read_to_string(&path)
        .map_err(|_| fail(format!("no log for {name} at {}", path.display())))?;
    let lines: Vec<&str> = body.trim().lines().collect();
    let tail: Vec<&str> = lines[lines.len().saturating_sub(TAIL_LINES)..].to_vec();
    let text = tail.join("\n");
    done(
        text,
        serde_json::json!({ "path": path.display().to_string(), "lines": tail }),
    )
}

async fn harnesses() -> Out {
    let rows = tokio::task::spawn_blocking(inventory)
        .await
        .map_err(|e| super::fail(format!("harnesses: {e}")))?;
    let text = inventory_text(&rows);
    let data = Value::Array(rows.iter().map(row_json).collect());
    done(text, data)
}

/// Every harness row, in the order TypeScript lists them.
pub fn inventory() -> Vec<Row> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
    inventory_in(&dirs)
}

/// The same rows, looking along the given directories instead of PATH.
pub fn inventory_in(dirs: &[PathBuf]) -> Vec<Row> {
    KNOWN_HARNESSES
        .iter()
        .map(|&harness| {
            let found = binary_of(harness, dirs);
            let version = found
                .as_ref()
                .and_then(|(_, text)| text.as_deref())
                .and_then(version_in);
            let (wake, why) = wake_of(harness, version.as_deref());
            Row {
                harness,
                path: found.map(|(p, _)| p.display().to_string()),
                version,
                wake,
                why,
            }
        })
        .collect()
}

/// The first binary for `harness` that's vouched for, with its `--version` text.
fn binary_of(harness: &str, dirs: &[PathBuf]) -> Option<(PathBuf, Option<String>)> {
    for binary in binaries(harness) {
        for path in on_path(binary.bin, dirs) {
            let text = version_text(&path, dirs);
            let real = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if vouched(binary, &real.display().to_string(), text.as_deref()) {
                return Some((path, text));
            }
        }
    }
    None
}

/// Every distinct file named `bin` along PATH, in PATH order.
fn on_path(bin: &str, dirs: &[PathBuf]) -> Vec<PathBuf> {
    let mut seen: Vec<PathBuf> = Vec::new();
    for dir in dirs {
        let candidate = dir.join(bin);
        if is_program(&candidate) && !seen.contains(&candidate) {
            seen.push(candidate);
        }
    }
    seen
}

/// A file PATH lookup can run: a regular file with an execute bit (`Bun.which`'s test).
#[cfg(unix)]
fn is_program(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_program(p: &Path) -> bool {
    p.is_file()
}

/// `runVersion`: `--version`'s stdout and stderr, trimmed; `None` if it fails or runs past the limit.
fn version_text(path: &Path, dirs: &[PathBuf]) -> Option<String> {
    let mut child = Command::new(path)
        .arg("--version")
        .env("PATH", std::env::join_paths(dirs).ok()?)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait().ok()? {
            Some(_) => break,
            None if started.elapsed() >= VERSION_LIMIT => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            None => std::thread::sleep(Duration::from_millis(10)),
        }
    }
    let out = child.wait_with_output().ok()?;
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    Some(text.trim().to_string())
}

/// `schedule run <id>`: wake the agent for a schedule now, as the daemon's clock does when it's due.
/// The schedule itself keeps its next time.
fn schedule_run(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let id = pos(c, 0)
        .and_then(|s| s.trim_start_matches('#').parse::<i64>().ok())
        .ok_or_else(|| fail_fix("name the schedule: schedule run <id>", "kiwi schedule"))?;
    let rows = shared.store.schedules().map_err(|e| fail(e.to_string()))?;
    let row = rows
        .into_iter()
        .find(|r| r.id == id)
        .ok_or_else(|| fail(format!("no schedule #{id}")))?;
    let agent = shared
        .agent(&row.channel, &row.agent)
        .ok_or_else(|| fail(format!("{} isn't running in {}", row.agent, row.channel)))?;
    agent.tell(crate::agent::Ctl::Due(row.text.clone()));
    done(
        format!("ran schedule #{id} for {}", row.agent),
        serde_json::json!({ "id": id, "agent": row.agent, "channel": row.channel, "text": row.text }),
    )
}
