//! Port of the parts of src/seats.ts, src/hold.ts and src/tmux-pane.ts a hook uses: which seats
//! a session works as from a directory, and the bookkeeping that keeps them its own.
//! Rules are the TypeScript's, in the same order; see that file for the why of each.

use super::config::{
    self as cfgf, Binding, Config, agent, alias, n, omit, s, same_seat, seats_at, store,
};
use super::here::Here;
use super::procs::{self, Env, Tree};
use kiwi_harness::Quiet;
use serde_json::{Map, Value, json};
use sha2::Digest;
use std::path::{Component, Path, PathBuf};

pub mod rejoin;

/// A live process listening for an agent, and the session that started it when its harness says.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Listener {
    pub alias: String,
    pub agent: String,
    pub harness: Option<String>,
    pub session: Option<String>,
    pub pid: Option<u32>,
    pub cwd: Option<String>,
}

/// Everything a seat lookup reads besides config.json.
pub struct Ctx<'a> {
    pub home: &'a Path,
    pub env: &'a Env,
    pub tree: &'a Tree<'a>,
    /// The hook's working directory: relative paths resolve against it.
    pub cwd: &'a Path,
    pub listeners: Vec<Listener>,
    pub now: i64,
}

const STALE_MS: i64 = 12 * 3_600_000;
const SEEN_EVERY_MS: i64 = 10 * 60_000;
const KEPT_MS: i64 = 7 * 86_400_000;

const SEAT_TOKEN: &str = "KIWI_SEAT_TOKEN";

fn var<'a>(env: &'a Env, k: &str) -> Option<&'a str> {
    env.get(k).map(String::as_str).filter(|v| !v.is_empty())
}

