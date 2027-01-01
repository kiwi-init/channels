use super::join::{canonical_harness, env_of};
use super::spawn::{find_harness, forwarded_extra_env, new_token};
use super::{Out, arg, done, fail, pos};
use crate::agent::{AgentHandle, AgentSpec, Ctl, SeatSpec};
use crate::hooks::config;
use crate::hooks::procs::{Env, Procs, System, alive_off_thread, start_off_thread};
use crate::hooks::seats;
use crate::keys::ProtoKeys;
use crate::loops::has_a_loop;
use crate::seat_turns::{Stop, Turn};
use crate::session::card::Detected;
use crate::store::{AgentRow, now_ms};
use crate::{Failure, Shared};
use kiwi_core::finished::{STOPPED, ended_key};
use kiwi_core::spawn_harnesses::{is_spawn_harness, spawn_harness_flag, spawn_harness_words};
use kiwi_harness::HarnessKind;
use kiwi_harness::Quiet;
use kiwi_ipc::CmdParams;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};

const STOP_WAIT: Duration = Duration::from_secs(15);

fn usage() -> String {
    format!(
        "usage: kiwi run [--harness {}] [--model ID] [--effort LEVEL] (from the seat's folder) · kiwi run --revive · kiwi run --stop · kiwi run --switch HARNESS [--model ID]",
        spawn_harness_flag()
    )
}

#[derive(Clone, Debug)]
struct RunnerEntry {
    alias: String,
    as_: String,
    dir: String,
    harness: String,
    model: Option<String>,
    effort: Option<String>,
    session: Option<String>,
}

fn runners_path(home: &Path) -> PathBuf {
    home.join("agents").join("runners.json")
}

/// The agents a person stopped here, so starting one again finds its folder.
fn stopped_path(home: &Path) -> PathBuf {
    home.join("agents").join("stopped.json")
}

/// The agents that run again while the note of their end couldn't be removed yet.
fn uncleared_path(home: &Path) -> PathBuf {
    home.join("agents").join("uncleared.json")
}

fn claim_path(home: &Path, alias: &str, name: &str) -> PathBuf {
    home.join("agents")
        .join("starting")
        .join(format!("{alias}--{name}"))
}

fn read_runners(home: &Path) -> Vec<RunnerEntry> {
    let Ok(raw) = std::fs::read_to_string(runners_path(home)) else {
        return Vec::new();
    };
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    items
        .into_iter()
        .filter_map(|v| {
            let o = v.as_object()?;
            let alias = o.get("alias")?.as_str()?.to_string();
            let as_ = o.get("as")?.as_str()?.to_string();
            let dir = o.get("dir")?.as_str()?.to_string();
            let harness = o.get("harness")?.as_str()?.to_string();
            if !is_spawn_harness(&harness) {
                return None;
            }
            Some(RunnerEntry {
                alias,
                as_,
                dir,
                harness,
                model: o.get("model").and_then(Value::as_str).map(str::to_string),
                effort: o.get("effort").and_then(Value::as_str).map(str::to_string),
                session: o.get("session").and_then(Value::as_str).map(str::to_string),
            })
        })
        .collect()
}

fn write_list(path: &Path, list: &[Value]) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string_pretty(list) {
        let _ = crate::paths::write_private(path, format!("{text}\n").as_bytes());
    }
}

fn read_list(path: &Path) -> Vec<Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<Value>>(&raw).ok())
        .unwrap_or_default()
}

fn is_seat(v: &Value, alias: &str, name: &str) -> bool {
    v.get("alias").and_then(Value::as_str) == Some(alias)
        && v.get("as").and_then(Value::as_str) == Some(name)
}

fn drop_seat(path: &Path, alias: &str, name: &str) {
    let mut list = read_list(path);
    let before = list.len();
    list.retain(|v| !is_seat(v, alias, name));
    if list.len() != before {
        write_list(path, &list);
    }
}

pub(super) fn forget_runner(home: &Path, alias: &str, name: &str) {
    drop_seat(&runners_path(home), alias, name);
}

fn put_seat(path: &Path, alias: &str, name: &str, entry: Value) {
    let mut list = read_list(path);
    list.retain(|v| !is_seat(v, alias, name));
    list.push(entry);
    write_list(path, &list);
}

/// An agent that ended for good on this computer: nothing here starts it again by itself, and
/// a start still under way gives way. Says whether a person had stopped it before.
pub(crate) fn forget_for_good(shared: &Shared, alias: &str, name: &str) -> (Turn, bool) {
    let home = &shared.home;
    let stop = shared.turns.stop(alias, name, || {
        let was_stopped = read_list(&stopped_path(home))
            .iter()
            .any(|v| is_seat(v, alias, name));
        for path in [runners_path(home), stopped_path(home), uncleared_path(home)] {
            drop_seat(&path, alias, name);
        }
        was_stopped
    });
    clear_claim(home, alias, name);
    shared.store.drop_waits(alias, Some(name));
    (stop.turn, stop.forgot)
}

/// An agent that left its channel: nothing here starts it again, and the one that runs stops
/// once the turn it is in is over.
pub(crate) fn left_for_good(shared: &Shared, alias: &str, name: &str) {
    forget_for_good(shared, alias, name);
    let running = shared.agent(alias, name);
    shared.close_seat(alias, name);
    if let Some(h) = running {
        h.tell(Ctl::Stop);
    }
}

fn room_of(home: &Path, alias: &str) -> Option<String> {
    let cfg = config::load(home).ok()?;
    config::channel(&cfg, alias)?
        .get("roomId")?
        .as_str()
        .map(str::to_string)
}

