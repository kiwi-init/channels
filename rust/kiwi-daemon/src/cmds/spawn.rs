use super::join::{
    canonical_harness, channel_title, channels_of, env_of, join_slack_ms, joined_alias_for,
    room_of, var,
};
use super::stream::Frames;
use super::{Out, arg, done, fail, pos};
use crate::Shared;
use crate::agent::{AgentSpec, Ctl, SeatSpec};
use crate::harness_path::{self, HarnessPath};
use crate::hooks::config;
use crate::hooks::procs::Env;
use crate::hooks::seats;
use crate::session::card::Detected;
use crate::session::join as j;
use crate::session::relay_api::noting_gone;
use crate::store::{AgentRow, now_ms};
use kiwi_core::finished::is_ended;
use kiwi_core::fork_names::fork_branch;
use kiwi_core::format::reaches_of;
use kiwi_core::needs::fits;
use kiwi_core::roles::{
    ROUTE_FACT, RoleModel, RolePref, areas_of_roles, is_full, is_role_name, ranked, read_route,
    role_for_areas, role_models, roles_of,
};
use kiwi_core::routing::task_areas;
use kiwi_core::serde_util::OMap;
use kiwi_core::spawn_harnesses::spawn_harness_flag;
use kiwi_core::spawn_pref::{Given, chosen_pref};
use kiwi_core::state::people::is_person;
use kiwi_core::state::specs::{Reaches, free_agents};
use kiwi_core::state::tasks::{parse_task_id, task_id};
use kiwi_core::state::types::MemberKind;
use kiwi_harness::HarnessKind;
use kiwi_harness::Quiet;
use kiwi_ipc::CmdParams;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::str::FromStr;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

const DEFAULT_RELAY: &str = "https://channels.kiwiinit.com";
const JOIN_WAIT: Duration = Duration::from_secs(600);
const WAIT_MS: u64 = 90_000;
const POLL_MS: u64 = 1_500;
const AGENT_LOG_KEEP_BYTES: u64 = 1_000_000;

fn usage() -> String {
    format!(
        "usage: kiwi spawn [--role ROLE [--new] | --task T7] [--harness {}] [--model ID] [--effort LEVEL] [--nick NAME] [--folder DIR] [--on COMPUTER] [--timeout 90s] [--json] · from the app: kiwi spawn --code CODE --as HANDLE --folder DIR [--at COMMIT] [--invite TOKEN] [--harness H] [--model ID] [--nick NAME] [--json]",
        spawn_harness_flag()
    )
}

fn whole_folder(dir: &str) -> String {
    format!(
        "{dir} is too broad for an agent to work in (the home folder or the disk's root): pick the project's own folder"
    )
}

fn is_commit_lower(s: &str) -> bool {
    (7..=40).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn listed(words: &[String]) -> String {
    match words {
        [] => String::new(),
        [one] => one.clone(),
        [init @ .., last] => format!("{} and {last}", init.join(", ")),
    }
}

pub(super) fn random_index(n: usize) -> usize {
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

pub(crate) fn new_token() -> Result<String, String> {
    let mut buf = [0u8; 32];
    getrandom::getrandom(&mut buf).map_err(|e| format!("no randomness for a seat token: {e}"))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

fn caller_home(env: &Env) -> Option<String> {
    #[cfg(windows)]
    let keys = ["USERPROFILE", "HOME"];
    #[cfg(not(windows))]
    let keys = ["HOME", "USERPROFILE"];
    var(env, &keys).map(str::to_string).or_else(|| {
        keys.iter()
            .find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()))
    })
}

fn lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

fn expand_tilde(raw: &str, env: &Env) -> PathBuf {
    if raw == "~" {
        if let Some(h) = caller_home(env) {
            return PathBuf::from(h);
        }
    } else if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(h) = caller_home(env) {
            return PathBuf::from(h).join(rest);
        }
    } else if cfg!(windows) {
        if let Some(rest) = raw.strip_prefix("~\\") {
            if let Some(h) = caller_home(env) {
                return PathBuf::from(h).join(rest);
            }
        }
    }
    PathBuf::from(raw)
}

fn resolve_path(raw: &Path, cwd: &Path) -> PathBuf {
    let joined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        cwd.join(raw)
    };
    lexical(&joined)
}

fn canonical_or_lexical(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| lexical(p))
}

fn is_too_broad(dir: &Path, env: &Env) -> bool {
    let d = canonical_or_lexical(dir);
    if d.parent().is_none() {
        return true;
    }
    caller_home(env).is_some_and(|h| canonical_or_lexical(Path::new(&h)) == d)
}

pub(crate) async fn find_harness(
    kind: HarnessKind,
    env: &Env,
    missing: &str,
) -> Result<PathBuf, String> {
    harness_path::find_harness(kind, env.get("PATH").cloned())
        .await
        .found(&kind.programs().join(" or "), missing)
}

async fn installed_for(pref: &RolePref, env: &Env) -> Result<Installed, String> {
    let kinds: Vec<(String, HarnessKind)> = role_models(pref)
        .iter()
        .filter_map(|m| {
            HarnessKind::from_str(&m.harness)
                .ok()
                .map(|k| (m.harness.clone(), k))
        })
        .collect();
    let at = HarnessPath::here();
    let caller = env.get("PATH").cloned();
    let looked = at.looked(caller.as_deref());
    let what = kinds
        .iter()
        .map(|(_, k)| k.programs().join(" or "))
        .collect::<Vec<_>>()
        .join(", ");
    let found = harness_path::lookup(at, caller, harness_path::LOOKUP_WAIT, move |at, caller| {
        Some(
            kinds
                .into_iter()
                .filter_map(|(h, k)| at.find(k, caller).map(|bin| (h, bin)))
                .collect::<HashMap<String, PathBuf>>(),
        )
    })
    .await
    .found(&what, "isn't installed on this computer")?;
    Ok(Installed {
        bins: found,
        looked,
        place: "this computer".into(),
    })
}

pub(super) struct Installed {
    pub(super) bins: HashMap<String, PathBuf>,
    pub(super) looked: String,
    pub(super) place: String,
}

enum WorktreeOutcome {
    Created(PathBuf),
    NotRepo,
    Taken(String),
    Failed(String),
}

pub(super) const NAME_TRIES: usize = 20;

fn named_folder(
    mut name: impl FnMut() -> String,
    make: impl Fn(&str) -> WorktreeOutcome,
) -> (String, WorktreeOutcome) {
    let mut handle = name();
    for _ in 1..NAME_TRIES {
        match make(&handle) {
            WorktreeOutcome::Taken(_) => handle = name(),
            made => return (handle, made),
        }
    }
    let made = make(&handle);
    (handle, made)
}

fn own_worktree(from: &Path, dir: &Path, branch: &str, base: Option<&str>) -> WorktreeOutcome {
    if dir.exists() {
        return WorktreeOutcome::Taken(format!("{} already exists", dir.display()));
    }
    git_worktree(from, dir, branch, base)
}

fn own_folder(from: &Path, dir: &Path, branch: &str) -> WorktreeOutcome {
    let made = own_worktree(from, dir, branch, None);
    if !matches!(made, WorktreeOutcome::NotRepo) {
        return made;
    }
    let parent = dir.parent().map_or(Ok(()), std::fs::create_dir_all);
    match parent.and_then(|()| std::fs::create_dir(dir)) {
        Ok(()) => WorktreeOutcome::NotRepo,
        Err(e) => {
            let why = format!("couldn't make {}: {e}", dir.display());
            match e.kind() {
                std::io::ErrorKind::AlreadyExists => WorktreeOutcome::Taken(why),
                _ => WorktreeOutcome::Failed(why),
            }
        }
    }
}

pub(super) fn names_taken(
    shared: &Shared,
    alias: &str,
    room: &str,
    state: &kiwi_core::state::ChannelState,
) -> Vec<String> {
    let members = state.members.keys().cloned();
    members
        .chain(spawned_here(&shared.home, alias))
        .chain(crate::session::people::identities_in(&shared.home, room))
        .collect()
}

fn says_taken(line: &str) -> bool {
    line.strip_prefix("fatal: ").is_some_and(|said| {
        said.trim_end_matches('.').ends_with("already exists")
            || said.contains("already registered worktree")
    })
}

fn git_worktree(from: &Path, dir: &Path, branch: &str, base: Option<&str>) -> WorktreeOutcome {
    let top = match crate::worktree::repo_top(from) {
        Ok(Some(top)) => top,
        Ok(None) => return WorktreeOutcome::NotRepo,
        Err(why) => return WorktreeOutcome::Failed(why),
    };
    if let Some(parent) = dir.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let dir_str = dir.to_string_lossy().into_owned();
    let mut args = vec!["worktree", "add", "-b", branch, &dir_str];
    if let Some(b) = base {
        args.push(b);
    }
    match Command::new("git")
        .quiet()
        .env("LC_ALL", "C")
        .arg("-C")
        .arg(&top)
        .args(&args)
        .stdin(Stdio::null())
        .output()
    {
        Ok(o) if o.status.success() => match crate::worktree::record_made(dir) {
            Ok(()) => WorktreeOutcome::Created(dir.to_path_buf()),
            Err(e) => {
                WorktreeOutcome::Failed(format!("couldn't note that Kiwi made {dir_str}: {e}"))
            }
        },
        Ok(o) => {
            let stderr = String::from_utf8_lossy(&o.stderr);
            let said: String = stderr
                .trim()
                .lines()
                .map(|l| l.strip_prefix("fatal: ").unwrap_or(l))
                .collect::<Vec<_>>()
                .join("\n");
            let suffix = if said.is_empty() {
                String::new()
            } else {
                format!(": {said}")
            };
            let why = format!("git couldn't make {branch}'s worktree in {dir_str}{suffix}");
            match stderr.lines().any(says_taken) {
                true => WorktreeOutcome::Taken(why),
                false => WorktreeOutcome::Failed(why),
            }
        }
        Err(e) => WorktreeOutcome::Failed(format!(
            "git couldn't make {branch}'s worktree in {dir_str}: {e}"
        )),
    }
}

fn top_of(dir: &Path) -> Result<Option<PathBuf>, String> {
    let top = crate::worktree::repo_top(dir)?;
    top.map(|t| std::fs::canonicalize(&t).map_err(|e| format!("{}: {e}", t.display())))
        .transpose()
}

fn agent_log_path(home: &Path, handle: &str) -> PathBuf {
    home.join("agents")
        .join("logs")
        .join(format!("{handle}.log"))
}

fn rotate_log(log: &Path) {
    if std::fs::metadata(log).is_ok_and(|m| m.len() > AGENT_LOG_KEEP_BYTES) {
        let backup = PathBuf::from(format!("{}.1", log.to_string_lossy()));
        let _ = std::fs::rename(log, backup);
    }
}

fn append_log(log: &Path, line: &str) {
    use std::io::Write;
    if let Some(parent) = log.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log)
    {
        let _ = writeln!(f, "{} kiwi run: {line}", now_ms());
    }
}

fn said(
    handle: &str,
    nick: Option<&str>,
    label: &str,
    model: Option<&str>,
    effort: Option<&str>,
    dir: &str,
    place: &str,
) -> String {
    let nick_part = nick.map(|n| format!(" ({n})")).unwrap_or_default();
    let model_part = model.map(|m| format!(" {m}")).unwrap_or_default();
    let effort_part = effort.map(|e| format!(", {e} effort")).unwrap_or_default();
    format!(
        "starting {handle}{nick_part}: {label}{model_part}{effort_part}, in {dir}; its log is {place}"
    )
}

fn relay_of(c: &CmdParams, env: &Env) -> String {
    arg(c, "relay")
        .or_else(|| var(env, &["CHANNELS_RELAY", "KIWI_RELAY"]))
        .unwrap_or(DEFAULT_RELAY)
        .trim_end_matches('/')
        .to_string()
}

fn given_of(c: &CmdParams) -> Given {
    Given {
        harness: arg(c, "harness").map(str::to_owned),
        model: arg(c, "model").map(str::to_owned),
        effort: arg(c, "effort").map(str::to_owned),
    }
}

pub(crate) fn forwarded_extra_env(env: &Env) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for key in [
        "CLAUDE_CONFIG_DIR",
        "KIWI_NO_HOOKS",
        "CHANNELS_NO_HOOKS",
        "KIWI_JOIN_SLACK_MS",
    ] {
        if let Some(v) = env.get(key).filter(|v| !v.is_empty()) {
            out.push((key.to_string(), v.clone()));
        }
    }
    out
}