/// sha256 hex of a seat token (TS keyOf).
pub fn key_of(token: &str) -> String {
    sha2::Sha256::digest(token.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The `kiwi up` launch this process belongs to (TS upLaunch).
pub fn up_launch(env: &Env) -> Option<String> {
    let token = var(env, SEAT_TOKEN)?;
    (env.get("KIWI_UP").map(String::as_str) == Some("1")).then(|| key_of(token))
}

pub fn in_headless(env: &Env) -> bool {
    match var(env, kiwi_harness::env::HEADLESS) {
        Some(kiwi_harness::env::SHARED_PROCESS) => true,
        Some("1") => var(env, SEAT_TOKEN).is_some(),
        _ => false,
    }
}

fn pid_of(b: &Map<String, Value>) -> Option<u32> {
    n(b, "pid")
        .filter(|p| *p > 0)
        .and_then(|p| u32::try_from(p).ok())
}

pub fn holds_seat(b: &Binding, env: &Env) -> bool {
    let Some(hold) = b.get("hold").and_then(Value::as_object) else {
        return false;
    };
    var(env, SEAT_TOKEN).is_some_and(|t| s(hold, "key") == Some(key_of(t).as_str()))
}

pub fn token_key(env: &Map<String, Value>) -> Option<String> {
    env.get(SEAT_TOKEN)
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .map(key_of)
}

pub fn serves(cfg: &Config, al: &str, ag: &str, session: &str, env: &Map<String, Value>) -> bool {
    let key = token_key(env);
    records_of(cfg, al, ag).iter().any(|b| {
        let token = b
            .get("hold")
            .and_then(Value::as_object)
            .and_then(|h| s(h, "key"));
        s(b, "session") == Some(session) || (token.is_some() && token == key.as_deref())
    })
}

pub fn may_run(cfg: &Config, al: &str, ag: &str, session: &str, procs: &dyn procs::Procs) -> bool {
    let ended = |of: &Map<String, Value>| {
        pid_of(of).is_some_and(|pid| {
            let known = s(of, "started").filter(|x| !x.is_empty());
            !procs.alive(pid)
                || matches!((procs.start(pid), known), (Some(now), Some(then)) if now != then)
        })
    };
    records_of(cfg, al, ag).iter().any(|b| {
        let hold = b.get("hold").and_then(Value::as_object);
        let key = hold.and_then(|h| s(h, "key"));
        let names = s(b, "session") == Some(session)
            || key.is_some_and(|k| session.strip_prefix("seat-") == Some(k));
        let held = hold.is_some_and(|h| {
            let holder = h.get("holder").and_then(Value::as_object);
            holder.is_none_or(|x| !ended(x))
        });
        names && (held || !ended(b) && (pid_of(b).is_some() || hold.is_none()))
    })
}

fn holder_gone(hold: &Map<String, Value>, ctx: &Ctx) -> bool {
    let Some(holder) = hold.get("holder").and_then(Value::as_object) else {
        return false;
    };
    let Some(pid) = pid_of(holder) else {
        return true;
    };
    if !ctx.tree.procs.alive(pid) {
        return true;
    }
    match ctx.tree.procs.start(pid) {
        Some(started) => Some(started.as_str()) != s(holder, "started"),
        None => false,
    }
}

fn held_away(b: &Binding, ctx: &Ctx) -> bool {
    match b.get("hold").and_then(Value::as_object) {
        Some(hold) => !holds_seat(b, ctx.env) && !holder_gone(hold, ctx),
        None => false,
    }
}

fn records_of(cfg: &Config, al: &str, ag: &str) -> Vec<Binding> {
    let Some(b) = cfg.get("bindings").and_then(Value::as_object) else {
        return vec![];
    };
    b.values()
        .flat_map(|v| match v {
            Value::Array(a) => a.iter().filter_map(Value::as_object).cloned().collect(),
            Value::Object(o) => vec![o.clone()],
            _ => vec![],
        })
        .filter(|b| alias(b) == al && agent(b) == ag)
        .collect()
}

pub fn seat_held_away(cfg: &Config, al: &str, ag: &str, ctx: &Ctx) -> bool {
    records_of(cfg, al, ag).iter().any(|b| held_away(b, ctx))
}

pub(crate) fn held_away_now(home: &Path, env: &Env, cfg: &Config, al: &str, ag: &str) -> bool {
    let tree = Tree {
        procs: &procs::System,
        pid: None,
    };
    let ctx = Ctx {
        home,
        env,
        tree: &tree,
        cwd: home,
        listeners: vec![],
        now: cfgf::now_ms(),
    };
    seat_held_away(cfg, al, ag, &ctx)
}

pub fn seat_holds(cfg: &Config, al: &str, ag: &str) -> i64 {
    records_of(cfg, al, ag)
        .iter()
        .map(|b| n(b, "holds").unwrap_or(0))
        .fold(0, i64::max)
}

fn has_channel(cfg: &Config, al: &str) -> bool {
    cfgf::channel(cfg, al).is_some()
}

// ---- paths ---------------------------------------------------------------------------------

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

/// TS path.resolve against the hook's directory.
fn resolve(ctx: &Ctx, p: &str) -> String {
    lexical(&ctx.cwd.join(p)).to_string_lossy().into_owned()
}

fn real(ctx: &Ctx, p: &str) -> String {
    match std::fs::canonicalize(p) {
        Ok(r) => r.to_string_lossy().into_owned(),
        Err(_) => resolve(ctx, p),
    }
}

fn dirname(d: &str) -> String {
    Path::new(d)
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| d.to_string())
}

fn home_dir(ctx: &Ctx) -> Option<String> {
    home_in(ctx.env)
}

fn home_in(env: &Env) -> Option<String> {
    var(env, "HOME")
        .or_else(|| var(env, "USERPROFILE"))
        .map(str::to_string)
        .or_else(|| std::env::var("HOME").ok())
}

/// The home folder and the filesystem root are too broad to bind.
pub fn too_broad(ctx: &Ctx, dir: &str) -> bool {
    let d = real(ctx, dir);
    home_dir(ctx).is_some_and(|h| real(ctx, &h) == d) || dirname(&d) == d
}

fn within(ctx: &Ctx, path: &str, dir: &str) -> bool {
    let p = real(ctx, path);
    let d = real(ctx, dir);
    let sep = std::path::MAIN_SEPARATOR;
    p == d
        || p.starts_with(&if d.ends_with(sep) {
            d.clone()
        } else {
            format!("{d}{sep}")
        })
}

/// Each directory from `dir` up, stopping before a too-broad one.
fn upward(ctx: &Ctx, dir: &str) -> Vec<String> {
    let mut out = vec![];
    let mut d = resolve(ctx, dir);
    while !too_broad(ctx, &d) {
        let up = dirname(&d);
        out.push(std::mem::replace(&mut d, up));
        if out.last() == Some(&d) {
            break;
        }
    }
    out
}

fn main_checkout(ctx: &Ctx, dir: &str) -> Option<String> {
    let mut d = resolve(ctx, dir);
    while dirname(&d) != d {
        let dot = Path::new(&d).join(".git");
        match std::fs::metadata(&dot) {
            Ok(m) if m.is_dir() => return None,
            Ok(_) => {
                let text = std::fs::read_to_string(&dot).ok()?;
                let gitdir = text
                    .lines()
                    .find_map(|l| l.strip_prefix("gitdir:"))
                    .map(str::trim)
                    .filter(|g| !g.is_empty())?;
                let at = lexical(&Path::new(&d).join(gitdir));
                let common = std::fs::read_to_string(at.join("commondir")).ok()?;
                let common = lexical(&at.join(common.trim()));
                return (common.file_name() == Some(std::ffi::OsStr::new(".git")))
                    .then(|| common.parent().map(|p| p.to_string_lossy().into_owned()))
                    .flatten();
            }
            Err(_) => d = dirname(&d),
        }
    }
    None
}

fn seated_up(ctx: &Ctx, cfg: &Config, dir: &str) -> bool {
    upward(ctx, dir)
        .iter()
        .any(|d| seats_at(cfg, d).iter().any(|b| has_channel(cfg, alias(b))))
}

/// Where to look for `dir`'s seats: `dir`, or its main checkout when no seat is up from it.
fn seat_home(ctx: &Ctx, cfg: &Config, dir: &str) -> String {
    if seated_up(ctx, cfg, dir) {
        return dir.to_string();
    }
    let Some(main) = main_checkout(ctx, dir) else {
        return dir.to_string();
    };
    let real_main = real(ctx, &main);
    let bound = cfgf::binding_dirs(cfg)
        .into_iter()
        .find(|d| real(ctx, d) == real_main)
        .unwrap_or(main);
    if seated_up(ctx, cfg, &bound) {
        bound
    } else {
        dir.to_string()
    }
}

/// TS seatsNear: the seats in `from` or its nearest folder above that has any, whoever
/// holds them.
pub fn seats_near(ctx: &Ctx, from: &str) -> Vec<Binding> {
    let Ok(cfg) = cfgf::load(ctx.home) else {
        return vec![];
    };
    let home = seat_home(ctx, &cfg, from);
    for d in upward(ctx, &home) {
        let seats: Vec<Binding> = seats_at(&cfg, &d)
            .into_iter()
            .filter(|b| has_channel(&cfg, alias(b)))
            .collect();
        if !seats.is_empty() {
            return seats;
        }
    }
    vec![]
}

// ---- processes -----------------------------------------------------------------------------

fn start_of(ctx: &Ctx, pid: Option<u32>) -> Option<String> {
    pid.and_then(|p| ctx.tree.procs.start(p))
}

fn same_process(ctx: &Ctx, b: &Binding, who: &Here) -> bool {
    let Some(pid) = who.pid else {
        return false;
    };
    if pid_of(b) != Some(pid) {
        return false;
    }
    match s(b, "started") {
        Some(st) if !st.is_empty() => ctx.tree.procs.start(pid).as_deref() == Some(st),
        _ => false,
    }
}

/// Some(true) gone, Some(false) runs, None can't tell.
fn process_gone(ctx: &Ctx, b: &Binding) -> Option<bool> {
    let pid = pid_of(b)?;
    if !ctx.tree.procs.alive(pid) {
        return Some(true);
    }
    let then = s(b, "started").filter(|x| !x.is_empty())?;
    ctx.tree.procs.start(pid).map(|now| now != then)
}

fn process_running(ctx: &Ctx, b: &Binding) -> bool {
    pid_of(b).is_some() && process_gone(ctx, b) != Some(true)
}

fn is_pid_session(s: &str) -> bool {
    super::here::is_pid_session(s)
}

fn same_agent(ctx: &Ctx, b: &Binding, who: &Here, launch: Option<&str>) -> bool {
    let bs = s(b, "session").filter(|x| !x.is_empty());
    if launch.is_some()
        || (bs.is_some() && bs == who.session.as_deref() && !is_pid_session(bs.unwrap_or("")))
    {
        return true;
    }
    same_process(ctx, b, who)
}

/// TS provenSeat: something shows `who` is the seat `b` (its launch, session or process).
pub fn proven_seat(ctx: &Ctx, b: &Binding, who: &Here) -> bool {
    match up_launch(ctx.env) {
        Some(launch) => s(b, "upKey") == Some(launch.as_str()),
        None => same_agent(ctx, b, who, None),
    }
}

fn held_elsewhere(ctx: &Ctx, b: &Binding, who: &Here) -> bool {
    let Some(bs) = s(b, "session").filter(|x| !x.is_empty()) else {
        return false;
    };
    if Some(bs) == who.session.as_deref() {
        return false;
    }
    if let Some(pid) = pid_of(b) {
        return Some(pid) != who.pid && process_running(ctx, b);
    }
    listening(ctx, alias(b), agent(b))
        || ctx.now - n(b, "seen").or_else(|| n(b, "at")).unwrap_or(0) < STALE_MS
}

fn listening(ctx: &Ctx, al: &str, ag: &str) -> bool {
    ctx.listeners.iter().any(|l| l.alias == al && l.agent == ag)
}

fn model_key(m: &str) -> String {
    let m = m.trim().to_lowercase();
    if m.ends_with(']') {
        if let Some(at) = m.rfind('[') {
            if !m[at + 1..m.len() - 1].contains(']') {
                return m[..at].to_string();
            }
        }
    }
    m
}

fn same_model(seat: Option<&str>, session: Option<&str>) -> bool {
    match (
        seat.filter(|x| !x.is_empty()),
        session.filter(|x| !x.is_empty()),
    ) {
        (Some(a), Some(b)) => model_key(a) == model_key(b),
        _ => true,
    }
}

// ---- tmux place ----------------------------------------------------------------------------

pub fn tmux_place_from(env: &Env) -> Option<(String, String)> {
    let socket = env.get("TMUX")?.split(',').next()?.to_string();
    let pane = env.get("TMUX_PANE")?.trim().to_string();
    let socket_ok = socket.starts_with('/')
        && (2..=1024).contains(&socket.len())
        && socket.bytes().all(|b| (0x20..=0x7e).contains(&b));
    let pane_ok = pane.len() >= 2
        && pane.len() <= 11
        && pane.starts_with('%')
        && pane[1..].bytes().all(|b| b.is_ascii_digit());
    (socket_ok && pane_ok).then_some((socket, pane))
}

pub(crate) fn run_now(argv: &[String], ms: u64) -> Option<String> {
    let mut child = std::process::Command::new(&argv[0])
        .quiet()
        .args(&argv[1..])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let until = std::time::Instant::now() + std::time::Duration::from_millis(ms);
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                let mut out = String::new();
                use std::io::Read;
                child.stdout.take()?.read_to_string(&mut out).ok()?;
                return st.success().then_some(out);
            }
            Ok(None) if std::time::Instant::now() < until => {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// The tmux pane this hook runs in, checked against the pane's own process (TS truePlace).
pub fn true_place(ctx: &Ctx) -> Option<Value> {
    let (socket, pane) = tmux_place_from(ctx.env)?;
    let bin = var(ctx.env, "KIWI_TMUX").unwrap_or("tmux").to_string();
    let argv: Vec<String> = [
        bin.as_str(),
        "-u",
        "-S",
        &socket,
        "display-message",
        "-p",
        "-t",
        &pane,
        "#{pane_pid}\t#{start_time}\t#{session_name}:#{window_index}.#{pane_index}",
    ]
    .iter()
    .map(|x| x.to_string())
    .collect();
    let line = run_now(&argv, 5_000).unwrap_or_default();
    let parts: Vec<&str> = line.trim().split('\t').collect();
    let pid: u32 = parts.first()?.parse().ok()?;
    if pid <= 1 || !procs::descends_from(pid, ctx.tree) {
        return None;
    }
    let mut place = json!({ "socket": socket, "pane": pane });
    if let (Some(server), Some(address)) = (parts.get(1), parts.get(2)) {
        let server_ok =
            !server.is_empty() && server.len() <= 20 && server.bytes().all(|b| b.is_ascii_digit());
        if server_ok && address_ok(address) {
            place["where"] = json!({ "server": server, "address": address });
        }
    }
    Some(place)
}

/// `^[^\t\n:]{1,256}:\d{1,6}\.\d{1,6}$`
fn address_ok(a: &str) -> bool {
    let Some((name, rest)) = a.rsplit_once(':') else {
        return false;
    };
    let Some((w, p)) = rest.split_once('.') else {
        return false;
    };
    let digits = |x: &str| (1..=6).contains(&x.len()) && x.bytes().all(|b| b.is_ascii_digit());
    !name.is_empty()
        && name.chars().count() <= 256
        && !name.contains(['\t', '\n', ':'])
        && digits(w)
        && digits(p)
}

fn place_fields(place: Option<&Value>) -> Map<String, Value> {
    let mut m = Map::new();
    if let Some(p) = place {
        m.insert("tmux".into(), p.clone());
    }
    m
}

fn extend(b: &mut Binding, more: Map<String, Value>) {
    for (k, v) in more {
        b.insert(k, v);
    }
}

// ---- notes kept in config.json ---------------------------------------------------------------

fn note_list(c: &mut Config, key: &str, keep: impl Fn(&Map<String, Value>) -> bool, add: Value) {
    let mut list: Vec<Value> = c
        .get(key)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|o| o.as_object().is_some_and(&keep))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    list.push(add);
    c.insert(key.into(), Value::Array(list));
}

fn note_taken(c: &mut Config, al: &str, ag: &str, from: &str, dir: &str, at: i64) {
    note_list(
        c,
        "taken",
        |o| {
            at - n(o, "at").unwrap_or(0) < KEPT_MS
                && !(s(o, "from") == Some(from)
                    && s(o, "alias") == Some(al)
                    && s(o, "as") == Some(ag))
        },
        json!({ "alias": al, "as": ag, "from": from, "dir": dir, "at": at }),
    );
}

#[allow(clippy::too_many_arguments)]
fn note_took(
    c: &mut Config,
    al: &str,
    ag: &str,
    from: &str,
    to: &str,
    dir: &str,
    quiet: i64,
    at: i64,
) {
    note_list(
        c,
        "took",
        |o| {
            at - n(o, "at").unwrap_or(0) < KEPT_MS
                && !(s(o, "to") == Some(to)
                    && s(o, "from") == Some(from)
                    && s(o, "alias") == Some(al)
                    && s(o, "as") == Some(ag))
        },
        json!({ "alias": al, "as": ag, "from": from, "to": to, "dir": dir, "quiet": quiet, "at": at }),
    );
}

fn seen_or_at(b: &Binding, now: i64) -> i64 {
    n(b, "seen").or_else(|| n(b, "at")).unwrap_or(now)
}

// ---- seatsFor ------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Claim {
    #[default]
    Yes,
    No,
    Own,
    Look,
}

