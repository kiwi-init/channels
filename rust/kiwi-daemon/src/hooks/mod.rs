//! The `hook` verb: what `channels hook <event>` asks the daemon on every session start, prompt
//! and stop. Port of src/hooks/run.ts. A hook never blocks or breaks its session: every
//! failure answers nothing.
//!
//! Who the session is, which seats it works as (with the same config.json bookkeeping as the
//! TypeScript: claims, rebinds, offers), and the notices about seats it lost, was offered or
//! doesn't hear; then each seat's own answer from its session: the brief at session start,
//! unread messages on a prompt, and at a stop the unread messages and the reminder to start
//! the listener again, with the context, checkpoint and persona nudges; the seat's card kept
//! current; the `listen` hook waits for news (hooks/listen.rs). Not yet here: `permission`
//! and doc wakes.

pub mod answer;
pub mod config;
pub mod delivered;
pub mod here;
pub mod listen;
pub mod marks;
pub mod permission;
pub mod procs;
pub mod prune;
pub mod reach;
pub mod seats;
pub mod snapshot;

use self::config::{Binding, alias, s};
use self::here::Here;
use self::procs::{Env, Tree};
use self::seats::{Ctx, Listener, Passed, Unserved};
use crate::Shared;
use kiwi_ipc::{HookAnswer, HookParams, HookResult};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub const HOOK_MS: u64 = 1_800;
pub const START_MS: u64 = 5_000;
pub const LISTEN: &str = "listen";
pub const PERMISSION: &str = "permission";
pub const KIMI_STOP: &str = "kimi-stop";

/// Answer one hook. `peer` is the hook process's pid when the socket can tell.
pub async fn answer(shared: &Arc<Shared>, p: HookParams, peer: Option<u32>) -> HookResult {
    let listeners = daemon_listeners(shared);
    let home = shared.home.clone();
    let deadline = deadline_ms(&p);
    let shared = shared.clone();
    if p.event == PERMISSION {
        let ask = tokio::task::spawn_blocking(move || plan_permission(&home, p, peer, listeners))
            .await
            .ok()
            .flatten();
        return match ask {
            Some(ask) => permission::run(&shared, ask, peer).await,
            None => HookResult::default(),
        };
    }
    #[cfg(test)]
    if p.event == "test-listen" {
        let pid = p
            .input
            .get("pid")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok());
        return listen::run(&shared, &listen::plan_for_test(&home, pid), peer).await;
    }
    if p.event == LISTEN {
        let (r, plan) = tokio::task::spawn_blocking(move || run_planned(&home, p, peer, listeners))
            .await
            .unwrap_or_default();
        return match plan {
            Some(plan) => listen::run(&shared, &plan, peer).await,
            None => r,
        };
    }
    // run.ts: the budget is the harness the hook found it runs for (ZCode's and Antigravity's
    // stop take longer), not only the one its command line named.
    let started = tokio::time::Instant::now();
    let budget = |ms: u64| started + Duration::from_millis(ms.saturating_sub(300));
    let planned = tokio::time::timeout_at(
        budget(START_MS),
        tokio::task::spawn_blocking(move || run_planned(&home, p, peer, listeners)),
    )
    .await;
    let Ok(Ok((mut r, plan))) = planned else {
        return HookResult::default();
    };
    let Some(plan) = plan else {
        return if started.elapsed() <= Duration::from_millis(deadline) {
            r
        } else {
            HookResult::default()
        };
    };
    let found = plan.who.harness.as_deref();
    let deadline = if found == Some("zcode") || (found == Some("agy") && plan.event == "stop") {
        deadline.max(START_MS)
    } else {
        deadline
    };
    match tokio::time::timeout_at(budget(deadline), read_answers(&shared, &plan)).await {
        Ok(answers) => {
            r.answers.extend(answers);
            r
        }
        Err(_) => HookResult::default(),
    }
}

/// What a hook still has to say from the channel itself, once the seats are known.
pub struct Plan {
    pub event: String,
    pub kind: String,
    pub seats: Vec<SeatPlan>,
    pub mc: String,
    pub delivery: kiwi_core::agent_state::Delivery,
    pub who: Here,
    pub home: PathBuf,
    /// When a fresh session started (session start only).
    pub fresh: Option<i64>,
    /// A Cursor stop: the follow-up nudge, not a block.
    pub followup: bool,
    pub context_line: bool,
    /// Where the agent works, for its card (session start with `fresh`, prompt, stop).
    pub place: Option<crate::session::card::Where>,
    /// The harness session the hook runs in, when it has a real one.
    pub real: Option<String>,
    /// The harness's transcript, for how full the context is.
    pub transcript: Option<String>,
    /// The stop hook already blocked once this turn.
    pub stop_active: bool,
    /// listen.ts Handoff: a Pi extension or MiMo plugin acks each wake (`landed`), so what it
    /// was handed counts delivered only once it says the wake landed. None: at once.
    pub acked: Option<listen::Acked>,
    /// The folder the hook ran in (its input's cwd): where a stop looks for task worktrees.
    pub cwd: Option<PathBuf>,
}

/// One seat a hook serves, with what its answer reads from the computer.
pub struct SeatPlan {
    pub alias: String,
    pub agent: String,
    /// The command as this seat types it.
    pub mc: String,
    /// The brief's line on how messages reach it (session start).
    pub listen: String,
    /// The stop's re-arm reminder, when no listener of the seat's was found.
    pub rearm: Option<kiwi_core::hook_text::answer::Reminder>,
    /// How to look again for the listener before reminding.
    pub check: reach::ListenCheck,
    /// Whether waking is on for the seat (config.json `wakeOff`).
    pub waking: bool,
}

/// TS channelOption.
pub fn channel_option(alias: &str) -> String {
    if alias.starts_with('-') {
        shell_word(&format!("--channel={alias}"))
    } else {
        format!("-c {}", shell_word(alias))
    }
}

const LISTENER_SETTLE_MS: u64 = 1_500;