#[derive(Clone)]
struct SpawnTask {
    code: String,
    room_id: String,
    owner_fp: String,
    relay: String,
    alias: Option<String>,
    handle: String,
    nick: Option<String>,
    role: Option<String>,
    invite: Option<String>,
    dir: PathBuf,
    worktree: Option<PathBuf>,
    harness: String,
    bin: PathBuf,
    model: Option<String>,
    effort: Option<String>,
    log_path: PathBuf,
    caller_env: Env,
    gate: Option<crate::remote::Gate>,
    start: crate::seat_turns::Start,
}

const CALLED_OFF: &str = "not started: stopped while it was joining";

async fn still_allowed(shared: &Shared, task: &SpawnTask) -> Result<(), String> {
    let Some(gate) = &task.gate else {
        return Ok(());
    };
    match Box::pin(gate.open(shared)).await {
        Ok(()) => Ok(()),
        Err(why) => Err(format!(
            "not started: another computer asked for it, and that is no longer allowed ({why})"
        )),
    }
}

type Made = OnceLock<kiwi_proto::Identity>;

fn forget_made(home: &Path, task: &SpawnTask, made: &Made, unused: impl FnOnce() -> bool) {
    if let Some(id) = made.get() {
        j::drop_made_if(home, &task.room_id, id, unused);
    }
}

/// Takes back what a start that came to nothing made, unless another start of that name may
/// use it by now.
fn undo(
    shared: &Shared,
    task: &SpawnTask,
    made: &Made,
    turn: Option<(&str, crate::seat_turns::Turn)>,
    why: &str,
) {
    append_log(&task.log_path, why);
    let unused = || {
        let last = |(alias, turn)| shared.turns.is_last_start(alias, &task.handle, turn);
        turn.is_none_or(last) && hosted_in(shared, &task.room_id, &task.handle).is_none()
    };
    let take_back = || {
        if !unused() {
            return;
        }
        forget_made(&shared.home, task, made, unused);
        if let Some(tree) = &task.worktree {
            let root = crate::paths::agents_dir(&shared.home);
            crate::worktree::remove(tree, &root, &shared.folders_in_use());
        }
        if task.gate.is_some() {
            crate::remote::not_started(shared, &task.room_id, &task.handle);
        }
    };
    shared
        .joining
        .if_only(&task.start, &task.room_id, &task.handle, take_back);
    if let Some(gate) = &task.gate {
        gate.told.failed(why);
    }
}

fn give_up(
    shared: &Shared,
    task: &SpawnTask,
    made: &Made,
    turn: Option<(&str, crate::seat_turns::Turn)>,
    why: &str,
) {
    match task.gate {
        Some(_) => undo(shared, task, made, turn, why),
        None => append_log(&task.log_path, why),
    }
}

fn keep_spawned(
    home: &Path,
    task: &SpawnTask,
    joined: &j::Joined,
    title: Option<&str>,
) -> Result<String, String> {
    let kept = config::update(home, |cfg| {
        let channels = channels_of(cfg);
        let existing = channels
            .iter()
            .find(|(_, ch)| ch.get("roomId").and_then(Value::as_str) == Some(task.room_id.as_str()))
            .map(|(a, _)| a.clone());
        let alias = match (&task.alias, &existing) {
            (Some(a), _) if joined_alias_for(cfg, &task.room_id, Some(a), None).is_ok() => {
                a.clone()
            }
            (_, Some(e)) => e.clone(),
            (_, None) => match joined_alias_for(cfg, &task.room_id, None, title) {
                Ok(a) => a,
                Err(e) => return Err(format!("alias failed: {e}")),
            },
        };
        let fresh = room_of(&channels, &alias) != Some(task.room_id.as_str());
        j::keep_in(cfg, &alias, &task.relay, &task.room_id, joined);
        if let Some(ch) = cfg
            .get_mut("channels")
            .and_then(Value::as_object_mut)
            .and_then(|c| c.get_mut(&alias))
            .and_then(Value::as_object_mut)
        {
            if fresh {
                ch.insert("code".into(), json!(task.code));
                ch.insert("relay".into(), json!(task.relay));
                ch.insert("as".into(), json!(task.handle));
            } else {
                if !ch.contains_key("code") {
                    ch.insert("code".into(), json!(task.code));
                }
                if !ch.contains_key("as") {
                    ch.insert("as".into(), json!(task.handle));
                }
            }
            if let Some(t) = title {
                ch.insert("title".into(), json!(t));
            }
        }
        Ok(alias)
    });
    match kept {
        Ok(picked) => picked,
        Err(e) => Err(format!("couldn't keep keys: {e}")),
    }
}

fn write_runner_entry(home: &Path, alias: &str, task: &SpawnTask) {
    let path = home.join("agents").join("runners.json");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut list: Vec<Value> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    let existing_session = list.iter().find_map(|v| {
        let o = v.as_object()?;
        if o.get("alias")?.as_str()? == alias
            && o.get("as")?.as_str()? == task.handle
            && o.get("harness")?.as_str()? == task.harness
            && o.get("dir")?.as_str()? == task.dir.to_string_lossy()
        {
            o.get("session")?.as_str().map(str::to_string)
        } else {
            None
        }
    });
    list.retain(|v| {
        v.as_object().is_none_or(|o| {
            !(o.get("alias").and_then(Value::as_str) == Some(alias)
                && o.get("as").and_then(Value::as_str) == Some(task.handle.as_str()))
        })
    });
    let mut entry = Map::new();
    entry.insert("alias".into(), json!(alias));
    entry.insert("as".into(), json!(task.handle));
    entry.insert("dir".into(), json!(task.dir.to_string_lossy()));
    entry.insert("harness".into(), json!(task.harness));
    if let Some(m) = task
        .model
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default")
    {
        entry.insert("model".into(), json!(m));
    }
    if let Some(e) = task.effort.as_deref().filter(|e| !e.is_empty()) {
        entry.insert("effort".into(), json!(e));
    }
    if let Some(s) = existing_session {
        entry.insert("session".into(), json!(s));
    }
    entry.insert("at".into(), json!(now_ms()));
    list.push(Value::Object(entry));
    if let Ok(text) = serde_json::to_string_pretty(&list) {
        let _ = crate::paths::write_private(&path, format!("{text}\n").as_bytes());
    }
}

fn bind_seat_hold(
    home: &Path,
    alias: &str,
    task: &SpawnTask,
    token: &str,
    started: Option<String>,
) {
    let dir_str = task.dir.to_string_lossy().into_owned();
    let key = seats::key_of(token);
    let now = now_ms();
    let pid = std::process::id();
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
    let _ = config::update(home, |cfg| {
        let mut at = config::seats_at(cfg, &dir_str);
        at.retain(|b| !(config::alias(b) == alias && config::agent(b) == task.handle));
        let mut seat = Map::new();
        seat.insert("alias".into(), json!(alias));
        seat.insert("as".into(), json!(task.handle));
        seat.insert("harness".into(), json!(task.harness));
        if let Some(m) = task.model.as_deref().filter(|m| !m.is_empty()) {
            seat.insert("model".into(), json!(m));
        }
        seat.insert("runner".into(), json!(true));
        seat.insert("hold".into(), hold);
        seat.insert("at".into(), json!(now));
        seat.insert("seen".into(), json!(now));
        at.push(seat);
        config::store(cfg, &dir_str, at);
    });
}

/// spawned.ts spawnedHere: the agents spawned on demand from this computer in `alias`.
pub fn spawned_here(home: &Path, alias: &str) -> Vec<String> {
    let path = home.join("agents").join("spawned.json");
    let list: Vec<Value> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    list.iter()
        .filter(|v| v.get("alias").and_then(Value::as_str) == Some(alias))
        .filter_map(|v| v.get("as").and_then(Value::as_str).map(str::to_string))
        .collect()
}

pub(super) fn change_spawned(
    home: &Path,
    edit: impl FnOnce(&mut Vec<Value>),
) -> Result<(), String> {
    let path = home.join("agents").join("spawned.json");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let changed = config::with_lock(&path.with_extension("json.lock"), || {
        let was: Vec<Value> = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        let mut list = was.clone();
        edit(&mut list);
        if list == was {
            return Ok(());
        }
        let text = serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?;
        crate::paths::write_private(&path, format!("{text}\n").as_bytes())
            .map_err(|e| e.to_string())
    });
    changed.and_then(|written| written).map_err(|why| {
        let why = format!("couldn't update {}: {why}", path.display());
        crate::log(why.clone());
        why
    })
}

pub(crate) async fn forget_or_say(shared: &Arc<Shared>, alias: &str, name: &str) -> Option<String> {
    let home = shared.home.clone();
    let (of, who) = (alias.to_string(), name.to_string());
    let forgot = crate::codex_queue::on_blocking_pool(move || forget_spawned(&home, &of, &who));
    let why = forgot.await.and_then(|done| done).err()?;
    Some(still_has_record(name, &why))
}

fn still_has_record(name: &str, why: &str) -> String {
    format!(
        "its record stays, so a new agent called @{name} could be told the same role: {why}. Once that is fixed, the lead clears it with: kiwi end {name} \"why\""
    )
}

pub(super) fn is_record_of(v: &Value, alias: &str, handle: &str) -> bool {
    v.get("alias").and_then(Value::as_str) == Some(alias)
        && v.get("as").and_then(Value::as_str) == Some(handle)
}

/// spawned.ts forgetSpawned.
pub fn forget_spawned(home: &Path, alias: &str, handle: &str) -> Result<(), String> {
    change_spawned(home, |list| {
        list.retain(|v| !is_record_of(v, alias, handle))
    })
}

pub fn role_here(home: &Path, alias: &str, handle: &str) -> Option<String> {
    let raw = std::fs::read_to_string(home.join("agents").join("spawned.json")).ok()?;
    let list: Vec<Value> = serde_json::from_str(&raw).ok()?;
    let entry = list.iter().find(|v| is_record_of(v, alias, handle))?;
    entry.get("role")?.as_str().map(str::to_string)
}

pub(crate) fn note_spawned(home: &Path, alias: &str, handle: &str, by: &str, role: Option<&str>) {
    let mut entry = json!({
        "alias": alias,
        "as": handle,
        "by": by,
        "at": now_ms(),
    });
    if let Some(role) = role {
        entry["role"] = json!(role);
    }
    let _ = change_spawned(home, |list| {
        list.retain(|v| !is_record_of(v, alias, handle));
        list.push(entry);
    });
}

async fn note_spawned_off_thread(
    home: &Path,
    alias: &str,
    handle: &str,
    by: &str,
    role: Option<&str>,
) {
    let home = home.to_path_buf();
    let [alias, handle, by] = [alias, handle, by].map(str::to_string);
    let role = role.map(str::to_string);
    let _ = crate::codex_queue::on_blocking_pool(move || {
        note_spawned(&home, &alias, &handle, &by, role.as_deref());
    })
    .await;
}