/// What tells a folder's project from another one later put at the same path: the first
/// commit of its repository.
fn project_of(dir: &Path) -> String {
    let git = |args: &[&str]| {
        std::process::Command::new("git")
            .quiet()
            .arg("-C")
            .arg(dir)
            .args(args)
            .stdin(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    };
    if git(&["rev-parse", "--git-dir"]).is_none() {
        return "no repository".into();
    }
    git(&["rev-list", "--max-parents=0", "HEAD"])
        .and_then(|roots| roots.lines().last().map(str::to_string))
        .unwrap_or_else(|| "no commits".into())
}

async fn keep_stopped(
    shared: &Arc<Shared>,
    alias: &str,
    name: &str,
    ran: (PathBuf, Option<PathBuf>),
    turn: Turn,
) {
    let (shared, alias, name) = (shared.clone(), alias.to_string(), name.to_string());
    let _ = crate::codex_queue::on_blocking_pool(move || {
        let (dir, worktree) = ran;
        let entry = json!({
            "alias": alias, "as": name, "dir": dir, "worktree": worktree,
            "room": room_of(&shared.home, &alias), "project": project_of(&dir), "at": now_ms(),
        });
        shared.turns.if_last(&alias, &name, turn, || {
            put_seat(&stopped_path(&shared.home), &alias, &name, entry);
        });
    })
    .await;
}

/// Where an agent a person stopped here ran, if that is still the same channel and project.
fn stopped_in(
    home: &Path,
    alias: &str,
    name: &str,
) -> Result<Option<(PathBuf, Option<PathBuf>)>, String> {
    let list = read_list(&stopped_path(home));
    let Some(was) = list.iter().find(|v| is_seat(v, alias, name)) else {
        return Ok(None);
    };
    let text = |k: &str| was.get(k).and_then(Value::as_str);
    let Some(dir) = text("dir").map(PathBuf::from) else {
        return Ok(None);
    };
    let why = if text("room").is_none() || text("room") != room_of(home, alias).as_deref() {
        format!("it was stopped in another channel that was called {alias}")
    } else if !dir.exists() {
        format!("its folder {} isn't there any more", dir.display())
    } else if text("project") != Some(project_of(&dir).as_str()) {
        format!("its folder {} holds another project now", dir.display())
    } else {
        return Ok(Some((dir, text("worktree").map(PathBuf::from))));
    };
    Err(format!(
        "{name} in {alias} can't start again from here: {why}. Start it from the right folder with `kiwi run -c {alias} --as {name}`"
    ))
}

/// Where an agent runs on this computer: its folder and, when Kiwi made one for it, its
/// worktree.
fn runs_in(shared: &Shared, alias: &str, name: &str) -> Option<(PathBuf, Option<PathBuf>)> {
    let row = shared.store.agents().ok().and_then(|rows| {
        rows.into_iter()
            .find(|r| r.channel == alias && r.agent == name && r.harness != "none")
    });
    let tree = row
        .as_ref()
        .and_then(|r| r.worktree.as_ref())
        .map(PathBuf::from);
    if let Some(e) = read_runners(&shared.home)
        .into_iter()
        .find(|e| e.alias == alias && e.as_ == name)
    {
        return Some((PathBuf::from(e.dir), tree));
    }
    row.map(|row| (PathBuf::from(row.dir), tree))
}

fn keep_runner(home: &Path, entry: &RunnerEntry) {
    let mut list = read_list(&runners_path(home));
    let existing_session = list.iter().find_map(|v| {
        let o = v.as_object()?;
        if o.get("alias")?.as_str()? == entry.alias
            && o.get("as")?.as_str()? == entry.as_
            && o.get("harness")?.as_str()? == entry.harness
            && o.get("dir")?.as_str()? == entry.dir
        {
            o.get("session")?.as_str().map(str::to_string)
        } else {
            None
        }
    });
    list.retain(|v| {
        v.as_object().is_none_or(|o| {
            !(o.get("alias").and_then(Value::as_str) == Some(entry.alias.as_str())
                && o.get("as").and_then(Value::as_str) == Some(entry.as_.as_str()))
        })
    });
    let mut obj = Map::new();
    obj.insert("alias".into(), json!(entry.alias));
    obj.insert("as".into(), json!(entry.as_));
    obj.insert("dir".into(), json!(entry.dir));
    obj.insert("harness".into(), json!(entry.harness));
    if let Some(m) = entry
        .model
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default")
    {
        obj.insert("model".into(), json!(m));
    }
    if let Some(e) = entry.effort.as_deref().filter(|e| !e.is_empty()) {
        obj.insert("effort".into(), json!(e));
    }
    if let Some(s) = entry.session.clone().or(existing_session) {
        obj.insert("session".into(), json!(s));
    }
    obj.insert("at".into(), json!(now_ms()));
    list.push(Value::Object(obj));
    write_list(&runners_path(home), &list);
}

pub(crate) fn clear_claim(home: &Path, alias: &str, name: &str) {
    let _ = std::fs::remove_file(claim_path(home, alias, name));
}

fn holder_gone(hold: &Value) -> bool {
    let Some(holder) = hold.get("holder").and_then(Value::as_object) else {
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

async fn runner_pid_off_thread(
    home: &Path,
    alias: &str,
    name: &str,
) -> Result<Option<u32>, String> {
    let (home, alias, name) = (home.to_path_buf(), alias.to_string(), name.to_string());
    crate::codex_queue::on_blocking_pool(move || runner_pid_in_config(&home, &alias, &name)).await
}

fn runner_pid_in_config(home: &Path, alias: &str, name: &str) -> Option<u32> {
    let cfg = config::load(home).ok()?;
    let bindings = cfg.get("bindings").and_then(Value::as_object)?;
    for dir in bindings.keys() {
        for b in config::seats_at(&cfg, dir) {
            if config::alias(&b) != alias || config::agent(&b) != name {
                continue;
            }
            if b.get("runner").and_then(Value::as_bool) != Some(true) {
                continue;
            }
            let Some(hold) = b.get("hold") else {
                continue;
            };
            if holder_gone(hold) {
                continue;
            }
            if let Some(pid) = hold
                .get("holder")
                .and_then(|h| h.get("pid"))
                .and_then(Value::as_u64)
            {
                return Some(pid as u32);
            }
        }
    }
    None
}

/// `wanted` is asked while nobody else can take or give back a hold.
async fn seat_hold_cleared(
    home: &Path,
    alias: &str,
    name: &str,
    wanted: impl FnOnce() -> bool + Send + 'static,
) -> bool {
    let (home, alias, name) = (home.to_path_buf(), alias.to_string(), name.to_string());
    crate::codex_queue::on_blocking_pool(move || clear_seat_hold(&home, &alias, &name, wanted))
        .await
        .is_ok()
}

fn clear_seat_hold(home: &Path, alias: &str, name: &str, wanted: impl FnOnce() -> bool) {
    let _ = config::update(home, |cfg| {
        if !wanted() {
            return;
        }
        let dirs: Vec<String> = cfg
            .get("bindings")
            .and_then(Value::as_object)
            .map(|b| b.keys().cloned().collect())
            .unwrap_or_default();
        for dir in dirs {
            let mut at = config::seats_at(cfg, &dir);
            let mut changed = false;
            for b in &mut at {
                if config::alias(b) == alias && config::agent(b) == name {
                    if b.remove("hold").is_some() {
                        changed = true;
                    }
                    if b.remove("runner").is_some() {
                        changed = true;
                    }
                }
            }
            if changed {
                config::store(cfg, &dir, at);
            }
        }
    });
}

#[allow(clippy::too_many_arguments)]
async fn bind_seat_hold_for(
    shared: &Arc<Shared>,
    turn: Turn,
    alias: &str,
    name: &str,
    dir: &Path,
    harness: &str,
    model: Option<&str>,
    token: &str,
) -> Result<bool, String> {
    let dir_str = dir.to_string_lossy().into_owned();
    let key = seats::key_of(token);
    let now = now_ms();
    let pid = std::process::id();
    let started = start_off_thread(pid).await?;
    let mut holder = Map::new();
    holder.insert("pid".into(), json!(pid));
    if let Some(st) = started {
        holder.insert("started".into(), json!(st));
    }
    let hold = json!({
        "key": key,
        "at": now,
        "holder": Value::Object(holder),
    });
    let (shared, alias, name, harness) = (
        shared.clone(),
        alias.to_string(),
        name.to_string(),
        harness.to_string(),
    );
    let model = model.map(str::to_string);
    crate::codex_queue::on_blocking_pool(move || {
        config::update(&shared.home, |cfg| {
            if shared.loops.is_running(&alias, &name) {
                return false;
            }
            if !shared.turns.is_last(&alias, &name, turn) {
                return true;
            }
            let mut at = config::seats_at(cfg, &dir_str);
            at.retain(|b| !(config::alias(b) == alias && config::agent(b) == name));
            let mut seat = Map::new();
            seat.insert("alias".into(), json!(alias));
            seat.insert("as".into(), json!(name));
            seat.insert("harness".into(), json!(harness));
            if let Some(m) = model
                .as_deref()
                .filter(|m| !m.is_empty() && *m != "default")
            {
                seat.insert("model".into(), json!(m));
            }
            seat.insert("runner".into(), json!(true));
            seat.insert("hold".into(), hold);
            seat.insert("at".into(), json!(now));
            seat.insert("seen".into(), json!(now));
            at.push(seat);
            config::store(cfg, &dir_str, at);
            true
        })
    })
    .await
    .map(|bound| bound != Ok(false))
}

pub(crate) async fn unmark_gone(home: &Path, row: &AgentRow) {
    let (home, row) = (home.to_path_buf(), row.clone());
    let _ = crate::codex_queue::on_blocking_pool(move || {
        config::update(&home, |cfg| {
            let mut at = config::seats_at(cfg, &row.dir);
            let mut changed = false;
            for b in &mut at {
                if config::alias(b) == row.channel
                    && config::agent(b) == row.agent
                    && b.get("runner").and_then(Value::as_bool) == Some(true)
                {
                    b.remove("runner");
                    b.remove("hold");
                    changed = true;
                }
            }
            if changed {
                config::store(cfg, &row.dir, at);
            }
        })
    })
    .await;
}

fn room_of_code(code: &str) -> Result<String, Failure> {
    let jc = kiwi_proto::crypto::decode_join_code(code.trim()).ok_or_else(|| {
        fail(format!(
            "{}: --code takes the project's join code (mc2-…)",
            usage()
        ))
    })?;
    Ok(jc.room_id)
}

fn alias_of_room(home: &Path, room: &str) -> Result<Option<String>, Failure> {
    let cfg = config::load(home).map_err(fail)?;
    let channels = cfg.get("channels").and_then(Value::as_object);
    Ok(channels.and_then(|map| {
        map.iter().find_map(|(a, ch)| {
            (ch.get("roomId").and_then(Value::as_str) == Some(room)).then(|| a.clone())
        })
    }))
}

fn not_joined_here() -> Failure {
    fail("that join code is to a channel this computer hasn't joined")
}

fn has_identity(home: &Path, room_id: &str, name: &str) -> bool {
    let keys = ProtoKeys {
        home: home.to_path_buf(),
    };
    let here = |cfg| crate::session::people::left_here(&cfg, home, room_id, name).is_none();
    keys.identity(room_id, name).is_some() && config::load(home).is_ok_and(here)
}

pub(crate) async fn resolve_seat_off_thread(
    shared: &Arc<Shared>,
    c: &CmdParams,
    explicit_as: Option<&str>,
    code_flag: &'static str,
) -> Result<(String, String), Failure> {
    let (shared, c) = (shared.clone(), c.clone());
    let explicit_as = explicit_as.map(str::to_string);
    crate::codex_queue::on_blocking_pool(move || {
        resolve_seat(&shared, &c, explicit_as.as_deref(), code_flag)
    })
    .await
    .unwrap_or_else(|e| {
        Err(fail(format!(
            "couldn't read which seat this command speaks for ({e}): run it again"
        )))
    })
}

pub(crate) fn resolve_seat(
    shared: &Arc<Shared>,
    c: &CmdParams,
    explicit_as: Option<&str>,
    code_flag: &str,
) -> Result<(String, String), Failure> {
    if let Some(code) = arg(c, "code") {
        let name = explicit_as.or_else(|| arg(c, "as")).ok_or_else(|| {
            fail(format!(
                "{}: kiwi run {code_flag} --code CODE needs --as HANDLE",
                usage()
            ))
        })?;
        let room = room_of_code(code)?;
        let alias = alias_of_room(&shared.home, &room)?.ok_or_else(not_joined_here)?;
        let cfg = config::load(&shared.home).map_err(fail)?;
        if let Some(left) = crate::session::people::left_here(&cfg, &shared.home, &room, name) {
            return Err(fail(left));
        }
        return Ok((alias, name.to_string()));
    }
    let cfg = config::load(&shared.home).map_err(fail)?;
    let mut args = c.args.clone();
    if let Some(name) = explicit_as {
        if !args
            .get("as")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            args.insert("as".into(), json!(name));
        }
    }
    let given_ch = arg(c, "channel").or_else(|| arg(c, "c")).or_else(|| {
        ["CHANNELS_CHANNEL", "KIWI_CHANNEL"]
            .iter()
            .find_map(|k| c.env.get(*k).and_then(Value::as_str))
            .filter(|s| !s.is_empty())
    });
    if let Some(ch) = given_ch {
        if config::channel(&cfg, ch).is_none() {
            return Err(fail(format!(
                "unknown channel \"{ch}\" (see: kiwi channels)"
            )));
        }
    }
    let given_as = args
        .get("as")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            ["CHANNELS_AS", "KIWI_AS"]
                .iter()
                .find_map(|k| c.env.get(*k).and_then(Value::as_str))
                .filter(|s| !s.is_empty())
        });

    let resolved = match crate::session::seat_for(&shared.home, &args, &c.env, &c.cwd) {
        Ok(pair) => pair,
        Err(err) => {
            if let Some(ch) = given_ch {
                if let Some(name) = given_as.or_else(|| {
                    config::channel(&cfg, ch)
                        .and_then(|v| v.get("as"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                }) {
                    (ch.to_string(), name.to_string())
                } else {
                    return Err(fail(err));
                }
            } else if let Some(name) = explicit_as {
                let mut channels: Vec<String> = read_runners(&shared.home)
                    .into_iter()
                    .filter(|r| r.as_ == name)
                    .map(|r| r.alias)
                    .collect();
                if channels.is_empty() {
                    if let Ok(rows) = shared.store.agents() {
                        channels.extend(
                            rows.into_iter()
                                .filter(|r| r.agent == name && r.harness != "none")
                                .map(|r| r.channel),
                        );
                    }
                }
                channels.sort();
                channels.dedup();
                if channels.len() == 1 {
                    (channels.remove(0), name.to_string())
                } else {
                    return Err(fail(err));
                }
            } else {
                let sole = cfg
                    .get("channels")
                    .and_then(Value::as_object)
                    .filter(|m| m.len() == 1)
                    .and_then(|m| m.iter().next());
                if let Some((alias, ch)) = sole {
                    if let Some(name) = given_as.or_else(|| {
                        ch.get("as")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                    }) {
                        (alias.clone(), name.to_string())
                    } else {
                        return Err(fail(err));
                    }
                } else {
                    return Err(fail(err));
                }
            }
        }
    };

    let (alias, name) = resolved;
    let Some(ch) = config::channel(&cfg, &alias) else {
        return Err(fail(format!(
            "unknown channel \"{alias}\" (see: kiwi channels)"
        )));
    };
    let room_id = ch.get("roomId").and_then(Value::as_str).unwrap_or("");
    if let Some(left) = crate::session::people::left_here(&cfg, &shared.home, room_id, &name) {
        return Err(fail(left));
    }
    if room_id.is_empty() || !has_identity(&shared.home, room_id, &name) {
        return Err(fail(format!(
            "{name} has no key in \"{alias}\" on this machine"
        )));
    }
    Ok((alias, name))
}

#[cfg(unix)]
fn signal_external_runner(pid: u32) -> bool {
    let Some(p) = rustix::process::Pid::from_raw(pid as i32) else {
        return false;
    };
    rustix::process::kill_process(p, rustix::process::Signal::Term).is_ok()
}

#[cfg(not(unix))]
fn signal_external_runner(_pid: u32) -> bool {
    false
}

async fn stop_runner(shared: &Arc<Shared>, alias: &str, name: &str) -> (&'static str, Turn) {
    let stop = shared
        .turns
        .stop(alias, name, || take_away(shared, alias, name));
    let turn = stop.turn;
    (stop_running(shared, alias, name, stop).await, turn)
}

/// Everything here that would keep or start the agent. Returns the one that runs.
fn take_away(shared: &Shared, alias: &str, name: &str) -> Option<AgentHandle> {
    forget_runner(&shared.home, alias, name);
    drop_seat(&uncleared_path(&shared.home), alias, name);
    clear_claim(&shared.home, alias, name);
    let _ = shared.store.drop_agent(alias, name);
    let mut map = shared.agents.lock().unwrap();
    let key = (alias.to_string(), name.to_string());
    map.get(&key)
        .is_some_and(|h| h.spec.harness != "none")
        .then(|| map.remove(&key))
        .flatten()
}

async fn stop_running(
    shared: &Arc<Shared>,
    alias: &str,
    name: &str,
    stop: Stop<Option<AgentHandle>>,
) -> &'static str {
    let turn = stop.turn;
    let is_last = || shared.turns.is_last(alias, name, turn);
    let hold_cleared = || {
        let (mine, seat) = (shared.clone(), (alias.to_string(), name.to_string()));
        let wanted = move || mine.turns.is_last(&seat.0, &seat.1, turn);
        seat_hold_cleared(&shared.home, alias, name, wanted)
    };
    if let Some(handle) = stop.forgot {
        let deadline = Instant::now() + STOP_WAIT;
        let mut done = handle.done.clone();
        handle.tell(Ctl::Stop);
        while !*done.borrow() {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                break;
            }
            if tokio::time::timeout(rem, done.changed()).await.is_err() {
                break;
            }
        }
        let notify = shared.plugins.harness.ended_notify();
        while is_last() && shared.plugins.harness.is_live(alias, name) {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                break;
            }
            if let Some(ref n) = notify {
                let fut = n.notified();
                if !shared.plugins.harness.is_live(alias, name) {
                    break;
                }
                let wait = rem.min(Duration::from_millis(100));
                let _ = tokio::time::timeout(wait, fut).await;
            } else {
                tokio::time::sleep(rem.min(Duration::from_millis(50))).await;
            }
        }
        if !hold_cleared().await {
            return "stopping";
        }
        let runs_on = if is_last() {
            shared.plugins.harness.is_live(alias, name)
        } else {
            !*done.borrow()
        };
        return if runs_on { "stopping" } else { "stopped" };
    }

    let Ok(held) = runner_pid_off_thread(&shared.home, alias, name).await else {
        return "stopping";
    };
    let Some(pid) = held else {
        if !hold_cleared().await {
            return "stopping";
        }
        return if stop.was_starting {
            "stopped"
        } else {
            "not-running"
        };
    };
    if pid == std::process::id() {
        if !hold_cleared().await {
            return "stopping";
        }
        return "stopped";
    }

    if cfg!(windows) {
        let stop_file = shared
            .home
            .join("agents")
            .join("stop")
            .join(format!("{alias}--{name}"));
        if let Some(parent) = stop_file.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = crate::paths::write_private(&stop_file, b"now");
    } else if !signal_external_runner(pid) {
        if !hold_cleared().await {
            return "stopping";
        }
        return "stopped";
    }

    let deadline = Instant::now() + STOP_WAIT;
    while alive_off_thread(pid).await && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !alive_off_thread(pid).await && hold_cleared().await {
        "stopped"
    } else {
        "stopping"
    }
}

