//! `channels channel up` (old `kiwi up`): after a restart, bring this computer's seats back.
//! Ported from src/cli/commands/up.ts. The plan, the outcome rows and the waiting live in
//! kiwi-core (`kiwi_core::up`); this module reads config.json, probes processes, reads each
//! channel's roster through the daemon's sessions and opens the tmux windows.
//!
//! Here: `up [--dry-run] [--json] [--since 7d] [--only C[/H]]...`, `up --reports IDS --json`,
//! `up --set-launcher 'COMMAND' --seat H`, `up --redeem TICKET`. `up --seat H` runs a
//! foreground harness with the person's terminal, so the CLI runs it in its own process
//! (`seat::run`) and asks the daemon only whether the agent is still a member.

pub mod host;
mod pane;
pub mod seat;

use super::{Out, arg, fail, pos};
use crate::Shared;
use crate::hooks::config;
use crate::session::relay_api::{Gone, Refusal};
use crate::store::now_ms;
use host::{Env, HostProbe, var};
use kiwi_core::up::all::{Reservation, UpDeps, outcome_json, outcome_line, settled_line, up_all};
use kiwi_core::up::launch_record::{LaunchView, launch_view};
use kiwi_core::up::liveness::{Liveness, session_liveness};
use kiwi_core::up::plan::{
    Choice, Membership, PlanIo, PlanKind, Roll, SeatPlan, Startable, dry_run_line, membership_in,
    nickname_of, plan_json, plan_up, running_at_shutdown, used_since, with_members,
};
use kiwi_core::up::ready::{Report, ReportResult, read_report, report_ids, reports_row};
use kiwi_core::up::running::{
    RunningFile, before_this_boot, next_running, read_running, running_json, stopped_this_boot,
};
use kiwi_core::up::select::{named_only, pick_seats, read_selection, readers_for};
use kiwi_core::up::{Record, has_channel, placed, records_of, s, truthy};
use kiwi_ipc::CmdParams;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const USAGE: &str = "usage: channels up [--dry-run] [--json] [--since 7d] [--only CHANNEL[/HANDLE]]... [--bind-timeout SECONDS] [--answer-wait SECONDS] · channels up --seat HANDLE [-c CHANNEL] [--pane] [--bind-timeout SECONDS] [--answer-wait SECONDS] · channels up --reports ID[,ID]... --json · channels up --set-launcher 'COMMAND' --seat HANDLE [-c CHANNEL] [--json]";
const BIND_MS: u64 = 60_000;
const ANSWER_MS: u64 = 60_000;
const REPORT_KEEP_MS: i64 = 86_400_000;
const SETTLE_MS: u64 = 15_000;
const READY_MS: u64 = 15_000;
const TICKET_MS: i64 = 120_000;

/// Answer `channel up`; `None` for any other path.
pub async fn cmd(shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["channel", "up"] | ["up"] => Some(up(shared, c).await),
        _ => None,
    }
}

/// A named option as given, empty included.
fn given<'a>(c: &'a CmdParams, k: &str) -> Option<&'a str> {
    c.args.get(k).and_then(Value::as_str)
}

fn flag(c: &CmdParams, k: &str) -> bool {
    match c.args.get(k) {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty() && s != "false",
        _ => false,
    }
}

/// A repeated option: a list, or one string.
fn list(c: &CmdParams, k: &str) -> Option<Vec<String>> {
    match c.args.get(k)? {
        Value::Array(a) if !a.is_empty() => Some(
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect(),
        ),
        Value::String(s) => Some(vec![s.clone()]),
        _ => None,
    }
}

fn usage(extra: Option<&str>) -> crate::Failure {
    fail(match extra {
        Some(e) => format!("{e}; {USAGE}"),
        None => USAGE.to_string(),
    })
}

fn reply(text: String, data: Value, exit: i32) -> Out {
    Ok(json!({ "text": text, "data": data, "exit": exit }))
}

fn seconds(c: &CmdParams, name: &str, fallback: u64) -> Result<u64, crate::Failure> {
    let Some(raw) = given(c, name).filter(|s| !s.is_empty()) else {
        return Ok(fallback);
    };
    match raw.trim().parse::<u64>() {
        Ok(n) if (1..=3600).contains(&n) => Ok(n * 1000),
        _ => Err(fail(format!(
            "--{name} takes whole seconds, 1 to 3600; {USAGE}"
        ))),
    }
}

async fn up(shared: &Arc<Shared>, c: &CmdParams) -> Out {
    if pos(c, 0).is_some() {
        return Err(usage(None));
    }
    if let Some(ticket) = given(c, "redeem") {
        return match redeem_ticket(&shared.home, ticket, now_ms()) {
            Some(token) => reply(token.clone(), json!({ "token": token }), 0),
            None => reply(String::new(), json!({ "token": null }), 1),
        };
    }
    if let Some(text) = given(c, "set-launcher") {
        let (home, env, text, seat, chan) = (
            shared.home.clone(),
            c.env.clone(),
            text.to_string(),
            arg(c, "seat").map(str::to_string),
            channel_of(c),
        );
        return tokio::task::spawn_blocking(move || {
            set_launcher(&home, &env, &text, seat.as_deref(), chan.as_deref())
        })
        .await
        .map_err(|e| fail(e.to_string()))?;
    }
    if let Some(raw) = given(c, "reports") {
        let ids = report_ids(raw);
        let bad = !c.json
            || ids.is_none()
            || given(c, "seat").is_some()
            || list(c, "only").is_some()
            || flag(c, "dry-run");
        let Some(ids) = ids.filter(|_| !bad) else {
            return Err(usage(None));
        };
        let rows: Vec<Value> = ids
            .iter()
            .map(|id| reports_row(id, read_report_file(&shared.home, id).as_ref()))
            .collect();
        return reply(String::new(), json!({ "reports": rows }), 0);
    }
    let bind_ms = seconds(c, "bind-timeout", BIND_MS)?;
    let answer_ms = seconds(c, "answer-wait", ANSWER_MS)?;
    if let Some(handle) = given(c, "seat") {
        if flag(c, "dry-run") {
            return Err(fail(format!(
                "--dry-run plans every seat; drop --seat. {USAGE}"
            )));
        }
        if list(c, "only").is_some() {
            return Err(fail(format!(
                "--only picks among every seat; drop --seat. {USAGE}"
            )));
        }
        if flag(c, MEMBER) {
            return member(shared, channel_of(c).as_deref().unwrap_or(""), handle).await;
        }
        return Err(fail(
            "up --seat starts an agent in your terminal, and this kiwi command is too old for that: update it",
        ));
    }
    every_seat(shared, c, bind_ms, answer_ms).await
}