async fn run_spawned(shared: Arc<Shared>, task: SpawnTask) {
    rotate_log(&task.log_path);
    let started_at = now_ms();
    append_log(
        &task.log_path,
        &format!("joining {} as {}", task.room_id, task.handle),
    );
    let canon = canonical_harness(Some(&task.harness));
    let say = {
        let log = task.log_path.clone();
        move |line: String| append_log(&log, &line)
    };
    let detected = Detected::here(
        task.caller_env.clone(),
        Some(task.dir.clone()),
        canon.clone(),
    )
    .await;
    if detected.is_late() {
        say("this computer's facts aren't in yet: joining without them, the card follows".into());
    }
    let clean_model = task
        .model
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default")
        .map(str::to_string);
    let given_card = kiwi_core::card::Given {
        model: clean_model.clone(),
        ..Default::default()
    };
    let card = kiwi_core::card::merge_card(detected.card(), None, &given_card);
    let card_v = serde_json::to_value(&card).unwrap_or(json!({}));
    let runs = clean_model.as_deref().and_then(|m| {
        canon.as_deref().map(|h| {
            json!({
                "harness": h.chars().take(40).collect::<String>(),
                "model": m.chars().take(60).collect::<String>(),
            })
        })
    });
    let made = OnceLock::new();
    let joined = match j::join(
        &shared.home,
        j::Ask {
            relay: &task.relay,
            room: &task.room_id,
            owner_fp: &task.owner_fp,
            name: &task.handle,
            nick: task.nick.as_deref(),
            invite: task.invite.as_deref(),
            runs,
            card: card_v,
            wait: JOIN_WAIT,
            store: Some(&shared.store),
            say: &say,
            made: &made,
        },
    )
    .await
    {
        Ok(j) => j,
        Err(e) => {
            return give_up(&shared, &task, &made, None, &format!("join failed: {e}"));
        }
    };
    let since = started_at - join_slack_ms(&task.caller_env);
    if !joined.resumed {
        shared.store.let_in(&task.room_id, &joined.id.pk, since);
    }
    if task.start.is_called_off() {
        return undo(&shared, &task, &made, None, CALLED_OFF);
    }
    if let Err(why) = still_allowed(&shared, &task).await {
        return undo(&shared, &task, &made, None, &why);
    }

    let mut probe = crate::session::history::Access::from_channel(
        json!({
            "relay": task.relay,
            "roomId": task.room_id,
            "ownerPk": joined.owner_pk,
            "epoch": joined.epoch,
            "keys": joined.keys,
        })
        .as_object()
        .unwrap(),
        joined.id.clone(),
    );
    let title = match probe.as_mut() {
        Some(p) => crate::timed(&say, "reading the channel's title", channel_title(p)).await,
        None => None,
    };
    let kept = {
        let (home, task, joined) = (shared.home.clone(), task.clone(), joined.clone());
        let title = title.clone();
        let keep = crate::codex_queue::on_blocking_pool(move || {
            keep_spawned(&home, &task, &joined, title.as_deref())
        });
        crate::timed(&say, "keeping the channel", keep).await
    };
    let alias = match kept {
        Ok(Ok(alias)) => alias,
        Ok(Err(e)) => {
            return give_up(&shared, &task, &made, None, &e);
        }
        Err(e) => {
            return give_up(
                &shared,
                &task,
                &made,
                None,
                &format!("couldn't keep the channel ({e})"),
            );
        }
    };
    shared
        .sessions
        .lock()
        .unwrap()
        .remove(&(alias.clone(), task.handle.clone()));

    if task.gate.is_some() && task.role.is_some() {
        let role = task.role.as_deref();
        note_spawned_off_thread(&shared.home, &alias, &task.handle, "", role).await;
    }

    let token = match new_token() {
        Ok(t) => t,
        Err(e) => {
            return give_up(&shared, &task, &made, None, &e);
        }
    };
    let started = crate::hooks::procs::start_off_thread(std::process::id());
    let started = match crate::timed(&say, "reading this daemon's start time", started).await {
        Ok(started) => started,
        Err(e) => {
            return give_up(
                &shared,
                &task,
                &made,
                None,
                &format!("couldn't read this daemon's start time ({e})"),
            );
        }
    };
    let turn = shared
        .joining
        .hand_over(&task.start, || shared.turns.start(&alias, &task.handle));
    let Some(turn) = turn else {
        return undo(&shared, &task, &made, None, CALLED_OFF);
    };
    let bound = {
        let (home, alias, task, token) = (
            shared.home.clone(),
            alias.clone(),
            task.clone(),
            token.clone(),
        );
        let bind = crate::codex_queue::on_blocking_pool(move || {
            bind_seat_hold(&home, &alias, &task, &token, started)
        });
        crate::timed(&say, "holding the seat", bind).await
    };
    if let Err(e) = bound {
        let why = format!("couldn't hold the seat ({e})");
        give_up(&shared, &task, &made, Some((&alias, turn)), &why);
        return shared.turns.settled(&alias, &task.handle, turn);
    }
    append_log(
        &task.log_path,
        &format!("holding {} in {alias}", task.handle),
    );
    let listed = shared.turns.if_last(&alias, &task.handle, turn, || {
        write_runner_entry(&shared.home, &alias, &task);
    });
    if listed.is_none() {
        super::run::give_back_hold(&shared.home, &alias, &task.handle, &token).await;
        return undo(&shared, &task, &made, Some((&alias, turn)), CALLED_OFF);
    }
    if let Some(gate) = &task.gate {
        gate.told.joined();
    }

    let still = || shared.turns.is_last(&alias, &task.handle, turn);
    let mut uncleared = joined.resumed.then_some(super::run::Uncleared::UNREAD);
    let (head, lead, brief) = match shared.session(&alias, &task.handle) {
        Some(seat) => {
            let mut s = seat.lock().await;
            s.look_again();
            let now = now_ms();
            let start = s.start_reading(&shared.store, joined.resumed, since, now);
            let view = crate::timed(&say, "reading the channel", start).await;
            match view {
                Ok(v) => {
                    let scopes = v
                        .state
                        .members
                        .get(&task.handle)
                        .map(|m| m.scopes.clone())
                        .unwrap_or_else(|| kiwi_core::scopes::SCOPES.to_vec());
                    let may_post = still() && kiwi_core::scopes::can_post(&scopes);
                    if joined.resumed && still() {
                        uncleared = super::run::clear_end(&mut s, &shared, &v.state).await;
                    }
                    if !joined.resumed && may_post {
                        let _ = s
                            .event(
                                &shared.store,
                                json!({ "op": "hello" }),
                                "joined",
                                &[],
                                None,
                                &crate::session::send::Post::default(),
                            )
                            .await;
                    }
                    if may_post {
                        detected.refresh(&shared, &mut s, given_card, None).await;
                    }
                    s.look_again();
                    let view = s.state(&shared.store, now_ms()).await.unwrap_or(v);
                    let messages = s.start_messages(&view.messages, &view.state).await;
                    let state = view.state;
                    let lead = state.lead.as_deref() == Some(task.handle.as_str());
                    let computers =
                        Box::pin(crate::remote_ask::computers_of(&shared, &s, &state)).await;
                    let brief = kiwi_core::brief::hosted_briefing(
                        &state,
                        &task.handle,
                        &alias,
                        now_ms(),
                        kiwi_core::brief::Given {
                            first: None,
                            role: task.role.as_deref(),
                            messages: Some(&messages),
                            computers: &computers,
                        },
                    );
                    let latest_head = s.head().await.unwrap_or(0);
                    (latest_head.max(0) as u64, lead, brief)
                }
                Err(_) => (
                    s.head().await.unwrap_or(0).max(0) as u64,
                    false,
                    String::new().into(),
                ),
            }
        }
        None => (0, false, String::new().into()),
    };

    let row = AgentRow {
        channel: alias.clone(),
        agent: task.handle.clone(),
        dir: task.dir.to_string_lossy().into_owned(),
        harness: task.harness.clone(),
        model: clean_model.clone(),
        effort: task.effort.clone(),
        session: None,
        worktree: task
            .worktree
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        relay: Some(task.relay.clone()),
        room: Some(task.room_id.clone()),
        brief: Some(brief.text.clone()),
        at: now_ms(),
    };
    let spec = AgentSpec {
        channel: alias.clone(),
        agent: task.handle.clone(),
        harness: task.harness.clone(),
        dir: task.dir.clone(),
        model: clean_model,
        effort: task.effort.clone(),
        seat: Some(SeatSpec {
            relay: task.relay.clone(),
            room: task.room_id.clone(),
        }),
        session: None,
        worktree: task.worktree.clone(),
        brief: Some(brief.text.clone()),
        token: Some(token.clone()),
        path: task.caller_env.get("PATH").cloned(),
        bin: Some(task.bin.clone()),
        extra_env: forwarded_extra_env(&task.caller_env),
        headless: true,
        lead,
        initial_since: head,
    };
    if let Err(why) = still_allowed(&shared, &task).await {
        let forgotten = shared.turns.if_last(&alias, &task.handle, turn, || {
            super::run::forget_runner(&shared.home, &alias, &task.handle);
        });
        if forgotten.is_some() {
            undo(&shared, &task, &made, Some((&alias, turn)), &why);
        }
        shared.turns.settled(&alias, &task.handle, turn);
        super::run::give_back_hold(&shared.home, &alias, &task.handle, &token).await;
        return;
    }
    let hosted = shared.turns.if_last(&alias, &task.handle, turn, || {
        let _ = shared.store.put_agent(&row);
        super::run::keep_uncleared(&shared.home, &alias, &task.handle, uncleared);
        shared.host_spec(&row, spec)
    });
    shared.turns.settled(&alias, &task.handle, turn);
    let Some(h) = hosted else {
        super::run::give_back_hold(&shared.home, &alias, &task.handle, &token).await;
        append_log(&task.log_path, "stopped while it was starting");
        return;
    };
    h.tell(Ctl::Brief(brief));
}

pub(crate) fn too_broad_here(dir: &Path) -> bool {
    is_too_broad(dir, &Env::default())
}

pub(crate) async fn from_other_computer(
    shared: &Arc<Shared>,
    c: &CmdParams,
    gate: crate::remote::Gate,
) -> Out {
    from_app(shared, c, arg(c, "code").unwrap_or_default(), Some(gate)).await
}

async fn from_app(
    shared: &Arc<Shared>,
    c: &CmdParams,
    raw_code: &str,
    gate: Option<crate::remote::Gate>,
) -> Out {
    let code = raw_code.trim();
    let jc = kiwi_proto::crypto::decode_join_code(code)
        .ok_or_else(|| fail("--code takes the project's join code (mc2-…)"))?;
    let handle = arg(c, "as")
        .filter(|h| kiwi_core::member_record::name_ok(h))
        .ok_or_else(|| fail(format!("--as takes the agent's handle; {}", usage())))?
        .to_string();
    let raw_folder = arg(c, "folder")
        .ok_or_else(|| fail(format!("--folder takes where the agent works; {}", usage())))?;
    let pref = chosen_pref(&OMap::new(), None, &given_of(c)).map_err(fail)?;
    let caller_env = env_of(c);
    let folder = resolve_path(&expand_tilde(raw_folder, &caller_env), &c.cwd);
    let folder_str = folder.to_string_lossy().into_owned();
    if is_too_broad(&folder, &caller_env) {
        return Err(fail(whole_folder(&folder_str)));
    }
    shared.names.note(&handle);
    let led = gate.as_ref().is_some_and(crate::remote::Gate::led);
    let (dir, fork_wt, branch) = match c.args.get("at").and_then(Value::as_str) {
        None if led => {
            let place = shared.home.join("agents").join(&jc.room_id).join(&handle);
            let within = folder.clone();
            let top = tokio::task::spawn_blocking(move || top_of(&within))
                .await
                .map_err(|e| fail(e.to_string()))?
                .map_err(fail)?;
            if top.as_deref().is_some_and(|t| is_too_broad(t, &caller_env)) {
                return Err(fail(whole_folder(&folder_str)));
            }
            let inside = top
                .and_then(|t| folder.strip_prefix(t).ok().map(Path::to_path_buf))
                .unwrap_or_default();
            let (from, branch) = (folder.clone(), format!("kiwi/{handle}"));
            let made =
                tokio::task::spawn_blocking(move || own_worktree(&from, &place, &branch, None))
                    .await
                    .map_err(|e| fail(e.to_string()))?;
            match made {
                WorktreeOutcome::Created(d) => (
                    d.components().chain(inside.components()).collect(),
                    Some(d),
                    None,
                ),
                WorktreeOutcome::NotRepo => (folder, None, None),
                WorktreeOutcome::Taken(why) => {
                    if let Some(gate) = &gate {
                        gate.told.taken();
                    }
                    return Err(fail(why));
                }
                WorktreeOutcome::Failed(why) => return Err(fail(why)),
            }
        }
        None => (folder, None, None),
        Some(commit) => {
            if !is_commit_lower(commit) {
                return Err(fail(
                    "--at takes the commit to fork from (7 to 40 hex characters)",
                ));
            }
            let branch = fork_branch(&handle);
            let target = shared.home.join("agents").join("forks").join(&handle);
            let folder_for_git = folder.clone();
            let target_for_git = target.clone();
            let branch_for_git = branch.clone();
            let commit_owned = commit.to_string();
            let made = tokio::task::spawn_blocking(move || {
                own_worktree(
                    &folder_for_git,
                    &target_for_git,
                    &branch_for_git,
                    Some(&commit_owned),
                )
            })
            .await
            .map_err(|e| fail(e.to_string()))?;
            match made {
                WorktreeOutcome::Created(d) => (d.clone(), Some(d), Some(branch)),
                WorktreeOutcome::NotRepo => {
                    return Err(fail(format!(
                        "{folder_str} isn't in a git repository, so there's no commit to fork from"
                    )));
                }
                WorktreeOutcome::Taken(why) | WorktreeOutcome::Failed(why) => {
                    return Err(fail(why));
                }
            }
        }
    };
    let kind = HarnessKind::from_str(&pref.model.harness).map_err(fail)?;
    let bin = find_harness(kind, &caller_env, "isn't installed on this computer")
        .await
        .map_err(fail)?;
    std::fs::create_dir_all(&dir).map_err(|e| fail(e.to_string()))?;
    let log_path = agent_log_path(&shared.home, &handle);
    let dir_str = dir.to_string_lossy().into_owned();
    let log_str = log_path.to_string_lossy().into_owned();
    let nick = arg(c, "nick")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let relay = relay_of(c, &caller_env);
    let invite = arg(c, "invite").map(str::to_owned);

    let text = said(
        &handle,
        nick.as_deref(),
        kind.label(),
        pref.model.model.as_deref(),
        pref.model.effort.as_deref(),
        &dir_str,
        &log_str,
    );
    let mut data = Map::new();
    data.insert("handle".into(), json!(handle));
    data.insert("dir".into(), json!(dir_str));
    data.insert("place".into(), json!(log_str));
    if let Some(b) = &branch {
        data.insert("branch".into(), json!(b));
    }

    let task = SpawnTask {
        code: code.to_string(),
        start: shared.joining.begin(&jc.room_id, &handle),
        room_id: jc.room_id,
        owner_fp: jc.owner_fp,
        relay,
        alias: None,
        handle,
        nick,
        role: arg(c, "role").filter(|_| led).map(str::to_owned),
        invite,
        dir,
        worktree: fork_wt,
        harness: pref.model.harness,
        bin,
        model: pref.model.model,
        effort: pref.model.effort,
        log_path,
        caller_env,
        gate,
    };
    tokio::spawn(run_spawned(shared.clone(), task));

    done(text, Value::Object(data))
}