struct StartRunner {
    turn: Turn,
    alias: String,
    name: String,
    dir: PathBuf,
    worktree: Option<PathBuf>,
    harness: String,
    model: Option<String>,
    effort: Option<String>,
    session: Option<String>,
    bin: PathBuf,
    caller_env: Env,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Started {
    Yes,
    /// Its folder, channel or key isn't here.
    NotHere,
    /// Someone stopped, ended or started it again while it was starting.
    Overtaken,
    HasALoop,
}

fn overtaken(name: &str, alias: &str) -> Failure {
    fail(format!(
        "{name} in {alias} didn't start: it was stopped or started again in the meantime"
    ))
}

fn refused_by_loop(shared: &Shared, alias: &str, name: &str, turn: Turn) -> Failure {
    shared.turns.if_last(alias, name, turn, || {
        forget_runner(&shared.home, alias, name);
    });
    has_a_loop(alias, name)
}

async fn start_runner_in_daemon(
    shared: &Arc<Shared>,
    req: StartRunner,
) -> Result<Started, Failure> {
    let (alias, name, turn) = (req.alias.clone(), req.name.clone(), req.turn);
    let started = start_in_turn(shared, req).await;
    shared.turns.settled(&alias, &name, turn);
    started
}

pub(super) async fn give_back_hold(home: &Path, alias: &str, name: &str, token: &str) {
    let key = seats::key_of(token);
    let (home, alias, name) = (home.to_path_buf(), alias.to_string(), name.to_string());
    let _ = crate::codex_queue::on_blocking_pool(move || {
        config::update(&home, |cfg| {
            kiwi_core::seat_hold::release(cfg, &alias, &name, &key, |_| false)
        })
    })
    .await;
}

async fn start_in_turn(shared: &Arc<Shared>, req: StartRunner) -> Result<Started, Failure> {
    let cfg = config::load(&shared.home).map_err(fail)?;
    let Some(ch) = config::channel(&cfg, &req.alias) else {
        return Ok(Started::NotHere);
    };
    let Some(room_id) = ch
        .get("roomId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        return Ok(Started::NotHere);
    };
    let Some(relay) = ch
        .get("relay")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        return Ok(Started::NotHere);
    };
    if !req.dir.exists() || !has_identity(&shared.home, &room_id, &req.name) {
        return Ok(Started::NotHere);
    }

