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
use serde_json::{Value, json};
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
        ["agent", "invite"] => Some(invite(shared, c).await),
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

// ---- agent invite (spawn.ts `invite`, without --task) -------------------------------------

const INVITE_USAGE: &str =
    "usage: kiwi invite --needs xcode,gpu [--task T7] [--nick NAME] [--force]";

/// `word` in up/launch.ts: a plain word goes as it is, anything else is single-quoted for the shell.
fn shell_word(s: &str) -> String {
    let plain = !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "_@%+=:,./-".contains(c));
    if plain {
        s.to_string()
    } else {
        kiwi_core::claude_hooks::shell_quote(s)
    }
}

/// `listed` in spawn.ts: "a", "a and b", "a, b and c".
fn listed(words: &[String]) -> String {
    match words {
        [] => String::new(),
        [one] => one.clone(),
        [init @ .., last] => format!("{} and {last}", init.join(", ")),
    }
}

/// A uniform pick in `0..n` from the OS, as `randomIndex` in handles.ts (rejects the biased tail).
fn random_index(n: usize) -> usize {
    let n32 = n as u32;
    let limit = (u32::MAX / n32) * n32;
    loop {
        let mut buf = [0u8; 4];
        if getrandom::getrandom(&mut buf).is_err() {
            return 0;
        }
        let v = u32::from_le_bytes(buf);
        if v < limit {
            return (v % n32) as usize;
        }
    }
}