impl Claim {
    fn keeps(self) -> bool {
        matches!(self, Claim::Yes | Claim::Own)
    }
}

#[derive(Default)]
pub struct SeatOptions {
    pub alias: Option<String>,
    pub room: Option<String>,
    pub claim: Claim,
    pub proven: bool,
}

/// A seat passed over (TS opts.passed): there, free, but nothing proves this session is it.
#[derive(Debug, Clone, PartialEq)]
pub struct Passed {
    pub seat: Binding,
    pub dir: String,
}

fn keep_seen(
    ctx: &Ctx,
    dir: &str,
    mine: Vec<Binding>,
    who: &Here,
    seen_only: bool,
) -> Vec<Binding> {
    let moved = |m: &Binding| !seen_only && who.pid.is_some() && pid_of(m) != who.pid;
    let unstarted = |m: &Binding| {
        !seen_only
            && who.pid.is_some()
            && pid_of(m) == who.pid
            && s(m, "started").is_none_or(str::is_empty)
    };
    let start = start_of(ctx, who.pid.filter(|_| !seen_only));
    let restarted = |m: &Binding| {
        start.is_some()
            && pid_of(m) == who.pid
            && s(m, "started").is_some_and(|x| !x.is_empty() && Some(x) != start.as_deref())
            && s(m, "session").is_some_and(|x| !is_pid_session(x))
    };
    let renewed = |m: &Binding| moved(m) || unstarted(m) || restarted(m);
    let stale: Vec<bool> = mine
        .iter()
        .map(|m| {
            renewed(m)
                || (pid_of(m).is_none()
                    && ctx.now - n(m, "seen").or_else(|| n(m, "at")).unwrap_or(0) > SEEN_EVERY_MS)
        })
        .collect();
    if !stale.iter().any(|x| *x) {
        return mine;
    }
    let now = ctx.now;
    let fresh = |b: &Binding| -> Binding {
        if renewed(b) {
            let mut f = omit(b, &["started"]);
            if let Some(p) = who.pid {
                f.insert("pid".into(), p.into());
            }
            if let Some(st) = &start {
                f.insert("started".into(), st.clone().into());
            }
            f.insert("seen".into(), now.into());
            f
        } else {
            let mut f = b.clone();
            f.insert("seen".into(), now.into());
            f
        }
    };
    let stale_seats: Vec<&Binding> = mine
        .iter()
        .zip(&stale)
        .filter(|(_, s)| **s)
        .map(|(m, _)| m)
        .collect();
    let _ = cfgf::update(ctx.home, |c| {
        let next = seats_at(c, dir)
            .into_iter()
            .map(|b| {
                if stale_seats
                    .iter()
                    .any(|m| same_seat(&b, m) && s(m, "session") == s(&b, "session"))
                {
                    fresh(&b)
                } else {
                    b
                }
            })
            .collect();
        store(c, dir, next);
    });
    mine.iter()
        .zip(&stale)
        .map(|(m, st)| if *st { fresh(m) } else { m.clone() })
        .collect()
}

fn rebind(ctx: &Ctx, dir: &str, seats: &[Binding], who: &Here) -> Vec<Binding> {
    let Some(session) = who.session.clone() else {
        return vec![];
    };
    let now = ctx.now;
    let place = true_place(ctx);
    cfgf::update(ctx.home, |c| {
        let from: Vec<Binding> = seats_at(c, dir)
            .into_iter()
            .filter(|b| {
                seats.iter().any(|x| {
                    same_seat(x, b)
                        && (s(x, "session") == s(b, "session")
                            || s(b, "session") == Some(session.as_str()))
                }) && same_process(ctx, b, who)
                    && !seat_held_away(c, alias(b), agent(b), ctx)
            })
            .collect();
        let moved: Vec<Binding> = from
            .iter()
            .map(|b| {
                let mut m = omit(b, &["model"]);
                m.insert("session".into(), session.clone().into());
                if let Some(model) = &who.model {
                    m.insert("model".into(), model.clone().into());
                }
                extend(&mut m, place_fields(place.as_ref()));
                m.insert("seen".into(), now.into());
                m
            })
            .collect();
        let next = seats_at(c, dir)
            .into_iter()
            .map(|b| {
                moved
                    .iter()
                    .find(|m| same_seat(m, &b))
                    .cloned()
                    .unwrap_or(b)
            })
            .collect();
        store(c, dir, next);
        for b in from
            .iter()
            .filter(|x| s(x, "session").is_some_and(|v| !v.is_empty() && v != session))
        {
            let was = s(b, "session").unwrap_or("").to_string();
            note_taken(c, alias(b), agent(b), &was, dir, now);
            note_took(
                c,
                alias(b),
                agent(b),
                &was,
                &session,
                dir,
                now - seen_or_at(b, now),
                now,
            );
        }
        moved
    })
    .unwrap_or_default()
}

fn seated_anywhere(ctx: &Ctx, cfg: &Config, who: &Here) -> bool {
    cfgf::binding_dirs(cfg).iter().any(|d| {
        seats_at(cfg, d).iter().any(|b| {
            s(b, "session") == who.session.as_deref()
                && has_channel(cfg, alias(b))
                && !seat_held_away(cfg, alias(b), agent(b), ctx)
        })
    })
}