    let clean_model = req
        .model
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default")
        .map(str::to_string);
    let token = new_token().map_err(fail)?;
    let bound = bind_seat_hold_for(
        shared,
        req.turn,
        &req.alias,
        &req.name,
        &req.dir,
        &req.harness,
        clean_model.as_deref(),
        &token,
    )
    .await
    .map_err(|e| fail(format!("couldn't hold the seat ({e})")))?;
    if !bound {
        return Ok(Started::HasALoop);
    }

    let canon = canonical_harness(Some(&req.harness));
    let detected = Detected::here(req.caller_env.clone(), Some(req.dir.clone()), canon).await;
    let given_card = kiwi_core::card::Given {
        model: clean_model.clone(),
        ..Default::default()
    };

    let still = || shared.turns.is_last(&req.alias, &req.name, req.turn);
    let mut uncleared = Some(Uncleared::UNREAD);
    let (head, lead, brief) = match shared.session(&req.alias, &req.name) {
        Some(seat) => {
            let mut s = seat.lock().await;
            s.look_again();
            let now = now_ms();
            let view = s.state(&shared.store, now).await;
            match view {
                Ok(v) => {
                    let scopes = v
                        .state
                        .members
                        .get(&req.name)
                        .map(|m| m.scopes.clone())
                        .unwrap_or_else(|| kiwi_core::scopes::SCOPES.to_vec());
                    if still() {
                        uncleared = clear_end(&mut s, shared, &v.state).await;
                    }
                    if still() && kiwi_core::scopes::can_post(&scopes) {
                        detected.refresh(shared, &mut s, given_card, None).await;
                    }
                    s.look_again();
                    let view = s.state(&shared.store, now_ms()).await.unwrap_or(v);
                    let messages = s.start_messages(&view.messages, &view.state).await;
                    let state = view.state;
                    let lead = state.lead.as_deref() == Some(req.name.as_str());
                    let mut brief = kiwi_core::brief::hosted_briefing(
                        &state,
                        &req.name,
                        &req.alias,
                        now_ms(),
                        kiwi_core::brief::Given {
                            first: None,
                            role: crate::cmds::spawn::role_here(
                                &shared.home,
                                &req.alias,
                                &req.name,
                            )
                            .as_deref(),
                            messages: Some(&messages),
                        },
                    );
                    Box::pin(crate::remote_ask::tell_lead(
                        shared,
                        &req.alias,
                        lead.then_some(&s.access),
                        &mut brief.text,
                    ))
                    .await;
                    let latest_head = s.head().await.unwrap_or(0);
                    (latest_head.max(0) as u64, lead, brief)
                }
                Err(_) => (
                    s.head().await.unwrap_or(0).max(0) as u64,
                    false,
                    format!(
                        "You're {} in \"{}\". Check `kiwi listen --now`.",
                        req.name, req.alias
                    )
                    .into(),
                ),
            }
        }
        None => (
            0,
            false,
            format!(
                "You're {} in \"{}\". Check `kiwi listen --now`.",
                req.name, req.alias
            )
            .into(),
        ),
    };

    let row = AgentRow {
        channel: req.alias.clone(),
        agent: req.name.clone(),
        dir: req.dir.to_string_lossy().into_owned(),
        harness: req.harness.clone(),
        model: clean_model.clone(),
        effort: req.effort.clone(),
        session: req.session.clone(),
        worktree: req
            .worktree
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        relay: Some(relay.clone()),
        room: Some(room_id.clone()),
        brief: Some(brief.text.clone()),
        at: now_ms(),
    };
    let spec = AgentSpec {
        channel: req.alias.clone(),
        agent: req.name.clone(),
        harness: req.harness,
        dir: req.dir,
        model: clean_model,
        effort: req.effort,
        seat: Some(SeatSpec {
            relay,
            room: room_id,
        }),
        session: req.session,
        worktree: req.worktree,
        brief: Some(brief.text.clone()),
        token: Some(token.clone()),
        path: req.caller_env.get("PATH").cloned(),
        bin: Some(req.bin),
        extra_env: forwarded_extra_env(&req.caller_env),
        headless: true,
        lead,
        initial_since: head,
    };
    let hosted = shared.turns.if_last(&req.alias, &req.name, req.turn, || {
        let _ = shared.store.put_agent(&row);
        drop_seat(&stopped_path(&shared.home), &req.alias, &req.name);
        keep_uncleared(&shared.home, &req.alias, &req.name, uncleared);
        shared.host_spec(&row, spec)
    });
    let Some(h) = hosted else {
        give_back_hold(&shared.home, &req.alias, &req.name, &token).await;
        return Ok(Started::Overtaken);
    };
    h.tell(Ctl::Brief(brief));
    Ok(Started::Yes)
}

/// The note of an agent's end that a start couldn't remove: where it stands in the log, if
/// the start could read that.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Uncleared {
    seq: Option<i64>,
}

impl Uncleared {
    pub(crate) const UNREAD: Uncleared = Uncleared { seq: None };
}

pub(super) fn keep_uncleared(home: &Path, alias: &str, name: &str, left: Option<Uncleared>) {
    let path = uncleared_path(home);
    match left {
        None => drop_seat(&path, alias, name),
        Some(left) => {
            crate::log(format!(
                "{name} in {alias}: couldn't clear the note of its end yet; it is tried again once its relay answers"
            ));
            put_seat(
                &path,
                alias,
                name,
                json!({ "alias": alias, "as": name, "seq": left.seq, "at": now_ms() }),
            );
        }
    }
}

pub(crate) async fn clear_end(
    s: &mut crate::session::state::Session,
    shared: &Shared,
    state: &kiwi_core::state::ChannelState,
) -> Option<Uncleared> {
    let name = s.me().to_string();
    let ended = ended_key(&name);
    let seq = state.facts.get(&ended)?.seq;
    s.del_fact(&shared.store, &ended).await.err()?;
    Some(Uncleared { seq: Some(seq) })
}

/// An agent that is started again is no longer ended or stopped.
pub(crate) async fn started_again(shared: &Arc<Shared>, alias: &str, name: &str, turn: Turn) {
    let mut left = Some(Uncleared::UNREAD);
    if let Some(seat) = shared.session(alias, name) {
        let mut s = seat.lock().await;
        let view = s.state(&shared.store, now_ms()).await;
        if !shared.turns.is_last(alias, name, turn) {
            return;
        }
        if let Ok(view) = view {
            left = clear_end(&mut s, shared, &view.state).await;
        }
    }
    shared.turns.if_last(alias, name, turn, || {
        drop_seat(&stopped_path(&shared.home), alias, name);
        keep_uncleared(&shared.home, alias, name, left);
    });
}

/// Tries again to remove the notes that a start couldn't, for each agent that runs and has
/// its relay back.
pub(crate) fn retry_uncleared(shared: &Arc<Shared>) {
    for entry in read_list(&uncleared_path(&shared.home)) {
        let text = |k: &str| entry.get(k).and_then(Value::as_str).map(str::to_string);
        let (Some(alias), Some(name)) = (text("alias"), text("as")) else {
            continue;
        };
        let runs = shared.agent(&alias, &name).is_some_and(|h| {
            h.spec.harness != "none" && h.state.lock().is_ok_and(|s| s.link == "open")
        });
        if runs {
            let shared = shared.clone();
            tokio::spawn(async move { clear_left(&shared, &alias, &name, &entry).await });
        }
    }
}

async fn clear_left(shared: &Arc<Shared>, alias: &str, name: &str, entry: &Value) {
    let Some(seat) = shared.session(alias, name) else {
        return;
    };
    let mut s = seat.lock().await;
    let path = uncleared_path(&shared.home);
    let wanted = || read_list(&path).contains(entry);
    if !wanted() {
        return;
    }
    s.look_again();
    let Ok(view) = s.state(&shared.store, now_ms()).await else {
        return;
    };
    if !wanted() {
        return;
    }
    let note = view.state.facts.get(&ended_key(name)).map(|f| f.seq);
    let same = entry
        .get("seq")
        .and_then(Value::as_i64)
        .is_none_or(|seq| note == Some(seq));
    if note.is_some() && same && clear_end(&mut s, shared, &view.state).await.is_some() {
        return;
    }
    let turns = &shared.turns;
    turns.while_quiet(alias, name, || {
        if wanted() {
            drop_seat(&path, alias, name);
        }
    });
}

/// Records why an agent no longer runs, so nobody takes it for one that stopped listening.
/// A start that came after `turn` keeps it from being recorded.
pub(crate) async fn note_end(shared: &Arc<Shared>, alias: &str, name: &str, why: &str, turn: Turn) {
    let Some(seat) = shared.session(alias, name) else {
        return;
    };
    let mut s = seat.lock().await;
    let Ok(view) = s.state(&shared.store, now_ms()).await else {
        return;
    };
    if !view.state.members.get(name).is_some_and(|m| m.active)
        || !shared.turns.is_last(alias, name, turn)
    {
        return;
    }
    if let Err(e) = s.set_fact(&shared.store, &ended_key(name), why, None).await {
        crate::log(format!(
            "{name} in {alias}: couldn't record its end: {}",
            e.text()
        ));
    }
}

