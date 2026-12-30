//! The `ops` group of commands: see the table in `cmds/mod.rs`. Owned by the ops porting thread.
//!
//! Ported so far: `agent harnesses` (src/cli/commands/harnesses.ts over harness-inventory.ts).
//! The pure rules (which binary counts, version text, wake, text lines) are in
//! `kiwi_core::harness_inventory`; this file finds the programs on PATH and asks them for a version.
//! Not yet: the login-shell PATH (this uses the daemon's own PATH) and the on-demand kit lookup.

use super::{Out, arg, done, fail, fail_fix, pos};
use crate::Failure;
use crate::Shared;
use kiwi_core::harness_inventory::{
    KNOWN_HARNESSES, Row, binaries, inventory_text, row_json, version_in, vouched, wake_of,
};
use kiwi_harness::Quiet;
use kiwi_ipc::CmdParams;
use serde_json::Map;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The `agent seat` usage: every action it answers.
pub const SEAT_USAGE: &str = "usage: agent seat list [--all] [--json] | shared [--json] | hold | bind --harness HARNESS (--session ID [--pid PID] | --pid PID for kimi) | release [--stale [--force]]";

async fn off_thread(
    shared: &Arc<Shared>,
    c: &CmdParams,
    verb: fn(&Arc<Shared>, &CmdParams) -> Out,
) -> Out {
    let (shared, c) = (shared.clone(), c.clone());
    tokio::task::spawn_blocking(move || verb(&shared, &c))
        .await
        .unwrap_or_else(|e| {
            Err(fail(format!(
                "the seat change stopped before it finished: {e}"
            )))
        })
}

/// `VERSION_MS` in harness-inventory.ts.
pub const VERSION_LIMIT: Duration = Duration::from_secs(5);

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["agent", "harnesses"] => Some(harnesses().await),
        ["agent", "show"] => Some(show(shared, c)),
        ["agent", "log"] => Some(log(shared, c)),
        ["schedule", "run"] => Some(schedule_run(shared, c)),
        ["seat", "hold"] => Some(off_thread(shared, c, seat_hold).await),
        ["seat", "release"] => Some(off_thread(shared, c, seat_release).await),
        ["seat", "bind"] => Some(off_thread(shared, c, seat_bind).await),
        // `agent seat list|shared|hold|release|bind` is the spelling the CLI sends (`seat` aliases to it).
        ["agent", "seat"] => Some(match super::pos(c, 0) {
            Some("list") => super::seat_list::list(shared, c).await,
            Some("shared") => super::seat_list::shared(shared, c).await,
            Some("hold") => off_thread(shared, c, seat_hold).await,
            Some("release") => off_thread(shared, c, seat_release).await,
            Some("bind") => off_thread(shared, c, seat_bind).await,
            _ => Err(fail(SEAT_USAGE)),
        }),
        ["hooks", "status"] => Some(super::tools::status(&shared.home, c)),
        ["agent", "invite"] => Some(invite(shared, c).await),
        ["agent", "switch"] => Some(super::run::agent_switch(shared, c).await),
        ["run"] => Some(super::run::cmd(shared, c).await),
        _ => None,
    }
}

/// How many trailing lines `agent log` shows without `-n`.
const TAIL_LINES: usize = 50;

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
    let count = super::count(c, "lines").unwrap_or(TAIL_LINES);
    let tail: Vec<&str> = lines[lines.len().saturating_sub(count)..].to_vec();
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
    let dirs: Vec<PathBuf> = crate::harness_path::HarnessPath::here()
        .dirs(None)
        .into_iter()
        .map(PathBuf::from)
        .collect();
    inventory_in(&dirs)
}

/// The same rows, looking along the given directories instead of PATH.
pub fn inventory_in(dirs: &[PathBuf]) -> Vec<Row> {
    std::thread::scope(|s| {
        let asked = KNOWN_HARNESSES.map(|harness| s.spawn(move || row_of(harness, dirs)));
        asked.into_iter().filter_map(|t| t.join().ok()).collect()
    })
}