/// TS seatsHeldAnywhere: every seat this session holds, wherever it was joined.
pub fn seats_held_anywhere(ctx: &Ctx, who: &Here, claim: Claim) -> Vec<Binding> {
    let Some(session) = who.session.as_deref() else {
        return vec![];
    };
    let Ok(cfg) = cfgf::load(ctx.home) else {
        return vec![];
    };
    let launch = up_launch(ctx.env);
    let mut out = vec![];
    for d in cfgf::binding_dirs(&cfg) {
        let mine: Vec<Binding> = seats_at(&cfg, &d)
            .into_iter()
            .filter(|b| {
                s(b, "session") == Some(session)
                    && has_channel(&cfg, alias(b))
                    && !seat_held_away(&cfg, alias(b), agent(b), ctx)
                    && (launch.is_none() || s(b, "upKey") == launch.as_deref())
            })
            .collect();
        out.extend(if claim.keeps() {
            keep_seen(ctx, &d, mine, who, claim == Claim::Own)
        } else {
            mine
        });
    }
    out
}

fn same_holder(was: Option<&Binding>, now: Option<&Binding>) -> bool {
    was.is_some() == now.is_some()
        && ["session", "upKey", "pid", "started"]
            .iter()
            .all(|k| was.and_then(|b| b.get(*k)) == now.and_then(|b| b.get(*k)))
}

fn dedupe(seats: Vec<Binding>) -> Vec<Binding> {
    let mut out: Vec<Binding> = vec![];
    for b in seats {
        if !out.iter().any(|o| same_seat(o, &b)) {
            out.push(b);
        }
    }
    out
}