#[derive(Debug)]
pub(crate) enum InRoom {
    NotJoined,
    BeforeItJoined,
    Overtaken { alias: String },
    Stopped { alias: String, how: &'static str },
}

/// Stops the agent of that name in the room, also one that still joins it.
pub(crate) async fn stop_in_room(
    shared: &Arc<Shared>,
    room: &str,
    name: &str,
) -> Result<InRoom, Failure> {
    let (called_off, asked) = shared.joining.call_off(room, name, || shared.turns.now());
    let (home, room) = (shared.home.clone(), room.to_string());
    let alias = crate::codex_queue::on_blocking_pool(move || alias_of_room(&home, &room))
        .await
        .map_err(|e| fail(format!("couldn't read this computer's channels ({e})")))??;
    let Some(alias) = alias else {
        return Ok(match called_off {
            true => InRoom::BeforeItJoined,
            false => InRoom::NotJoined,
        });
    };
    Ok(match stop_seat(shared, &alias, name, asked).await {
        None => InRoom::Overtaken { alias },
        Some("not-running") if called_off => InRoom::Stopped {
            alias,
            how: "stopped",
        },
        Some(how) => InRoom::Stopped { alias, how },
    })
}

/// `None` when somebody started the agent again after `asked`: that start goes on.
async fn stop_seat(
    shared: &Arc<Shared>,
    alias: &str,
    name: &str,
    asked: Turn,
) -> Option<&'static str> {
    let ran = runs_in(shared, alias, name);
    let stop = shared
        .turns
        .stop_asked_at(alias, name, asked, || take_away(shared, alias, name))?;
    let turn = stop.turn;
    let how = stop_running(shared, alias, name, stop).await;
    if how != "not-running" {
        if let Some(ran) = ran {
            keep_stopped(shared, alias, name, ran, turn).await;
        }
        note_end(shared, alias, name, STOPPED, turn).await;
    }
    Some(how)
}

async fn stop_one(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let newer = |name: &str, alias: &str| {
        fail(format!(
            "a newer start of {name} in {alias} took over, so it wasn't stopped: stop it again if you still want to"
        ))
    };
    let (alias, name, how) = if let Some(code) = arg(c, "code") {
        let Some(name) = arg(c, "as") else {
            return Err(fail(format!(
                "{}: kiwi run --stop --code CODE needs --as HANDLE",
                usage()
            )));
        };
        match stop_in_room(shared, &room_of_code(code)?, name).await? {
            InRoom::NotJoined => return Err(not_joined_here()),
            InRoom::BeforeItJoined => {
                return done(
                    format!("stopped {name} before it joined"),
                    json!({ "handle": name, "stopped": "stopped" }),
                );
            }
            InRoom::Overtaken { alias } => return Err(newer(name, &alias)),
            InRoom::Stopped { alias, how } => (alias, name.to_string(), how),
        }
    } else {
        let asked = shared.turns.now();
        let (alias, name) = resolve_seat_off_thread(shared, c, None, "--stop").await?;
        let how = stop_seat(shared, &alias, &name, asked).await;
        let how = how.ok_or_else(|| newer(&name, &alias))?;
        (alias, name, how)
    };
    let text = match how {
        "not-running" => format!("{name} in {alias} isn't running"),
        "stopped" => format!("stopped {name} in {alias}"),
        _ => format!("asked {name} in {alias} to stop; it's still finishing"),
    };
    done(
        text,
        json!({ "handle": name, "alias": alias, "stopped": how }),
    )
}

async fn switch_impl(
    shared: &Arc<Shared>,
    c: &CmdParams,
    harness: &str,
    explicit_as: Option<&str>,
) -> Out {
    if !is_spawn_harness(harness) {
        return Err(fail(format!(
            "{}: kiwi run --switch takes {}, not {}",
            usage(),
            spawn_harness_words(),
            if harness.is_empty() {
                "nothing"
            } else {
                harness
            }
        )));
    }
    if arg(c, "code").is_some() && explicit_as.is_none() && arg(c, "as").is_none() {
        return Err(fail(format!(
            "{}: kiwi run --switch --code CODE needs --as HANDLE",
            usage()
        )));
    }
    let (alias, name) = resolve_seat_off_thread(shared, c, explicit_as, "--switch").await?;
    let stored_row = shared.store.agents().ok().and_then(|rows| {
        rows.into_iter()
            .find(|r| r.channel == alias && r.agent == name && r.harness != "none")
    });
    let mut ran = runs_in(shared, &alias, &name);
    if ran.is_none() {
        let (home, alias, name) = (shared.home.clone(), alias.clone(), name.clone());
        ran = crate::codex_queue::on_blocking_pool(move || stopped_in(&home, &alias, &name))
            .await
            .and_then(|was| was)
            .map_err(fail)?;
    }
    let Some((dir, worktree)) = ran else {
        return Err(fail(format!(
            "{name} in {alias} isn't started by kiwi run on this computer, so it can't switch harness here"
        )));
    };
    if shared.loops.is_running(&alias, &name) {
        return Err(has_a_loop(&alias, &name));
    }
    let caller_env = env_of(c);
    let kind = HarnessKind::from_str(harness).map_err(fail)?;
    let bin = find_harness(kind, &caller_env, "isn't on your login shell's PATH")
        .await
        .map_err(fail)?;

    let (how, turn) = stop_runner(shared, &alias, &name).await;
    let model = arg(c, "model")
        .filter(|m| *m != "default")
        .map(str::to_string);
    let effort = arg(c, "effort").map(str::to_string);
    let goes_on = shared.turns.goes_on(&alias, &name, turn, || {
        keep_runner(
            &shared.home,
            &RunnerEntry {
                alias: alias.clone(),
                as_: name.clone(),
                dir: dir.to_string_lossy().into_owned(),
                harness: harness.to_string(),
                model: model.clone(),
                effort: effort.clone(),
                session: None,
            },
        );
    });
    if !goes_on {
        return Err(overtaken(&name, &alias));
    }

    let started = if how == "stopping" {
        shared.turns.settled(&alias, &name, turn);
        if let Some(mut row) = stored_row {
            row.harness = harness.to_string();
            row.model = model;
            row.effort = effort;
            row.session = None;
            row.at = now_ms();
            shared.turns.if_last(&alias, &name, turn, || {
                let _ = shared.store.put_agent(&row);
            });
        }
        false
    } else {
        let started = start_runner_in_daemon(
            shared,
            StartRunner {
                turn,
                alias: alias.clone(),
                name: name.clone(),
                dir,
                worktree,
                harness: harness.to_string(),
                model,
                effort,
                session: None,
                bin,
                caller_env,
            },
        )
        .await?;
        if started == Started::Overtaken {
            return Err(overtaken(&name, &alias));
        }
        if started == Started::HasALoop {
            return Err(refused_by_loop(shared, &alias, &name, turn));
        }
        started == Started::Yes
    };

    let text = if started {
        format!("{name} in {alias} now runs on {harness}")
    } else {
        format!("{name} in {alias} switches to {harness} once its turn ends")
    };
    done(
        text,
        json!({ "handle": name, "alias": alias, "harness": harness, "started": started }),
    )
}

async fn revive_all(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let cfg = config::load(&shared.home).unwrap_or_default();
    let caller_env = env_of(c);
    let mut started = Vec::new();
    let mut forgot = Vec::new();

    for e in read_runners(&shared.home) {
        let key = format!("{}/{}", e.alias, e.as_);
        let ch = config::channel(&cfg, &e.alias);
        let room_id = ch.and_then(|v| v.get("roomId")).and_then(Value::as_str);
        let dir = PathBuf::from(&e.dir);
        let valid = room_id.is_some_and(|r| has_identity(&shared.home, r, &e.as_)) && dir.exists();
        if !valid {
            forget_runner(&shared.home, &e.alias, &e.as_);
            clear_claim(&shared.home, &e.alias, &e.as_);
            forgot.push(key);
            continue;
        }
        let Ok(held_pid) = runner_pid_off_thread(&shared.home, &e.alias, &e.as_).await else {
            continue;
        };
        let external_live = held_pid.is_some_and(|p| p != std::process::id());
        let daemon_live = shared
            .agent(&e.alias, &e.as_)
            .is_some_and(|h| h.spec.harness != "none" && h.spec.headless)
            && (held_pid.is_some() || shared.plugins.harness.is_live(&e.alias, &e.as_));
        if external_live || daemon_live {
            continue;
        }
        let kind = match HarnessKind::from_str(&e.harness) {
            Ok(k) => k,
            Err(_) => continue,
        };
        let Ok(bin) = find_harness(kind, &caller_env, "isn't installed").await else {
            continue;
        };
        let worktree = shared.store.agents().ok().and_then(|rows| {
            rows.into_iter()
                .find(|r| r.channel == e.alias && r.agent == e.as_)
                .and_then(|r| r.worktree)
                .map(PathBuf::from)
        });
        let listed = || {
            read_runners(&shared.home)
                .iter()
                .any(|r| r.alias == e.alias && r.as_ == e.as_)
        };
        let Some(turn) = shared.turns.start_if(&e.alias, &e.as_, listed) else {
            continue;
        };
        if start_runner_in_daemon(
            shared,
            StartRunner {
                turn,
                alias: e.alias,
                name: e.as_,
                dir,
                worktree,
                harness: e.harness,
                model: e.model,
                effort: e.effort,
                session: e.session,
                bin,
                caller_env: caller_env.clone(),
            },
        )
        .await?
            == Started::Yes
        {
            started.push(key);
        }
    }

    let text = if started.is_empty() {
        "every agent here is running".to_string()
    } else {
        format!("started again: {}", started.join(", "))
    };
    done(text, json!({ "started": started, "forgot": forgot }))
}