pub const MEMBER: &str = "member";

async fn member(shared: &Arc<Shared>, alias: &str, handle: &str) -> Out {
    let cfg = config::load(&shared.home).map_err(fail)?;
    let mut readers = seat::readers(&cfg, alias);
    readers.sort_by_key(|h| h != handle);
    let roll = read_members(shared, alias, &readers).await;
    let (is, why) = match membership_in(alias, Some(&roll), handle) {
        Membership::Member { .. } => ("member", None),
        Membership::Left => ("left", None),
        Membership::Closed => ("closed", None),
        Membership::Unverified(why) => ("unverified", Some(why)),
    };
    reply(String::new(), json!({ "is": is, "why": why }), 0)
}

fn channel_of(c: &CmdParams) -> Option<String> {
    arg(c, "channel")
        .or_else(|| arg(c, "c"))
        .map(str::to_string)
        .or_else(|| {
            var(&c.env, "CHANNELS_CHANNEL")
                .or_else(|| var(&c.env, "KIWI_CHANNEL"))
                .map(str::to_string)
        })
}

/// `seatChannel`: the channel named, else the only channel this handle has a seat in.
pub fn seat_channel(cfg: &Map<String, Value>, handle: &str, given: Option<&str>) -> Option<String> {
    if let Some(g) = given {
        return Some(g.to_string());
    }
    let mut aliases: Vec<String> = Vec::new();
    for (_, b) in placed(cfg) {
        if s(&b, "as") != Some(handle) {
            continue;
        }
        if let Some(a) = s(&b, "alias").filter(|a| has_channel(cfg, a)) {
            if !aliases.iter().any(|x| x == a) {
                aliases.push(a.to_string());
            }
        }
    }
    (aliases.len() == 1).then(|| aliases.remove(0))
}

// ---- files under <home>/up --------------------------------------------------------------

fn up_dir(home: &Path) -> PathBuf {
    home.join("up")
}

fn report_path(home: &Path, id: &str) -> PathBuf {
    up_dir(home).join(format!("report-{id}.json"))
}

pub fn read_report_file(home: &Path, id: &str) -> Option<Report> {
    if !kiwi_core::up::outcome::is_report_id(id) {
        return None;
    }
    let text = std::fs::read_to_string(report_path(home, id)).ok()?;
    read_report(&serde_json::from_str(&text).ok()?)
}

pub fn write_report_file(home: &Path, id: &str, r: &Report) {
    if kiwi_core::up::outcome::is_report_id(id) {
        let body = kiwi_core::up::ready::report_json(r).to_string();
        let _ = crate::paths::write_private(&report_path(home, id), body.as_bytes());
    }
}

fn forget_report(home: &Path, id: &str) {
    let _ = std::fs::remove_file(report_path(home, id));
}

fn modified_ms(p: &Path) -> Option<i64> {
    let m = std::fs::metadata(p).ok()?.modified().ok()?;
    Some(m.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64)
}