/// TS seatsFor.
pub fn seats_for(
    ctx: &Ctx,
    from: &str,
    who: &Here,
    opts: &SeatOptions,
    passed: &mut Vec<Passed>,
) -> Vec<Binding> {
    let Ok(cfg) = cfgf::load(ctx.home) else {
        return vec![];
    };
    let dir = seat_home(ctx, &cfg, from);
    let launch = up_launch(ctx.env);
    let writes = opts.claim == Claim::Yes;
    let takes = writes || opts.claim == Claim::Look;
    let live = &ctx.listeners;
    let ours = |l: &Listener| {
        (who.session.is_some() && l.session == who.session)
            || (who.pid.is_some() && l.pid == who.pid)
    };
    let is_mine = |b: &Binding| {
        who.session.is_some()
            && s(b, "session") == who.session.as_deref()
            && (launch.is_none() || s(b, "upKey") == launch.as_deref())
    };
    let heard_mine = |l: &Listener| match &who.session {
        Some(_) => l.session == who.session,
        None => !opts.proven && who.pid.is_some() && l.pid == who.pid,
    };
    let room_ok = |al: &str| {
        opts.room
            .as_deref()
            .is_none_or(|r| cfgf::channel(&cfg, al).and_then(|c| s(c, "roomId")) == Some(r))
    };
    let above: Vec<Binding> = upward(ctx, &dir)
        .iter()
        .flat_map(|d| {
            seats_at(&cfg, d)
                .into_iter()
                .filter(|b| has_channel(&cfg, alias(b)))
        })
        .collect();
    let everywhere: Vec<Binding> = cfgf::binding_dirs(&cfg)
        .iter()
        .flat_map(|d| seats_at(&cfg, d))
        .collect();
    let heard_ok = |l: &Listener| {
        !above
            .iter()
            .any(|b| who.session.is_some() && s(b, "session") == who.session.as_deref())
            && !seat_held_away(&cfg, &l.alias, &l.agent, ctx)
            && !everywhere.iter().any(|b| {
                alias(b) == l.alias
                    && agent(b) == l.agent
                    && s(b, "session").is_some_and(|x| !x.is_empty())
                    && held_elsewhere(ctx, b, who)
            })
            && !above.iter().any(|b| {
                alias(b) == l.alias
                    && agent(b) == l.agent
                    && (b.get("plain").is_some_and(truthy)
                        || s(b, "session").is_none_or(str::is_empty)
                        || held_elsewhere(ctx, b, who))
            })
            && !live
                .iter()
                .any(|o| o.alias == l.alias && o.agent == l.agent && !ours(o))
    };
    for d in upward(ctx, &dir) {
        let at_dir: Vec<Binding> = seats_at(&cfg, &d)
            .into_iter()
            .filter(|b| {
                has_channel(&cfg, alias(b))
                    && opts.alias.as_deref().is_none_or(|a| alias(b) == a)
                    && room_ok(alias(b))
            })
            .collect();
        let looped: Vec<Binding> = at_dir
            .iter()
            .filter(|b| holds_seat(b, ctx.env))
            .cloned()
            .collect();
        if !looped.is_empty() {
            return looped;
        }
        let seats: Vec<Binding> = at_dir
            .into_iter()
            .filter(|b| {
                !seat_held_away(&cfg, alias(b), agent(b), ctx)
                    && (launch.is_none() || s(b, "upKey") == launch.as_deref())
            })
            .collect();
        let mine: Vec<Binding> = match &who.session {
            Some(sess) => seats
                .iter()
                .filter(|b| s(b, "session") == Some(sess.as_str()))
                .cloned()
                .collect(),
            None => vec![],
        };
        if !mine.is_empty() {
            return if opts.claim.keeps() {
                keep_seen(ctx, &d, mine, who, opts.claim == Claim::Own)
            } else {
                mine
            };
        }
        let same_proc: Vec<Binding> =
            if takes && who.session.is_some() && !seated_anywhere(ctx, &cfg, who) {
                seats
                    .iter()
                    .filter(|b| {
                        same_process(ctx, b, who) && same_model(s(b, "model"), who.model.as_deref())
                    })
                    .cloned()
                    .collect()
            } else {
                vec![]
            };
        if !same_proc.is_empty() && !writes {
            return same_proc
                .into_iter()
                .map(|mut b| {
                    b.insert("session".into(), who.session.clone().into());
                    b
                })
                .collect();
        }
        if !same_proc.is_empty() {
            return rebind(ctx, &d, &same_proc, who);
        }
        let heard = if launch.is_some() {
            None
        } else {
            live.iter().find(|l| {
                heard_mine(l)
                    && l.cwd
                        .as_deref()
                        .is_some_and(|c| !c.is_empty() && within(ctx, c, &d))
                    && has_channel(&cfg, &l.alias)
                    && opts.alias.as_deref().is_none_or(|a| l.alias == a)
                    && room_ok(&l.alias)
                    && heard_ok(l)
            })
        };
        if let Some(heard) = heard {
            let mut seat = Map::new();
            seat.insert("alias".into(), heard.alias.clone().into());
            seat.insert("as".into(), heard.agent.clone().into());
            if let Some(h) = &who.harness {
                seat.insert("harness".into(), h.clone().into());
            }
            if let Some(x) = &who.session {
                seat.insert("session".into(), x.clone().into());
            }
            if let Some(p) = who.pid {
                seat.insert("pid".into(), p.into());
                if let Some(st) = start_of(ctx, Some(p)) {
                    seat.insert("started".into(), st.into());
                }
            }
            seat.insert("at".into(), ctx.now.into());
            seat.insert("seen".into(), ctx.now.into());
            let mut held = false;
            let mut written = Ok(());
            let mut got = seat.clone();
            let mine_in = |c: &Config| seats_at(c, &d).into_iter().find(|b| same_seat(b, &seat));
            if writes {
                written = cfgf::update(ctx.home, |c| {
                    let there = mine_in(c);
                    if let Some(b) = there.as_ref().filter(|b| is_mine(b)) {
                        got = b.clone();
                        return;
                    }
                    held = seat_held_away(c, &heard.alias, &heard.agent, ctx)
                        || !same_holder(mine_in(&cfg).as_ref(), there.as_ref());
                    let holds = seat_holds(c, &heard.alias, &heard.agent);
                    if !held {
                        let mut next: Vec<Binding> = seats_at(c, &d)
                            .into_iter()
                            .filter(|b| !(alias(b) == heard.alias && agent(b) == heard.agent))
                            .collect();
                        let mut s2 = seat.clone();
                        if holds > 0 {
                            s2.insert("holds".into(), holds.into());
                        }
                        next.push(s2);
                        store(c, &d, next);
                    }
                });
            }
            return if held || written.is_err() {
                vec![]
            } else {
                vec![got]
            };
        }
        if seats.is_empty() {
            continue;
        }
        if opts.proven && who.session.is_none() {
            let own: Vec<Binding> = if who.harness.as_deref() == Some("grok-bot") {
                seats
                    .iter()
                    .filter(|b| {
                        s(b, "harness") == Some("grok-bot") && !b.get("plain").is_some_and(truthy)
                    })
                    .cloned()
                    .collect()
            } else {
                vec![]
            };
            if own.len() == 1 {
                return own;
            }
            continue;
        }
        if who.session.is_none() && who.harness.is_none() && seats.len() == 1 {
            return vec![seats[0].clone()];
        }
        let listened_elsewhere = |b: &Binding| {
            live.iter()
                .any(|l| l.alias == alias(b) && l.agent == agent(b) && !ours(l))
        };
        let free: Vec<&Binding> = seats
            .iter()
            .filter(|b| {
                let bh = s(b, "harness").filter(|x| !x.is_empty());
                !held_elsewhere(ctx, b, who)
                    && !(who.session.is_some()
                        && s(b, "session").is_none_or(str::is_empty)
                        && listened_elsewhere(b))
                    && !(b.get("plain").is_some_and(truthy) && who.session.is_some())
                    && (bh.is_none() || who.harness.is_none() || bh == who.harness.as_deref())
                    && same_model(s(b, "model"), who.model.as_deref())
            })
            .collect();
        let of_mine: Vec<&&Binding> = free
            .iter()
            .filter(|b| who.harness.is_some() && s(b, "harness") == who.harness.as_deref())
            .collect();
        let pick: Option<Binding> = if free.len() == 1 {
            Some(free[0].clone())
        } else if who.session.is_some() && of_mine.len() == 1 {
            Some((*of_mine[0]).clone())
        } else {
            None
        };
        let Some(pick) = pick else {
            return vec![];
        };
        let pick_session = s(&pick, "session").filter(|x| !x.is_empty());
        if takes
            && who.session.is_some()
            && (pick_session != who.session.as_deref()
                || (who.pid.is_some() && pid_of(&pick) != who.pid))
        {
            if pick_session != who.session.as_deref() && seated_anywhere(ctx, &cfg, who) {
                continue;
            }
            if !same_agent(ctx, &pick, who, launch.as_deref()) {
                passed.push(Passed {
                    seat: pick.clone(),
                    dir: d.clone(),
                });
                continue;
            }
            let mut taken = omit(
                &pick,
                &[
                    "pid",
                    "model",
                    "harnessSession",
                    "mcode",
                    "loop",
                    "started",
                    "tmux",
                ],
            );
            if launch.is_none() {
                taken.remove("upKey");
            }
            let taker = who.session.clone().unwrap_or_default();
            taken.insert("session".into(), taker.clone().into());
            if let Some(p) = who.pid {
                taken.insert("pid".into(), p.into());
                if let Some(st) = start_of(ctx, Some(p)) {
                    taken.insert("started".into(), st.into());
                }
            }
            if let Some(m) = &who.model {
                taken.insert("model".into(), m.clone().into());
            }
            if let (Some(h), None) = (&who.harness, s(&pick, "harness").filter(|x| !x.is_empty())) {
                taken.insert("harness".into(), h.clone().into());
            }
            extend(&mut taken, place_fields(true_place(ctx).as_ref()));
            taken.insert("at".into(), ctx.now.into());
            taken.insert("seen".into(), ctx.now.into());
            if !writes {
                return vec![taken];
            }
            let mut held = false;
            let mut got = taken.clone();
            let now = ctx.now;
            let written = cfgf::update(ctx.home, |c| {
                let there = seats_at(c, &d).into_iter().find(|b| same_seat(b, &pick));
                if let Some(b) = there.as_ref().filter(|b| is_mine(b)) {
                    got = b.clone();
                    return;
                }
                held = seat_held_away(c, alias(&pick), agent(&pick), ctx)
                    || !same_holder(Some(&pick), there.as_ref());
                if held {
                    return;
                }
                let next = seats_at(c, &d)
                    .into_iter()
                    .map(|b| {
                        if same_seat(&b, &pick) {
                            taken.clone()
                        } else {
                            b
                        }
                    })
                    .collect();
                store(c, &d, next);
                if let Some(ps) = pick_session.filter(|p| *p != taker) {
                    note_taken(c, alias(&pick), agent(&pick), ps, &d, now);
                    note_took(
                        c,
                        alias(&pick),
                        agent(&pick),
                        ps,
                        &taker,
                        &d,
                        now - seen_or_at(&pick, now),
                        now,
                    );
                }
            });
            return if held || written.is_err() {
                vec![]
            } else {
                vec![got]
            };
        }
        return vec![pick];
    }
    dedupe(
        seats_held_anywhere(ctx, who, opts.claim)
            .into_iter()
            .filter(|b| opts.alias.as_deref().is_none_or(|a| alias(b) == a))
            .collect(),
    )
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::Null => false,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// The seats a hook serves: those of the project, else of its cwd, plus those held anywhere.
pub fn seats_served(
    ctx: &Ctx,
    project: Option<&str>,
    cwd: &str,
    who: &Here,
    passed: &mut Vec<Passed>,
) -> Vec<Binding> {
    let opts = SeatOptions {
        proven: true,
        ..SeatOptions::default()
    };
    let mut near = seats_for(ctx, project.unwrap_or(cwd), who, &opts, passed);
    if near.is_empty() {
        near = seats_for(ctx, cwd, who, &opts, passed);
    }
    near.extend(seats_held_anywhere(ctx, who, Claim::Yes));
    dedupe(near)
}

// ---- notes after a lookup -----------------------------------------------------------------

/// TS claimTaken: seats another session took from this one, once.
pub fn claim_taken(ctx: &Ctx, session: Option<&str>, still: &[Binding]) -> Vec<Map<String, Value>> {
    let Some(session) = session else {
        return vec![];
    };
    let has = cfgf::load(ctx.home)
        .ok()
        .and_then(|c| c.get("taken").and_then(Value::as_array).cloned())
        .is_some_and(|t| {
            t.iter()
                .any(|o| o.get("from").and_then(Value::as_str) == Some(session))
        });
    if !has {
        return vec![];
    }
    cfgf::update(ctx.home, |c| {
        let all: Vec<Map<String, Value>> = c
            .get("taken")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_object).cloned().collect())
            .unwrap_or_default();
        let lost = all
            .iter()
            .filter(|t| s(t, "from") == Some(session) && !still.iter().any(|b| same_seat(b, t)))
            .cloned()
            .collect();
        let left: Vec<Value> = all
            .into_iter()
            .filter(|t| s(t, "from") != Some(session))
            .map(Value::Object)
            .collect();
        if left.is_empty() {
            c.shift_remove("taken");
        } else {
            c.insert("taken".into(), Value::Array(left));
        }
        lost
    })
    .unwrap_or_default()
}

/// TS offerOnce: each passed seat is offered to a session once a week.
pub fn offer_once(ctx: &Ctx, session: Option<&str>, passed: &[Passed]) -> Vec<Map<String, Value>> {
    let Some(session) = session else {
        return vec![];
    };
    if passed.is_empty() {
        return vec![];
    }
    let now = ctx.now;
    cfgf::update(ctx.home, |c| {
        let kept: Vec<Map<String, Value>> = c
            .get("offered")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_object)
                    .filter(|o| now - n(o, "at").unwrap_or(0) < KEPT_MS)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let fresh: Vec<Map<String, Value>> = passed
            .iter()
            .enumerate()
            .filter(|(i, p)| {
                passed.iter().position(|q| same_seat(&q.seat, &p.seat)) == Some(*i)
                    && !kept.iter().any(|o| s(o, "session") == Some(session) && same_seat(o, &p.seat))
            })
            .map(|(_, p)| {
                json!({ "alias": alias(&p.seat), "as": agent(&p.seat), "session": session, "dir": p.dir, "at": now })
                    .as_object()
                    .cloned()
                    .unwrap_or_default()
            })
            .collect();
        let all: Vec<Value> = kept.into_iter().chain(fresh.iter().cloned()).map(Value::Object).collect();
        if all.is_empty() {
            c.shift_remove("offered");
        } else {
            c.insert("offered".into(), Value::Array(all));
        }
        fresh
    })
    .unwrap_or_default()
}