async fn start_one(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let harness = arg(c, "harness").unwrap_or("claude");
    if !is_spawn_harness(harness) {
        return Err(fail(format!(
            "{}: kiwi run starts {}, not {harness}",
            usage(),
            spawn_harness_words()
        )));
    }
    let caller_env = env_of(c);
    let kind = HarnessKind::from_str(harness).map_err(fail)?;
    let bin = find_harness(kind, &caller_env, "isn't on your login shell's PATH")
        .await
        .map_err(fail)?;
    let (alias, name) = resolve_seat_off_thread(shared, c, None, "").await?;
    let model = arg(c, "model")
        .filter(|m| *m != "default")
        .map(str::to_string);
    let effort = arg(c, "effort").map(str::to_string);
    let turn = shared.turns.start(&alias, &name);
    let entry = RunnerEntry {
        alias: alias.clone(),
        as_: name.clone(),
        dir: c.cwd.to_string_lossy().into_owned(),
        harness: harness.to_string(),
        model: model.clone(),
        effort: effort.clone(),
        session: None,
    };
    shared.turns.if_last(&alias, &name, turn, || {
        keep_runner(&shared.home, &entry);
    });
    let started = start_runner_in_daemon(
        shared,
        StartRunner {
            turn,
            alias: alias.clone(),
            name: name.clone(),
            dir: c.cwd.clone(),
            worktree: None,
            harness: harness.to_string(),
            model,
            effort,
            session: None,
            bin,
            caller_env,
        },
    )
    .await?;
    if started == Started::Overtaken {
        return Err(overtaken(&name, &alias));
    }
    if started == Started::HasALoop {
        return Err(refused_by_loop(shared, &alias, &name, turn));
    }
    done(
        format!("{name} in {alias} runs on {harness}"),
        json!({ "handle": name, "alias": alias, "harness": harness, "started": started == Started::Yes }),
    )
}

pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if pos(c, 0).is_some() {
        return Err(fail(usage()));
    }
    if c.args.get("revive").and_then(Value::as_bool) == Some(true) {
        return revive_all(shared, c).await;
    }
    if c.args.get("stop").and_then(Value::as_bool) == Some(true) {
        return stop_one(shared, c).await;
    }
    if let Some(harness) = c.args.get("switch").and_then(Value::as_str) {
        return switch_impl(shared, c, harness, None).await;
    }
    start_one(shared, c).await
}