/// The answers that read the channel: the session start's brief, the prompt's and the
/// stop's unread messages and the stop's re-arm reminder.
pub(crate) async fn read_answers(shared: &Arc<Shared>, plan: &Plan) -> Vec<HookAnswer> {
    let event = plan.event.as_str();
    if !matches!(event, "session-start" | "prompt" | "stop")
        || (event == "prompt" && plan.kind == "deny")
    {
        return vec![];
    }
    if let Some(acked) = &plan.acked {
        listen::settle(shared, plan, acked).await;
    }
    let rearms = if event == "stop" {
        settled_rearms(shared, plan).await
    } else {
        plan.seats.iter().map(|_| None).collect()
    };
    let budget = answer::seat_budget(plan.seats.len());
    let mut out = vec![];
    for (seat, rearm) in plan.seats.iter().zip(rearms) {
        let (alias, agent) = (&seat.alias, &seat.agent);
        let Some(s) = shared.session(alias, agent) else {
            continue;
        };
        let mc = seat.mc.clone();
        let mut s = s.lock().await;
        s.look_again();
        let store = &shared.store;
        // commitDelivered: what the listener handed this session is read, and not handed again.
        if let Some(session) = plan.who.session.as_deref() {
            let pid = if plan.who.harness.as_deref() == Some("claude") {
                plan.who.pid
            } else {
                None
            };
            let (upto, files) = delivered::handed(&plan.home, alias, agent, session, pid);
            if upto > 0 {
                s.commit_delivered(store, upto).await;
                for f in files {
                    let _ = std::fs::remove_file(f);
                }
            }
        }
        let real = plan.real.as_deref();
        if let Some(place) = &plan.place {
            let _ = s.refresh_where(store, place, plan.fresh, real).await;
        }
        if event == "session-start" {
            let _ = s.refresh_session(store, real).await;
        }
        let now = crate::store::now_ms();
        let turn = answer::Turn {
            home: &plan.home,
            session: plan.who.session.as_deref(),
            harness: plan.who.harness.as_deref(),
            transcript: plan.transcript.as_deref(),
            stop_active: plan.stop_active,
            context_line: plan.context_line,
        };
        let text = match event {
            "session-start" => {
                let facts = answer::StartFacts {
                    agent,
                    mc: &mc,
                    listen: seat.listen.clone(),
                    context_line: plan.context_line,
                    fresh: plan.fresh,
                };
                answer::start(&mut s, store, &turn, &facts, budget, now).await
            }
            "prompt" => {
                answer::prompt(&mut s, store, &turn, &mc, budget, &plan.delivery, now).await
            }
            _ => {
                let facts = answer::StopFacts {
                    mc: &mc,
                    followup: plan.followup,
                    rearm: rearm.as_ref(),
                };
                let said =
                    answer::stop(&mut s, store, &turn, &facts, budget, &plan.delivery, now).await;
                if let Some(dir) = &plan.cwd {
                    let caller = crate::session::holds::Caller::Hook {
                        session: plan.who.session.clone(),
                    };
                    let saved = snapshot::after_stop(&mut s, store, dir);
                    crate::session::holds::called_by(caller, saved).await;
                }
                said
            }
        };
        if let Some(text) = text {
            out.push(HookAnswer {
                kind: plan.kind.clone(),
                text,
            });
        }
    }
    out
}

/// Each seat's re-arm reminder, after looking once more for listeners that were starting
/// (TS listenCheck's settle: a listener started this turn registers within a moment).
async fn settled_rearms(
    shared: &Arc<Shared>,
    plan: &Plan,
) -> Vec<Option<kiwi_core::hook_text::answer::Reminder>> {
    let settles = plan
        .seats
        .iter()
        .any(|s| s.rearm.is_some() && matches!(s.check, reach::ListenCheck::Live { .. }));
    if !settles {
        return plan.seats.iter().map(|s| asked_again(plan, s)).collect();
    }
    tokio::time::sleep(Duration::from_millis(LISTENER_SETTLE_MS)).await;
    let mut listeners = daemon_listeners(shared);
    let home = plan.home.clone();
    listeners.extend(
        tokio::task::spawn_blocking(move || file_listeners(&home, &procs::System))
            .await
            .unwrap_or_default(),
    );
    plan.seats
        .iter()
        .map(|s| {
            let again = matches!(s.check, reach::ListenCheck::Live { .. });
            if again && reach::listens(&s.check, &listeners, &plan.who, &s.alias, &s.agent) {
                note_listener_heard(&plan.home, &s.alias, &s.agent, &plan.who);
                None
            } else {
                asked_again(plan, s)
            }
        })
        .collect()
}

fn asks_session(who: &Here) -> String {
    match (who.session.as_deref().filter(|s| !s.is_empty()), who.pid) {
        (Some(session), _) => session.to_string(),
        (None, Some(pid)) => format!("pid-{pid}"),
        (None, None) => "none".to_string(),
    }
}

pub(crate) fn note_listener_heard(home: &Path, alias: &str, agent: &str, who: &Here) {
    listener_marks(home, alias, agent, &asks_session(who)).note_listener_heard();
}

fn listener_marks<'a>(
    home: &'a Path,
    alias: &'a str,
    agent: &'a str,
    session: &'a str,
) -> marks::Marks<'a> {
    marks::Marks {
        home,
        alias,
        agent,
        session,
    }
}