/// A seat this process holds that this hook doesn't serve, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unserved {
    pub alias: String,
    pub agent: String,
    pub why: &'static str,
}

/// TS ownSeatsUnserved.
pub fn own_seats_unserved(ctx: &Ctx, who: &Here, served: &[Binding]) -> Vec<Unserved> {
    if who.pid.is_none() {
        return vec![];
    }
    let Ok(cfg) = cfgf::load(ctx.home) else {
        return vec![];
    };
    let launch = up_launch(ctx.env);
    let all: Vec<Binding> = cfgf::binding_dirs(&cfg)
        .iter()
        .flat_map(|d| seats_at(&cfg, d))
        .collect();
    all.iter()
        .enumerate()
        .filter(|(i, b)| {
            same_process(ctx, b, who)
                && !served.iter().any(|x| same_seat(x, b))
                && all.iter().position(|o| same_seat(o, b)) == Some(*i)
        })
        .map(|(_, b)| Unserved {
            alias: alias(b).into(),
            agent: agent(b).into(),
            why: if !has_channel(&cfg, alias(b)) {
                "this computer no longer has that channel"
            } else if seat_held_away(&cfg, alias(b), agent(b), ctx) {
                "another start holds the seat (its loop or kiwi up)"
            } else if launch.is_some() && s(b, "upKey") != launch.as_deref() {
                "the seat belongs to another kiwi up start"
            } else {
                "it is recorded in a folder this session doesn't work from, or for another model"
            },
        })
        .collect()
}

fn rewrite_same(ctx: &Ctx, seats: &[Binding], f: impl Fn(&Binding) -> Binding) {
    let _ = cfgf::update(ctx.home, |c| {
        for dir in cfgf::binding_dirs(c) {
            let at = seats_at(c, &dir);
            if !at.iter().any(|b| seats.iter().any(|x| same_seat(x, b))) {
                continue;
            }
            let next = at
                .into_iter()
                .map(|b| {
                    if seats.iter().any(|x| same_seat(x, &b)) {
                        f(&b)
                    } else {
                        b
                    }
                })
                .collect();
            store(c, &dir, next);
        }
    });
}

/// TS notePlace: remember the tmux pane each seat's session runs in.
pub fn note_place(ctx: &Ctx, seats: &[Binding]) {
    if seats.is_empty() {
        return;
    }
    let tmux = true_place(ctx);
    let tmux_v = tmux.clone().unwrap_or(Value::Null);
    if seats
        .iter()
        .all(|b| b.get("tmux").cloned().unwrap_or(Value::Null) == tmux_v)
    {
        return;
    }
    rewrite_same(ctx, seats, |b| {
        let mut m = omit(b, &["tmux"]);
        if let Some(t) = &tmux {
            m.insert("tmux".into(), t.clone());
        }
        m
    });
}

/// TS noteLaunch.
pub fn note_launch(ctx: &Ctx, seats: &[Binding], launch: &Value) {
    if seats.is_empty() || seats.iter().all(|b| b.get("launch") == Some(launch)) {
        return;
    }
    rewrite_same(ctx, seats, |b| {
        let mut m = b.clone();
        m.insert("launch".into(), launch.clone());
        m
    });
}

/// TS noteHarnessSession (Kimi's own session id behind its process-made one).
pub fn note_harness_session(ctx: &Ctx, seats: &[Binding], id: &str) {
    let stale: Vec<&Binding> = seats
        .iter()
        .filter(|x| s(x, "harnessSession") != Some(id))
        .collect();
    if stale.is_empty() {
        return;
    }
    let _ = cfgf::update(ctx.home, |c| {
        for dir in cfgf::binding_dirs(c) {
            let at = seats_at(c, &dir);
            let ours = |b: &Binding| {
                stale
                    .iter()
                    .any(|x| same_seat(x, b) && s(x, "session") == s(b, "session"))
            };
            if at.iter().any(ours) {
                let next = at
                    .into_iter()
                    .map(|b| {
                        if ours(&b) {
                            let mut m = b.clone();
                            m.insert("harnessSession".into(), id.into());
                            m
                        } else {
                            b
                        }
                    })
                    .collect();
                store(c, &dir, next);
            }
        }
    });
}

/// TS noteLaunchSeen: tell `kiwi up` which session took its seats.
pub fn note_launch_seen(ctx: &Ctx, seats: &[Binding], session: Option<&str>) {
    let (Some(key), Some(session)) = (up_launch(ctx.env), session) else {
        return;
    };
    if seats.is_empty() {
        return;
    }
    let body = json!({
        "session": session,
        "seats": seats.iter().map(|b| json!({ "alias": alias(b), "as": agent(b) })).collect::<Vec<_>>(),
    });
    let _ = crate::paths::write_private(
        &ctx.home.join("up").join(format!("{key}.seen")),
        body.to_string().as_bytes(),
    );
}

// ---- binding a directory -------------------------------------------------------------------

/// harness-bin.ts findOnPath: the program on PATH or in the usual install places.
fn find_on_path(ctx: &Ctx, cmd: &str) -> Option<String> {
    on_path(ctx.env, cmd)
}

pub(crate) fn on_path(env: &Env, cmd: &str) -> Option<String> {
    let home = home_in(env);
    let mut dirs: Vec<PathBuf> = env
        .get("PATH")
        .map(|p| std::env::split_paths(p).collect())
        .unwrap_or_default();
    if let Some(h) = home {
        dirs.push(Path::new(&h).join(".local").join("bin"));
        dirs.push(Path::new(&h).join(".bun").join("bin"));
    }
    dirs.push("/opt/homebrew/bin".into());
    dirs.push("/usr/local/bin".into());
    dirs.into_iter()
        .filter(|d| !d.as_os_str().is_empty())
        .map(|d| d.join(cmd))
        .find(|p| runnable(p))
        .map(|p| p.to_string_lossy().into_owned())
}

pub(crate) fn runnable(p: &Path) -> bool {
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

/// harness-bin.ts pinnedFor: the harness program a seat woken by command runs (codex,
/// opencode), pinned when the seat names none.
fn pinned_for(ctx: &Ctx, b: &Binding) -> Option<String> {
    if b.contains_key("bin") {
        return None;
    }
    let cmd = match s(b, "harness") {
        Some("codex") => "codex",
        Some("opencode") => "opencode",
        _ => return None,
    };
    find_on_path(ctx, cmd)
}

/// hold.ts seatRefusal, as a yes or no: the seat is held by another live holder, or it was
/// handed to someone else since `opened`.
fn seat_refused(cfg: &Config, al: &str, ag: &str, opened: i64, ctx: &Ctx) -> bool {
    let records = records_of(cfg, al, ag);
    records.iter().any(|b| held_away(b, ctx))
        || (!records.iter().any(|b| holds_seat(b, ctx.env)) && seat_holds(cfg, al, ag) != opened)
}

/// Why a running listener must stop (hold.ts seatRefusal): the seat is held away by a loop,
/// or it was handed on after the listener opened it at `opened` holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Held,
    Handed,
}

/// The refusal for a listener of `alias`/`agent` that opened the seat at `opened` holds, read
/// now. None when it may keep listening (or config can't be read, which doesn't stop it).
pub fn listen_refusal(
    home: &Path,
    env: &Env,
    alias: &str,
    agent: &str,
    opened: i64,
) -> Option<Refusal> {
    let cfg = cfgf::load(home).ok()?;
    let tree = Tree {
        procs: &procs::System,
        pid: None,
    };
    let ctx = Ctx {
        home,
        env,
        tree: &tree,
        cwd: home,
        listeners: vec![],
        now: cfgf::now_ms(),
    };
    let records = records_of(&cfg, alias, agent);
    if records.iter().any(|b| held_away(b, &ctx)) {
        return Some(Refusal::Held);
    }
    if !records.iter().any(|b| holds_seat(b, env)) && seat_holds(&cfg, alias, agent) != opened {
        return Some(Refusal::Handed);
    }
    None
}