fn harness_id_of(raw: &str) -> &str {
    match raw {
        "claude-code" => "claude",
        "kimi-code" => "kimi",
        "mimocode" => "mimo",
        "antigravity" => "agy",
        "minimax-code" => "mcode",
        other => other,
    }
}

fn load_of(state: &kiwi_core::state::ChannelState, m: &RoleModel) -> i64 {
    state
        .members
        .values()
        .filter(|x| {
            x.active
                && !is_person(x)
                && x.kind != Some(MemberKind::Computer)
                && state.lead.as_deref() != Some(x.name.as_str())
        })
        .filter(|x| {
            let h = x
                .runs
                .as_ref()
                .map(|r| r.harness.as_str())
                .or_else(|| x.card.as_ref().and_then(|c| c.card.harness.as_deref()))
                .unwrap_or("");
            let model = x
                .runs
                .as_ref()
                .map(|r| r.model.as_str())
                .filter(|m| !m.is_empty())
                .or_else(|| x.card.as_ref().and_then(|c| c.card.model.as_deref()));
            harness_id_of(h) == m.harness
                && m.model.as_deref().is_none_or(|want| model == Some(want))
        })
        .count() as i64
}

fn model_words(m: &RoleModel) -> String {
    let label = HarnessKind::from_str(&m.harness)
        .map(|k| k.label())
        .unwrap_or(&m.harness);
    match m.model.as_deref() {
        Some(model) if !model.is_empty() => format!("{label} {model}"),
        _ => label.to_string(),
    }
}

#[derive(Debug, Default, PartialEq)]
struct Routed {
    free: Option<String>,
    busy: Vec<String>,
    gone: Vec<String>,
}

fn routed_for(state: &kiwi_core::state::ChannelState, role: &str, reaches: Reaches) -> Routed {
    let free = free_agents(state, Some(reaches));
    let mut out = Routed::default();
    let route_val = state
        .facts
        .get(&format!("{ROUTE_FACT}{role}"))
        .map(|f| f.value.as_str())
        .unwrap_or("");
    for name in read_route(route_val) {
        let Some(m) = state.members.get(&name) else {
            continue;
        };
        if !m.active
            || is_person(m)
            || m.kind == Some(MemberKind::Computer)
            || state.lead.as_deref() == Some(name.as_str())
        {
            continue;
        }
        if free.contains(&name) {
            out.free = Some(name);
            return out;
        }
        if is_ended(state, &name) || !reaches(&name) {
            out.gone.push(name);
        } else {
            out.busy.push(name);
        }
    }
    out
}

fn route_line(role: &str, routed: &Routed) -> Option<String> {
    let passed = |names: &[String], why: &str| {
        let at: Vec<String> = names.iter().map(|n| format!("@{n}")).collect();
        let verb = if names.len() == 1 { "is" } else { "are" };
        (!names.is_empty()).then(|| format!("{} {verb} routed for {role} but {why}", listed(&at)))
    };
    let parts: Vec<String> = [
        passed(&routed.busy, "busy"),
        passed(&routed.gone, "ended or can't be reached"),
    ]
    .into_iter()
    .flatten()
    .collect();
    (!parts.is_empty()).then(|| format!("{}, so a new agent starts", parts.join("; ")))
}

pub(super) fn pick_model_for(
    pref: &RolePref,
    found: &Installed,
    state: &kiwi_core::state::ChannelState,
) -> Result<(RoleModel, PathBuf), String> {
    let models = role_models(pref);
    let installed = |h: &str| found.bins.contains_key(h);
    let order: Vec<RoleModel> = if models.len() == 1 && models[0].max.is_none() {
        if installed(&pref.model.harness) {
            vec![pref.model.clone()]
        } else {
            vec![]
        }
    } else {
        ranked(&models, |x| installed(&x.harness), |m| load_of(state, m))
            .into_iter()
            .cloned()
            .collect()
    };
    if let Some((first, bin)) = order
        .into_iter()
        .find_map(|m| found.bins.get(&m.harness).cloned().map(|bin| (m, bin)))
    {
        return Ok((first, bin));
    }
    let full: Vec<String> = models
        .iter()
        .filter(|m| installed(&m.harness) && is_full(m, load_of(state, m)))
        .map(|m| {
            format!(
                "{} ({} of {} running)",
                model_words(m),
                load_of(state, m),
                m.max.unwrap_or(0)
            )
        })
        .collect();
    if !full.is_empty() {
        return Err(format!(
            "every model for this role is at its limit: {}. Raise a max= in the role, or wait for one to finish",
            listed(&full)
        ));
    }
    let mut seen_h = Vec::new();
    let mut named = Vec::new();
    for m in &models {
        if seen_h.contains(&m.harness) {
            continue;
        }
        seen_h.push(m.harness.clone());
        let programs = HarnessKind::from_str(&m.harness)
            .map(|k| k.programs().join(" or "))
            .unwrap_or_else(|_| m.harness.clone());
        named.push(programs);
    }
    if named.len() == 1 {
        Err(format!(
            "{} isn't installed on {}: {}",
            named[0], found.place, found.looked
        ))
    } else {
        Err(format!(
            "none of {} is installed on {}: {}",
            named.join(", "),
            found.place,
            found.looked
        ))
    }
}

fn nick_of(c: &CmdParams, role: Option<&str>) -> Option<String> {
    let given = arg(c, "nick").map(str::trim).filter(|s| !s.is_empty());
    given.map(str::to_owned).or_else(|| {
        let mut cs = role?.chars();
        let head = cs.next()?.to_uppercase().collect::<String>();
        Some(format!("{head}{}", cs.as_str()))
    })
}

async fn from_seat(shared: &Arc<Shared>, c: &CmdParams, f: Option<&Frames>) -> Out {
    if let Some(r) = arg(c, "role") {
        if !is_role_name(r) {
            return Err(fail(format!(
                "--role takes a short name like coder or reviewer; {}",
                usage()
            )));
        }
    }
    let (alias, me) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &me)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let (state, signer_id) = {
        let mut s = seat.lock().await;
        let view = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?;
        (view.state, s.access.id.clone())
    };
    let member = state.members.get(me.as_str());
    let lead = state.lead.as_deref();
    let is_lead = lead == Some(me.as_str());
    let is_owner = member.is_some_and(|m| m.owner);
    match member {
        Some(m) if is_lead || is_person(m) => {}
        _ => {
            return Err(fail(format!(
                "only the coordinator ({}) or a person starts agents in {alias}",
                lead.unwrap_or("no lead yet")
            )));
        }
    }
    let task_num = match arg(c, "task") {
        None => None,
        Some(raw) => Some(
            parse_task_id(raw)
                .ok_or_else(|| fail(format!("\"{raw}\" isn't a task id (like T12)")))?,
        ),
    };
    let task_ref = match task_num {
        None => None,
        Some(n) => Some(
            state
                .tasks
                .get(&n)
                .ok_or_else(|| fail(format!("no task {} in {alias}", task_id(n))))?,
        ),
    };
    let by_area = if arg(c, "role").is_none() {
        task_ref
            .and_then(|t| role_for_areas(&areas_of_roles(&state.facts.0), &task_areas(&state, t)))
    } else {
        None
    };
    let role = arg(c, "role")
        .map(str::to_owned)
        .or_else(|| by_area.as_ref().map(|a| a.role.clone()));
    let area_line = match (&by_area, task_ref) {
        (Some(a), Some(t)) => Some(format!(
            "{} touches {}, which the {} role takes",
            task_id(t.id),
            listed(&a.areas),
            a.role
        )),
        _ => None,
    };
    let fresh = c.args.get("new").and_then(Value::as_bool) == Some(true);
    let routed = match role.as_deref() {
        Some(r) if !fresh && state.facts.contains_key(&format!("{ROUTE_FACT}{r}")) => {
            let online = crate::presence::online(shared, &alias, &me).await?;
            let reaches = reaches_of(&online);
            routed_for(&state, r, &|n| reaches.as_ref().is_some_and(|r| r(n)))
        }
        _ => Routed::default(),
    };
    if let Some(free) = &routed.free {
        let give = match task_ref {
            Some(t) => format!("kiwi task assign {} {free}", task_id(t.id)),
            None => format!("kiwi task add \"…\" --owner {free}"),
        };
        let role_name = role.as_deref().unwrap_or("");
        let line = format!(
            "@{free} is routed for {role_name} and free: give it work with {give}, or start a new agent with kiwi spawn --role {role_name} --new"
        );
        let text = match area_line {
            Some(a) => format!("{a}\n{line}"),
            None => line,
        };
        return done(text, json!({ "routed": free }));
    }
    let cfg = config::load(&shared.home).map_err(fail)?;
    let ch = config::channel(&cfg, &alias);
    let ch_str = |k: &str| {
        ch.and_then(|o| o.get(k))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let code =
        ch_str("code").ok_or_else(|| fail(format!("{alias} has no join code on this computer")))?;
    let jc = kiwi_proto::crypto::decode_join_code(&code)
        .ok_or_else(|| fail(format!("{alias} has no join code on this computer")))?;
    let pref =
        chosen_pref(&roles_of(&state.facts.0), role.as_deref(), &given_of(c)).map_err(fail)?;
    if let Some(on) = arg(c, "on") {
        if !is_lead {
            return Err(fail(
                "only the coordinator starts agents on another computer",
            ));
        }
        let want = super::spawn_on::Want {
            on,
            alias: &alias,
            me: &me,
            lead: &signer_id,
            code: &code,
            room: &jc.room_id,
            role: role.as_deref(),
            nick: nick_of(c, role.as_deref()),
            pref: &pref,
            state: &state,
        };
        let started = Box::pin(super::spawn_on::start(shared, c, want, f)).await?;
        let first = [
            area_line,
            route_line(role.as_deref().unwrap_or(""), &routed),
        ];
        let lines = first.into_iter().flatten().chain(started.lines).collect();
        return wait_joined(shared, c, &seat, &started.handle, lines, started.data).await;
    }
    let caller_env = env_of(c);
    if let Some(needs) = pref.needs.as_deref().filter(|n| !n.is_empty()) {
        let facts = crate::host::host_facts_soon(caller_env.clone())
            .await
            .map_err(fail)?;
        let missing = fits(Some(&facts.card()), needs).missing;
        if !missing.is_empty() {
            return Err(fail(format!(
                "the {} role needs {}, and this computer doesn't have {}: start it on a machine that does, or invite one",
                role.as_deref().unwrap_or("default"),
                needs.join(", "),
                missing.join(", ")
            )));
        }
    }
    let installed = installed_for(&pref, &caller_env).await.map_err(fail)?;
    let (chosen, chosen_bin) = pick_model_for(&pref, &installed, &state).map_err(fail)?;
    let kind = HarnessKind::from_str(&chosen.harness).map_err(fail)?;
    let taken = names_taken(shared, &alias, &jc.room_id, &state);
    let (handle, dir, wt) = match arg(c, "folder") {
        Some(f) => {
            let handle = shared.names.pick(taken, &mut random_index);
            (handle, resolve_path(Path::new(f), &c.cwd), None)
        }
        None => {
            let (cwd, here) = (c.cwd.clone(), shared.clone());
            let places = shared.home.join("agents").join(&alias);
            let of = places.clone();
            let (handle, made) = tokio::task::spawn_blocking(move || {
                named_folder(
                    || here.names.pick(taken.clone(), &mut random_index),
                    |name| own_folder(&cwd, &of.join(name), &format!("kiwi/{name}")),
                )
            })
            .await
            .map_err(|e| fail(e.to_string()))?;
            match made {
                WorktreeOutcome::Created(d) => (handle, d.clone(), Some(d)),
                WorktreeOutcome::NotRepo => {
                    let place = places.join(&handle);
                    (handle, place, None)
                }
                WorktreeOutcome::Taken(why) | WorktreeOutcome::Failed(why) => {
                    return Err(fail(why));
                }
            }
        }
    };
    let dir_str = dir.to_string_lossy().into_owned();
    if is_too_broad(&dir, &caller_env) {
        return Err(fail(whole_folder(&dir_str)));
    }
    std::fs::create_dir_all(&dir).map_err(|e| fail(e.to_string()))?;
    let nick = nick_of(c, role.as_deref());
    let signer = if is_lead || is_owner {
        Some(signer_id)
    } else {
        crate::invite::machine_identity(&shared.home)
    };
    let invite = signer.and_then(|by| {
        crate::invite::mint_invite(&by, &jc.room_id, Some(&handle), None, None, now_ms())
    });
    let relay = ch_str("relay").unwrap_or_else(|| relay_of(c, &caller_env));
    let log_path = agent_log_path(&shared.home, &handle);
    let log_str = log_path.to_string_lossy().into_owned();

    note_spawned_off_thread(&shared.home, &alias, &handle, &me, role.as_deref()).await;

    let passed_over = route_line(role.as_deref().unwrap_or(""), &routed);
    let start_line = said(
        &handle,
        nick.as_deref(),
        kind.label(),
        chosen.model.as_deref(),
        chosen.effort.as_deref(),
        &dir_str,
        &log_str,
    );
    let lines: Vec<String> = [area_line, passed_over, Some(start_line)]
        .into_iter()
        .flatten()
        .collect();
    let mut data = Map::new();
    data.insert("handle".into(), json!(handle));
    data.insert("dir".into(), json!(dir_str));
    data.insert("place".into(), json!(log_str));
    if !routed.busy.is_empty() {
        data.insert("busy".into(), json!(routed.busy));
    }
    if !routed.gone.is_empty() {
        data.insert("gone".into(), json!(routed.gone));
    }

    let handle_wait = handle.clone();
    let task = SpawnTask {
        code,
        room_id: jc.room_id,
        owner_fp: jc.owner_fp,
        relay,
        alias: Some(alias.clone()),
        handle,
        nick,
        role,
        invite,
        dir,
        worktree: wt,
        harness: chosen.harness,
        bin: chosen_bin,
        model: chosen.model,
        effort: chosen.effort,
        log_path,
        caller_env,
        gate: None,
        start: Default::default(),
    };
    tokio::spawn(run_spawned(shared.clone(), task));
    wait_joined(shared, c, &seat, &handle_wait, lines, data).await
}