fn asked_again(plan: &Plan, seat: &SeatPlan) -> Option<kiwi_core::hook_text::answer::Reminder> {
    use kiwi_core::hook_text::answer::{
        LISTENER_ASKS, ListenerAsk, last_reminder, next_listener_ask,
    };
    let rearm = seat.rearm.clone()?;
    let session = asks_session(&plan.who);
    let marks = listener_marks(&plan.home, &seat.alias, &seat.agent, &session);
    let why = match next_listener_ask(marks.listener_asked().as_deref()) {
        ListenerAsk::Ask(ask) if marks.note_listener_ask(ask) => {
            return Some(if ask == LISTENER_ASKS {
                last_reminder(&rearm)
            } else {
                rearm
            });
        }
        ListenerAsk::Ask(_) | ListenerAsk::Uncounted => {
            "couldn't count the asks for a listener: the turn may end".to_string()
        }
        ListenerAsk::Enough => {
            format!("asked {LISTENER_ASKS} times for a listener and none came: the turn may end")
        }
    };
    note_stop(
        &plan.home,
        &seat.alias,
        &seat.agent,
        plan.who.harness.as_deref().unwrap_or("agent"),
        &why,
        crate::store::now_ms(),
    );
    None
}

fn note_stop(home: &Path, alias: &str, agent: &str, harness: &str, why: &str, now: i64) {
    let at = kiwi_core::shown::iso_ms(now).unwrap_or_default();
    crate::wake_log::append_rotated(
        &home.join("stop.log"),
        &format!("{at}\t{alias}\t{agent}\t{harness}: {why}\n"),
    );
}

fn deadline_ms(p: &HookParams) -> u64 {
    let input = p.input.as_object();
    let cursor = input.is_some_and(|i| {
        i.get("cursor_version").is_some_and(Value::is_string)
            && i.get("conversation_id")
                .and_then(Value::as_str)
                .is_some_and(|c| !c.is_empty())
    });
    let h = p.harness.as_deref();
    let long = p.event == "session-start"
        || p.event == KIMI_STOP
        || cursor
        || h == Some("zcode")
        || (h == Some("agy") && p.event == "stop");
    if long { START_MS } else { HOOK_MS }
}

/// Listeners held on the daemon's socket (`hold` with kind "listen").
pub(crate) fn daemon_listeners(shared: &Shared) -> Vec<Listener> {
    let held = shared.held.lock().map(|h| h.clone()).unwrap_or_default();
    held.iter()
        .filter(|(_, l)| l.get("kind").and_then(Value::as_str) == Some("listen"))
        .map(|(_, l)| {
            let txt = |k: &str| {
                l.get(k)
                    .and_then(Value::as_str)
                    .filter(|x| !x.is_empty())
                    .map(str::to_string)
            };
            Listener {
                alias: txt("channel").unwrap_or_default(),
                agent: txt("agent").unwrap_or_default(),
                harness: txt("harness"),
                session: txt("session"),
                pid: l
                    .get("pid")
                    .and_then(Value::as_u64)
                    .and_then(|p| u32::try_from(p).ok())
                    .filter(|p| *p > 0),
                cwd: txt("cwd"),
            }
        })
        .collect()
}

fn decode_uri(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 3 <= b.len() {
            if let Some(Ok(x)) = s.get(i + 1..i + 3).map(|h| u8::from_str_radix(h, 16)) {
                out.push(x);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Listener records older kiwis leave in `<home>/listeners/<alias>.<as>.<pid>` (TS liveRecords).
pub(crate) fn file_listeners(home: &Path, procs: &dyn procs::Procs) -> Vec<Listener> {
    let Ok(dir) = std::fs::read_dir(home.join("listeners")) else {
        return vec![];
    };
    let mut out = vec![];
    for e in dir.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let pid = name.rsplit('.').next().and_then(|p| p.parse::<u32>().ok());
        if !pid.is_some_and(|p| procs.alive(p)) {
            let _ = std::fs::remove_file(e.path());
            continue;
        }
        let rec: Map<String, Value> = std::fs::read_to_string(e.path())
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        let parts: Vec<&str> = name.split('.').collect();
        let al = s(&rec, "alias")
            .map(str::to_string)
            .or_else(|| (parts.len() == 3).then(|| decode_uri(parts[0])));
        let ag = s(&rec, "as")
            .map(str::to_string)
            .or_else(|| (parts.len() == 3).then(|| decode_uri(parts[1])));
        let (Some(al), Some(ag)) = (al, ag) else {
            continue;
        };
        out.push(Listener {
            alias: al,
            agent: ag,
            harness: s(&rec, "harness").map(str::to_string),
            session: s(&rec, "session").map(str::to_string),
            pid: rec
                .get("pid")
                .and_then(Value::as_u64)
                .and_then(|p| u32::try_from(p).ok()),
            cwd: s(&rec, "cwd").map(str::to_string),
        });
    }
    out
}

fn env_of(p: &HookParams) -> Env {
    p.env
        .iter()
        .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())))
        .collect()
}

fn text<'a>(i: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    i.get(k).and_then(Value::as_str)
}

/// TS hook(): everything but the answers of step 2.
pub fn run(home: &Path, p: HookParams, peer: Option<u32>, listeners: Vec<Listener>) -> HookResult {
    run_planned(home, p, peer, listeners).0
}

/// The harness session a hook runs for (the first half of TS hook()).
fn who_of(
    p: &HookParams,
    input: &Map<String, Value>,
    env: &procs::Env,
    tree: &Tree,
    host: &str,
) -> Here {
    let kimi = p.event == KIMI_STOP;
    let model = text(input, "model")
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(str::to_string);
    let cursor = (input.get("cursor_version").is_some_and(Value::is_string)
        && !here::on_grok_bot(env, host))
    .then(|| {
        text(input, "conversation_id")
            .filter(|c| !c.is_empty())
            .map(str::to_string)
    })
    .flatten();
    if kimi {
        here::kimi_hook_here(tree)
    } else if let Some(c) = cursor {
        Here {
            harness: Some("cursor".into()),
            session: Some(c),
            pid: None,
            model: model.clone(),
        }
    } else {
        let mut w = here::here_as(p.harness.as_deref(), env, tree, host);
        if let Some(sess) = text(input, "session_id").filter(|x| !x.is_empty()) {
            if w.harness.as_deref() != Some("zcode") {
                w.session = Some(sess.to_string());
            }
        }
        if model.is_some() {
            w.model = model.clone();
        }
        w
    }
}