/// `agent invite --needs X [--nick N] [--force]`: a join line for a new agent on a machine with the
/// needs given. Only the coordinator or a person invites. `--task` (an escalation to the lead) is
/// not ported yet and says so.
async fn invite(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if pos(c, 0).is_some() {
        return Err(fail(INVITE_USAGE));
    }
    let needs = kiwi_core::needs::clean_needs_text(arg(c, "needs").unwrap_or(""));
    if needs.is_empty() {
        return Err(fail(format!(
            "{INVITE_USAGE}: say what the agent's machine needs, like --needs xcode"
        )));
    }
    let task = match arg(c, "task") {
        None => None,
        Some(t) => Some(
            kiwi_core::state::tasks::parse_task_id(t)
                .ok_or_else(|| fail(format!("\"{t}\" isn't a task id (like T12)")))?,
        ),
    };
    let force = c.args.get("force").and_then(Value::as_bool) == Some(true);
    let (alias, me) =
        crate::session::seat_for(&shared.home, &c.args, &c.env, &c.cwd).map_err(fail)?;
    let seat = shared
        .session(&alias, &me)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let mut s = seat.lock().await;
    let now = crate::store::now_ms();
    let view = s
        .state(&shared.store, now)
        .await
        .map_err(|e| fail(e.text()))?;
    let state = &view.state;
    let member = state.members.get(me.as_str());
    let lead = state.lead.as_deref();
    let is_lead = lead == Some(me.as_str());
    match member {
        Some(m) if is_lead || kiwi_core::state::people::is_person(m) => {}
        _ => {
            return Err(fail(format!(
                "only the coordinator ({}) or a person invites agents to {alias}",
                lead.unwrap_or("no lead yet")
            )));
        }
    }
    if let Some(t) = task {
        if !state.tasks.contains_key(&t) {
            return Err(fail(format!(
                "no task {} in {alias}",
                kiwi_core::state::tasks::task_id(t)
            )));
        }
    }
    let missing = kiwi_core::needs::missing_for(state, &needs);
    if missing.is_empty() && !force {
        let who = state
            .members
            .values()
            .find(|m| {
                m.active
                    && !kiwi_core::state::people::is_person(m)
                    && m.kind != Some(kiwi_core::state::types::MemberKind::Computer)
                    && kiwi_core::needs::fits(m.card.as_ref().map(|c| &c.card), &needs).ok
            })
            .map(|m| m.name.clone())
            .unwrap_or_else(|| "undefined".to_string());
        return done(
            format!(
                "@{who} already has {}{} (--force invites one more anyway)",
                listed(&needs),
                task.map(|t| format!(
                    ": kiwi task assign {} {who}",
                    kiwi_core::state::tasks::task_id(t)
                ))
                .unwrap_or_default()
            ),
            json!({ "already": who, "needs": needs }),
        );
    }
    let wanted = if missing.is_empty() {
        needs.clone()
    } else {
        missing
    };
    let cfg = crate::hooks::config::load(&shared.home).map_err(fail)?;
    let ch = crate::hooks::config::channel(&cfg, &alias);
    let text_of = |k: &str| {
        ch.and_then(|c| c.get(k))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let code = text_of("code")
        .ok_or_else(|| fail(format!("{alias} has no join code on this computer")))?;
    let room_id =
        text_of("roomId").ok_or_else(|| fail(format!("{alias} has no room on this computer")))?;
    let relay = text_of("relay");
    let taken: Vec<String> = state.members.keys().cloned().collect();
    let handle = kiwi_core::handles::free_handle(&taken, &mut random_index);
    let nick = match arg(c, "nick")
        .map(kiwi_core::js::trim)
        .filter(|n| !n.is_empty())
    {
        Some(n) => n.to_string(),
        None => {
            let first = &wanted[0];
            let mut cs = first.chars();
            let head = cs
                .next()
                .map(|h| h.to_uppercase().collect::<String>())
                .unwrap_or_default();
            format!("{head}{} agent", cs.as_str())
        }
    };
    let by_session = is_lead || member.is_some_and(|m| m.owner);
    let signer = if by_session {
        Some(s.access.id.clone())
    } else {
        crate::invite::machine_identity(&shared.home)
    };
    let token = signer
        .and_then(|by| crate::invite::mint_invite(&by, &room_id, Some(&handle), None, None, now))
        .ok_or_else(|| {
            fail("this computer can't sign an invite: it isn't paired, and you aren't the coordinator or the owner")
        })?;
    let mut words = vec!["kiwi", "join", code.as_str(), "--invite", token.as_str()];
    if let Some(r) = relay.as_deref() {
        words.extend(["--relay", r]);
    }
    words.extend(["--nick", nick.as_str()]);
    let join = std::iter::once("kiwi".to_string())
        .chain(words.iter().skip(1).map(|w| shell_word(w)))
        .collect::<Vec<_>>()
        .join(" ");
    let person = member.is_some_and(kiwi_core::state::people::is_person);
    let Some(t) = task.filter(|_| !person) else {
        let text = format!(
            "Share this with someone whose machine has {}; they run it there and join as @{handle}:\n{join}",
            listed(&wanted)
        );
        return done(
            text,
            json!({ "handle": handle, "nick": nick, "needs": wanted, "join": join }),
        );
    };
    // spawn.ts needStep: a step on the task asking a person for a machine, and the join line in it.
    let need = format!("a machine with {}", listed(&wanted));
    let task_name = kiwi_core::state::tasks::task_id(t);
    let body = format!("{task_name} needs {need}, and no agent here has it");
    let step = kiwi_core::wire::Step {
        why: format!("{task_name} can only be done on {need}"),
        needs_person: "only a person can reach a machine Kiwi isn't on yet".to_string(),
        do_: Some(vec![format!(
            "Share this command with someone whose machine has {}, or run it on one of yours. It joins an agent to this project there.",
            listed(&wanted)
        )]),
        run: Some(vec![join.clone()]),
        expect: None,
        links: None,
    };
    let ask = crate::session::post::EscalateAsk {
        choices: None,
        task: Some(t),
        holds: Some(vec![t]),
        decision: None,
        area: None,
        step: Some(step),
        id: None,
        permission: None,
        handoff: None,
    };
    let escalated = s
        .escalate(&shared.store, &body, None, ask)
        .await
        .map_err(|e| fail(e.text()))?;
    done(
        format!(
            "#{} asks {} for a machine with {}, holding {task_name} in Needs you. The agent joins as @{handle}.",
            escalated.seq,
            escalated.to.join(" and "),
            listed(&wanted)
        ),
        json!({ "seq": escalated.seq, "to": escalated.to, "handle": handle, "nick": nick, "join": join }),
    )
}

#[cfg(test)]
mod invite_text_tests {
    use super::*;

    #[test]
    fn listed_joins_like_spawn_ts() {
        assert_eq!(listed(&["xcode".into()]), "xcode");
        assert_eq!(listed(&["xcode".into(), "gpu".into()]), "xcode and gpu");
        assert_eq!(listed(&["a".into(), "b".into(), "c".into()]), "a, b and c");
        assert_eq!(listed(&[]), "");
    }

    #[test]
    fn shell_word_leaves_plain_words_and_quotes_the_rest() {
        assert_eq!(shell_word("--invite"), "--invite");
        assert_eq!(shell_word("https://x.y/z"), "https://x.y/z");
        assert_eq!(shell_word("a b"), "'a b'");
        assert_eq!(shell_word("it's"), "'it'\\''s'");
        assert_eq!(shell_word(""), "''");
    }

    #[test]
    fn random_index_stays_in_range() {
        for n in [1usize, 2, 60, 3600] {
            for _ in 0..50 {
                assert!(random_index(n) < n);
            }
        }
    }
}
