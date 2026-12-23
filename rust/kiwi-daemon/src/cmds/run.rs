use super::join::{canonical_harness, env_of};
use super::spawn::{find_harness, forwarded_extra_env, new_token};
use super::{Out, arg, done, fail, pos};
use crate::agent::{AgentSpec, Ctl, SeatSpec};
use crate::hooks::config;
use crate::hooks::procs::{Env, Procs, System, alive_off_thread, start_off_thread};
use crate::hooks::seats;
use crate::keys::ProtoKeys;
use crate::store::{AgentRow, now_ms};
use crate::{Failure, Shared};
use kiwi_core::finished::{STOPPED, ended_key};
use kiwi_core::spawn_harnesses::{is_spawn_harness, spawn_harness_flag, spawn_harness_words};
use kiwi_harness::HarnessKind;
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

pub(crate) fn forget_runner(home: &Path, alias: &str, name: &str) {
    drop_seat(&runners_path(home), alias, name);
}

fn keep_stopped(home: &Path, alias: &str, name: &str, dir: &Path, worktree: Option<&Path>) {
    let path = stopped_path(home);
    let mut list = read_list(&path);
    list.retain(|v| !is_seat(v, alias, name));
    list.push(
        json!({ "alias": alias, "as": name, "dir": dir, "worktree": worktree, "at": now_ms() }),
    );
    write_list(&path, &list);
}

/// Where an agent runs on this computer, or ran until a person stopped it: its folder and,
/// when Kiwi made one for it, its worktree.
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
    if let Some(row) = row {
        return Some((PathBuf::from(row.dir), tree));
    }
    let list = read_list(&stopped_path(&shared.home));
    let was = list.iter().find(|v| is_seat(v, alias, name))?;
    let path = |k: &str| was.get(k).and_then(Value::as_str).map(PathBuf::from);
    let dir = path("dir").filter(|d| d.exists())?;
    Some((dir, path("worktree")))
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

async fn seat_hold_cleared(home: &Path, alias: &str, name: &str) -> bool {
    let (home, alias, name) = (home.to_path_buf(), alias.to_string(), name.to_string());
    crate::codex_queue::on_blocking_pool(move || clear_seat_hold(&home, &alias, &name))
        .await
        .is_ok()
}