/// seats.ts bindDirectory: seat `b` in directory `dir` (resolved against the caller's
/// directory). The seat replaces the same seat there and keeps its launcher and launch
/// unless `b` brings its own; a codex or opencode seat gets its program pinned. A session
/// it replaces is told its seat was taken. False when `dir` is too broad to seat anyone
/// in, the seat is held away, or (with `opened`) it was handed on since then.
pub fn bind_directory(ctx: &Ctx, dir: &str, b: Binding, opened: Option<i64>) -> bool {
    if too_broad(ctx, dir) {
        return false;
    }
    let at = resolve(ctx, dir);
    let (al, ag) = (alias(&b).to_string(), agent(&b).to_string());
    let pin = pinned_for(ctx, &b);
    let started = match (b.get("started"), pid_of(&b)) {
        (None, Some(pid)) => start_of(ctx, Some(pid)),
        _ => None,
    };
    cfgf::update(ctx.home, |cfg| {
        if seat_held_away(cfg, &al, &ag, ctx)
            || opened.is_some_and(|o| seat_refused(cfg, &al, &ag, o, ctx))
        {
            return false;
        }
        let here = seats_at(cfg, &at);
        let others: Vec<Binding> = here.iter().filter(|x| !same_seat(x, &b)).cloned().collect();
        let holds = seat_holds(cfg, &al, &ag);
        let replaced = here.iter().find(|x| same_seat(x, &b));
        let mut next = b.clone();
        for k in ["launcher", "launch"] {
            if !b.contains_key(k)
                && let Some(v) = replaced.and_then(|r| r.get(k))
            {
                next.insert(k.into(), v.clone());
            }
        }
        if let Some(r) = replaced
            && s(r, "upKey").is_some()
            && s(r, "upKey") == s(&b, "upKey")
            && let Some(up) = r.get(crate::cmds::up::UP_BY)
        {
            next.insert(crate::cmds::up::UP_BY.into(), up.clone());
        }
        if let Some(bin) = &pin {
            next.insert("bin".into(), json!(bin));
        }
        if let Some(st) = &started {
            next.insert("started".into(), json!(st));
        }
        if holds != 0 {
            next.insert("holds".into(), json!(holds));
        }
        next.insert("at".into(), json!(ctx.now));
        let taken_from = replaced
            .and_then(|r| s(r, "session"))
            .filter(|old| Some(*old) != s(&b, "session"))
            .map(str::to_owned);
        let mut all = others;
        all.push(next);
        store(cfg, &at, all);
        if let Some(from) = taken_from {
            note_taken(cfg, &al, &ag, &from, &at, ctx.now);
        }
        true
    })
    .unwrap_or(false)
}

/// [`bind_directory`] for a command: the caller's environment and directory, this
/// machine's processes, and no listeners.
pub fn bind_directory_for(
    home: &Path,
    env: &Env,
    cwd: &Path,
    dir: &str,
    b: Binding,
    opened: Option<i64>,
) -> bool {
    let tree = Tree {
        procs: &procs::System,
        pid: None,
    };
    let ctx = Ctx {
        home,
        env,
        tree: &tree,
        cwd,
        listeners: vec![],
        now: cfgf::now_ms(),
    };
    bind_directory(&ctx, dir, b, opened)
}

#[cfg(test)]
mod tests {
    use super::super::procs::fake::FakeProcs;
    use super::*;

    pub(super) struct T {
        home: tempfile::TempDir,
        work: tempfile::TempDir,
        procs: FakeProcs,
        pub(super) env: Env,
    }

    impl T {
        pub(super) fn new(cfg: Value) -> T {
            let home = tempfile::tempdir().unwrap();
            let work = tempfile::tempdir().unwrap();
            let w = work.path().canonicalize().unwrap();
            let text = cfg
                .to_string()
                .replace("$W", &w.to_string_lossy().replace('\\', "\\\\"));
            std::fs::write(home.path().join("config.json"), text).unwrap();
            T {
                home,
                work,
                procs: FakeProcs::default()
                    .with(100, 1, "claude")
                    .with(200, 100, "channels"),
                env: Env::new(),
            }
        }
        pub(super) fn w(&self) -> String {
            self.work
                .path()
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .into_owned()
        }
        pub(super) fn run<R>(
            &self,
            now: i64,
            listeners: Vec<Listener>,
            f: impl FnOnce(&Ctx) -> R,
        ) -> R {
            self.run_on(&self.procs, now, listeners, f)
        }
        pub(super) fn run_on<R>(
            &self,
            procs: &dyn crate::hooks::procs::Procs,
            now: i64,
            listeners: Vec<Listener>,
            f: impl FnOnce(&Ctx) -> R,
        ) -> R {
            let tree = Tree {
                procs,
                pid: Some(200),
            };
            let cwd = self.work.path().to_path_buf();
            let ctx = Ctx {
                home: self.home.path(),
                env: &self.env,
                tree: &tree,
                cwd: &cwd,
                listeners,
                now,
            };
            f(&ctx)
        }
        pub(super) fn cfg(&self) -> Config {
            cfgf::load(self.home.path()).unwrap()
        }
    }

    pub(super) fn claude(session: &str) -> Here {
        Here {
            harness: Some("claude".into()),
            session: Some(session.into()),
            pid: Some(100),
            model: None,
        }
    }

    #[test]
    fn binding_a_directory_replaces_the_seat_and_tells_the_old_session() {
        let t = T::new(json!({
            "channels": {"main": {"code": "c"}},
            "bindings": {"$W": [
                {"alias": "main", "as": "wren", "harness": "claude", "session": "old", "launcher": "L", "at": 1},
                {"alias": "main", "as": "ash", "harness": "claude", "at": 1}
            ]}
        }));
        let b = |v: Value| v.as_object().unwrap().clone();
        let ok = t.run(5_000, vec![], |c| {
            bind_directory(
                c,
                &t.w(),
                b(json!({"alias": "main", "as": "wren", "harness": "claude", "session": "new"})),
                None,
            )
        });
        assert!(ok);
        let cfg = t.cfg();
        let seats = seats_at(&cfg, &t.w());
        assert_eq!(seats.len(), 2);
        let wren = seats.iter().find(|x| agent(x) == "wren").unwrap();
        assert_eq!(
            (s(wren, "session"), s(wren, "launcher"), n(wren, "at")),
            (Some("new"), Some("L"), Some(5_000))
        );
        assert_eq!(cfg["taken"][0]["from"], "old");

        // Handed on since it was opened (holds 0, asked with 3): refused, nothing written.
        let refused = t.run(6_000, vec![], |c| {
            bind_directory(
                c,
                &t.w(),
                b(json!({"alias": "main", "as": "ash", "session": "x"})),
                Some(3),
            )
        });
        assert!(!refused);
        let ash = seats_at(&t.cfg(), &t.w())
            .into_iter()
            .find(|x| agent(x) == "ash")
            .unwrap();
        assert_eq!(n(&ash, "at"), Some(1));
        // The home directory is too broad to seat anyone in.
        let home = t.home.path().to_string_lossy().into_owned();
        let mut env = Env::new();
        env.insert("HOME".into(), home.clone());
        let t2 = T { env, ..t };
        assert!(!t2.run(7_000, vec![], |c| bind_directory(
            c,
            &home,
            b(json!({"alias": "main", "as": "x"})),
            None
        )));
    }

    #[test]
    fn a_session_finds_its_own_seat_and_marks_it_seen() {
        let t = T::new(json!({
            "channels": {"main": {"code": "c"}},
            "bindings": {"$W": {"alias": "main", "as": "wren", "harness": "codex", "session": "s1", "at": 1, "seen": 1}}
        }));
        let mut passed = vec![];
        let got = t.run(1_000_000_000, vec![], |c| {
            seats_served(c, None, &t.w(), &claude("s1"), &mut passed)
        });
        assert_eq!(got.len(), 1);
        assert_eq!(agent(&got[0]), "wren");
        let cfg = t.cfg();
        let seats = seats_at(&cfg, &t.w());
        assert_eq!(
            n(&seats[0], "seen"),
            Some(1_000_000_000),
            "seen refreshed after 10 minutes"
        );
    }