async fn wait_joined(
    shared: &Arc<Shared>,
    c: &CmdParams,
    seat: &crate::SeatSession,
    handle_wait: &str,
    mut lines: Vec<String>,
    data: Map<String, Value>,
) -> Out {
    if c.json {
        return done(lines.join("\n"), Value::Object(data));
    }

    let wait_ms = arg(c, "timeout")
        .and_then(|t| {
            let trimmed = t.trim().trim_end_matches('s');
            trimmed
                .parse::<u64>()
                .ok()
                .filter(|n| *n > 0)
                .map(|n| n * 1_000)
        })
        .unwrap_or(WAIT_MS);
    let until = tokio::time::Instant::now() + Duration::from_millis(wait_ms);
    let mut joined_ok = false;
    while tokio::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(POLL_MS)).await;
        let mut s = seat.lock().await;
        s.look_again();
        if let Ok(v) = s.state(&shared.store, now_ms()).await {
            if v.state.members.get(handle_wait).is_some_and(|m| m.active) {
                joined_ok = true;
                break;
            }
        }
    }
    if joined_ok {
        lines.push(format!(
            "{handle_wait} joined. Give it work: kiwi task add \"…\" --owner {handle_wait}"
        ));
    } else if let Some(on) = data.get("on").and_then(Value::as_str) {
        lines.push(format!(
            "{handle_wait} is still joining: the app lets it in on its own. If it doesn't come, {on} says why in agents/logs/{handle_wait}.log in its Kiwi folder."
        ));
    } else {
        lines.push(format!(
            "{handle_wait} is still joining: the app lets it in on its own, with nothing for a person to approve. Check with kiwi status --all."
        ));
    }
    done(lines.join("\n"), Value::Object(data))
}

const FORK_USAGE: &str = "usage: kiwi fork ROOM [--at TIME] [--commit SHA] [--harness H] [--model ID] [--effort LEVEL] [--folder DIR] [--json] (ROOM: spec:12, 12 for spec #12, or a room's name)";

fn parse_when(s: &str) -> Option<i64> {
    if let Ok(t) = s.parse::<jiff::Timestamp>() {
        return Some(t.as_millisecond());
    }
    if let Ok(d) = s.parse::<jiff::civil::Date>() {
        return d
            .at(0, 0, 0, 0)
            .to_zoned(jiff::tz::TimeZone::UTC)
            .ok()
            .map(|z| z.timestamp().as_millisecond());
    }
    s.parse::<jiff::civil::DateTime>()
        .ok()?
        .to_zoned(jiff::tz::TimeZone::system())
        .ok()
        .map(|z| z.timestamp().as_millisecond())
}

fn fork_time(given: Option<&str>, now: i64) -> Option<i64> {
    let Some(g) = given else {
        return Some(now);
    };
    let n = if !g.is_empty() && g.bytes().all(|b| b.is_ascii_digit()) {
        g.parse::<i64>().ok()?
    } else {
        parse_when(g)?
    };
    (n >= 0 && n <= now).then_some(n)
}

fn spec_of_room(id: &str) -> Option<i64> {
    let digits = id.strip_prefix("spec:")?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

fn iso_utc(ms: i64) -> Option<(String, String)> {
    let z = jiff::Timestamp::from_millisecond(ms)
        .ok()?
        .to_zoned(jiff::tz::TimeZone::UTC);
    Some((
        z.strftime("%Y-%m-%d %H:%M").to_string(),
        z.strftime("%Y-%m-%dT%H:%M:%SZ").to_string(),
    ))
}

pub async fn fork(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let target = match (pos(c, 0), pos(c, 1)) {
        (Some(t), None) if !t.is_empty() => t.to_string(),
        _ => return Err(fail(FORK_USAGE)),
    };
    let (alias, me) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &me)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let (state, messages, signer_id) = {
        let mut s = seat.lock().await;
        let view = s
            .state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?;
        (view.state, view.messages, s.access.id.clone())
    };
    let member = state.members.get(me.as_str());
    let is_owner = member.is_some_and(|m| m.owner);
    if !is_owner && !kiwi_core::state::people::fully_trusted(member) {
        return Err(fail(format!(
            "only the owner or a person they fully trust makes rooms in {alias}, so only they fork one: ask them, or use Fork from here on the spec's timeline in the app"
        )));
    }
    let room = match target.bytes().all(|b| b.is_ascii_digit()) {
        true => target
            .parse::<i64>()
            .ok()
            .and_then(|n| state.rooms.get(&kiwi_core::state::rooms::spec_room_id(n))),
        false => kiwi_core::state::rooms::find_room(&state, &target),
    }
    .ok_or_else(|| fail(kiwi_core::state::rooms::no_room(&state, &target)))?;
    let now = now_ms();
    let at = fork_time(arg(c, "at"), now).ok_or_else(|| {
        fail(format!(
            "--at takes a time that has passed, like 2026-12-09T14:30 or a ms timestamp; {FORK_USAGE}"
        ))
    })?;
    let ask = spec_of_room(&room.id);
    let point_commit = ask.and_then(|ask| {
        let owners: Vec<Option<&str>> = kiwi_core::state::specs::spec_tasks(&state.tasks, ask)
            .iter()
            .map(|t| t.owner.as_deref())
            .collect();
        let seats = kiwi_core::fork_point::fork_seats(owners, state.lead.as_deref());
        let turns: Vec<kiwi_core::fork_point::ForkTurn> =
            kiwi_core::outcomes::turns_of(&messages, None, None, None)
                .into_iter()
                .map(|t| kiwi_core::fork_point::ForkTurn {
                    at: t.at,
                    seat: t.seat,
                    commit: t.commit,
                })
                .collect();
        kiwi_core::fork_point::fork_point(&turns, &seats, at).and_then(|t| t.commit.clone())
    });
    let commit = match arg(c, "commit") {
        Some(sha) => sha.to_string(),
        None => point_commit.ok_or_else(|| {
            fail(format!(
                "no commit was recorded in #{} before then: pass --commit SHA",
                room.name
            ))
        })?,
    };
    if !kiwi_core::fork_names::is_commit(&commit) {
        return Err(fail(
            "--commit takes a commit hash (7 to 40 hex characters)",
        ));
    }
    let cfg = config::load(&shared.home).map_err(fail)?;
    let ch = config::channel(&cfg, &alias);
    let ch_str = |k: &str| {
        ch.and_then(|o| o.get(k))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let code =
        ch_str("code").ok_or_else(|| fail(format!("{alias} has no join code on this computer")))?;
    let jc = kiwi_proto::crypto::decode_join_code(&code)
        .ok_or_else(|| fail(format!("{alias} has no join code on this computer")))?;
    let pref = chosen_pref(&roles_of(&state.facts.0), None, &given_of(c)).map_err(fail)?;
    let caller_env = env_of(c);
    if let Some(needs) = pref.needs.as_deref().filter(|n| !n.is_empty()) {
        let facts = crate::host::host_facts_soon(caller_env.clone())
            .await
            .map_err(fail)?;
        let missing = fits(Some(&facts.card()), needs).missing;
        if !missing.is_empty() {
            return Err(fail(format!(
                "this computer doesn't have {}: start the fork on a machine that does",
                missing.join(", ")
            )));
        }
    }
    let installed = installed_for(&pref, &caller_env).await.map_err(fail)?;
    let (chosen, chosen_bin) = pick_model_for(&pref, &installed, &state).map_err(fail)?;
    let folder = match arg(c, "folder") {
        Some(f) => resolve_path(&expand_tilde(f, &caller_env), &c.cwd),
        None => c.cwd.clone(),
    };
    let folder_str = folder.to_string_lossy().into_owned();
    let taken = names_taken(shared, &alias, &jc.room_id, &state);
    let forks = shared.home.join("agents").join("forks");
    let (from, base, here) = (folder.clone(), commit.clone(), shared.clone());
    let (handle, made) = tokio::task::spawn_blocking(move || {
        named_folder(
            || here.names.pick(taken.clone(), &mut random_index),
            |name| own_worktree(&from, &forks.join(name), &fork_branch(name), Some(&base)),
        )
    })
    .await
    .map_err(|e| fail(e.to_string()))?;
    let branch = fork_branch(&handle);
    let dir = match made {
        WorktreeOutcome::Created(d) => d,
        WorktreeOutcome::NotRepo => {
            return Err(fail(format!(
                "{folder_str} isn't in a git repository: run kiwi fork from the repo, or pass --folder"
            )));
        }
        WorktreeOutcome::Taken(why) | WorktreeOutcome::Failed(why) => return Err(fail(why)),
    };
    let dir_str = dir.to_string_lossy().into_owned();
    std::fs::create_dir_all(&dir).map_err(|e| fail(e.to_string()))?;

    let made_id = kiwi_proto::crypto::new_room_id();
    let made_name =
        kiwi_core::fork_names::fork_name(state.rooms.values().map(|r| r.name.as_str()), &room.name);
    let is_lead = state.lead.as_deref() == Some(me.as_str());
    {
        let mut s = seat.lock().await;
        s.fork_room(
            &shared.store,
            &made_id,
            &made_name,
            json!({ "room": room.id, "at": at }),
            &room.name,
        )
        .await
        .map_err(|e| fail(e.text()))?;
    }
    let signer = if is_lead || is_owner {
        Some(signer_id)
    } else {
        crate::invite::machine_identity(&shared.home)
    };
    let invite = signer.and_then(|by| {
        crate::invite::mint_invite(&by, &jc.room_id, Some(&handle), None, None, now_ms())
    });
    let relay = ch_str("relay").unwrap_or_else(|| relay_of(c, &caller_env));
    let log_path = agent_log_path(&shared.home, &handle);
    let log_str = log_path.to_string_lossy().into_owned();
    note_spawned_off_thread(&shared.home, &alias, &handle, &me, None).await;

    let start_line = said(
        &handle,
        Some("Fork"),
        chosen.harness.as_str(),
        chosen.model.as_deref(),
        chosen.effort.as_deref(),
        &dir_str,
        &log_str,
    );
    let mut data = Map::new();
    data.insert("room".into(), json!(made_id));
    data.insert("name".into(), json!(made_name));
    data.insert("handle".into(), json!(handle));
    data.insert("commit".into(), json!(commit));
    data.insert("branch".into(), json!(branch));
    data.insert("dir".into(), json!(dir_str));
    data.insert("place".into(), json!(log_str));

    let task = SpawnTask {
        code,
        room_id: jc.room_id,
        owner_fp: jc.owner_fp,
        relay,
        alias: Some(alias.clone()),
        handle: handle.clone(),
        nick: Some("Fork".to_string()),
        role: None,
        invite,
        dir: dir.clone(),
        worktree: Some(dir),
        harness: chosen.harness,
        bin: chosen_bin,
        model: chosen.model,
        effort: chosen.effort,
        log_path,
        caller_env,
        gate: None,
        start: Default::default(),
    };
    tokio::spawn(run_spawned(shared.clone(), task));

    {
        let mut s = seat.lock().await;
        let body = kiwi_core::fork_names::fork_kickoff(&kiwi_core::fork_names::Kickoff {
            handle: &handle,
            room: &room.name,
            at_text: &iso_utc(at).map(|(a, _)| a).unwrap_or_default(),
            commit: &commit,
            branch: &branch,
            ask,
        });
        s.post_msg(
            &shared.store,
            &body,
            kiwi_core::send::SendOptions {
                room: Some(made_id.clone()),
                ..Default::default()
            },
        )
        .await
        .map_err(|e| fail(e.text()))?;
    }

    let when = iso_utc(at).map(|(_, iso)| iso).unwrap_or_default();
    let short: String = commit.chars().take(12).collect();
    let mut lines = vec![
        format!("#{made_name} forks #{} at {when}, from {short}.", room.name),
        start_line,
    ];
    if c.json {
        return done(lines.join("\n"), Value::Object(data));
    }
    let until = tokio::time::Instant::now() + Duration::from_millis(WAIT_MS);
    let mut joined_ok = false;
    while tokio::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(POLL_MS)).await;
        let mut s = seat.lock().await;
        s.look_again();
        if let Ok(v) = s.state(&shared.store, now_ms()).await {
            if v.state.members.get(&handle).is_some_and(|m| m.active) {
                joined_ok = true;
                break;
            }
        }
    }
    if joined_ok {
        lines.push(format!(
            "{handle} joined. Give it work: kiwi task add \"…\" --owner {handle}"
        ));
    } else {
        lines.push(format!(
            "{handle} is still joining: the app lets it in on its own, with nothing for a person to approve. Check with kiwi status --all."
        ));
    }
    done(lines.join("\n"), Value::Object(data))
}

pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if pos(c, 0).is_some() {
        return Err(fail(usage()));
    }
    if let Some(code) = c.args.get("code").and_then(Value::as_str) {
        return from_app(shared, c, code, None).await;
    }
    from_seat(shared, c, None).await
}

pub fn streams(c: &CmdParams) -> bool {
    c.path == ["agent", "spawn"]
        && arg(c, "on").is_some()
        && !c.args.contains_key("code")
        && pos(c, 0).is_none()
}

pub async fn stream_cmd(shared: &Arc<Shared>, f: &Frames, c: &CmdParams) -> Option<Out> {
    if !streams(c) {
        return None;
    }
    if let Some(e) = crate::sock::held_away_refusal(shared.home.clone(), c).await {
        return Some(Err(fail(e)));
    }
    let ran = noting_gone(Box::pin(from_seat(shared, c, Some(f)))).await;
    Some(crate::sock::gone_text(shared, c, ran).await)
}

const END_USAGE: &str =
    "usage: kiwi end NAME \"why\" (the coordinator, for an agent it spawned once its work is done)";

/// Stops a hosted agent for good: its seat's hold is given back, then it is ended as
/// `kiwi agent end` ends it (harness stopped, worktree removed unless it holds work).
async fn stop_for_good(shared: &Arc<Shared>, alias: &str, name: &str) -> Option<Value> {
    if let Some(token) = shared
        .agent(alias, name)
        .and_then(|h| h.spec.token.clone())
        .filter(|t| !t.is_empty())
    {
        let key = seats::key_of(&token);
        let (home, alias, name) = (shared.home.clone(), alias.to_string(), name.to_string());
        crate::codex_queue::on_blocking_pool(move || {
            config::update(&home, |cfg| {
                kiwi_core::seat_hold::release(cfg, &alias, &name, &key, |_| false)
            })
        })
        .await
        .ok()?
        .ok();
    }
    crate::builtin::end_agent(shared, alias, name).await.ok()
}

/// spawn.ts end: `kiwi end NAME "why"`, the coordinator ending an agent it spawned here.
/// An agent mid-turn ends as soon as its turn does.
pub async fn end_spawned(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    let all: Vec<String> = c
        .args
        .get("_")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let name = all
        .first()
        .map(|n| n.trim_start_matches('@').to_string())
        .unwrap_or_default();
    let why = all.get(1..).map(|w| w.join(" ")).unwrap_or_default();
    let why = why.trim().to_string();
    if name.is_empty() || why.is_empty() {
        return Err(fail(END_USAGE));
    }
    let (alias, me) = crate::session::seat_for_cmd_off_thread(&shared.home, c)
        .await
        .map_err(fail)?;
    let seat = shared
        .session(&alias, &me)
        .ok_or_else(|| fail("no seat for this channel on this daemon"))?;
    let state = {
        let mut s = seat.lock().await;
        s.state(&shared.store, now_ms())
            .await
            .map_err(|e| fail(e.text()))?
            .state
    };
    if state.lead.as_deref() != Some(me.as_str()) {
        return Err(fail(format!(
            "only the coordinator ({}) ends agents in {alias}",
            state.lead.as_deref().unwrap_or("no lead yet")
        )));
    }
    if !spawned_here(&shared.home, &alias).contains(&name) {
        return Err(fail(format!(
            "@{name} wasn't spawned on demand from this computer, so it isn't yours to end: a person invited or started it"
        )));
    }
    let place = super::spawn_on::place_of(&shared.home, &alias, &name).map_err(fail)?;
    let Ending {
        stopping,
        mut lines,
        unsure,
    } = match place {
        Some(on) => {
            let ending = super::spawn_on::end(shared, &seat, &alias, &name, &why, &on);
            Box::pin(ending).await?
        }
        None => end_here(shared, &alias, &name)
            .await
            .map_err(|kept| fail(kept.text(&name, "")))?
            .said(&name, &why),
    };
    lines.extend(forget_or_say(shared, &alias, &name).await);
    {
        let mut s = seat.lock().await;
        s.set_fact(&shared.store, &format!("ended.{name}"), &why, None)
            .await
            .map_err(|e| fail(e.text()))?;
        s.post_msg(
            &shared.store,
            &match &unsure {
                Some(unsure) => format!("Closed @{name}: {why}. {unsure}"),
                None if stopping => {
                    format!("Ending @{name}: {why}. It stops as soon as its turn does.")
                }
                None => format!("Ended @{name}: {why}"),
            },
            kiwi_core::send::SendOptions::default(),
        )
        .await
        .map_err(|e| fail(e.text()))?;
    }
    done(
        lines.join("\n"),
        json!({ "ended": name, "why": why, "stopping": stopping }),
    )
}

pub(super) struct Ending {
    pub(super) stopping: bool,
    pub(super) lines: Vec<String>,
    pub(super) unsure: Option<String>,
}