/// What a hook does before there is a daemon: it brings an older MiMo plugin or Pi extension up to
/// date, as it would with one, and tells whether to start one. That is only where its session holds
/// a seat or its folder has one to offer, so a session outside every channel never starts a daemon.
pub fn wants_daemon(home: &Path, p: &HookParams, pid: u32) -> bool {
    let env = env_of(p);
    if seats::in_headless(&env) {
        return false;
    }
    let mut input = p.input.as_object().cloned().unwrap_or_default();
    if p.harness.as_deref() == Some("agy") {
        here::from_agy(&mut input);
    }
    let procs = procs::System;
    let tree = Tree {
        procs: &procs,
        pid: Some(pid),
    };
    let who = who_of(p, &input, &env, &tree, &here::hostname());
    if p.event == LISTEN
        && let Some(harness) = who.harness.as_deref()
    {
        crate::cmds::tools::migrate_extension(harness, home, &reach::as_map(&env));
    }
    let cwd = hook_cwd(p, &input);
    let ctx = Ctx {
        home,
        env: &env,
        tree: &tree,
        cwd: &cwd,
        listeners: file_listeners(home, &procs),
        now: config::now_ms(),
    };
    let mut passed = vec![];
    !served_here(&ctx, &who, &mut passed).is_empty() || !passed.is_empty()
}

pub fn session_up(p: &HookParams, pid: u32) -> Box<dyn Fn() -> bool> {
    let tree = Tree {
        procs: &procs::System,
        pid: Some(pid),
    };
    let input = p.input.as_object().cloned().unwrap_or_default();
    let who = who_of(p, &input, &env_of(p), &tree, &here::hostname());
    Box::new(move || {
        who.pid
            .is_none_or(|pid| procs::Procs::alive(&procs::System, pid))
    })
}

fn hook_cwd(p: &HookParams, input: &Map<String, Value>) -> PathBuf {
    text(input, "cwd")
        .filter(|c| !c.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| p.cwd.clone())
}

fn served_here(ctx: &Ctx, who: &Here, passed: &mut Vec<Passed>) -> Vec<Binding> {
    let cwd = ctx.cwd.to_string_lossy();
    let project = ctx
        .env
        .get("CLAUDE_PROJECT_DIR")
        .filter(|d| !d.is_empty())
        .map_or(&*cwd, String::as_str);
    seats::seats_served(ctx, Some(project), &cwd, who, passed)
}

/// run, and what is left to answer from the channel.
pub fn run_planned(
    home: &Path,
    mut p: HookParams,
    peer: Option<u32>,
    mut listeners: Vec<Listener>,
) -> (HookResult, Option<Plan>) {
    let env = env_of(&p);
    if env.contains_key("KIWI_IN_HOOK")
        || env.contains_key("CHANNELS_IN_HOOK")
        || seats::in_headless(&env)
    {
        return (HookResult::default(), None);
    }
    let mut input = p.input.as_object().cloned().unwrap_or_default();
    if p.harness.as_deref() == Some("agy") {
        here::from_agy(&mut input);
    }
    p.input = Value::Object(input.clone());
    let procs = procs::System;
    let tree = Tree {
        procs: &procs,
        pid: peer,
    };
    let host = here::hostname();
    let kimi = p.event == KIMI_STOP;
    let who = who_of(&p, &input, &env, &tree, &host);
    listeners.extend(file_listeners(home, &procs));
    let cwd = hook_cwd(&p, &input);
    let ctx = Ctx {
        home,
        env: &env,
        tree: &tree,
        cwd: &cwd,
        listeners,
        now: config::now_ms(),
    };
    let mut passed: Vec<Passed> = vec![];
    let seats = served_here(&ctx, &who, &mut passed);
    seats::note_place(&ctx, &seats);
    if p.event == "session-start" {
        seats::note_launch_seen(&ctx, &seats, who.session.as_deref());
        if who.harness.as_deref() == Some("claude") {
            if let Some(launch) = claude_launch(&ctx) {
                seats::note_launch(&ctx, &seats, &launch);
            }
        }
    }
    let Ok(cfg) = config::load(home) else {
        return (HookResult::default(), None);
    };
    let served: Vec<Binding> = seats
        .into_iter()
        .filter(|b| config::channel(&cfg, alias(b)).is_some())
        .collect();
    if kimi {
        if let Some(session) = text(&input, "session_id").filter(|x| !x.is_empty()) {
            let kimis: Vec<Binding> = served
                .iter()
                .filter(|b| s(b, "harness") == Some("kimi"))
                .cloned()
                .collect();
            seats::note_harness_session(&ctx, &kimis, session);
        }
    }
    if p.event == LISTEN {
        if let Some(harness) = who.harness.as_deref() {
            crate::cmds::tools::migrate_extension(harness, home, &reach::as_map(&env));
        }
        return listen::plan(&ctx, &cfg, &env, home, &who, &served, &input);
    }
    // Kimi's stop is the stop answer alone, which the CLI prints to stderr with exit 2.
    let event = if kimi { "stop" } else { p.event.as_str() };
    let Some(kind) = notice_kind(event, &input, &who) else {
        return (HookResult::default(), None);
    };
    let mc = mc_bin(&env, home);
    let channels = cfg
        .get("channels")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let taken = seats::claim_taken(&ctx, who.session.as_deref(), &served);
    let offered = seats::offer_once(&ctx, who.session.as_deref(), &passed);
    let unserved = seats::own_seats_unserved(&ctx, &who, &served);
    let answers = if kimi {
        vec![]
    } else {
        [
            taken_text(&taken, &channels, &mc),
            passed_text(&offered, &channels, &mc),
            unserved_text(&unserved, &mc),
        ]
        .into_iter()
        .flatten()
        .map(|text| HookAnswer {
            kind: kind.into(),
            text,
        })
        .collect()
    };
    let input_v = Value::Object(input.clone());
    let mc_full = mc_bin(&env, home);
    let many = served.len() > 1;
    let seats = served
        .iter()
        .filter_map(|b| {
            let (al, ag) = (alias(b).to_string(), s(b, "as")?.to_string());
            let waking = reach::wake_on(&cfg, &al, &ag);
            let mc = if many {
                format!("{mc} {} {}", channel_option(&al), as_option(&ag))
            } else {
                mc.clone()
            };
            let listen = if event == "session-start" {
                let facts = reach::reach_facts(&env, &who, reach::wake_hooked(&cfg, &al, &ag));
                kiwi_core::hook_text::reach::how_messages_reach_you(
                    &mc,
                    waking,
                    reach::harness_of(&who),
                    &facts,
                )
            } else {
                String::new()
            };
            let (rearm, check) = if event == "stop" && waking {
                let check = reach::listen_check(&input_v, &env, &who, &al, &ag, &mc, &mc_full);
                let heard = reach::listens(&check, &ctx.listeners, &who, &al, &ag);
                if who.harness.as_deref() == Some("grok") {
                    note_grok_check(home, &input_v, &check, heard, &al, &ag, ctx.now);
                }
                if heard && !matches!(check, reach::ListenCheck::Skip) {
                    note_listener_heard(home, &al, &ag, &who);
                }
                let asks = !matches!(check, reach::ListenCheck::Live { asks: false });
                let rearm = (!heard && asks)
                    .then(|| {
                        kiwi_core::hook_text::answer::rearm_reminder(
                            &al,
                            &mc,
                            reach::harness_of(&who),
                        )
                    })
                    .flatten();
                (rearm, check)
            } else {
                (None, reach::ListenCheck::Skip)
            };
            Some(SeatPlan {
                alias: al,
                agent: ag,
                mc,
                listen,
                rearm,
                check,
                waking,
            })
        })
        .collect();
    let plan = Plan {
        event: event.to_string(),
        kind: kind.to_string(),
        seats,
        mc: mc.clone(),
        delivery: answer::loop_delivery(&env),
        who: who.clone(),
        home: home.to_path_buf(),
        fresh: (event == "session-start")
            .then(|| kiwi_core::hook_text::answer::fresh_at(&input_v, ctx.now))
            .flatten(),
        followup: kind == "followup",
        context_line: reach::context_line_on(&cfg),
        place: None,
        real: here::real_session(&who).map(str::to_string),
        transcript: text(&input, "transcript_path")
            .filter(|t| !t.is_empty())
            .map(str::to_string),
        stop_active: input.get("stop_hook_active") == Some(&Value::Bool(true)),
        acked: listen::acked_from(&input),
        cwd: Some(cwd.clone()),
    };
    let fresh_start = event == "session-start" && plan.fresh.is_some();
    let plan = Plan {
        place: (fresh_start || event == "prompt" || event == "stop")
            .then(|| crate::session::card::detect_where(&cwd, &env)),
        ..plan
    };
    (
        HookResult {
            answers,
            ..HookResult::default()
        },
        Some(plan),
    )
}