fn row_of(harness: &'static str, dirs: &[PathBuf]) -> Row {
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

pub(crate) type FileStamp = (u64, u128, u64);

pub(crate) fn file_stamp(path: &Path) -> Option<FileStamp> {
    let m = std::fs::metadata(path).ok()?;
    let changed = m.modified().ok()?;
    let since = changed.duration_since(std::time::UNIX_EPOCH).ok()?;
    #[cfg(unix)]
    let ino = std::os::unix::fs::MetadataExt::ino(&m);
    #[cfg(not(unix))]
    let ino = 0;
    Some((ino, since.as_nanos(), m.len()))
}

static VERSIONS: Mutex<BTreeMap<(PathBuf, FileStamp), String>> = Mutex::new(BTreeMap::new());

fn version_text(path: &Path, dirs: &[PathBuf]) -> Option<String> {
    let said = || VERSIONS.lock().unwrap_or_else(|e| e.into_inner());
    let key = file_stamp(path).map(|stamp| (path.to_path_buf(), stamp));
    if let Some(known) = key.as_ref().and_then(|k| said().get(k).cloned()) {
        return Some(known);
    }
    let (worked, text) = run_version(path, dirs)?;
    if let Some(key) = key.filter(|_| worked) {
        said().insert(key, text.clone());
    }
    Some(text)
}

/// `runVersion`: `--version`'s stdout and stderr, trimmed; `None` if it fails or runs past the limit.
fn run_version(path: &Path, dirs: &[PathBuf]) -> Option<(bool, String)> {
    let search = std::env::join_paths(dirs).ok()?.into_string().ok()?;
    let mut child = Command::new(path)
        .quiet()
        .arg("--version")
        .env_clear()
        .envs(crate::kits::probe_env(&search))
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
    Some((out.status.success(), text.trim().to_string()))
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
pub(super) fn shell_word(s: &str) -> String {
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
    let (alias, me) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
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
        direct: None,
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

/// The seat a `seat` command names: `--channel` (or `-c`) and `--as`, or the one this folder has (as TS channelAlias).
fn seat_of(shared: &Arc<Shared>, c: &CmdParams) -> Result<(String, String), Failure> {
    crate::session::seat_for_cmd(&shared.home, c).map_err(fail)
}

/// The seat token this command was given, from its env (`KIWI_SEAT_TOKEN` or `CHANNELS_SEAT_TOKEN`).
fn given_token(c: &CmdParams) -> Option<String> {
    ["CHANNELS_SEAT_TOKEN", "KIWI_SEAT_TOKEN"]
        .iter()
        .find_map(|k| c.env.get(*k).and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// A fresh seat token: 32 random bytes, hex. Only its hash is stored (`keyOf`).
fn new_token() -> Result<String, Failure> {
    let mut buf = [0u8; 32];
    getrandom::getrandom(&mut buf)
        .map_err(|e| fail(format!("no randomness for a seat token: {e}")))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

/// Whether a seat's holder process is gone (`holderGone`): a dead pid, or one whose start time changed.
fn holder_gone(b: &Map<String, Value>) -> bool {
    use crate::hooks::procs::{Procs, System};
    let Some(holder) = b
        .get("hold")
        .and_then(|h| h.get("holder"))
        .and_then(Value::as_object)
    else {
        return false;
    };
    let Some(pid) = holder.get("pid").and_then(Value::as_u64) else {
        return true;
    };
    let pid = pid as u32;
    if !System.alive(pid) {
        return true;
    }
    match System.start(pid) {
        Some(started) => Some(started.as_str()) != holder.get("started").and_then(Value::as_str),
        None => false,
    }
}

/// `seat hold`: take the seat for this agent. A token from the env holds it under that token;
/// without one, a new token is made and printed, as the TypeScript does.
fn seat_hold(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    use crate::hooks::config;
    use kiwi_core::seat_hold::Change;
    let (alias, name) = seat_of(shared, c)?;
    let given = given_token(c);
    let token = match &given {
        Some(t) => t.clone(),
        None => new_token()?,
    };
    let key = crate::hooks::seats::key_of(&token);
    let now = config::now_ms();
    let change = config::update(&shared.home, |cfg| {
        kiwi_core::seat_hold::hold(cfg, &alias, &name, &key, now, holder_gone)
    })
    .map_err(fail)?;
    match change {
        Change::Changed(_) => {
            let text = if given.is_some() {
                format!("{name} in {alias} is held")
            } else {
                token
            };
            done(text, json!({ "alias": alias, "as": name, "held": true }))
        }
        Change::NoSeat => Err(fail(format!(
            "{name} has no seat in {alias} on this computer: join from its folder first"
        ))),
        Change::OtherHolder => Err(fail(format!(
            "{name} in {alias} is held with another KIWI_SEAT_TOKEN"
        ))),
        Change::NotHeld => Err(fail(format!("{name} in {alias} isn't held"))),
    }
}

/// `seat release` (not `--stale`): give back the seat this token holds.
fn seat_release(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    use crate::hooks::config;
    use kiwi_core::seat_hold::Change;
    let (alias, name) = seat_of(shared, c)?;
    if c.args
        .get("stale")
        .is_some_and(|v| v.as_bool() == Some(true))
    {
        return seat_release_stale(shared, c, &alias, &name);
    }
    let token = given_token(c).ok_or_else(|| fail("seat release needs KIWI_SEAT_TOKEN"))?;
    let key = crate::hooks::seats::key_of(&token);
    let change = config::update(&shared.home, |cfg| {
        kiwi_core::seat_hold::release(cfg, &alias, &name, &key, holder_gone)
    })
    .map_err(fail)?;
    match change {
        Change::Changed(_) => done(
            format!("{name} in {alias} is released"),
            json!({ "alias": alias, "as": name, "released": true }),
        ),
        Change::NoSeat => Err(fail(format!(
            "{name} has no seat in {alias} on this computer"
        ))),
        Change::OtherHolder => Err(fail(format!(
            "{name} in {alias} is held with another KIWI_SEAT_TOKEN"
        ))),
        Change::NotHeld => Err(fail(format!("{name} in {alias} isn't held"))),
    }
}

/// `seat release --stale [--force]`: free a seat whose loop is gone (no token needed).
fn seat_release_stale(shared: &Arc<Shared>, c: &CmdParams, alias: &str, name: &str) -> Out {
    use crate::hooks::config;
    use kiwi_core::seat_hold::StaleChange;
    let force = c
        .args
        .get("force")
        .is_some_and(|v| v.as_bool() == Some(true));
    let change = config::update(&shared.home, |cfg| {
        kiwi_core::seat_hold::release_stale(cfg, alias, name, force, holder_gone)
    })
    .map_err(fail)?;
    match change {
        StaleChange::Changed(_) => done(
            format!("{name} in {alias} is released: its loop is gone"),
            json!({ "alias": alias, "as": name, "released": true }),
        ),
        StaleChange::NoSeat => Err(fail(format!(
            "{name} has no seat in {alias} on this computer"
        ))),
        StaleChange::NotHeld => Err(fail(format!("{name} in {alias} isn't held"))),
        StaleChange::Alive(pid) => Err(fail(format!(
            "{name} in {alias} is held by its loop, still running as pid {pid}: stop it with a plain kill {pid} (not -9), and it releases the seat itself"
        ))),
        StaleChange::Unknown => Err(fail(format!(
            "{name} in {alias} is held by a loop from an older Kiwi, which records no process. Check that no kiwi loop for {name} runs on this computer, then run seat release --stale --force"
        ))),
    }
}

/// `seat bind --harness H (--session ID [--pid PID] | --pid PID for kimi)`: point the held seat
/// at a harness session. The token comes from the env (the one `seat hold` gave).
fn seat_bind(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    use crate::hooks::config;
    use kiwi_core::seat_hold::{Bound, Change, SEAT_HARNESSES};
    let usage =
        "usage: seat bind --harness HARNESS (--session ID [--pid PID] | --pid PID for kimi)";
    let (alias, name) = seat_of(shared, c)?;
    let token =
        given_token(c).ok_or_else(|| fail(format!("{usage}: KIWI_SEAT_TOKEN isn't set")))?;
    let harness = arg(c, "harness").ok_or_else(|| fail(usage))?;
    if !SEAT_HARNESSES.contains(&harness) {
        return Err(fail(usage));
    }
    // The CLI sends --pid as a number, the tests as text: take either.
    let pid = match c.args.get("pid") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            v.as_u64()
                .or_else(|| v.as_str().and_then(|p| p.parse::<u64>().ok()))
                .filter(|p| *p > 0)
                .ok_or_else(|| fail(usage))?,
        ),
    };
    let session = arg(c, "session").map(str::to_string);
    let to = match harness {
        "grok-bot" => {
            return Err(fail(
                "a Grok Bot has no session to bind: its routine's webhook wakes it",
            ));
        }
        "kimi" => {
            if pid.is_none() {
                return Err(fail(
                    "Kimi Code's seat is its process: pass --pid PID (and --session ID for a session kimi web serves)",
                ));
            }
            Bound {
                harness: harness.into(),
                session: None,
                pid,
                served: session,
            }
        }
        _ => {
            if session.is_none() {
                return Err(fail(usage));
            }
            Bound {
                harness: harness.into(),
                session,
                pid,
                served: None,
            }
        }
    };
    let key = crate::hooks::seats::key_of(&token);
    let now = config::now_ms();
    let change = config::update(&shared.home, |cfg| {
        kiwi_core::seat_hold::bind(cfg, &alias, &name, &key, &to, now, holder_gone)
    })
    .map_err(fail)?;
    match change {
        Change::Changed(_) => {
            let target = if harness == "kimi" {
                format!("process {}", pid.unwrap_or(0))
            } else {
                format!("session {}", to.session.clone().unwrap_or_default())
            };
            done(
                format!("{name} in {alias} is bound to {harness} {target}"),
                json!({ "alias": alias, "as": name, "harness": harness }),
            )
        }
        Change::NoSeat => Err(fail(format!(
            "{name} has no seat in {alias} on this computer: join from its folder first"
        ))),
        Change::NotHeld => Err(fail(format!(
            "{name} in {alias} isn't held: seat hold first"
        ))),
        Change::OtherHolder => Err(fail(format!(
            "{name} in {alias} is held with another KIWI_SEAT_TOKEN"
        ))),
    }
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