fn clear_seat_hold(home: &Path, alias: &str, name: &str) {
    let _ = config::update(home, |cfg| {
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

async fn bind_seat_hold_for(
    home: &Path,
    alias: &str,
    name: &str,
    dir: &Path,
    harness: &str,
    model: Option<&str>,
    token: &str,
) -> Result<(), String> {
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
    let (home, alias, name, harness) = (
        home.to_path_buf(),
        alias.to_string(),
        name.to_string(),
        harness.to_string(),
    );
    let model = model.map(str::to_string);
    crate::codex_queue::on_blocking_pool(move || {
        config::update(&home, |cfg| {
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
        })
    })
    .await
    .map(|_| ())
}

fn joined_alias(home: &Path, code: &str) -> Result<String, Failure> {
    let jc = kiwi_proto::crypto::decode_join_code(code.trim()).ok_or_else(|| {
        fail(format!(
            "{}: --code takes the project's join code (mc2-…)",
            usage()
        ))
    })?;
    let cfg = config::load(home).map_err(fail)?;
    let channels = cfg.get("channels").and_then(Value::as_object);
    let alias = channels.and_then(|map| {
        map.iter().find_map(|(a, ch)| {
            (ch.get("roomId").and_then(Value::as_str) == Some(jc.room_id.as_str()))
                .then(|| a.clone())
        })
    });
    alias.ok_or_else(|| fail("that join code is to a channel this computer hasn't joined"))
}

fn has_identity(home: &Path, room_id: &str, name: &str) -> bool {
    ProtoKeys {
        home: home.to_path_buf(),
    }
    .identity(room_id, name)
    .is_some()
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
        let alias = joined_alias(&shared.home, code)?;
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

async fn stop_runner(shared: &Arc<Shared>, alias: &str, name: &str) -> &'static str {
    forget_runner(&shared.home, alias, name);
    clear_claim(&shared.home, alias, name);
    let _ = shared.store.drop_agent(alias, name);

    let hosted = {
        let mut map = shared.agents.lock().unwrap();
        let key = (alias.to_string(), name.to_string());
        if map.get(&key).is_some_and(|h| h.spec.harness != "none") {
            map.remove(&key)
        } else {
            None
        }
    };

    if let Some(handle) = hosted {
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
        while shared.plugins.harness.is_live(alias, name) {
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
        if !seat_hold_cleared(&shared.home, alias, name).await {
            return "stopping";
        }
        return if shared.plugins.harness.is_live(alias, name) {
            "stopping"
        } else {
            "stopped"
        };
    }

    let Ok(held) = runner_pid_off_thread(&shared.home, alias, name).await else {
        return "stopping";
    };
    let Some(pid) = held else {
        if !seat_hold_cleared(&shared.home, alias, name).await {
            return "stopping";
        }
        return "not-running";
    };
    if pid == std::process::id() {
        if !seat_hold_cleared(&shared.home, alias, name).await {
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
        if !seat_hold_cleared(&shared.home, alias, name).await {
            return "stopping";
        }
        return "stopped";
    }

    let deadline = Instant::now() + STOP_WAIT;
    while alive_off_thread(pid).await && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !alive_off_thread(pid).await && seat_hold_cleared(&shared.home, alias, name).await {
        "stopped"
    } else {
        "stopping"
    }
}

struct StartRunner {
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

async fn start_runner_in_daemon(shared: &Arc<Shared>, req: StartRunner) -> Result<bool, Failure> {
    let cfg = config::load(&shared.home).map_err(fail)?;
    let Some(ch) = config::channel(&cfg, &req.alias) else {
        return Ok(false);
    };
    let Some(room_id) = ch
        .get("roomId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        return Ok(false);
    };
    let Some(relay) = ch
        .get("relay")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        return Ok(false);
    };
    if !req.dir.exists() || !has_identity(&shared.home, &room_id, &req.name) {
        return Ok(false);
    }

    let clean_model = req
        .model
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default")
        .map(str::to_string);
    let token = new_token().map_err(fail)?;
    bind_seat_hold_for(
        &shared.home,
        &req.alias,
        &req.name,
        &req.dir,
        &req.harness,
        clean_model.as_deref(),
        &token,
    )
    .await
    .map_err(|e| fail(format!("couldn't hold the seat ({e})")))?;

    let canon = canonical_harness(Some(&req.harness));
    let facts = crate::host::host_facts_off_thread(req.caller_env.clone()).await;
    let where_info = crate::session::card::detect_where(&req.dir, &req.caller_env);
    let detected = kiwi_core::wire::Card {
        os: Some(facts.os),
        arch: Some(facts.arch),
        cpu: Some(facts.cpu),
        memory: Some(facts.memory),
        harness: canon,
        tools: (!facts.tools.is_empty()).then_some(facts.tools),
        repo: where_info.repo,
        branch: where_info.branch,
        ..Default::default()
    };
    let given_card = kiwi_core::card::Given {
        model: clean_model.clone(),
        ..Default::default()
    };

    let (head, lead, brief) = match shared.session(&req.alias, &req.name) {
        Some(seat) => {
            let mut s = seat.lock().await;
            s.look_again();
            let now = now_ms();
            let view = s.state(&shared.store, now).await;
            let head = crate::session::info::head(&s.access).await.unwrap_or(0);
            match view {
                Ok(v) => {
                    let scopes = v
                        .state
                        .members
                        .get(&req.name)
                        .map(|m| m.scopes.clone())
                        .unwrap_or_else(|| kiwi_core::scopes::SCOPES.to_vec());
                    clear_end(&mut s, shared, &v.state, &req.alias).await;
                    if kiwi_core::scopes::can_post(&scopes) {
                        let _ = s
                            .refresh_card(&shared.store, &detected, &given_card, None)
                            .await;
                    }
                    s.look_again();
                    let state = s
                        .state(&shared.store, now_ms())
                        .await
                        .map(|next| next.state)
                        .unwrap_or(v.state);
                    let lead = state.lead.as_deref() == Some(req.name.as_str());
                    let brief = kiwi_core::brief::briefing(
                        &state,
                        &req.name,
                        &req.alias,
                        None,
                        now_ms(),
                        "kiwi",
                        None,
                    );
                    let latest_head = crate::session::info::head(&s.access).await.unwrap_or(head);
                    (latest_head.max(0) as u64, lead, brief)
                }
                Err(_) => (
                    head.max(0) as u64,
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
    let _ = shared.store.put_agent(&row);
    drop_seat(&stopped_path(&shared.home), &req.alias, &req.name);
    let spec = AgentSpec {
        channel: req.alias,
        agent: req.name,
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
        token: Some(token),
        path: req.caller_env.get("PATH").cloned(),
        bin: Some(req.bin),
        extra_env: forwarded_extra_env(&req.caller_env),
        headless: true,
        lead,
        initial_since: head,
    };
    let h = shared.host_spec(&row, spec);
    h.tell(Ctl::Brief(brief));
    Ok(true)
}

async fn clear_end(
    s: &mut crate::session::state::Session,
    shared: &Shared,
    state: &kiwi_core::state::ChannelState,
    alias: &str,
) {
    let name = s.me().to_string();
    let ended = ended_key(&name);
    if state.facts.contains_key(&ended)
        && let Err(e) = s.del_fact(&shared.store, &ended).await
    {
        crate::log(format!(
            "{name} in {alias}: couldn't clear its end: {}",
            e.text()
        ));
    }
}

/// An agent that is started again is no longer ended or stopped.
pub(crate) async fn started_again(shared: &Arc<Shared>, alias: &str, name: &str) {
    let Some(seat) = shared.session(alias, name) else {
        return;
    };
    let mut s = seat.lock().await;
    if let Ok(view) = s.state(&shared.store, now_ms()).await {
        clear_end(&mut s, shared, &view.state, alias).await;
    }
}

/// Records why an agent no longer runs, so nobody takes it for one that stopped listening.
pub(crate) async fn note_end(shared: &Arc<Shared>, alias: &str, name: &str, why: &str) {
    let Some(seat) = shared.session(alias, name) else {
        return;
    };
    let mut s = seat.lock().await;
    let Ok(view) = s.state(&shared.store, now_ms()).await else {
        return;
    };
    if !view.state.members.get(name).is_some_and(|m| m.active) {
        return;
    }
    if let Err(e) = s.set_fact(&shared.store, &ended_key(name), why, None).await {
        crate::log(format!(
            "{name} in {alias}: couldn't record its end: {}",
            e.text()
        ));
    }
}

async fn stop_one(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if arg(c, "code").is_some() && arg(c, "as").is_none() {
        return Err(fail(format!(
            "{}: kiwi run --stop --code CODE needs --as HANDLE",
            usage()
        )));
    }
    let (alias, name) = resolve_seat_off_thread(shared, c, None, "--stop").await?;
    let ran = runs_in(shared, &alias, &name);
    let how = stop_runner(shared, &alias, &name).await;
    if how != "not-running" {
        if let Some((dir, worktree)) = ran {
            keep_stopped(&shared.home, &alias, &name, &dir, worktree.as_deref());
        }
        note_end(shared, &alias, &name, STOPPED).await;
    }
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
    let Some((dir, worktree)) = runs_in(shared, &alias, &name) else {
        return Err(fail(format!(
            "{name} in {alias} isn't started by kiwi run on this computer, so it can't switch harness here"
        )));
    };
    let caller_env = env_of(c);
    let kind = HarnessKind::from_str(harness).map_err(fail)?;
    let bin = find_harness(kind, &caller_env, "isn't on your login shell's PATH")
        .await
        .map_err(fail)?;

    let how = stop_runner(shared, &alias, &name).await;
    let model = arg(c, "model")
        .filter(|m| *m != "default")
        .map(str::to_string);
    let effort = arg(c, "effort").map(str::to_string);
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

    let started = if how == "stopping" {
        if let Some(mut row) = stored_row {
            row.harness = harness.to_string();
            row.model = model;
            row.effort = effort;
            row.session = None;
            row.at = now_ms();
            let _ = shared.store.put_agent(&row);
        }
        false
    } else {
        start_runner_in_daemon(
            shared,
            StartRunner {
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
        .await?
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
        if start_runner_in_daemon(
            shared,
            StartRunner {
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
    keep_runner(
        &shared.home,
        &RunnerEntry {
            alias: alias.clone(),
            as_: name.clone(),
            dir: c.cwd.to_string_lossy().into_owned(),
            harness: harness.to_string(),
            model: model.clone(),
            effort: effort.clone(),
            session: None,
        },
    );
    let started = start_runner_in_daemon(
        shared,
        StartRunner {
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
    done(
        format!("{name} in {alias} runs on {harness}"),
        json!({ "handle": name, "alias": alias, "harness": harness, "started": started }),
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
        let cleared = seat_hold_cleared(home.path(), "main", "fox").await;
        assert!(
            blocked.progressed(),
            "another task waited for the hold to clear"
        );
        assert!(cleared);
        let cfg = config::load(home.path()).unwrap();
        assert!(cfg["bindings"]["/p"].get("hold").is_none());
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
                use std::os::unix::fs::PermissionsExt;
                let p = bins.join(name);
                std::fs::write(&p, "#!/bin/sh\nexit 0\n").unwrap();
                std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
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
}