/// answer.ts noteGrok/noteUnheard: why a Grok stop found no listener, a line in
/// `<home>/stop.log` (rotated like wake.log), for reading back when Grok keeps stopping.
fn note_grok_check(
    home: &Path,
    input: &Value,
    check: &reach::ListenCheck,
    heard: bool,
    alias: &str,
    agent: &str,
    now: i64,
) {
    const LOGGED_CHARS: usize = 300;
    let why = match check {
        reach::ListenCheck::Skip if input.get("stop_hook_active") == Some(&Value::Bool(true)) => {
            "listener check skipped: stop_hook_active".to_string()
        }
        reach::ListenCheck::Grok { tasks: None, .. } if !heard => {
            "no backgroundTasks; no live listener".to_string()
        }
        reach::ListenCheck::Grok {
            tasks: Some(tasks),
            commands,
            ..
        } if !heard => {
            let monitors: Vec<String> = tasks
                .iter()
                .filter(|t| t.kind == "monitor")
                .map(|t| {
                    let units: Vec<u16> = t.text.encode_utf16().take(LOGGED_CHARS).collect();
                    let cut = String::from_utf16_lossy(&units);
                    serde_json::to_string(&cut).unwrap_or_default()
                })
                .collect();
            format!(
                "no listener among {} monitors\t{}\twanted {}",
                monitors.len(),
                monitors.join(" "),
                serde_json::to_string(commands).unwrap_or_default()
            )
        }
        _ => return,
    };
    note_stop(home, alias, agent, "grok", &why, now);
}

/// The permission hook's checks, on the blocking side: which seat and call it is about.
fn plan_permission(
    home: &Path,
    p: HookParams,
    peer: Option<u32>,
    mut listeners: Vec<Listener>,
) -> Option<permission::Ask> {
    let env = env_of(&p);
    if env.contains_key("KIWI_IN_HOOK") || env.contains_key("CHANNELS_IN_HOOK") {
        return None;
    }
    let input = p.input.as_object()?.clone();
    let procs = procs::System;
    let tree = Tree {
        procs: &procs,
        pid: peer,
    };
    listeners.extend(file_listeners(home, &procs));
    let cwd: PathBuf = text(&input, "cwd")
        .filter(|c| !c.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| p.cwd.clone());
    let ctx = Ctx {
        home,
        env: &env,
        tree: &tree,
        cwd: &cwd,
        listeners,
        now: config::now_ms(),
    };
    permission::plan(&ctx, &env, &input)
}

/// TS claudeLaunch: how Claude Code was started, so `kiwi up` can start it the same way.
fn claude_launch(ctx: &Ctx) -> Option<Value> {
    if seats::up_launch(ctx.env).is_some() {
        return None;
    }
    let pid: u32 = ctx
        .env
        .get("CLAUDE_PID")?
        .trim()
        .parse()
        .ok()
        .filter(|p| *p > 1)?;
    let argv = ctx.tree.procs.args(pid)?;
    let names = ctx
        .tree
        .procs
        .env_names(pid)
        .unwrap_or_else(|| ctx.env.keys().cloned().collect());
    record_launch(&argv, &names)
}