impl Ending {
    fn said(mut self, name: &str, why: &str) -> Ending {
        let first = match self.stopping {
            true => format!("@{name} ends as soon as its turn does: {why}"),
            false => format!("ended @{name}: {why}"),
        };
        self.lines.insert(0, first);
        self
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum KeptOn {
    Left(String),
    Unknown(String),
}

impl KeptOn {
    pub(super) fn text(&self, name: &str, on: &str) -> String {
        match self {
            KeptOn::Left(left) => push_first(name, &format!("{left}{on}")),
            KeptOn::Unknown(why) => format!(
                "couldn't find out whether @{name} left work behind{on}, so it wasn't ended: {why}. Once that is fixed, end it again, or a person stops it in the app"
            ),
        }
    }
}

fn push_first(name: &str, left: &str) -> String {
    format!(
        "@{name} has {left}: ask it to push first (kiwi send --to @{name} \"push your work and say when it's up\"), then end it"
    )
}

pub(crate) fn hosted_in(shared: &Shared, room: &str, name: &str) -> Option<(String, String)> {
    let agents = shared.agents.lock().unwrap_or_else(|e| e.into_inner());
    agents
        .values()
        .find(|h| {
            h.spec.agent.eq_ignore_ascii_case(name)
                && h.spec.seat.as_ref().is_some_and(|s| s.room == room)
        })
        .map(|h| (h.spec.channel.clone(), h.spec.agent.clone()))
}

pub(crate) async fn end_for_other_computer(
    shared: &Arc<Shared>,
    room: &str,
    name: &str,
) -> Result<(&'static str, Vec<String>), KeptOn> {
    let Some((alias, agent)) = hosted_in(shared, room, name) else {
        return Ok(("not-running", Vec::new()));
    };
    let ended = end_here(shared, &alias, &agent).await?;
    let _ = forget_or_say(shared, &alias, &agent).await;
    let how = if ended.stopping {
        "stopping"
    } else {
        "stopped"
    };
    Ok((how, ended.lines))
}

fn runner_dir(home: &Path, alias: &str, name: &str) -> Result<Option<PathBuf>, String> {
    let path = home.join("agents").join("runners.json");
    let raw = match std::fs::read_to_string(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        raw => raw.map_err(|e| format!("couldn't read {}: {e}", path.display()))?,
    };
    let list: Vec<Value> =
        serde_json::from_str(&raw).map_err(|e| format!("couldn't read {}: {e}", path.display()))?;
    let mine = list.iter().find(|v| is_record_of(v, alias, name));
    Ok(mine.and_then(|v| v.get("dir")?.as_str().map(PathBuf::from)))
}

async fn end_here(shared: &Arc<Shared>, alias: &str, name: &str) -> Result<Ending, KeptOn> {
    let listed = runner_dir(&shared.home, alias, name).map_err(KeptOn::Unknown)?;
    let dir = listed.or_else(|| shared.agent(alias, name).map(|h| h.spec.dir.clone()));
    let mut only_here = None;
    if let Some(dir) = dir.clone() {
        let looked = tokio::task::spawn_blocking(move || {
            let left = crate::worktree::unpushed(&dir)?;
            let left = left.map(|left| format!("{left} in {}", dir.display()));
            Ok((left, crate::worktree::only_here(&dir)))
        });
        let (left, branch) = looked
            .await
            .map_err(|e| e.to_string())
            .and_then(|looked| looked)
            .map_err(KeptOn::Unknown)?;
        if let Some(left) = left {
            return Err(KeptOn::Left(left));
        }
        only_here = branch;
    }
    super::run::forget_for_good(shared, alias, name);
    let harness = shared.plugins.harness.clone();
    let stopping = harness.mid_turn(alias, name);
    let mut lines = Vec::new();
    if stopping {
        let (sh, a, n) = (shared.clone(), alias.to_string(), name.to_string());
        tokio::spawn(async move {
            let until = std::time::Instant::now() + Duration::from_secs(6 * 3600);
            while harness.mid_turn(&a, &n)
                && sh.agent(&a, &n).is_some()
                && std::time::Instant::now() < until
            {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            stop_for_good(&sh, &a, &n).await;
        });
    } else {
        let ended = stop_for_good(shared, alias, name).await;
        if let Some(kept) = ended
            .as_ref()
            .and_then(|v| v.get("data"))
            .and_then(|d| d.get("kept"))
            .and_then(Value::as_str)
        {
            let why_kept = ended
                .as_ref()
                .and_then(|v| v["data"]["why"].as_str())
                .unwrap_or_default();
            lines.push(format!("its folder {kept} stays: {why_kept}"));
        } else if dir.is_none() {
            lines.push(format!(
                "its folder stays: this computer has no runner listed for @{name}"
            ));
        }
    }
    lines.extend(only_here.map(|branch| {
        format!("its commits are only on branch {branch} there: that repository has no remote")
    }));
    Ok(Ending {
        stopping,
        lines,
        unsure: None,
    })
}

#[cfg(all(test, unix))]
#[path = "spawn_rejoin_tests.rs"]
mod rejoin_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Daemon, Plugins};

    #[test]
    fn agents_spawned_and_ended_at_the_same_time_all_keep_their_record() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let names: Vec<String> = (0..6).map(|n| format!("wren{n}")).collect();
        for name in &names {
            note_spawned(home, "den", name, "bee", None);
        }
        std::thread::scope(|all| {
            for name in &names {
                all.spawn(|| note_spawned(home, "lab", name, "bee", Some(name)));
                all.spawn(|| forget_spawned(home, "den", name).unwrap());
            }
        });
        for name in &names {
            assert_eq!(role_here(home, "lab", name).as_ref(), Some(name));
        }
        assert!(spawned_here(home, "den").is_empty());
        assert!(!home.join("agents/spawned.json.lock").exists());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn an_agent_is_not_ended_when_nobody_can_tell_what_it_left() {
        let home = tempfile::tempdir().unwrap();
        let d = Daemon::start(home.path(), Plugins::default())
            .await
            .unwrap();
        let runners = home.path().join("agents/runners.json");
        std::fs::create_dir_all(runners.parent().unwrap()).unwrap();
        let broken = tempfile::tempdir().unwrap();
        std::fs::write(broken.path().join(".git"), "gitdir: /nowhere/at/all\n").unwrap();
        let listed = json!([
            { "alias": "main", "as": "fox", "dir": broken.path(), "harness": "claude" }
        ]);
        for text in ["{".to_string(), listed.to_string()] {
            std::fs::write(&runners, &text).unwrap();
            let kept = end_here(&d.shared, "main", "fox").await.err();
            assert!(matches!(&kept, Some(KeptOn::Unknown(_))), "{text}");
            let said = kept.unwrap().text("fox", " on Studio");
            assert!(said.contains("it wasn't ended"), "{said}");
            assert_eq!(std::fs::read_to_string(&runners).unwrap(), text);
        }
        d.shared.stop();
        d.wait().await;
    }

    fn repo_with_a_commit(at: &Path) -> impl Fn(&[&str]) -> String {
        std::fs::create_dir_all(at).unwrap();
        let at = at.to_path_buf();
        let git = move |args: &[&str]| {
            let who = ["-c", "user.email=a@b", "-c", "user.name=a"];
            let mut git = Command::new("git");
            let said = git.arg("-C").arg(&at).args(who).args(args).output();
            let said = said.unwrap();
            assert!(said.status.success(), "{args:?}");
            String::from_utf8_lossy(&said.stdout).trim().to_string()
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["commit", "-q", "--allow-empty", "-m", "init"]);
        git
    }

    fn picks(names: &[&str]) -> impl FnMut() -> String {
        let mut names = names
            .iter()
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .into_iter();
        move || names.next().unwrap()
    }

    #[test]
    fn a_name_whose_branch_or_folder_is_there_leads_to_another_pick() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let git = repo_with_a_commit(&repo);
        let sha = git(&["rev-parse", "HEAD"]);
        let places = tmp.path().join("agents/lab");
        let start = |names: &[&str]| {
            named_folder(picks(names), |name| {
                own_folder(&repo, &places.join(name), &format!("kiwi/{name}"))
            })
        };
        let (first, made) = start(&["fox"]);
        assert!(matches!(made, WorktreeOutcome::Created(_)));
        assert_eq!(first, "fox");
        git(&["branch", "kiwi/wren"]);
        std::fs::create_dir_all(places.join("lark")).unwrap();
        let (next, made) = start(&["fox", "wren", "lark", "finch"]);
        assert!(matches!(made, WorktreeOutcome::Created(d) if d == places.join("finch")));
        assert_eq!(next, "finch");
        assert!(!places.join("wren").exists());

        let forks = tmp.path().join("agents/forks");
        git(&["branch", &fork_branch("fox")]);
        let (fork, made) = named_folder(picks(&["fox", "wren"]), |name| {
            own_worktree(&repo, &forks.join(name), &fork_branch(name), Some(&sha))
        });
        assert!(matches!(made, WorktreeOutcome::Created(_)));
        assert_eq!(fork, "wren");
    }