/// `pruneReports` and `pruneTickets`.
fn prune(home: &Path, now: i64) {
    let Ok(dir) = std::fs::read_dir(up_dir(home)) else {
        return;
    };
    for e in dir.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let report = name
            .strip_prefix("report-")
            .and_then(|r| r.strip_suffix(".json"))
            .is_some_and(kiwi_core::up::outcome::is_report_id);
        let ticket = name.strip_prefix("ticket-").is_some_and(|t| {
            let (hash, rest) = t.split_at(t.len().min(64));
            hash.len() == 64
                && hash.bytes().all(|b| b.is_ascii_hexdigit())
                && (rest.is_empty() || rest.ends_with(".taken"))
        });
        let Some(at) = modified_ms(&e.path()) else {
            continue;
        };
        if (report && at < now - REPORT_KEEP_MS) || (ticket && now - at > TICKET_MS) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

fn ticket_path(home: &Path, ticket: &str) -> PathBuf {
    up_dir(home).join(format!("ticket-{}", crate::hooks::seats::key_of(ticket)))
}

fn hex(n: usize) -> String {
    let mut b = vec![0u8; n];
    let _ = getrandom::getrandom(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `newTicket`: a one-use ticket that hands a typed launch its seat token.
pub fn new_ticket(home: &Path, token: &str) -> String {
    let ticket = hex(16);
    let _ = crate::paths::write_private(&ticket_path(home, &ticket), token.as_bytes());
    ticket
}

fn drop_ticket(home: &Path, ticket: &str) {
    let _ = std::fs::remove_file(ticket_path(home, ticket));
}

/// `redeemTicket`: the token behind a ticket, once, within two minutes.
pub fn redeem_ticket(home: &Path, ticket: &str, now: i64) -> Option<String> {
    if ticket.len() != 32
        || !ticket
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    let file = ticket_path(home, ticket);
    let taken = PathBuf::from(format!(
        "{}.{}.{}.taken",
        file.display(),
        std::process::id(),
        hex(6)
    ));
    std::fs::rename(&file, &taken).ok()?;
    let token = std::fs::read_to_string(&taken)
        .ok()
        .map(|t| t.trim().to_string());
    let fresh = modified_ms(&taken).is_some_and(|at| now - at <= TICKET_MS);
    let _ = std::fs::remove_file(&taken);
    token.filter(|t| !t.is_empty() && fresh)
}

// ---- running.json ------------------------------------------------------------------------

fn running_path(home: &Path) -> PathBuf {
    home.join("running.json")
}

fn read_running_file(home: &Path) -> Option<RunningFile> {
    let text = std::fs::read_to_string(running_path(home)).ok()?;
    read_running(&serde_json::from_str(&text).ok()?)
}

fn gone_why(cfg: &Map<String, Value>, alias: &str, as_: &str) -> String {
    let records = records_of(cfg, alias, as_);
    if records.is_empty() {
        return "its seat is no longer on this computer".into();
    }
    if records
        .iter()
        .any(|b| truthy(b, "session") || truthy(b, "pid"))
    {
        "its session's process ended".into()
    } else {
        "its seat no longer names a session (it was released)".into()
    }
}

fn host_live(b: &Record) -> Liveness {
    session_liveness(b, &HostProbe)
}

fn plain_io<'a>(view: &'a dyn Fn(&Record, &str) -> LaunchView) -> PlanIo<'a> {
    PlanIo {
        live: &host_live,
        holder_gone: &host::holder_gone,
        mcode_here: &host::mcode_here,
        view,
    }
}

/// `sampleRunning`: note which seats run now, for the `up` after the next restart. The daemon
/// calls it once a minute.
pub fn sample_running(home: &Path, now: i64) {
    let Some(boot) = host::boot_id() else { return };
    let Ok(cfg) = config::load(home) else { return };
    let view = |b: &Record, _: &str| launch_view(b, None);
    let alive: Vec<(String, String)> = plan_up(&cfg, &plain_io(&view), &|_, _| Choice::Start)
        .into_iter()
        .filter(|p| matches!(p.kind, PlanKind::Running { .. }))
        .map(|p| (p.at.alias, p.at.as_))
        .collect();
    let next = next_running(
        read_running_file(home).as_ref(),
        &boot,
        &alive,
        now,
        &|a, h| gone_why(&cfg, a, h),
    );
    let _ = crate::paths::write_private(
        &running_path(home),
        running_json(&next).to_string().as_bytes(),
    );
}

// ---- reserving a loop's seat ------------------------------------------------------------

fn for_each_seat_mut(
    cfg: &mut Map<String, Value>,
    alias: &str,
    as_: &str,
    mut f: impl FnMut(&mut Map<String, Value>),
) {
    let Some(bindings) = cfg.get_mut("bindings").and_then(Value::as_object_mut) else {
        return;
    };
    for v in bindings.values_mut() {
        let items: Vec<&mut Value> = match v {
            Value::Array(a) => a.iter_mut().collect(),
            other => vec![other],
        };
        for b in items {
            if let Some(o) = b.as_object_mut() {
                if s(o, "alias") == Some(alias) && s(o, "as") == Some(as_) {
                    f(o);
                }
            }
        }
    }
}

/// `reserveSeat`: hold a seat for the loop `up` is about to start, unless it runs already.
pub fn reserve_seat(home: &Path, alias: &str, as_: &str, token: &str) -> Reservation {
    hold_seat(home, (alias, as_), token, &|_, _| false).0
}

type Placed = Vec<(String, Record)>;

fn hold_seat(
    home: &Path,
    (alias, as_): (&str, &str),
    token: &str,
    has_answered: &dyn Fn(&str, &Value) -> bool,
) -> (Reservation, Placed) {
    use crate::hooks::procs::{Procs, System};
    let key = crate::hooks::seats::key_of(token);
    let pid = std::process::id();
    let Some(started) = System.start(pid) else {
        return (Reservation::Unknown("kiwi up couldn't read its own process's start time, so no later run could tell whether it still runs".into()), vec![]);
    };
    let now = now_ms();
    let mut seats: Placed = Vec::new();
    let held = config::update(home, |cfg| {
        seats = seats_of(cfg, alias, as_);
        let prior: Vec<&Record> = seats.iter().map(|(_, b)| b).collect();
        if prior.is_empty() {
            return Reservation::NoSeat;
        }
        if prior.iter().any(|r| another_up_has(r)) {
            return Reservation::Starting;
        }
        let killed = |r: &Record| before_a_killed_start(r, has_answered).is_some();
        if prior.iter().any(|r| killed(r)) {
            for_each_seat_mut(cfg, alias, as_, |b| {
                if let Some(before) = before_a_killed_start(b, has_answered) {
                    *b = before;
                }
            });
            seats = seats_of(cfg, alias, as_);
        }
        let prior: Vec<&Record> = seats.iter().map(|(_, b)| b).collect();
        let held = prior.iter().find_map(|r| r.get("hold").and_then(Value::as_object).filter(|h| !host::holder_gone(h)));
        if let Some(h) = held {
            return if truthy(h, "holder") { Reservation::Starting } else { Reservation::Unknown(kiwi_core::up::plan::OLDER_LOOP.into()) };
        }
        for r in &prior {
            match host_live(r) {
                Liveness::Alive => return Reservation::Running,
                Liveness::Unknown(why) => return Reservation::Unknown(why),
                Liveness::Dead => {}
            }
        }
        let hold = json!({ "key": key, "at": now, "holder": { "pid": pid, "started": started }, "up": true });
        for_each_seat_mut(cfg, alias, as_, |b| {
            let holds = kiwi_core::up::n(b, "holds").unwrap_or(0) + 1;
            b.remove(UP_BY);
            b.insert("hold".into(), hold.clone());
            b.insert("holds".into(), json!(holds));
        });
        Reservation::Held
    })
    .unwrap_or_else(Reservation::Unknown);
    (held, seats)
}

pub(crate) const UP_BY: &str = "upBy";

fn another_up_has(b: &Record) -> bool {
    let up = b.get(UP_BY).and_then(Value::as_object);
    up.is_some_and(|up| !host::holder_gone(up))
}

fn seats_of(cfg: &Map<String, Value>, alias: &str, as_: &str) -> Placed {
    placed(cfg)
        .into_iter()
        .filter(|(_, b)| s(b, "alias") == Some(alias) && s(b, "as") == Some(as_))
        .collect()
}

fn before_a_killed_start(
    b: &Record,
    has_answered: &dyn Fn(&str, &Value) -> bool,
) -> Option<Record> {
    let up = b.get(UP_BY).and_then(Value::as_object)?;
    let still_its = s(up, "key").is_some()
        && s(up, "key") == s(b, "upKey")
        && up.get("bound") == Some(&json!([b.get("pid"), b.get("started")]));
    let read_to = up.get("readTo").unwrap_or(&Value::Null);
    let answered = s(b, "session").is_some_and(|id| has_answered(id, read_to));
    if !still_its || may_still_run(b) || answered {
        return None;
    }
    let mut before = up.get("before")?.as_object()?.clone();
    before.extend(b.get("holds").map(|n| ("holds".to_string(), n.clone())));
    Some(before)
}

fn forget_up(b: &mut Record, key: &str) {
    let ours = b.get(UP_BY).and_then(|up| up.get("key"));
    if ours.and_then(Value::as_str) == Some(key) {
        b.remove(UP_BY);
    }
}

const HELD_BY_A_SESSION: &[&str] = &[
    UP_BY,
    "hold",
    "session",
    "pid",
    "harnessSession",
    "mcode",
    "loop",
    "started",
    "upKey",
];

fn bind_reserved(
    home: &Path,
    (alias, as_): (&str, &str),
    (token, read_to): (&str, &Value),
    to: Value,
) -> bool {
    use crate::hooks::procs::{Procs, System};
    let key = crate::hooks::seats::key_of(token);
    let pid = to.get("pid").and_then(Value::as_u64);
    let started = pid
        .and_then(|p| u32::try_from(p).ok())
        .and_then(|p| System.start(p));
    let now = now_ms();
    config::update(home, |cfg| {
        let mut bound = false;
        for_each_seat_mut(cfg, alias, as_, |b| {
            let hold = b.get("hold").and_then(Value::as_object);
            let Some(hold) = hold.filter(|h| s(h, "key") == Some(key.as_str())) else {
                return;
            };
            let holder = hold.get("holder").cloned();
            let mut before = b.clone();
            before.remove("hold");
            let bound_to = json!([pid, started]);
            let up = json!({ "key": key, "holder": holder, "before": before, "readTo": read_to, "bound": bound_to });
            b.retain(|k, _| !HELD_BY_A_SESSION.contains(&k.as_str()));
            b.extend(to.as_object().cloned().unwrap_or_default());
            b.extend(started.iter().map(|at| ("started".into(), json!(at))));
            b.insert("upKey".into(), json!(key));
            b.insert(UP_BY.into(), up);
            b.insert("at".into(), json!(now));
            b.insert("seen".into(), json!(now));
            bound = true;
        });
        bound
    })
    .unwrap_or(false)
}

#[derive(Debug, PartialEq, Eq)]
enum Settled {
    Back,
    Gone,
    Unsure,
    Taken,
    Left,
}

fn settle_reserved(
    home: &Path,
    (alias, as_): (&str, &str),
    token: &str,
    (pid, session): (u32, &str),
    life: &mut dyn FnMut() -> host::Life,
) -> Result<Settled, String> {
    let key = crate::hooks::seats::key_of(token);
    config::update(home, |cfg| {
        let seats = records_of(cfg, alias, as_);
        let has = seats.iter().any(|b| {
            s(b, "session") == Some(session)
                && b.get("pid").and_then(Value::as_u64) == Some(u64::from(pid))
        });
        match life() {
            host::Life::Gone => Settled::Gone,
            host::Life::Unknown => Settled::Unsure,
            host::Life::Runs if seats.is_empty() => Settled::Left,
            host::Life::Runs if !has => Settled::Taken,
            host::Life::Runs => {
                for_each_seat_mut(cfg, alias, as_, |b| forget_up(b, &key));
                Settled::Back
            }
        }
    })
}

fn may_still_run(b: &Record) -> bool {
    let pid = b.get("pid").and_then(Value::as_u64);
    let Some(pid) = pid.and_then(|p| u32::try_from(p).ok()).filter(|p| *p > 0) else {
        return false;
    };
    let life = match s(b, "started").filter(|at| !at.is_empty()) {
        Some(at) => host::Process {
            pid,
            started: at.into(),
        }
        .life(),
        None => host::life_of(pid),
    };
    life != host::Life::Gone
}

fn unbind_reserved(home: &Path, alias: &str, as_: &str, token: &str, prior: &Placed) {
    let key = crate::hooks::seats::key_of(token);
    let _ = config::update(home, |cfg| {
        let Some(bindings) = cfg.get_mut("bindings").and_then(Value::as_object_mut) else {
            return;
        };
        for (dir, record) in prior {
            let seats: Vec<&mut Value> = match bindings.get_mut(dir) {
                Some(Value::Array(a)) => a.iter_mut().collect(),
                Some(one) => vec![one],
                None => vec![],
            };
            let ours = seats.into_iter().find(|b| {
                b.as_object().is_some_and(|o| {
                    s(o, "alias") == Some(alias)
                        && s(o, "as") == Some(as_)
                        && s(o, "upKey") == Some(key.as_str())
                        && !may_still_run(o)
                })
            });
            if let Some(b) = ours {
                let mut record = record.clone();
                record.remove("hold");
                record.remove(UP_BY);
                *b = Value::Object(record);
            }
        }
    });
}

fn hand_over(
    home: &Path,
    (alias, as_): (&str, &str),
    token: &str,
    prior: &Placed,
    (process, session): (&host::Process, &str),
) -> bool {
    let key = crate::hooks::seats::key_of(token);
    let (pid, started) = (process.pid, &process.started);
    let now = now_ms();
    config::update(home, |cfg| {
        if process.life() != host::Life::Runs {
            return false;
        }
        let Some(bindings) = cfg.get_mut("bindings").and_then(Value::as_object_mut) else {
            return false;
        };
        let mut given = false;
        for (dir, record) in prior {
            let seats: Vec<&mut Value> = match bindings.get_mut(dir) {
                Some(Value::Array(a)) => a.iter_mut().collect(),
                Some(one) => vec![one],
                None => vec![],
            };
            for b in seats.into_iter().filter_map(Value::as_object_mut) {
                if s(b, "alias") != Some(alias) || s(b, "as") != Some(as_) {
                    continue;
                }
                let theirs = b.get("pid").and_then(Value::as_u64) == Some(u64::from(pid))
                    && s(b, "session") == Some(session);
                let held = b.get("hold").and_then(Value::as_object);
                let ours = s(b, "upKey") == Some(key.as_str())
                    || held.is_some_and(|h| s(h, "key") == Some(key.as_str()));
                if !theirs && (!ours || may_still_run(b)) {
                    continue;
                }
                let holds = b.get("holds").cloned();
                let mut next = record.clone();
                next.retain(|k, _| {
                    !HELD_BY_A_SESSION.contains(&k.as_str())
                        && !["model", "tmux"].contains(&k.as_str())
                });
                next.extend(holds.map(|n| ("holds".to_string(), n)));
                next.extend([
                    ("harness".to_string(), json!("claude")),
                    ("session".to_string(), json!(session)),
                    ("pid".to_string(), json!(pid)),
                    ("started".to_string(), json!(started)),
                    ("at".to_string(), json!(now)),
                    ("seen".to_string(), json!(now)),
                ]);
                *b = next;
                given = true;
            }
        }
        given
    })
    .unwrap_or(false)
}

/// `abandonReserved`: drop this run's reservation and its mark on the seat.
pub fn abandon_reserved(home: &Path, alias: &str, as_: &str, token: &str) {
    let key = crate::hooks::seats::key_of(token);
    let _ = config::update(home, |cfg| {
        for_each_seat_mut(cfg, alias, as_, |b| forget_up(b, &key));
        let seats = records_of(cfg, alias, as_);
        let other = seats.iter().any(|b| {
            b.get("hold")
                .and_then(Value::as_object)
                .is_some_and(|h| s(h, "key") != Some(key.as_str()) && !host::holder_gone(h))
        });
        if other {
            return;
        }
        for_each_seat_mut(cfg, alias, as_, |b| {
            let ours = b
                .get("hold")
                .and_then(Value::as_object)
                .is_some_and(|h| s(h, "key") == Some(key.as_str()) && truthy(h, "up"));
            if ours {
                b.remove("hold");
            }
        });
    });
}

struct Deps {
    home: PathBuf,
    tmux: Option<String>,
    carried: Vec<(String, String)>,
}

impl UpDeps for Deps {
    fn load(&self) -> Map<String, Value> {
        config::load(&self.home).unwrap_or_default()
    }
    fn sleep(&self, ms: u64) {
        std::thread::sleep(std::time::Duration::from_millis(ms));
    }
    fn now(&self) -> i64 {
        now_ms()
    }
    fn new_id(&self) -> String {
        hex(12)
    }
    fn report(&self, id: &str) -> Option<Report> {
        read_report_file(&self.home, id)
    }
    fn forget(&self, id: &str) {
        forget_report(&self.home, id);
    }
    fn token(&self) -> String {
        hex(32)
    }
    fn key_of(&self, token: &str) -> String {
        crate::hooks::seats::key_of(token)
    }
    fn reserve(&self, p: &Startable, token: &str) -> Reservation {
        reserve_seat(&self.home, &p.at.alias, &p.at.as_, token)
    }
    fn abandon(&self, p: &Startable, token: &str) {
        abandon_reserved(&self.home, &p.at.alias, &p.at.as_, token);
    }
    fn pane(&self, p: &Startable) -> Option<String> {
        let cfg = self.load();
        let at = host::seat_pane(&cfg, &p.at.alias, &p.at.as_);
        let dir = at.as_ref().map_or(p.at.dir.as_str(), |(_, d)| d.as_str());
        host::pane_spot(
            at.as_ref().map(|(t, _)| t),
            dir,
            self.tmux.as_deref().unwrap_or("tmux"),
        )
        .ok()
        .map(|spot| spot.place)
    }
    fn detach(&self, argv: &[String]) -> Option<String> {
        host::detach(argv, &self.carried)
    }
}

// ---- every seat ---------------------------------------------------------------------------

/// Each channel's roster, read through the daemon's own sessions, running seats first
/// (`membership`).
async fn membership(shared: &Arc<Shared>, plans: &[SeatPlan]) -> HashMap<String, Roll> {
    let mut asked: Vec<(String, Vec<String>)> = Vec::new();
    let running = plans
        .iter()
        .filter(|p| matches!(p.kind, PlanKind::Running { .. }));
    let rest = plans
        .iter()
        .filter(|p| !matches!(p.kind, PlanKind::Running { .. }));
    for p in running.chain(rest) {
        match asked.iter_mut().find(|(a, _)| *a == p.at.alias) {
            Some((_, h)) => h.push(p.at.as_.clone()),
            None => asked.push((p.at.alias.clone(), vec![p.at.as_.clone()])),
        }
    }
    let wanted: HashSet<&str> = plans
        .iter()
        .filter(|p| p.wants_member())
        .map(|p| p.at.alias.as_str())
        .collect();
    let mut found = HashMap::new();
    for (alias, handles) in &asked {
        if wanted.contains(alias.as_str()) {
            found.insert(alias.clone(), read_members(shared, alias, handles).await);
        }
    }
    found
}

async fn read_members(shared: &Arc<Shared>, alias: &str, handles: &[String]) -> Roll {
    let has = config::load(&shared.home)
        .map(|c| has_channel(&c, alias))
        .unwrap_or(false);
    if !has {
        return Roll::Why(format!("{alias} isn't a channel on this computer"));
    }
    let mut why = "no agent here could read it".to_string();
    for as_ in handles {
        let Some(seat) = shared.session(alias, as_) else {
            continue;
        };
        let mut s = seat.lock().await;
        s.look_again();
        match s.state(&shared.store, now_ms()).await {
            Ok(view) => {
                return Roll::Members(
                    view.state
                        .members
                        .0
                        .values()
                        .map(|m| (m.name.clone(), (m.active, m.display.clone())))
                        .collect(),
                );
            }
            Err(Refusal::Gone(Gone::Closed)) => return Roll::Closed,
            Err(r) => {
                let t = r.text();
                let first = t.lines().next().unwrap_or("the channel couldn't be read");
                why = first.strip_prefix("Error: ").unwrap_or(first).to_string();
            }
        }
    }
    Roll::Why(why)
}

fn local_clock(at: i64) -> String {
    jiff::Timestamp::from_millisecond(at)
        .map(|t| {
            t.to_zoned(jiff::tz::TimeZone::system())
                .strftime("%H:%M")
                .to_string()
        })
        .unwrap_or_default()
}

/// The login shell's variables in each folder a recorded Claude launch ran in (`baselinesFor`).
fn baselines(
    cfg: &Map<String, Value>,
    env: &Env,
    wanted: &dyn Fn(&Record) -> bool,
) -> HashMap<String, Option<HashSet<String>>> {
    let mut dirs: Vec<String> = Vec::new();
    for (dir, b) in placed(cfg) {
        let recorded = s(&b, "harness") == Some("claude") && b.contains_key("launch");
        if recorded && wanted(&b) && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    if dirs.is_empty() {
        return HashMap::new();
    }
    let shell = host::launch_shell(&host::login_shell(env));
    let threads: Vec<_> = dirs
        .into_iter()
        .map(|dir| {
            let (shell, env) = (shell.clone(), env.clone());
            std::thread::spawn(move || {
                let names =
                    host::login_env_names(&shell, &dir, &env).map(|n| n.into_iter().collect());
                (dir, names)
            })
        })
        .collect();
    threads.into_iter().filter_map(|t| t.join().ok()).collect()
}

fn last_used(b: &Record, env: &Env) -> i64 {
    let at = kiwi_core::up::n(b, "at").unwrap_or(0);
    let seen = kiwi_core::up::n(b, "seen").unwrap_or(0);
    let transcript = match (s(b, "harness"), s(b, "session").filter(|x| !x.is_empty())) {
        (Some("claude"), Some(session)) => host::claude_transcript_at(session, env).unwrap_or(0),
        _ => 0,
    };
    at.max(seen).max(transcript)
}

async fn every_seat(shared: &Arc<Shared>, c: &CmdParams, bind_ms: u64, answer_ms: u64) -> Out {
    let selection = read_selection(list(c, "only").as_deref()).map_err(|e| usage(Some(&e)))?;
    let home = shared.home.clone();
    let env = c.env.clone();
    let since = given(c, "since").map(str::to_string);
    let now = now_ms();
    if let Some(sn) = &since {
        kiwi_core::duration::parse_duration(sn).map_err(|e| usage(Some(&e)))?;
    }
    let running = read_running_file(&home);
    let boot = host::boot_id();
    let before = boot
        .as_deref()
        .and_then(|b| before_this_boot(running.as_ref(), b))
        .map(|s| s.seats);
    let stopped = boot
        .as_deref()
        .map(|b| stopped_this_boot(running.as_ref(), b))
        .unwrap_or_default();
    let (every, planned) = {
        let (home, env, selection, since, before, stopped) = (
            home.clone(),
            env.clone(),
            selection.clone(),
            since.clone(),
            before.clone(),
            stopped.clone(),
        );
        tokio::task::spawn_blocking(
            move || -> Result<(Vec<SeatPlan>, Vec<SeatPlan>), crate::Failure> {
                let cfg = config::load(&home).map_err(fail)?;
                let base = baselines(&cfg, &env, &|_| true);
                let view =
                    |b: &Record, dir: &str| launch_view(b, base.get(dir).and_then(Option::as_ref));
                let io = plain_io(&view);
                let used = |b: &Record| last_used(b, &env);
                let every = match &since {
                    Some(sn) => {
                        let secs =
                            kiwi_core::duration::parse_duration(sn).map_err(|e| usage(Some(&e)))?;
                        plan_up(&cfg, &io, &used_since(now - secs * 1000, &used))
                    }
                    None => plan_up(
                        &cfg,
                        &io,
                        &running_at_shutdown(before.as_deref(), &stopped, &local_clock),
                    ),
                };
                let picked = pick_seats(&every, |p| &p.at, &selection).map_err(fail)?;
                let planned = picked
                    .into_iter()
                    .map(|p| match &p.kind {
                        PlanKind::Stopped { start, .. } if named_only(&selection, &p.at) => {
                            SeatPlan {
                                at: p.at.clone(),
                                kind: PlanKind::Start(start.clone()),
                            }
                        }
                        _ => p,
                    })
                    .collect();
                Ok((every, planned))
            },
        )
        .await
        .map_err(|e| fail(e.to_string()))??
    };
    let tmux = host::tmux_bin(&env).map(|p| p.to_string_lossy().into_owned());
    if planned.is_empty() {
        return reply(
            "no seats on this computer".into(),
            json!({ "seats": [], "tmux": tmux.is_some() }),
            0,
        );
    }
    prune(&home, now);
    let found = membership(shared, &readers_for(&every, &planned, |p| &p.at)).await;
    let member =
        |alias: &str, as_: &str| -> Membership { membership_in(alias, found.get(alias), as_) };
    let plans = with_members(&planned, &member);
    if flag(c, "dry-run") {
        let ran: HashSet<(String, String)> = before.unwrap_or_default().into_iter().collect();
        let rows: Vec<Value> = plans
            .iter()
            .map(|p| {
                plan_json(
                    p,
                    ran.contains(&(p.at.alias.clone(), p.at.as_.clone())),
                    nickname_of(&member(&p.at.alias, &p.at.as_)),
                )
            })
            .collect();
        let text = plans
            .iter()
            .map(dry_run_line)
            .collect::<Vec<_>>()
            .join("\n");
        return reply(text, json!({ "seats": rows, "tmux": tmux.is_some() }), 0);
    }
    let json_out = c.json;
    let inside = var(&env, "TMUX").is_some();
    let carried = host::carried(&env);
    let prog = vec![
        std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| "channels".into()),
    ];
    tokio::task::spawn_blocking(move || {
        let launcher = tmux.clone().map(|bin| host::TmuxLauncher {
            bin,
            inside,
            carried: carried.clone(),
        });
        let mut lines: Vec<String> = Vec::new();
        if launcher.is_none()
            && !json_out
            && plans.iter().any(|p| matches!(p.kind, PlanKind::Start(_)))
        {
            lines.push("tmux isn't installed: run each line below in its own terminal".into());
        }
        let deps = Deps {
            home: home.clone(),
            tmux,
            carried,
        };
        let wait = (bind_ms + READY_MS + answer_ms + SETTLE_MS) as i64;
        let outcomes = up_all(
            &plans,
            launcher
                .as_ref()
                .map(|l| l as &dyn kiwi_core::up::all::Launcher),
            &prog,
            (bind_ms / 1000, answer_ms / 1000),
            wait,
            &deps,
        );
        let failed = outcomes.iter().any(|o| o.failed());
        let rows: Vec<Value> = outcomes.iter().map(outcome_json).collect();
        if json_out {
            return reply(String::new(), json!({ "seats": rows }), i32::from(failed));
        }
        lines.extend(outcomes.iter().map(outcome_line));
        let late = follow_waiting(&home, &outcomes, &mut lines);
        reply(
            lines.join("\n"),
            json!({ "seats": rows }),
            i32::from(failed || late),
        )
    })
    .await
    .map_err(|e| fail(e.to_string()))?
}

/// `followWaiting`: wait for each seat still waiting for its first answer to settle.
fn follow_waiting(
    home: &Path,
    outcomes: &[kiwi_core::up::all::Outcome],
    lines: &mut Vec<String>,
) -> bool {
    use kiwi_core::up::all::Outcome;
    let mut open: Vec<(&SeatPlan, String, Option<String>)> = outcomes
        .iter()
        .filter_map(|o| match o {
            Outcome::Waiting {
                plan,
                report,
                place,
                ..
            } => Some((plan, report.clone(), place.clone())),
            _ => None,
        })
        .collect();
    let mut failed = false;
    while !open.is_empty() {
        std::thread::sleep(std::time::Duration::from_secs(1));
        open.retain(|(plan, id, place)| match read_report_file(home, id) {
            Some(r) if r.result != ReportResult::Waiting => {
                forget_report(home, id);
                failed |= r.result == ReportResult::Failed;
                lines.push(settled_line(plan, &r, place.as_deref()));
                false
            }
            _ => true,
        });
    }
    failed
}

// ---- --set-launcher -----------------------------------------------------------------------

fn set_launcher(
    home: &Path,
    env: &Env,
    text: &str,
    handle: Option<&str>,
    chan: Option<&str>,
) -> Out {
    use kiwi_core::up::launch_record::launcher_words;
    let Some(handle) = handle else {
        return Err(usage(Some("--set-launcher needs --seat HANDLE")));
    };
    let cfg = config::load(home).map_err(fail)?;
    let Some(alias) = seat_channel(&cfg, handle, chan) else {
        return Err(fail(format!(
            "{handle} has a seat in several channels, or none, on this computer: pass -c CHANNEL"
        )));
    };
    let clear = kiwi_core::js::trim(text).is_empty();
    let words = if clear { None } else { launcher_words(text) };
    if !clear && words.is_none() {
        return Err(fail(
            "a launcher is a command and its arguments in plain words (letters, digits and @%+=:,./-_), as you type it",
        ));
    }
    let kind = words
        .as_ref()
        .map(|w| host::command_kind(&host::launch_shell(&host::login_shell(env)), &w[0], env));
    if let (Some(w), Some(Some(host::CommandKind::Missing))) = (&words, &kind) {
        return Err(fail(format!(
            "{} isn't a command, function or alias your login shell knows, so nothing was set",
            w[0]
        )));
    }
    let joined = words.as_ref().map(|w| w.join(" "));
    let found = config::update(home, |cfg| {
        let mut found = false;
        for_each_seat_mut(cfg, &alias, handle, |b| {
            found = true;
            match &joined {
                Some(j) => {
                    b.insert("launcher".into(), json!(j));
                }
                None => {
                    b.remove("launcher");
                }
            }
        });
        found
    })
    .map_err(fail)?;
    if !found {
        return Err(fail(format!(
            "{handle} has no seat in {alias} on this computer"
        )));
    }
    let kind_name = kind.flatten().map(|k| k.as_str());
    let text = match &joined {
        Some(j) => format!(
            "{handle} in {alias} now starts with: {j} ({})",
            kind_name.unwrap_or("unchecked")
        ),
        None => format!("{handle} in {alias} starts with claude again"),
    };
    reply(
        text,
        json!({ "channel": alias, "handle": handle, "launcher": joined, "kind": kind_name }),
        0,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) const GONE: u32 = 9_999_999;

    pub(super) fn a_seat_that_is_free() -> tempfile::TempDir {
        let home = tempfile::tempdir().unwrap();
        let seat = json!({ "alias": "main", "as": "wren", "harness": "claude", "session": "s1", "pid": GONE, "started": "x", "at": 1 });
        let cfg = json!({ "bindings": { "/w": [seat] } });
        std::fs::write(home.path().join("config.json"), cfg.to_string()).unwrap();
        home
    }

    pub(super) fn hold(home: &Path, token: &str) -> (Reservation, Placed) {
        hold_seat(home, ("main", "wren"), token, &|_, _| false)
    }

    pub(super) fn forget_the_seat(home: &Path) {
        let _ = config::update(home, |cfg| cfg.insert("bindings".into(), json!({})));
    }

    pub(super) fn seat_in(home: &Path) -> Value {
        Value::Object(config::load(home).unwrap())["bindings"]["/w"][0].clone()
    }

    #[test]
    fn two_starts_that_fail_one_in_the_other_lose_no_session() {
        let home = a_seat_that_is_free();
        let home = home.path();
        let before = seat_in(home);
        let bind = |token: &str, session: &str| {
            let to = json!({ "harness": "claude", "session": session, "pid": GONE });
            assert!(bind_reserved(
                home,
                ("main", "wren"),
                (token, &json!(7)),
                to
            ));
        };
        let is_back = || {
            let mut seat = seat_in(home);
            seat.as_object_mut().unwrap().remove("holds");
            assert_eq!(seat, before);
        };
        let (held, first) = hold(home, "first");
        assert!(matches!(held, Reservation::Held));
        bind("first", "s2");
        let bound = seat_in(home);
        let (held, _) = hold(home, "next");
        assert!(matches!(held, Reservation::Starting));
        abandon_reserved(home, "main", "wren", "next");
        assert_eq!(seat_in(home), bound);
        unbind_reserved(home, "main", "wren", "first", &first);
        is_back();

        let (held, next) = hold(home, "next");
        assert!(matches!(held, Reservation::Held));
        bind("next", "s3");
        unbind_reserved(home, "main", "wren", "next", &next);
        is_back();
    }

    fn kill_the_owner(home: &Path) {
        let _ = config::update(home, |cfg| {
            for_each_seat_mut(cfg, "main", "wren", |b| {
                b[UP_BY]["holder"]["pid"] = json!(GONE);
            });
        });
    }

    #[test]
    fn a_start_that_was_killed_gives_the_earlier_session_back() {
        for (answers, taken, back) in [
            (false, None, "s1"),
            (true, None, "s2"),
            (false, Some(("upKey", Value::Null)), "s2"),
            (false, Some(("pid", json!(GONE - 1))), "s2"),
            (false, Some(("started", json!("later"))), "s2"),
        ] {
            let home = a_seat_that_is_free();
            let home = home.path();
            hold(home, "first");
            let to = json!({ "harness": "claude", "session": "s2", "pid": GONE });
            assert!(bind_reserved(
                home,
                ("main", "wren"),
                ("first", &json!(7)),
                to
            ));
            kill_the_owner(home);
            if let Some((field, now)) = taken {
                let _ = config::update(home, |cfg| {
                    for_each_seat_mut(cfg, "main", "wren", |b| {
                        b.insert(field.into(), now.clone());
                    });
                });
            }
            let has_answered =
                |id: &str, read_to: &Value| answers && id == "s2" && *read_to == json!(7);
            let (held, prior) = hold_seat(home, ("main", "wren"), "next", &has_answered);
            assert!(matches!(held, Reservation::Held));
            assert_eq!(s(&prior[0].1, "session"), Some(back));
            unbind_reserved(home, "main", "wren", "next", &prior);
            abandon_reserved(home, "main", "wren", "next");
            let seat = seat_in(home);
            assert_eq!(seat["session"], back, "{seat}");
            assert!(seat.get(UP_BY).is_none() && seat.get("hold").is_none());
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_agent_that_ended_a_moment_ago_does_not_keep_the_seat() {
        let home = a_seat_that_is_free();
        let home = home.path();
        let (_, prior) = hold(home, "first");
        let mut agent = std::process::Command::new("sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let to = json!({ "harness": "claude", "session": "s2", "pid": agent.id() });
        assert!(bind_reserved(
            home,
            ("main", "wren"),
            ("first", &json!(7)),
            to
        ));
        assert!(may_still_run(seat_in(home).as_object().unwrap()));
        agent.kill().unwrap();
        while host::life_of(agent.id()) != host::Life::Gone {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        unbind_reserved(home, "main", "wren", "first", &prior);
        assert_eq!(seat_in(home)["session"], "s1", "{}", seat_in(home));
        agent.wait().unwrap();
    }

    #[test]
    fn a_start_that_is_settled_or_was_killed_holds_nobody_back() {
        for killed in [false, true] {
            let home = a_seat_that_is_free();
            let home = home.path();
            hold(home, "first");
            let to = json!({ "harness": "claude", "session": "s2", "pid": GONE });
            assert!(bind_reserved(
                home,
                ("main", "wren"),
                ("first", &json!(7)),
                to
            ));
            let settle = |session, life| {
                let seat = ("main", "wren");
                settle_reserved(home, seat, "first", (GONE, session), &mut || life)
            };
            match killed {
                true => kill_the_owner(home),
                false => {
                    use host::Life::{Gone, Runs, Unknown};
                    assert_eq!(settle("another", Runs), Ok(Settled::Taken));
                    assert_eq!(settle("s2", Gone), Ok(Settled::Gone));
                    assert_eq!(settle("s2", Unknown), Ok(Settled::Unsure));
                    assert!(another_up_has(seat_in(home).as_object().unwrap()));
                    assert_eq!(settle("s2", Runs), Ok(Settled::Back));
                    assert!(seat_in(home).get(UP_BY).is_none());
                    let kept = config::load(home).unwrap();
                    forget_the_seat(home);
                    assert_eq!(settle("s2", Runs), Ok(Settled::Left));
                    assert_eq!(settle("s2", Gone), Ok(Settled::Gone));
                    let _ = config::update(home, |cfg| *cfg = kept);
                }
            }
            let (held, _) = hold(home, "next");
            assert!(matches!(held, Reservation::Held));
        }
    }

    #[test]
    fn a_start_that_failed_leaves_the_seat_to_who_took_it() {
        let home = a_seat_that_is_free();
        let home = home.path();
        let (_, prior) = hold(home, "first");
        let me = std::process::id();
        let to = json!({ "harness": "claude", "session": "s1", "pid": me });
        assert!(bind_reserved(
            home,
            ("main", "wren"),
            ("first", &json!(7)),
            to
        ));
        let before = seat_in(home);
        unbind_reserved(home, "main", "wren", "first", &prior);
        assert_eq!(seat_in(home), before);
        let hand = host::Process::of(me).unwrap();
        let earlier = host::Process {
            started: "another start".into(),
            ..hand.clone()
        };
        #[cfg(unix)]
        let third = host::Process::of(std::os::unix::process::parent_id()).unwrap();
        let give = |to| hand_over(home, ("main", "wren"), "first", &prior, (to, "s1"));
        assert!(!give(&earlier));
        assert_eq!(seat_in(home), before);
        #[cfg(unix)]
        assert!(!give(&third));
        assert_eq!(seat_in(home), before);
        assert!(give(&hand));
        assert_eq!(seat_in(home)["pid"], me);
        assert!(seat_in(home).get("upKey").is_none());
        assert!(seat_in(home).get(UP_BY).is_none());
    }

    #[test]
    fn tickets_work_once() {
        let home = tempfile::tempdir().unwrap();
        let t = new_ticket(home.path(), "tok");
        assert_eq!(
            redeem_ticket(home.path(), &t, now_ms()).as_deref(),
            Some("tok")
        );
        assert_eq!(redeem_ticket(home.path(), &t, now_ms()), None);
        let t = new_ticket(home.path(), "tok");
        assert_eq!(
            redeem_ticket(home.path(), &t, now_ms() + TICKET_MS + 5_000),
            None
        );
        assert_eq!(redeem_ticket(home.path(), "nothex", now_ms()), None);
    }

    #[cfg(not(windows))]
    #[test]
    fn reserving_and_abandoning_a_loop_seat() {
        let home = tempfile::tempdir().unwrap();
        let cfg = json!({"channels": {"a": {}}, "bindings": {"/w": [{"alias": "a", "as": "x", "harness": "codex", "loop": true}]}});
        std::fs::write(home.path().join("config.json"), cfg.to_string()).unwrap();
        assert_eq!(reserve_seat(home.path(), "a", "x", "t1"), Reservation::Held);
        // The daemon (this process) still runs, so a second run finds it starting.
        assert_eq!(
            reserve_seat(home.path(), "a", "x", "t2"),
            Reservation::Starting
        );
        abandon_reserved(home.path(), "a", "x", "t1");
        let after = config::load(home.path()).unwrap();
        let rec = &records_of(&after, "a", "x")[0];
        assert!(!rec.contains_key("hold"));
        assert_eq!(rec["holds"], 1);
        assert_eq!(
            reserve_seat(home.path(), "a", "q", "t1"),
            Reservation::NoSeat
        );
    }

    #[test]
    fn seat_channel_is_the_only_one() {
        let cfg = json!({"channels": {"a": {}, "b": {}}, "bindings": {"/w": [{"alias": "a", "as": "x"}, {"alias": "b", "as": "y"}, {"alias": "a", "as": "y"}]}});
        let cfg = cfg.as_object().unwrap();
        assert_eq!(seat_channel(cfg, "x", None).as_deref(), Some("a"));
        assert_eq!(seat_channel(cfg, "y", None), None);
        assert_eq!(seat_channel(cfg, "y", Some("b")).as_deref(), Some("b"));
    }
}