const REPLAYED_SWITCHES: &[&str] = &[
    "--dangerously-skip-permissions",
    "--allow-dangerously-skip-permissions",
];
const REPLAYED_VALUES: &[&str] = &[
    "--permission-mode",
    "--model",
    "--effort",
    "--allowedTools",
    "--allowed-tools",
    "--disallowedTools",
    "--disallowed-tools",
    "--tools",
];
const DROPPED_SWITCHES: &[&str] = &["-c", "--continue", "-p", "--print"];
const DROPPED_VALUES: &[&str] = &["--session-id"];
const DROPPED_OPTIONAL_VALUES: &[&str] = &["-r", "--resume"];

fn env_name(n: &str) -> bool {
    let mut c = n.chars();
    c.next()
        .is_some_and(|f| f.is_ascii_alphabetic() || f == '_')
        && c.all(|x| x.is_ascii_alphanumeric() || x == '_')
}

/// Port of recordLaunch in src/up/launch-record.ts.
pub fn record_launch(argv: &[String], env_names: &[String]) -> Option<Value> {
    let mut env: Vec<String> = env_names.iter().filter(|n| env_name(n)).cloned().collect();
    env.sort();
    env.dedup();
    env.truncate(400);
    let at = argv.iter().position(|a| {
        Path::new(a)
            .file_name()
            .is_some_and(|n| n == std::ffi::OsStr::new("claude"))
            || a.ends_with("cli.js")
            || a.ends_with("cli.mjs")
    });
    let rest: &[String] = match at {
        Some(i) => &argv[i + 1..],
        None => argv.get(1..).unwrap_or(&[]),
    };
    let mut args: Vec<String> = vec![];
    let mut refused: Vec<String> = vec![];
    let mut i = 0;
    while i < rest.len() {
        let word = rest[i].as_str();
        i += 1;
        if word == "--" {
            break;
        }
        if !word.starts_with('-') {
            continue;
        }
        let eq = word.find('=').filter(|e| *e > 0);
        let flag = eq.map_or(word, |e| &word[..e]);
        let inline = eq.map(|e| word[e + 1..].to_string());
        let next = |i: &mut usize| -> Option<String> {
            if let Some(v) = &inline {
                return Some(v.clone());
            }
            let v = rest.get(*i)?;
            if v.starts_with('-') {
                return None;
            }
            *i += 1;
            Some(v.clone())
        };
        if REPLAYED_SWITCHES.contains(&flag) && inline.is_none() {
            args.push(flag.into());
        } else if REPLAYED_VALUES.contains(&flag) {
            match next(&mut i) {
                Some(v) => {
                    args.push(flag.into());
                    args.push(v);
                }
                None => refused.push(flag.into()),
            }
        } else if DROPPED_SWITCHES.contains(&flag) && inline.is_none() {
            continue;
        } else if DROPPED_VALUES.contains(&flag) {
            next(&mut i);
        } else if DROPPED_OPTIONAL_VALUES.contains(&flag) {
            if inline.is_none() && rest.get(i).is_some_and(|v| !v.starts_with('-')) {
                i += 1;
            }
        } else {
            refused.push(flag.into());
        }
    }
    let mut seen = std::collections::HashSet::new();
    refused.retain(|f| seen.insert(f.clone()));
    Some(if refused.is_empty() {
        serde_json::json!({ "kind": "replayable", "args": args, "env": env })
    } else {
        serde_json::json!({ "kind": "not-replayable", "flags": refused, "env": env })
    })
}

// ---- kinds and texts ------------------------------------------------------------------------

fn stop_style(input: &Map<String, Value>) -> &'static str {
    match text(input, "hook_event_name") {
        Some("AfterAgent") => return "gemini",
        Some("Stop") => return "block",
        _ => {}
    }
    let status = input.get("status").is_some_and(|v| !v.is_null());
    if status || input.get("loop_count").is_some_and(Value::is_number) {
        "cursor"
    } else {
        "block"
    }
}

fn stop_kind(input: &Map<String, Value>, who: &Here) -> Option<&'static str> {
    let style = stop_style(input);
    if style == "cursor" {
        let status = text(input, "status").filter(|x| !x.is_empty());
        return if status.is_some_and(|x| x != "completed") {
            None
        } else {
            Some("followup")
        };
    }
    let h = who.harness.as_deref();
    if h == Some("grok")
        && input
            .get("reason")
            .is_some_and(|r| r.as_str() != Some("end_turn"))
    {
        return None;
    }
    if h == Some("agy")
        && input
            .get("terminationReason")
            .is_some_and(|r| r.as_str() != Some("NO_TOOL_CALL"))
    {
        return None;
    }
    Some(if style == "gemini" {
        "deny"
    } else if h == Some("agy") {
        "agy-continue"
    } else {
        "block"
    })
}

fn start_kind(input: &Map<String, Value>, who: &Here) -> &'static str {
    if who.harness.as_deref() == Some("agy") {
        return "agy-inject";
    }
    if text(input, "hook_event_name") == Some("sessionStart")
        || input.get("composer_mode").is_some_and(|v| !v.is_null())
        || input
            .get("is_background_agent")
            .is_some_and(Value::is_boolean)
    {
        return "cursor-start";
    }
    "start"
}

fn prompt_kind(input: &Map<String, Value>, who: &Here) -> &'static str {
    if text(input, "hook_event_name") == Some("BeforeAgent") {
        return "gemini-prompt";
    }
    if who.harness.as_deref() == Some("agy") {
        return "agy-inject";
    }
    "prompt"
}

/// TS noticeKind: the envelope a hook's notices go out in, or None when this hook says nothing.
pub fn notice_kind(event: &str, input: &Map<String, Value>, who: &Here) -> Option<&'static str> {
    if event == "stop" {
        return stop_kind(input, who);
    }
    if who.harness.as_deref() == Some("grok") {
        return None;
    }
    match event {
        "session-start" => Some(start_kind(input, who)),
        "prompt" => Some(prompt_kind(input, who)),
        _ => None,
    }
}