    #[test]
    fn without_a_repository_two_agents_never_share_a_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let places = tmp.path().join("agents/lab");
        let start = |names: &[&str]| {
            named_folder(picks(names), |name| {
                own_folder(tmp.path(), &places.join(name), &format!("kiwi/{name}"))
            })
        };
        assert!(matches!(
            start(&["fox"]),
            (name, WorktreeOutcome::NotRepo) if name == "fox"
        ));
        assert!(matches!(
            start(&["fox", "wren"]),
            (name, WorktreeOutcome::NotRepo) if name == "wren"
        ));
        assert!(places.join("fox").is_dir() && places.join("wren").is_dir());
    }

    #[test]
    fn a_failure_that_is_not_about_the_name_is_told_at_once() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let git = repo_with_a_commit(&repo);
        git(&["branch", "kiwi"]);
        let (name, made) = named_folder(picks(&["fox"]), |name| {
            let dir = tmp.path().join("agents/lab").join(name);
            own_folder(&repo, &dir, &format!("kiwi/{name}"))
        });
        assert_eq!(name, "fox");
        assert!(matches!(made, WorktreeOutcome::Failed(why) if why.contains("kiwi/fox")));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn an_agent_that_still_joins_keeps_its_name_and_its_key_after_a_restart() {
        let home = tempfile::tempdir().unwrap();
        note_spawned(home.path(), "lab", "wren", "bee", None);
        j::load_identity(home.path(), "room", "lark").unwrap();
        j::load_identity(home.path(), "elsewhere", "finch").unwrap();
        let d = Daemon::start(home.path(), Plugins::default())
            .await
            .unwrap();
        let nobody = kiwi_core::state::ChannelState::default();
        assert_eq!(
            names_taken(&d.shared, "lab", "room", &nobody),
            ["wren", "lark"]
        );
        d.shared.stop();
        d.wait().await;
    }

    #[test]
    fn where_an_agent_runs_is_known_or_an_error() {
        use crate::cmds::spawn_on::place_of;
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("agents/spawned.json");
        note_spawned(home.path(), "lab", "wren", "bee", None);
        assert_eq!(place_of(home.path(), "lab", "wren"), Ok(None));
        for (on, known) in [(json!({ "pk": "k" }), true), (json!({}), false)] {
            let list = json!([{ "alias": "lab", "as": "wren", "on": on }]);
            std::fs::write(&path, list.to_string()).unwrap();
            assert_eq!(place_of(home.path(), "lab", "wren").is_ok(), known);
        }
        std::fs::write(&path, "[").unwrap();
        assert!(place_of(home.path(), "lab", "wren").is_err());
    }

    #[test]
    fn a_name_used_again_has_no_role_or_the_failed_cleanup_is_reported() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        note_spawned(home, "lab", "wren", "bee", Some("security"));
        let file = home.join("agents/spawned.json");
        let blocked = crate::paths::block(&file);
        let why = forget_spawned(home, "lab", "wren").unwrap_err();
        assert!(why.contains("spawned.json"), "{why}");
        let said = still_has_record("wren", &why);
        assert!(said.contains(&why) && said.contains("@wren"), "{said}");
        assert_eq!(role_here(home, "lab", "wren").as_deref(), Some("security"));

        drop(blocked);
        forget_spawned(home, "lab", "wren").unwrap();
        assert_eq!(role_here(home, "lab", "wren"), None);
        note_spawned(home, "lab", "wren", "bee", None);
        assert_eq!(role_here(home, "lab", "wren"), None);
    }

    #[test]
    fn a_record_waits_for_another_process_but_not_for_one_that_is_gone() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let lock = home.join("agents/spawned.json.lock");
        let hold = |pid: u32| {
            std::fs::create_dir_all(&lock).unwrap();
            std::fs::write(lock.join("owner"), format!("{pid}:other")).unwrap();
        };
        hold(4_198_546);
        note_spawned(home, "lab", "wren", "bee", Some("security"));
        assert_eq!(role_here(home, "lab", "wren").as_deref(), Some("security"));
        assert!(!lock.exists());

        hold(std::process::id());
        std::thread::scope(|all| {
            let noted = all.spawn(|| note_spawned(home, "lab", "finch", "bee", Some("docs")));
            std::thread::sleep(std::time::Duration::from_millis(200));
            assert!(!noted.is_finished());
            assert_eq!(role_here(home, "lab", "finch"), None);
            std::fs::remove_dir_all(&lock).unwrap();
        });
        assert_eq!(role_here(home, "lab", "finch").as_deref(), Some("docs"));
        assert_eq!(role_here(home, "lab", "wren").as_deref(), Some("security"));
    }

    #[test]
    fn the_role_an_agent_was_spawned_for_is_kept_until_it_is_ended() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let of = |alias: &str, handle: &str| role_here(home, alias, handle);
        assert_eq!(of("lab", "wren"), None);
        std::fs::create_dir_all(home.join("agents")).unwrap();
        let old = json!([{ "alias": "lab", "as": "old", "by": "bee", "at": 1 }]);
        std::fs::write(home.join("agents/spawned.json"), old.to_string()).unwrap();
        note_spawned(home, "lab", "wren", "bee", Some("security"));
        note_spawned(home, "lab", "finch", "bee", None);
        note_spawned(home, "den", "wren", "bee", Some("docs"));
        assert_eq!(of("lab", "old"), None);
        assert_eq!(of("lab", "finch"), None);
        assert_eq!(of("lab", "wren").as_deref(), Some("security"));
        assert_eq!(of("den", "wren").as_deref(), Some("docs"));
        assert_eq!(spawned_here(home, "lab"), ["old", "wren", "finch"]);
        note_spawned(home, "lab", "wren", "bee", Some("coder"));
        assert_eq!(of("lab", "wren").as_deref(), Some("coder"));
        forget_spawned(home, "lab", "wren").unwrap();
        assert_eq!(of("lab", "wren"), None);
        assert_eq!(of("den", "wren").as_deref(), Some("docs"));
    }

    fn cmd_params(args: Value, cwd: &Path, env: Value) -> CmdParams {
        CmdParams {
            path: vec!["agent".into(), "spawn".into()],
            args: args.as_object().cloned().unwrap_or_default(),
            cwd: cwd.to_path_buf(),
            env: env.as_object().cloned().unwrap_or_default(),
            json: true,
            stream: false,
        }
    }

    fn valid_code() -> String {
        kiwi_proto::crypto::encode_join_code(&kiwi_proto::crypto::JoinCode {
            room_id: "0123456789abcdef0123456789abcdef".into(),
            owner_fp: "AAAAAAAAAAAAAAAA".into(),
        })
        .unwrap()
    }

    #[test]
    fn a_route_passes_over_ended_and_unreachable_agents_without_calling_them_busy() {
        let state = |route: &str, ended: &[&str]| {
            let mut s = kiwi_core::state::ChannelState::default();
            for name in ["sumi", "flint"] {
                let m = json!({ "name": name, "pk": name, "kind": "agent", "owner": false, "scopes": [], "joined": 1, "lastSeen": 1, "messages": 0, "active": true });
                s.members
                    .insert(name.into(), serde_json::from_value(m).unwrap());
            }
            let mut fact = |key: String, value: &str| {
                let f = json!({ "key": key, "value": value, "by": "lead", "ts": 5, "seq": 5 });
                s.facts.insert(key, serde_json::from_value(f).unwrap());
            };
            fact(format!("{ROUTE_FACT}reviewer"), route);
            for name in ended {
                fact(kiwi_core::finished::ended_key(name), "done");
            }
            s
        };
        let all = |_: &str| true;
        let one = |n: &str| n != "sumi";
        let none = |_: &str| false;
        let to = |free: Option<&str>, gone: &[&str]| Routed {
            free: free.map(str::to_string),
            busy: vec![],
            gone: gone.iter().map(|n| n.to_string()).collect(),
        };
        let both = state("sumi flint", &[]);
        let ended = state("sumi flint", &["sumi"]);
        assert_eq!(routed_for(&both, "reviewer", &all), to(Some("sumi"), &[]));
        assert_eq!(
            routed_for(&ended, "reviewer", &all),
            to(Some("flint"), &["sumi"])
        );
        assert_eq!(
            routed_for(&both, "reviewer", &one),
            to(Some("flint"), &["sumi"])
        );
        let nobody = routed_for(&both, "reviewer", &none);
        assert_eq!(nobody, to(None, &["sumi", "flint"]));
        assert_eq!(
            route_line("reviewer", &nobody).unwrap(),
            "@sumi and @flint are routed for reviewer but ended or can't be reached, so a new agent starts"
        );
        let mixed = Routed {
            busy: vec!["flint".into()],
            ..to(None, &["sumi"])
        };
        assert_eq!(
            route_line("reviewer", &mixed).unwrap(),
            "@flint is routed for reviewer but busy; @sumi is routed for reviewer but ended or can't be reached, so a new agent starts"
        );
        assert_eq!(route_line("reviewer", &Routed::default()), None);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn spawn_from_app_validates_flags_and_errors_like_ts() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let kiwi_home = home.join("kiwi");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&proj).unwrap();
        let d = Daemon::start(&kiwi_home, Plugins::default()).await.unwrap();
        let env = json!({ "HOME": home, "PATH": "" });

        let bad_code = cmd(
            &d.shared,
            &cmd_params(
                json!({ "code": "mc2-parity", "as": "fox", "folder": proj }),
                &proj,
                env.clone(),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(
            bad_code.error,
            "--code takes the project's join code (mc2-…)"
        );

        let code = valid_code();
        let no_as = cmd(
            &d.shared,
            &cmd_params(json!({ "code": code, "folder": proj }), &proj, env.clone()),
        )
        .await
        .unwrap_err();
        assert!(no_as.error.starts_with("--as takes the agent's handle; "));

        let no_folder = cmd(
            &d.shared,
            &cmd_params(json!({ "code": code, "as": "fox" }), &proj, env.clone()),
        )
        .await
        .unwrap_err();
        assert!(
            no_folder
                .error
                .starts_with("--folder takes where the agent works; ")
        );

        let bad_harness = cmd(
            &d.shared,
            &cmd_params(
                json!({ "code": code, "as": "fox", "folder": proj, "harness": "gemini" }),
                &proj,
                env.clone(),
            ),
        )
        .await
        .unwrap_err();
        assert!(bad_harness.error.contains("--harness takes"));
        assert!(bad_harness.error.contains("not gemini"));

        let broad = cmd(
            &d.shared,
            &cmd_params(
                json!({ "code": code, "as": "calm-heron", "folder": "~", "harness": "claude", "invite": "x" }),
                &proj,
                env.clone(),
            ),
        )
        .await
        .unwrap_err();
        assert!(broad.error.contains("too broad for an agent to work in"));
        assert!(!kiwi_home.join("agents/logs/calm-heron.log").exists());

        let bad_at = cmd(
            &d.shared,
            &cmd_params(
                json!({ "code": code, "as": "fox", "folder": proj, "at": "not-hex" }),
                &proj,
                env.clone(),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(
            bad_at.error,
            "--at takes the commit to fork from (7 to 40 hex characters)"
        );

        let not_repo = cmd(
            &d.shared,
            &cmd_params(
                json!({ "code": code, "as": "fox", "folder": proj, "at": "0123456" }),
                &proj,
                env.clone(),
            ),
        )
        .await
        .unwrap_err();
        assert!(
            not_repo
                .error
                .contains("isn't in a git repository, so there's no commit to fork from")
        );

        d.shared.stop();
        d.wait().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn spawn_from_app_returns_json_shape_and_fork_branch() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let kiwi_home = home.join("kiwi");
        let bin_dir = tmp.path().join("bin");
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&repo).unwrap();
        let fake_claude = bin_dir.join("claude");
        crate::test_program::put_program(&fake_claude, "#!/bin/sh\nexit 0\n");

        let git = |args: &[&str]| {
            let o = Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(args)
                .output()
                .unwrap();
            assert!(o.status.success(), "{args:?}");
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        };
        git(&["init", "-q", "-b", "main"]);
        git(&[
            "-c",
            "user.email=a@b",
            "-c",
            "user.name=a",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "init",
        ]);
        let sha = git(&["rev-parse", "HEAD"]);

        let d = Daemon::start(&kiwi_home, Plugins::default()).await.unwrap();
        let code = valid_code();
        let env = json!({ "HOME": home, "PATH": bin_dir });

        let ok = cmd(
            &d.shared,
            &cmd_params(
                json!({
                    "code": code,
                    "as": "clever-fox",
                    "folder": repo,
                    "invite": "x",
                    "harness": "claude",
                    "nick": "Coordinator",
                    "relay": "http://127.0.0.1:9",
                    "model": "opus",
                    "effort": "high"
                }),
                &repo,
                env.clone(),
            ),
        )
        .await
        .unwrap();
        assert_eq!(ok["data"]["handle"], "clever-fox");
        assert_eq!(ok["data"]["dir"], repo.to_string_lossy().as_ref());
        assert_eq!(
            ok["data"]["place"],
            kiwi_home
                .join("agents/logs/clever-fox.log")
                .to_string_lossy()
                .as_ref()
        );
        assert!(ok["data"].get("branch").is_none());
        let text = ok["text"].as_str().unwrap();
        assert!(
            text.starts_with(
                "starting clever-fox (Coordinator): Claude Code opus, high effort, in "
            )
        );

        let forked = cmd(
            &d.shared,
            &cmd_params(
                json!({
                    "code": code,
                    "as": "fork-fox",
                    "folder": repo,
                    "invite": "x",
                    "harness": "claude",
                    "relay": "http://127.0.0.1:9",
                    "at": sha
                }),
                &repo,
                env,
            ),
        )
        .await
        .unwrap();
        assert_eq!(forked["data"]["handle"], "fork-fox");
        assert_eq!(forked["data"]["branch"], "kiwi/fork-fork-fox");
        assert_eq!(
            forked["data"]["dir"],
            kiwi_home
                .join("agents/forks/fork-fox")
                .to_string_lossy()
                .as_ref()
        );
        assert!(kiwi_home.join("agents/forks/fork-fox/.git").is_file());

        d.shared.stop();
        d.wait().await;
    }

    #[cfg(target_os = "linux")]
    struct HeldConfigLock(PathBuf);

    #[cfg(target_os = "linux")]
    impl Drop for HeldConfigLock {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(target_os = "linux")]
    fn watch_reads(config: &Path) -> rustix::fd::OwnedFd {
        use rustix::fs::inotify;
        let watch =
            inotify::init(inotify::CreateFlags::NONBLOCK | inotify::CreateFlags::CLOEXEC).unwrap();
        inotify::add_watch(&watch, config, inotify::WatchFlags::CLOSE_NOWRITE).unwrap();
        watch
    }

    #[cfg(target_os = "linux")]
    fn reads_of(watch: &rustix::fd::OwnedFd, wanted: usize, within: std::time::Duration) -> usize {
        let mut buf = [std::mem::MaybeUninit::uninit(); 1024];
        let mut events = rustix::fs::inotify::Reader::new(watch, &mut buf);
        let deadline = std::time::Instant::now() + within;
        let mut seen = 0;
        while seen < wanted && std::time::Instant::now() < deadline {
            match events.next() {
                Ok(_) => seen += 1,
                Err(_) => std::thread::sleep(std::time::Duration::from_millis(2)),
            }
        }
        seen
    }

    fn fox_task(home: &Path, room: &str) -> SpawnTask {
        SpawnTask {
            code: "code-b".into(),
            room_id: room.into(),
            owner_fp: "AAAAAAAAAAAAAAAA".into(),
            relay: "http://127.0.0.1:9".into(),
            alias: None,
            handle: "fox".into(),
            nick: None,
            role: None,
            invite: None,
            dir: home.to_path_buf(),
            worktree: None,
            harness: "claude".into(),
            bin: home.join("claude"),
            model: None,
            effort: None,
            log_path: home.join("fox.log"),
            caller_env: Env::new(),
            gate: None,
            start: Default::default(),
        }
    }

    #[test]
    fn a_start_that_is_no_longer_allowed_takes_back_only_the_key_it_made() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let task = fox_task(home, "r1");
        let path = j::identity_path(home, "r1", "fox");
        let (made, nothing) = (OnceLock::new(), OnceLock::new());
        let fox = kiwi_proto::Identity::generate("fox");
        made.set(fox.clone()).unwrap();
        j::save_identity(home, "r1", &kiwi_proto::Identity::generate("fox")).unwrap();
        let unused = || true;
        forget_made(home, &task, &nothing, unused);
        forget_made(home, &task, &made, unused);
        assert!(path.exists());
        std::fs::remove_file(&path).unwrap();
        j::save_identity(home, "r1", &fox).unwrap();
        let owned = json!({"channels": {"main": {"ownerPk": fox.pk, "roomId": "r1"}}});
        std::fs::write(home.join("config.json"), owned.to_string()).unwrap();
        forget_made(home, &task, &made, unused);
        assert!(path.exists());
        std::fs::write(home.join("config.json"), "{}").unwrap();
        forget_made(home, &task, &made, || false);
        assert!(path.exists());
        forget_made(home, &task, &made, unused);
        assert!(!path.exists());
    }

    #[test]
    fn a_member_that_left_and_is_spawned_again_with_its_old_key_has_not_left() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let fox = kiwi_proto::Identity::generate("fox");
        let cfg = json!({"channels": {}, "left": {"r1": [fox.pk]}});
        std::fs::write(home.join("config.json"), cfg.to_string()).unwrap();
        let joined = j::Joined {
            id: fox.clone(),
            owner_pk: "pk".into(),
            owner_xpk: "xpk".into(),
            epoch: 1,
            keys: Map::new(),
            signed_keys: false,
            resumed: false,
        };
        keep_spawned(home, &fox_task(home, "r1"), &joined, None).unwrap();
        let cfg = config::load(home).unwrap();
        assert!(!crate::session::people::has_left(&cfg, "r1", &fox.pk));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_join_and_a_spawned_join_of_two_rooms_with_one_title_keep_two_channels() {
        const ROOM_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const ROOM_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().to_path_buf();
        let config = home.join("config.json");
        std::fs::write(&config, "{\"channels\": {}}\n").unwrap();
        let held = HeldConfigLock(home.join("config.lock"));
        std::fs::create_dir(&held.0).unwrap();
        std::fs::write(held.0.join("owner"), format!("{}:test", std::process::id())).unwrap();
        let watch = watch_reads(&config);
        let started = std::sync::Arc::new(std::sync::Barrier::new(3));
        let joined = |name: &str| j::Joined {
            id: kiwi_proto::Identity::generate(name),
            owner_pk: "pk".into(),
            owner_xpk: "xpk".into(),
            epoch: 1,
            keys: Map::new(),
            signed_keys: false,
            resumed: false,
        };
        let plain = {
            let (home, joined, started) = (home.clone(), joined("ann"), started.clone());
            std::thread::spawn(move || {
                started.wait();
                crate::cmds::join::keep_joined(
                    &home,
                    &crate::cmds::join::Joining {
                        room: ROOM_A,
                        relay: "http://127.0.0.1:9",
                        code: "code-a",
                        name: "ann",
                        alias: None,
                        title: Some("Proj"),
                    },
                    &joined,
                )
            })
        };
        let spawned = {
            let (home, joined, started) = (home.clone(), joined("fox"), started.clone());
            let task = fox_task(&home, ROOM_B);
            std::thread::spawn(move || {
                started.wait();
                keep_spawned(&home, &task, &joined, Some("Proj"))
            })
        };
        started.wait();
        let early_reads = reads_of(&watch, 2, std::time::Duration::from_millis(500));
        drop(held);
        let plain = plain.join().unwrap().unwrap();
        let spawned = spawned.join().unwrap().unwrap();
        let channels = channels_of(&config::load(&home).unwrap());
        assert_ne!(plain, spawned, "reads before the lock: {early_reads}");
        assert_eq!(room_of(&channels, &plain), Some(ROOM_A));
        assert_eq!(room_of(&channels, &spawned), Some(ROOM_B));
    }
}