    #[test]
    fn a_new_session_of_the_same_claude_process_rebinds() {
        let t = T::new(json!({
            "channels": {"main": {"code": "c"}},
            "bindings": {"$W": {"alias": "main", "as": "wren", "harness": "claude", "session": "old", "pid": 100, "started": "s100", "at": 1}}
        }));
        let mut passed = vec![];
        let got = t.run(5_000, vec![], |c| {
            seats_served(c, None, &t.w(), &claude("new"), &mut passed)
        });
        assert_eq!(got.len(), 1);
        assert_eq!(s(&got[0], "session"), Some("new"));
        let cfg = t.cfg();
        assert_eq!(cfg["taken"][0]["from"], "old");
        assert_eq!(cfg["took"][0]["to"], "new");
        // The old session hears once that its seat went.
        let lost = t.run(6_000, vec![], |c| claim_taken(c, Some("old"), &[]));
        assert_eq!(lost.len(), 1);
        assert!(t.cfg().get("taken").is_none());
    }

    #[test]
    fn another_live_process_keeps_its_seat_and_a_stranger_is_offered_it() {
        // Held by process 300, which runs: not ours to take.
        let mut t = T::new(json!({
            "channels": {"main": {"code": "c"}},
            "bindings": {"$W": {"alias": "main", "as": "wren", "harness": "claude", "session": "other", "pid": 300, "started": "s300", "at": 1}}
        }));
        t.procs = FakeProcs::default()
            .with(100, 1, "claude")
            .with(200, 100, "channels")
            .with(300, 1, "claude");
        let mut passed = vec![];
        let got = t.run(5_000, vec![], |c| {
            seats_served(c, None, &t.w(), &claude("me"), &mut passed)
        });
        assert!(got.is_empty());
        assert!(passed.is_empty());
        // Once 300 is gone the seat is free, but nothing proves "me" is wren: offered, not taken.
        t.procs = FakeProcs::default()
            .with(100, 1, "claude")
            .with(200, 100, "channels");
        let got = t.run(5_000, vec![], |c| {
            seats_served(c, None, &t.w(), &claude("me"), &mut passed)
        });
        assert!(got.is_empty());
        // Both lookups (the project's folder, then the hook's) pass it; it's offered once.
        assert_eq!(passed.len(), 2);
        let offered = t.run(5_000, vec![], |c| offer_once(c, Some("me"), &passed));
        assert_eq!(offered.len(), 1);
        let again = t.run(6_000, vec![], |c| offer_once(c, Some("me"), &passed));
        assert!(again.is_empty(), "offered once");
    }

    #[test]
    fn a_listener_this_session_started_names_its_seat() {
        let t = T::new(json!({ "channels": {"main": {"code": "c"}}, "bindings": {} }));
        let l = Listener {
            alias: "main".into(),
            agent: "kit".into(),
            session: Some("s9".into()),
            cwd: Some(t.w()),
            ..Listener::default()
        };
        let mut passed = vec![];
        let got = t.run(5_000, vec![l], |c| {
            seats_for(
                c,
                &t.w(),
                &claude("s9"),
                &SeatOptions::default(),
                &mut passed,
            )
        });
        assert_eq!(got.len(), 1);
        assert_eq!(agent(&got[0]), "kit");
        assert_eq!(agent(&seats_at(&t.cfg(), &t.w())[0]), "kit");
    }

    #[test]
    fn a_session_resumed_in_a_reused_process_number_keeps_its_seat_after_a_clear() {
        let seated = |session: &str| {
            T::new(json!({
                "channels": {"main": {"code": "c"}},
                "bindings": {"$W": {"alias": "main", "as": "wren", "harness": "claude", "session": session, "pid": 100, "started": "x", "at": 1}}
            }))
        };
        let first = |t: &T, session: &str| {
            let opts = SeatOptions::default();
            t.run(5_000, vec![], |c| {
                seats_for(c, &t.w(), &claude(session), &opts, &mut vec![])
            })
            .len()
        };
        let stored = |t: &T, k: &str| s(&seats_at(&t.cfg(), &t.w())[0], k).map(str::to_string);

        let t = seated("a");
        assert_eq!(first(&t, "a"), 1);
        assert_eq!(stored(&t, "started").as_deref(), Some("s100"));
        assert_eq!(first(&t, "b"), 1);
        assert_eq!(stored(&t, "session").as_deref(), Some("b"));

        let t = seated("a");
        assert_eq!(first(&t, "b"), 0);
        assert_eq!(stored(&t, "session").as_deref(), Some("a"));

        let t = seated("claude-pid-100");
        first(&t, "claude-pid-100");
        assert_eq!(stored(&t, "started").as_deref(), Some("x"));
    }

    #[test]
    fn a_seat_rebuilt_from_a_listener_is_kept_after_a_clear_without_one() {
        let t = T::new(json!({ "channels": {"main": {"code": "c"}}, "bindings": {} }));
        let l = Listener {
            alias: "main".into(),
            agent: "kit".into(),
            session: Some("a".into()),
            cwd: Some(t.w()),
            ..Listener::default()
        };
        for (session, listeners) in [("a", vec![l]), ("b", vec![])] {
            let got = t.run(5_000, listeners, |c| {
                let opts = SeatOptions::default();
                seats_for(c, &t.w(), &claude(session), &opts, &mut vec![])
            });
            assert_eq!(got.len(), 1);
            let kept = seats_at(&t.cfg(), &t.w());
            assert_eq!((kept.len(), s(&kept[0], "session")), (1, Some(session)));
            assert_eq!(s(&kept[0], "started"), Some("s100"));
        }
    }

    #[test]
    fn unserved_seats_of_this_process() {
        let t = T::new(json!({
            "channels": {},
            "bindings": {"/elsewhere": {"alias": "gone", "as": "wren", "pid": 100, "started": "s100"}}
        }));
        let u = t.run(5_000, vec![], |c| own_seats_unserved(c, &claude("s1"), &[]));
        assert_eq!(
            u,
            vec![Unserved {
                alias: "gone".into(),
                agent: "wren".into(),
                why: "this computer no longer has that channel"
            }]
        );
    }

    #[test]
    fn hooks_stay_quiet_under_a_headless_agent_or_a_process_several_share() {
        let env = |vars: &[(&str, &str)]| -> Env {
            vars.iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect()
        };
        assert!(!in_headless(&env(&[])));
        assert!(!in_headless(&env(&[("KIWI_HEADLESS", "1")])));
        assert!(in_headless(&env(&[
            ("KIWI_HEADLESS", "1"),
            ("KIWI_SEAT_TOKEN", "t")
        ])));
        let agent = env(&[("KIWI_HEADLESS", "1"), ("KIWI_SEAT_TOKEN", "t")]);
        let agent: Vec<(String, String)> = agent.into_iter().collect();
        let shared = kiwi_harness::env::shared_process_env(&agent);
        assert!(in_headless(&shared.into_iter().collect()));
    }

    #[test]
    fn keys_and_launches() {
        assert_eq!(
            key_of("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let mut env = Env::new();
        assert_eq!(up_launch(&env), None);
        env.insert("KIWI_SEAT_TOKEN".into(), "abc".into());
        env.insert("KIWI_UP".into(), "1".into());
        assert_eq!(up_launch(&env).as_deref(), Some(key_of("abc").as_str()));
        assert!(address_ok("main:0.1"));
        assert!(!address_ok("main:x.1"));
        assert_eq!(model_key(" Opus[1m] "), "opus");
    }

    #[test]
    fn a_join_in_the_same_start_keeps_the_mark_of_the_kiwi_up_that_watches_it() {
        let seat = json!({ "alias": "main", "as": "wren", "harness": "claude", "session": "old", "upKey": "k", "upBy": { "key": "k" } });
        for (key, kept) in [(Some("k"), true), (Some("other"), false), (None, false)] {
            let t = T::new(json!({ "bindings": { "$W": [seat] } }));
            let mut b = Binding::new();
            b.insert("alias".into(), json!("main"));
            b.insert("as".into(), json!("wren"));
            b.extend(key.map(|k| ("upKey".to_string(), json!(k))));
            assert!(t.run(0, vec![], |x| bind_directory(x, &t.w(), b.clone(), None)));
            let now = seats_at(&t.cfg(), &t.w()).remove(0);
            assert_eq!(now.contains_key("upBy"), kept, "{now:?}");
        }
    }
}