/// TS shellWord.
fn shell_word(s: &str) -> String {
    let plain = !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.@%+=:,/-".contains(c));
    if plain {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// TS asOption.
pub fn as_option(name: &str) -> String {
    if name.starts_with('-') {
        shell_word(&format!("--as={name}"))
    } else {
        format!("--as {}", shell_word(name))
    }
}

/// TS mcBin: `kiwi` when it's on the hook's PATH, else the installed one.
pub fn mc_bin(env: &Env, home: &Path) -> String {
    // The parity harness (test/parity-cli.ts) names the command the TypeScript kiwi would
    // print for itself, so tests that diff the text compare behaviour, not the binary's name.
    if let Some(mc) = env.get("KIWI_PARITY_MC").filter(|m| !m.is_empty()) {
        return mc.clone();
    }
    let exe = if cfg!(windows) { "kiwi.exe" } else { "kiwi" };
    let on_path = env
        .get("PATH")
        .is_some_and(|path| std::env::split_paths(path).any(|d| d.join(exe).is_file()));
    if on_path {
        return "kiwi".into();
    }
    let installed = home.join("bin").join(exe);
    if installed.exists() {
        return installed.to_string_lossy().into_owned();
    }
    "kiwi".into()
}

fn code_of(channels: &Map<String, Value>, al: &str) -> Option<String> {
    channels
        .get(al)?
        .as_object()
        .map(|c| s(c, "code").unwrap_or("").to_string())
}

fn lines(v: Vec<String>) -> Option<String> {
    (!v.is_empty()).then(|| v.join("\n"))
}

pub fn taken_text(
    lost: &[Map<String, Value>],
    channels: &Map<String, Value>,
    mc: &str,
) -> Option<String> {
    lines(
        lost.iter()
            .filter_map(|t| {
                let code = code_of(channels, s(t, "alias")?)?;
                let (al, ag, dir) = (s(t, "alias")?, s(t, "as")?, s(t, "dir").unwrap_or(""));
                Some(format!(
                    "Kiwi Channels: another session in `{dir}` took your seat as {ag} in {al}, so you no longer hear that channel and nothing wakes you for it. To take it back, run `{mc} join {code} {}` from `{dir}`.",
                    as_option(ag)
                ))
            })
            .collect(),
    )
}

pub fn passed_text(
    offered: &[Map<String, Value>],
    channels: &Map<String, Value>,
    mc: &str,
) -> Option<String> {
    lines(
        offered
            .iter()
            .filter_map(|o| {
                let code = code_of(channels, s(o, "alias")?)?;
                let (al, ag, dir) = (s(o, "alias")?, s(o, "as")?, s(o, "dir").unwrap_or(""));
                Some(format!(
                    "Kiwi Channels: `{dir}` has a seat as {ag} in {al} that no session holds now. Nothing shows this session is {ag} (not its session, its process or a launch naming it), so Kiwi didn't make you {ag}: none of that channel's messages reach you. If you are {ag} coming back, run `{mc} join {code} {}` from `{dir}`. If you were started as another agent, ignore this.",
                    as_option(ag)
                ))
            })
            .collect(),
    )
}

pub fn unserved_text(unserved: &[Unserved], mc: &str) -> Option<String> {
    lines(
        unserved
            .iter()
            .map(|u| {
                format!(
                    "Kiwi Channels: this process holds the seat {} in {}, but this session doesn't hear it: {}. Messages for {} won't wake you; run `{mc} status` to check.",
                    u.agent, u.alias, u.why, u.agent
                )
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn obj(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap()
    }

    #[test]
    fn kinds_follow_the_harness() {
        let claude = Here {
            harness: Some("claude".into()),
            ..Here::default()
        };
        assert_eq!(
            notice_kind("session-start", &obj(json!({})), &claude),
            Some("start")
        );
        assert_eq!(
            notice_kind("prompt", &obj(json!({})), &claude),
            Some("prompt")
        );
        assert_eq!(
            notice_kind("stop", &obj(json!({"hook_event_name":"Stop"})), &claude),
            Some("block")
        );
        assert_eq!(
            notice_kind("stop", &obj(json!({"status":"completed"})), &claude),
            Some("followup")
        );
        assert_eq!(
            notice_kind("stop", &obj(json!({"status":"aborted"})), &claude),
            None
        );
        assert_eq!(
            notice_kind(
                "stop",
                &obj(json!({"hook_event_name":"AfterAgent"})),
                &claude
            ),
            Some("deny")
        );
        assert_eq!(
            notice_kind(
                "prompt",
                &obj(json!({"hook_event_name":"BeforeAgent"})),
                &claude
            ),
            Some("gemini-prompt")
        );
        assert_eq!(
            notice_kind("session-start", &obj(json!({"composer_mode":"x"})), &claude),
            Some("cursor-start")
        );
        let grok = Here {
            harness: Some("grok".into()),
            ..Here::default()
        };
        assert_eq!(notice_kind("prompt", &obj(json!({})), &grok), None);
        assert_eq!(
            notice_kind("stop", &obj(json!({"reason":"tool"})), &grok),
            None
        );
    }

    #[test]
    fn texts_match_typescript() {
        let channels = obj(json!({"main": {"code": "K-1"}}));
        let lost = vec![obj(
            json!({"alias":"main","as":"wren","from":"s","dir":"/w","at":1}),
        )];
        assert_eq!(
            taken_text(&lost, &channels, "kiwi").unwrap(),
            "Kiwi Channels: another session in `/w` took your seat as wren in main, so you no longer hear that channel and nothing wakes you for it. To take it back, run `kiwi join K-1 --as wren` from `/w`."
        );
        assert_eq!(as_option("-x"), "--as=-x");
        assert_eq!(as_option("a b"), "--as 'a b'");
        assert_eq!(
            taken_text(&[obj(json!({"alias":"gone","as":"x"}))], &channels, "kiwi"),
            None
        );
    }

    fn pi_listens(home: &Path, pi: &Path) -> HookParams {
        HookParams {
            event: LISTEN.into(),
            harness: None,
            input: json!({ "session_id": "s1", "cwd": home, "landed": null }),
            cwd: home.into(),
            env: obj(json!({
                "PI_CODING_AGENT": "true",
                "KIWI_PI_SESSION": "s1",
                "KIWI_PI_DIR": pi,
            })),
        }
    }

    fn older_pi_extension() -> String {
        let hooks = ["session-start", "prompt", "stop", "listen"]
            .map(|h| format!("  \"{h}\": \"'/old/kiwi' hook {h} # kiwi\""));
        include_str!("../../../kiwi-core/src/templates/pi-extension-1.ts.in")
            .replace("\r\n", "\n")
            .replace("__HOOKS_JSON__", &format!("{{\n{}\n}}", hooks.join(",\n")))
    }

    #[test]
    fn a_listening_pi_has_its_older_extension_rewritten_and_one_a_person_changed_left_alone() {
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join("extensions/kiwi.ts");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let after = |text: &str| {
            std::fs::write(&file, text).unwrap();
            run(
                home.path(),
                pi_listens(home.path(), home.path()),
                None,
                vec![],
            );
            std::fs::read_to_string(&file).unwrap()
        };
        let old = older_pi_extension();
        let now = after(&old);
        assert!(now.contains("{ landed }") && !now.contains("/old/kiwi"));
        assert_eq!(after(&now), now);
        for theirs in [
            old.replace("RETRY_MS = 30_000", "RETRY_MS = 5_000"),
            "export default function mine(): void {}\n".to_owned(),
        ] {
            assert_eq!(after(&theirs), theirs);
        }
        let off = json!({ "harnessHooks": { "pi": "off" } }).to_string();
        std::fs::write(home.path().join("config.json"), off).unwrap();
        assert_eq!(after(&old), old);
    }

    #[test]
    fn a_listening_mimo_has_its_older_plugin_rewritten_and_one_a_person_changed_left_alone() {
        use kiwi_core::extra_hooks::{mimo_outdated, mimo_unchanged};
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join("plugin/kiwi.ts");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let after = |text: &str| {
            std::fs::write(&file, text).unwrap();
            let listens = HookParams {
                event: LISTEN.into(),
                harness: None,
                input: json!({ "session_id": "s1", "cwd": home.path(), "landed": null }),
                cwd: home.path().into(),
                env: obj(json!({
                    "MIMOCODE": "1",
                    "MIMOCODE_SESSION_ID": "s1",
                    "KIWI_MIMO_DIR": home.path(),
                })),
            };
            run(home.path(), listens, None, vec![]);
            std::fs::read_to_string(&file).unwrap()
        };
        for earlier in [
            include_str!("../../../kiwi-core/src/templates/mimo-plugin-1.ts.in"),
            include_str!("../../../kiwi-core/src/templates/mimo-plugin-2.ts.in"),
        ] {
            let old = earlier
                .replace("\r\n", "\n")
                .replace("__LISTEN_JSON__", "\"'/old/kiwi' hook listen # kiwi\"");
            let now = after(&old);
            assert!(mimo_unchanged(&now) && !mimo_outdated(&now));
            assert!(!now.contains("/old/kiwi"));
            assert_eq!(after(&now), now);
            for text in [&old, &now] {
                let theirs = text.replace("RETRY_MS = 30_000", "RETRY_MS = 5_000");
                assert_ne!(&theirs, text);
                assert_eq!(after(&theirs), theirs);
            }
        }
    }

    #[test]
    fn a_pi_that_confirms_its_wakes_is_still_woken_when_another_session_took_its_seat() {
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join("extensions/kiwi.ts");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, older_pi_extension()).unwrap();
        let lost = json!({ "alias": "main", "as": "wren", "from": "s1", "dir": "/w", "at": 1 });
        let config = json!({ "channels": { "main": { "code": "K-1" } }, "taken": [lost] });
        std::fs::write(home.path().join("config.json"), config.to_string()).unwrap();
        let listens = || {
            run(
                home.path(),
                pi_listens(home.path(), home.path()),
                None,
                vec![],
            )
        };
        let woken = listens();
        assert_eq!(woken.exit, Some(2));
        assert!(woken.stderr.unwrap().contains("took your seat as wren"));
        assert_eq!(listens().stderr, None);
    }

    #[test]
    fn a_hook_in_a_seatless_folder_says_nothing_and_never_fails() {
        let home = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let p = HookParams {
            event: "session-start".into(),
            harness: None,
            input: json!({"session_id": "s1", "cwd": work.path()}),
            cwd: work.path().into(),
            env: obj(json!({"CLAUDECODE": "1"})),
        };
        let r = run(home.path(), p, None, vec![]);
        assert!(r.answers.is_empty());
    }

    #[test]
    fn deadlines() {
        let p = |event: &str, input: Value| HookParams {
            event: event.into(),
            harness: None,
            input,
            cwd: "/".into(),
            env: Map::new(),
        };
        assert_eq!(deadline_ms(&p("prompt", json!({}))), HOOK_MS);
        assert_eq!(deadline_ms(&p("session-start", json!({}))), START_MS);
        assert_eq!(
            deadline_ms(&p(
                "stop",
                json!({"cursor_version":"1","conversation_id":"c"})
            )),
            START_MS
        );
        assert_eq!(decode_uri("a%20b"), "a b");
        let argv: Vec<String> = [
            "node",
            "/x/cli.js",
            "--model",
            "opus",
            "-c",
            "--resume",
            "id",
            "--weird",
            "--dangerously-skip-permissions",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert_eq!(
            record_launch(&argv, &["B".into(), "A".into(), "1x".into(), "A".into()]).unwrap(),
            json!({"kind":"not-replayable","flags":["--weird"],"env":["A","B"]})
        );
    }
}