pub async fn agent_switch(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let harness = c.args.get("harness").and_then(Value::as_str).unwrap_or("");
    let explicit_as = pos(c, 0);
    switch_impl(shared, c, harness, explicit_as).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Daemon, Plugins};

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn clearing_a_hold_leaves_the_runtime_thread_free_while_it_waits() {
        let home = tempfile::tempdir().unwrap();
        let seat = json!({
            "bindings": { "/p": { "alias": "main", "as": "fox", "runner": true, "hold": { "key": "k" } } }
        });
        let blocked = crate::blocked_config::block(home.path(), &seat.to_string());
        let ran = blocked.ran.clone();
        tokio::spawn(async move {
            let _ = ran.send(());
        });
        let holds = || {
            let cfg = config::load(home.path()).unwrap();
            cfg["bindings"]["/p"].get("hold").is_some()
        };
        assert!(seat_hold_cleared(home.path(), "main", "fox", || false).await);
        assert!(
            blocked.progressed(),
            "another task waited for the hold to clear"
        );
        assert!(holds());
        assert!(seat_hold_cleared(home.path(), "main", "fox", || true).await);
        assert!(!holds());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_stop_leaves_a_newer_start_and_its_hold_alone() {
        let home = tempfile::tempdir().unwrap();
        let d = Daemon::start(home.path(), Plugins::default())
            .await
            .unwrap();
        let turns = &d.shared.turns;
        let asked = turns.now();
        turns.start("main", "fox");
        assert_eq!(stop_seat(&d.shared, "main", "fox", asked).await, None);

        let seat = json!({ "bindings": { "/p": { "alias": "main", "as": "fox", "hold": {} } } });
        std::fs::write(home.path().join("config.json"), seat.to_string()).unwrap();
        let holds = || {
            let cfg = config::load(home.path()).unwrap();
            cfg["bindings"]["/p"].get("hold").is_some()
        };
        let stop = turns.stop("main", "fox", || None);
        assert!(stop.was_starting);
        let newer = turns.start("main", "fox");
        stop_running(&d.shared, "main", "fox", stop).await;
        assert!(holds() && turns.is_last("main", "fox", newer));

        let asked = turns.now();
        let how = stop_seat(&d.shared, "main", "fox", asked).await;
        assert_eq!(how, Some("stopped"));
        assert!(!holds());
        d.shared.stop();
        d.wait().await;
    }

    async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Out {
        Box::pin(super::cmd(shared, c)).await
    }

    fn params(path: &[&str], args: Value, cwd: &Path, env: Value) -> CmdParams {
        CmdParams {
            path: path.iter().map(|s| (*s).to_string()).collect(),
            args: args.as_object().cloned().unwrap_or_default(),
            cwd: cwd.to_path_buf(),
            env: env.as_object().cloned().unwrap_or_default(),
            json: true,
            stream: false,
        }
    }

    fn setup_channel(home: &Path, alias: &str, room_id: &str, handle: &str, dir: &Path) -> String {
        let code = kiwi_proto::crypto::encode_join_code(&kiwi_proto::crypto::JoinCode {
            room_id: room_id.to_string(),
            owner_fp: "AAAAAAAAAAAAAAAA".into(),
        })
        .unwrap();
        std::fs::create_dir_all(home.join("identities").join(room_id)).unwrap();
        std::fs::write(
            home.join("identities")
                .join(room_id)
                .join(format!("{handle}.json")),
            json!({ "name": handle, "pk": "aa", "sk": "bb" }).to_string(),
        )
        .unwrap();
        std::fs::write(
            home.join("config.json"),
            json!({
                "channels": {
                    alias: {
                        "roomId": room_id,
                        "relay": "http://127.0.0.1:9",
                        "code": code,
                        "as": handle
                    }
                },
                "bindings": {
                    dir.to_string_lossy().to_string(): {
                        "alias": alias,
                        "as": handle
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        code
    }

    #[tokio::test(flavor = "current_thread")]
    async fn run_validation_matches_typescript_messages() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&proj).unwrap();
        let d = Daemon::start(&home, Plugins::default()).await.unwrap();

        let extra = cmd(
            &d.shared,
            &params(&["run"], json!({ "_": ["extra"] }), &proj, json!({})),
        )
        .await
        .unwrap_err();
        assert_eq!(extra.error, usage());

        let bad_code = cmd(
            &d.shared,
            &params(
                &["run"],
                json!({ "stop": true, "code": "mc2-parity", "as": "fox" }),
                &proj,
                json!({}),
            ),
        )
        .await
        .unwrap_err();
        assert!(
            bad_code
                .error
                .contains("--code takes the project's join code (mc2-…)")
        );

        let missing_as = cmd(
            &d.shared,
            &params(
                &["run"],
                json!({ "stop": true, "code": "mc2-parity" }),
                &proj,
                json!({}),
            ),
        )
        .await
        .unwrap_err();
        assert!(
            missing_as
                .error
                .contains("kiwi run --stop --code CODE needs --as HANDLE")
        );

        let bad_switch = cmd(
            &d.shared,
            &params(
                &["run"],
                json!({ "switch": "nope", "channel": "main", "as": "fox" }),
                &proj,
                json!({}),
            ),
        )
        .await
        .unwrap_err();
        assert!(bad_switch.error.contains("kiwi run --switch takes"));
        assert!(bad_switch.error.contains(", not nope"));

        let empty_switch = cmd(
            &d.shared,
            &params(&["run"], json!({ "switch": "" }), &proj, json!({})),
        )
        .await
        .unwrap_err();
        assert!(empty_switch.error.contains(", not nothing"));

        d.shared.stop();
        d.wait().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn stop_switch_agent_switch_and_revive_lifecycle() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let proj = tmp.path().join("proj");
        let bins = tmp.path().join("bins");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::create_dir_all(&bins).unwrap();
        for name in ["claude", "codex"] {
            #[cfg(unix)]
            {
                let p = bins.join(name);
                crate::test_program::put_program(&p, "#!/bin/sh\nexit 0\n");
            }
            #[cfg(not(unix))]
            {
                let p = bins.join(format!("{name}.exe"));
                std::fs::write(&p, b"").unwrap();
            }
        }
        let code = setup_channel(&home, "main", "ab".repeat(16).as_str(), "fox", &proj);
        let env = json!({ "PATH": bins, "HOME": tmp.path(), "USERPROFILE": tmp.path(), "PATHEXT": ".CMD;.EXE" });
        let d = Daemon::start(&home, Plugins::default()).await.unwrap();

        let not_running = cmd(
            &d.shared,
            &params(
                &["run"],
                json!({ "stop": true, "code": code, "as": "fox" }),
                &proj,
                env.clone(),
            ),
        )
        .await
        .unwrap();
        assert_eq!(not_running["text"], "fox in main isn't running");
        assert_eq!(
            not_running["data"],
            json!({ "handle": "fox", "alias": "main", "stopped": "not-running" })
        );

        let no_runner = cmd(
            &d.shared,
            &params(
                &["run"],
                json!({ "switch": "codex", "code": code, "as": "fox" }),
                &proj,
                env.clone(),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(
            no_runner.error,
            "fox in main isn't started by kiwi run on this computer, so it can't switch harness here"
        );

        keep_runner(
            &home,
            &RunnerEntry {
                alias: "main".into(),
                as_: "fox".into(),
                dir: proj.to_string_lossy().into_owned(),
                harness: "claude".into(),
                model: None,
                effort: None,
                session: Some("s1".into()),
            },
        );
        let revived = cmd(
            &d.shared,
            &params(&["run"], json!({ "revive": true }), &proj, env.clone()),
        )
        .await
        .unwrap();
        assert_eq!(revived["text"], "started again: main/fox");
        assert_eq!(
            revived["data"],
            json!({ "started": ["main/fox"], "forgot": [] })
        );

        let switched = agent_switch(
            &d.shared,
            &params(
                &["agent", "switch"],
                json!({ "_": ["fox"], "harness": "codex", "model": "gpt-5", "effort": "high" }),
                &proj,
                env.clone(),
            ),
        )
        .await
        .unwrap();
        assert_eq!(switched["text"], "fox in main now runs on codex");
        assert_eq!(
            switched["data"],
            json!({ "handle": "fox", "alias": "main", "harness": "codex", "started": true })
        );
        let runner = read_runners(&home)
            .into_iter()
            .find(|r| r.as_ == "fox")
            .unwrap();
        assert_eq!(runner.harness, "codex");
        assert_eq!(runner.model.as_deref(), Some("gpt-5"));
        assert_eq!(runner.effort.as_deref(), Some("high"));

        let stopped = cmd(
            &d.shared,
            &params(
                &["run"],
                json!({ "stop": true, "channel": "main", "as": "fox" }),
                &proj,
                env.clone(),
            ),
        )
        .await
        .unwrap();
        assert_eq!(stopped["text"], "stopped fox in main");
        assert_eq!(
            stopped["data"],
            json!({ "handle": "fox", "alias": "main", "stopped": "stopped" })
        );
        assert!(read_runners(&home).is_empty());

        let restarted = agent_switch(
            &d.shared,
            &params(
                &["agent", "switch"],
                json!({ "_": ["fox"], "harness": "claude" }),
                &proj,
                env.clone(),
            ),
        )
        .await
        .unwrap();
        assert_eq!(restarted["text"], "fox in main now runs on claude");
        assert_eq!(restarted["data"]["started"], true);
        assert!(read_list(&stopped_path(&home)).is_empty());
        assert_eq!(
            d.shared.store.agents().unwrap()[0].dir,
            proj.to_string_lossy()
        );
        cmd(
            &d.shared,
            &params(
                &["run"],
                json!({ "stop": true, "channel": "main", "as": "fox" }),
                &proj,
                env.clone(),
            ),
        )
        .await
        .unwrap();

        let revive_empty = cmd(
            &d.shared,
            &params(&["run"], json!({ "revive": true }), &proj, env),
        )
        .await
        .unwrap();
        assert_eq!(revive_empty["text"], "every agent here is running");
        assert_eq!(revive_empty["data"], json!({ "started": [], "forgot": [] }));

        d.shared.stop();
        d.wait().await;
    }

    #[cfg(unix)]
    struct Desk {
        _tmp: tempfile::TempDir,
        home: PathBuf,
        proj: PathBuf,
        env: Value,
        d: Daemon,
    }

    #[cfg(unix)]
    const ROOM: &str = "abababababababababababababababab";

    #[cfg(unix)]
    async fn desk() -> Desk {
        let tmp = tempfile::tempdir().unwrap();
        let (home, proj, bins) = (
            tmp.path().join("home"),
            tmp.path().join("proj"),
            tmp.path().join("bins"),
        );
        for dir in [&home, &proj, &bins] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let claude = bins.join("claude");
        crate::test_program::put_program(&claude, "#!/bin/sh\nexit 0\n");
        setup_channel(&home, "main", ROOM, "fox", &proj);
        let env = json!({ "PATH": bins, "HOME": tmp.path() });
        let d = Daemon::start(&home, Plugins::default()).await.unwrap();
        Desk {
            _tmp: tmp,
            home,
            proj,
            env,
            d,
        }
    }

    #[cfg(unix)]
    impl Desk {
        async fn run(&self, args: Value) -> Out {
            cmd(
                &self.d.shared,
                &params(&["run"], args, &self.proj, self.env.clone()),
            )
            .await
        }

        async fn start(&self) -> Out {
            self.run(json!({ "harness": "claude", "channel": "main", "as": "fox" }))
                .await
        }

        async fn stop(&self) -> Out {
            self.run(json!({ "stop": true, "channel": "main", "as": "fox" }))
                .await
        }

        async fn restart(&self) -> Out {
            self.run(json!({ "switch": "claude", "channel": "main", "as": "fox" }))
                .await
        }

        async fn end(&self) -> Out {
            crate::builtin::end_agent(&self.d.shared, "main", "fox").await
        }

        fn runs(&self) -> bool {
            self.d
                .shared
                .agent("main", "fox")
                .is_some_and(|h| h.spec.harness != "none")
        }

        fn listed(&self, path: PathBuf) -> bool {
            read_list(&path).iter().any(|v| is_seat(v, "main", "fox"))
        }

        fn held(&self) -> bool {
            runner_pid_in_config(&self.home, "main", "fox").is_some()
        }

        async fn close(self) {
            self.d.shared.stop();
            self.d.wait().await;
        }
    }

    #[cfg(unix)]
    fn git(dir: &Path, args: &[&str]) {
        let ran = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .output()
            .unwrap();
        assert!(ran.status.success(), "{ran:?}");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_stop_during_a_start_wins() {
        let desk = desk().await;
        let seat = desk.d.shared.session("main", "fox").unwrap();
        let paused = seat.lock().await;
        let both = async {
            let mut start = std::pin::pin!(desk.start());
            while !desk.held() {
                assert!(
                    tokio::time::timeout(Duration::from_millis(20), &mut start)
                        .await
                        .is_err()
                );
            }
            let mut stop = std::pin::pin!(desk.stop());
            while desk.held() {
                assert!(
                    tokio::time::timeout(Duration::from_millis(20), &mut stop)
                        .await
                        .is_err()
                );
            }
            drop(paused);
            tokio::join!(start, stop)
        };
        let (started, stopped) = tokio::time::timeout(Duration::from_secs(60), both)
            .await
            .unwrap();
        assert_eq!(
            started.unwrap_err().error,
            "fox in main didn't start: it was stopped or started again in the meantime"
        );
        assert_eq!(stopped.unwrap()["data"]["stopped"], "stopped");
        assert!(!desk.runs() && !desk.held());
        assert!(!desk.listed(runners_path(&desk.home)));
        assert!(!desk.listed(uncleared_path(&desk.home)));
        assert!(desk.listed(stopped_path(&desk.home)));
        assert_eq!(desk.restart().await.unwrap()["data"]["started"], true);
        assert!(desk.runs() && desk.held());
        desk.close().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn nothing_starts_an_agent_that_left_although_its_key_file_stays() {
        let desk = desk().await;
        desk.start().await.unwrap();
        crate::builtin::end_agent(&desk.d.shared, "main", "fox")
            .await
            .unwrap();
        let entry = RunnerEntry {
            alias: "main".into(),
            as_: "fox".into(),
            dir: desk.proj.to_string_lossy().into_owned(),
            harness: "claude".into(),
            model: None,
            effort: None,
            session: None,
        };
        keep_runner(&desk.home, &entry);
        config::update(&desk.home, |cfg| {
            crate::session::people::note_left(cfg, ROOM, "aa", true)
        })
        .unwrap();
        let before = std::fs::read_to_string(desk.home.join("config.json")).unwrap();

        let code = kiwi_proto::crypto::encode_join_code(&kiwi_proto::crypto::JoinCode {
            room_id: ROOM.into(),
            owner_fp: "AAAAAAAAAAAAAAAA".into(),
        })
        .unwrap();
        let by_code = desk.run(json!({ "harness": "claude", "code": code, "as": "fox" }));
        let refused = "fox left this channel on this computer; join again to use it";
        assert_eq!(by_code.await.unwrap_err().error, refused);
        assert_eq!(desk.start().await.unwrap_err().error, refused);

        let revived = desk.run(json!({ "revive": true })).await.unwrap();
        assert_eq!(
            revived["data"],
            json!({ "started": [], "forgot": ["main/fox"] })
        );
        assert!(read_runners(&desk.home).is_empty());
        assert!(desk.d.shared.agent("main", "fox").is_none());
        assert!(desk.d.shared.store.agents().unwrap().is_empty());
        let after = std::fs::read_to_string(desk.home.join("config.json")).unwrap();
        assert_eq!(after, before);
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn an_agent_that_ended_for_good_is_not_started_by_revive_or_restart() {
        let desk = desk().await;
        desk.start().await.unwrap();
        assert!(desk.listed(runners_path(&desk.home)));
        desk.end().await.unwrap();
        let revived = desk.run(json!({ "revive": true })).await.unwrap();
        assert_eq!(revived["data"]["started"], json!([]));
        assert!(!desk.runs());

        desk.start().await.unwrap();
        desk.stop().await.unwrap();
        assert!(desk.listed(stopped_path(&desk.home)));
        desk.end().await.unwrap();
        assert!(!desk.listed(stopped_path(&desk.home)));
        assert!(
            desk.restart()
                .await
                .unwrap_err()
                .error
                .contains("isn't started by kiwi run on this computer")
        );
        assert!(!desk.runs());
        desk.close().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_new_agent_keeps_its_role_while_the_end_of_the_one_before_is_still_noted() {
        use crate::cmds::spawn::{note_spawned, role_here};
        let desk = desk().await;
        let role = || role_here(&desk.home, "main", "fox");
        desk.start().await.unwrap();
        note_spawned(&desk.home, "main", "fox", "bee", Some("security"));
        let seat = desk.d.shared.session("main", "fox").unwrap();
        let slow_relay = seat.lock().await;
        let ask = params(
            &["agent", "end"],
            json!({ "_": ["fox"], "channel": "main" }),
            &desk.proj,
            desk.env.clone(),
        );
        let shared = desk.d.shared.clone();
        let mut end = std::pin::pin!(crate::builtin::cmd(&shared, &ask));
        let deadline = Instant::now() + Duration::from_secs(10);
        while role().is_some() {
            assert!(Instant::now() < deadline, "the role waits for the relay");
            assert!(
                tokio::time::timeout(Duration::from_millis(20), &mut end)
                    .await
                    .is_err()
            );
        }
        note_spawned(&desk.home, "main", "fox", "bee", Some("docs"));
        assert!(
            tokio::time::timeout(Duration::from_millis(200), &mut end)
                .await
                .is_err()
        );
        drop(slow_relay);
        let ended = tokio::time::timeout(Duration::from_secs(60), end)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(ended["data"]["ended"], "fox");
        assert_eq!(role().as_deref(), Some("docs"));
        desk.close().await;
    }

    #[cfg(unix)]
    async fn soon<T>(asked: impl Future<Output = T>) -> T {
        tokio::time::timeout(Duration::from_secs(20), asked)
            .await
            .expect("it isn't refused, it waits for the loop's session")
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_seat_with_a_loop_gets_no_headless_session() {
        let desk = desk().await;
        let shared = desk.d.shared.clone();
        let seats = || {
            config::seats_at(
                &config::load(&desk.home).unwrap(),
                &desk.proj.to_string_lossy(),
            )
        };
        desk.start().await.unwrap();
        desk.stop().await.unwrap();
        let ask = params(
            &["agent", "loop"],
            json!({ "channel": "main", "as": "fox" }),
            &desk.proj,
            desk.env.clone(),
        );
        let session = shared.session("main", "fox").unwrap();
        let loop_waits = session.lock().await;
        crate::loops::cmd(&shared, &ask).await.unwrap();
        let held = seats();
        assert!(held[0].contains_key("hold") && !held[0].contains_key("runner"));

        let refused = "fox in main is run by a loop, and two sessions can't share one seat";
        assert_eq!(soon(desk.start()).await.unwrap_err().error, refused);
        assert!(!desk.listed(runners_path(&desk.home)));
        assert_eq!(soon(desk.restart()).await.unwrap_err().error, refused);
        let mut launch = crate::builtin::Launch::new("main", "fox");
        launch.dir = desk.proj.clone();
        launch.worktree = Some(crate::builtin::Tree::default());
        let Err(launched) = soon(crate::builtin::launch(&shared, launch)).await else {
            panic!("a headless session started beside the loop");
        };
        assert_eq!(launched.error, refused);
        keep_runner(
            &desk.home,
            &RunnerEntry {
                alias: "main".into(),
                as_: "fox".into(),
                dir: desk.proj.to_string_lossy().into_owned(),
                harness: "claude".into(),
                model: None,
                effort: None,
                session: None,
            },
        );
        let revived = soon(desk.run(json!({ "revive": true }))).await.unwrap();
        assert_eq!(revived["data"]["started"], json!([]));
        assert!(!desk.runs());
        assert_eq!(seats(), held);

        assert!(shared.loops.stop("main", "fox"));
        drop(loop_waits);
        let deadline = Instant::now() + Duration::from_secs(20);
        while shared.loops.is_running("main", "fox") {
            assert!(Instant::now() < deadline, "the loop goes on");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        desk.start().await.unwrap();
        assert!(desk.runs() && desk.held());
        desk.close().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_loop_that_starts_while_a_launch_waits_keeps_its_seat() {
        let desk = desk().await;
        let shared = desk.d.shared.clone();
        git(&desk.proj, &["init", "-q"]);
        git(
            &desk.proj,
            &["commit", "-q", "--allow-empty", "-m", "first"],
        );
        desk.start().await.unwrap();
        desk.stop().await.unwrap();
        let mut launch = crate::builtin::Launch::new("main", "fox");
        launch.dir = desk.proj.clone();
        launch.worktree = Some(crate::builtin::Tree::default());
        let mut launched = std::pin::pin!(crate::builtin::launch(&shared, launch));
        assert!(
            tokio::time::timeout(Duration::ZERO, &mut launched)
                .await
                .is_err()
        );

        let session = shared.session("main", "fox").unwrap();
        let loop_waits = session.lock().await;
        let ask = params(
            &["agent", "loop"],
            json!({ "channel": "main", "as": "fox" }),
            &desk.proj,
            desk.env.clone(),
        );
        crate::loops::cmd(&shared, &ask).await.unwrap();
        let Err(refused) = soon(launched).await else {
            panic!("a headless session started beside the loop");
        };
        assert_eq!(
            refused.error,
            "fox in main is run by a loop, and two sessions can't share one seat"
        );
        assert!(!desk.runs() && shared.loops.is_running("main", "fox"));
        drop(loop_waits);
        desk.close().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn an_agent_whose_folder_is_gone_loses_its_mark() {
        let desk = desk().await;
        desk.start().await.unwrap();
        let gone = desk.proj.to_string_lossy().into_owned();
        let beside = json!({ "alias": "main", "as": "owl", "runner": true, "at": 1 });
        config::update(&desk.home, |cfg| {
            let mut at = config::seats_at(cfg, &gone);
            at.push(beside.as_object().unwrap().clone());
            config::store(cfg, &gone, at);
        })
        .unwrap();
        desk.d.shared.stop();
        desk.d.wait().await;
        std::fs::remove_dir_all(&desk.proj).unwrap();

        let again = Daemon::start(&desk.home, Plugins::default()).await.unwrap();
        let seats = config::seats_at(&config::load(&desk.home).unwrap(), &gone);
        let of = |name: &str| seats.iter().find(|b| config::agent(b) == name).unwrap();
        assert!(!of("fox").contains_key("runner") && !of("fox").contains_key("hold"));
        assert!(of("owl").contains_key("runner"));
        again.shared.stop();
        again.wait().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_restart_refuses_a_folder_that_holds_another_project() {
        let desk = desk().await;
        git(&desk.proj, &["init", "-q"]);
        git(
            &desk.proj,
            &["commit", "-q", "--allow-empty", "-m", "first"],
        );
        desk.start().await.unwrap();
        desk.stop().await.unwrap();
        git(&desk.proj, &["commit", "-q", "--allow-empty", "-m", "more"]);
        assert_eq!(desk.restart().await.unwrap()["data"]["started"], true);
        desk.stop().await.unwrap();

        let moved = desk.proj.with_file_name("moved");
        std::fs::rename(&desk.proj, &moved).unwrap();
        let gone = desk.restart().await.unwrap_err().error;
        assert!(gone.contains("isn't there any more"), "{gone}");

        std::fs::create_dir(&desk.proj).unwrap();
        let plain = desk.restart().await.unwrap_err().error;
        assert!(plain.contains("holds another project now"), "{plain}");
        git(&desk.proj, &["init", "-q"]);
        git(
            &desk.proj,
            &["commit", "-q", "--allow-empty", "-m", "other"],
        );
        let other = desk.restart().await.unwrap_err().error;
        assert!(other.contains("holds another project now"), "{other}");
        assert!(!desk.runs());

        std::fs::remove_dir_all(&desk.proj).unwrap();
        std::fs::rename(&moved, &desk.proj).unwrap();
        config::update(&desk.home, |cfg| {
            cfg["channels"]["main"]["roomId"] = json!("cd".repeat(16));
        })
        .unwrap();
        let ids = desk.home.join("identities");
        std::fs::rename(ids.join(ROOM), ids.join("cd".repeat(16))).unwrap();
        let channel = desk.restart().await.unwrap_err().error;
        assert!(channel.contains("another channel"), "{channel}");
        desk.close().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_note_a_start_could_not_remove_is_kept_for_later_until_the_next_stop() {
        let desk = desk().await;
        desk.start().await.unwrap();
        assert!(
            desk.listed(uncleared_path(&desk.home)),
            "its relay is away, so the start couldn't know"
        );
        desk.stop().await.unwrap();
        assert!(!desk.listed(uncleared_path(&desk.home)));
        desk.close().await;
    }
}
