//! Port of src/up/plan.ts: what `up` would do with each seat on this computer.

use super::launch::printed_line;
use super::launch_record::LaunchView;
use super::liveness::Liveness;
use super::outcome::row;
use super::running::StoppedSeat;
use super::{Record, has_channel, n, placed, s, truthy};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

/// `LOOP_HARNESSES` in src/loop/recipes.ts.
pub const LOOP_HARNESSES: &[&str] = &["claude", "codex", "gemini", "grok", "mimo", "kimi", "zcode"];

pub fn is_loop_harness(h: &str) -> bool {
    LOOP_HARNESSES.contains(&h)
}

/// `OLDER_LOOP` in src/hold.ts.
pub const OLDER_LOOP: &str = "it's held by a loop from an older Kiwi, which records no process: check no kiwi loop runs for it, then kiwi seat release --stale --force";

pub const NO_SAMPLE: &str = "kiwi up has no record of which seats ran before this restart (the daemon starts keeping one once this version runs)";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeatAt {
    pub alias: String,
    pub as_: String,
    pub dir: String,
}

/// How a startable seat starts.
#[derive(Debug, Clone, PartialEq)]
pub enum StartKind {
    /// Claude Code, resumed by the seat's own `up --seat`.
    RestoreClaude { launch: LaunchView },
    /// MiniMax Code, with its saved session (the record's `mcode`).
    RestoreMcode { session: Value },
    /// A `kiwi loop` seat.
    Loop { harness: String, stale_hold: bool },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Startable {
    pub at: SeatAt,
    pub kind: StartKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkipReason {
    Left,
    Unverified,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PlanKind {
    Start(StartKind),
    Launch { why: String, launch: LaunchView },
    Running { why: String },
    Unsupported { why: String },
    Tool { harness: String, why: String },
    Unknown { why: String },
    Idle { why: String, start: StartKind },
    Stopped { why: String, start: StartKind },
    Skipped { why: String, reason: SkipReason },
}

#[derive(Debug, Clone, PartialEq)]
pub struct SeatPlan {
    pub at: SeatAt,
    pub kind: PlanKind,
}

impl SeatPlan {
    fn new(at: &SeatAt, kind: PlanKind) -> SeatPlan {
        SeatPlan {
            at: at.clone(),
            kind,
        }
    }

    /// The startable seat behind a start, idle or stopped plan.
    pub fn startable(&self) -> Option<Startable> {
        match &self.kind {
            PlanKind::Start(k)
            | PlanKind::Idle { start: k, .. }
            | PlanKind::Stopped { start: k, .. } => Some(Startable {
                at: self.at.clone(),
                kind: k.clone(),
            }),
            _ => None,
        }
    }

    /// Whether membership decides this plan (`withMembers` and the reads `membership` makes).
    pub fn wants_member(&self) -> bool {
        matches!(
            self.kind,
            PlanKind::Start(_)
                | PlanKind::Idle { .. }
                | PlanKind::Stopped { .. }
                | PlanKind::Unsupported { .. }
                | PlanKind::Tool { .. }
                | PlanKind::Launch { .. }
        )
    }
}

pub enum Choice {
    Start,
    Idle(String),
    Stopped(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Membership {
    Member { nickname: Option<String> },
    Left,
    Closed,
    Unverified(String),
}

/// A channel's roster as read: members (active, display name), closed, or why it couldn't be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Roll {
    Members(HashMap<String, (bool, Option<String>)>),
    Closed,
    Why(String),
}

/// `membershipIn`.
pub fn membership_in(alias: &str, roll: Option<&Roll>, as_: &str) -> Membership {
    match roll {
        None => Membership::Unverified(format!("{alias}'s members weren't read")),
        Some(Roll::Why(w)) => Membership::Unverified(w.clone()),
        Some(Roll::Closed) => Membership::Closed,
        Some(Roll::Members(m)) => match m.get(as_) {
            Some((true, display)) => Membership::Member {
                nickname: display.clone().filter(|d| !d.is_empty()),
            },
            _ => Membership::Left,
        },
    }
}

pub fn nickname_of(m: &Membership) -> Option<&str> {
    match m {
        Membership::Member { nickname } => nickname.as_deref(),
        _ => None,
    }
}

/// What planning asks of this computer.
pub struct PlanIo<'a> {
    pub live: &'a dyn Fn(&Record) -> Liveness,
    /// `holderGone` for a record's hold.
    pub holder_gone: &'a dyn Fn(&Map<String, Value>) -> bool,
    /// `process.platform === "linux"` and the saved MiniMax Code session is in this folder.
    pub mcode_here: &'a dyn Fn(&Value, &str) -> bool,
    pub view: &'a dyn Fn(&Record, &str) -> LaunchView,
}

fn hold(b: &Record) -> Option<&Map<String, Value>> {
    b.get("hold").and_then(Value::as_object)
}

pub const HEADLESS: &str =
    "it's a headless agent: it comes back by itself when something is new for it";

fn plan_one(at: &SeatAt, b: &Record, io: &PlanIo) -> SeatPlan {
    if truthy(b, "runner") {
        return SeatPlan::new(
            at,
            PlanKind::Running {
                why: HEADLESS.into(),
            },
        );
    }
    if let Some(h) = hold(b) {
        if !truthy(h, "holder") {
            return SeatPlan::new(
                at,
                PlanKind::Unknown {
                    why: OLDER_LOOP.into(),
                },
            );
        }
        if !(io.holder_gone)(h) {
            let why = if truthy(h, "up") {
                "another kiwi up is starting it"
            } else {
                "its kiwi loop holds it"
            };
            return SeatPlan::new(at, PlanKind::Running { why: why.into() });
        }
        if !truthy(h, "up") {
            return loop_or_unsupported(at, b, true);
        }
    }
    let state = (io.live)(b);
    if state == Liveness::Alive {
        return SeatPlan::new(
            at,
            PlanKind::Running {
                why: "its session is still running".into(),
            },
        );
    }
    let start = start_of(at, b, io);
    match state {
        Liveness::Unknown(why)
            if !matches!(
                start.kind,
                PlanKind::Unsupported { .. } | PlanKind::Tool { .. }
            ) =>
        {
            SeatPlan::new(at, PlanKind::Unknown { why })
        }
        _ => start,
    }
}

fn loop_or_unsupported(at: &SeatAt, b: &Record, stale_hold: bool) -> SeatPlan {
    match s(b, "harness").filter(|h| !h.is_empty()) {
        Some(h) if is_loop_harness(h) => SeatPlan::new(
            at,
            PlanKind::Start(StartKind::Loop {
                harness: h.into(),
                stale_hold,
            }),
        ),
        h => SeatPlan::new(
            at,
            PlanKind::Unsupported {
                why: format!("its loop ran {}", h.unwrap_or("an unknown harness")),
            },
        ),
    }
}

fn start_of(at: &SeatAt, b: &Record, io: &PlanIo) -> SeatPlan {
    if truthy(b, "loop") {
        return loop_or_unsupported(at, b, false);
    }
    if truthy(b, "plain") {
        return SeatPlan::new(
            at,
            PlanKind::Unsupported {
                why: "it was joined from a plain terminal, not an agent's session".into(),
            },
        );
    }
    let Some(harness) = s(b, "harness").filter(|h| !h.is_empty()) else {
        return SeatPlan::new(
            at,
            PlanKind::Unsupported {
                why: "it records no harness to start".into(),
            },
        );
    };
    if harness == "mcode" {
        if let Some(session) = b.get("mcode").filter(|v| v.is_object()) {
            if (io.mcode_here)(session, &at.dir) {
                return SeatPlan::new(
                    at,
                    PlanKind::Start(StartKind::RestoreMcode {
                        session: session.clone(),
                    }),
                );
            }
        }
        return SeatPlan::new(at, PlanKind::Tool { harness: harness.into(), why: "MiniMax Code restore needs a saved session in this folder and a Linux tmux pane".into() });
    }
    if harness == "claude" {
        let launch = (io.view)(b, &at.dir);
        return match launch {
            LaunchView::NeedsLauncher { ref vars } => {
                let why = format!(
                    "its launcher set {}, which kiwi up can't restore: set the command you start it with (kiwi up --set-launcher)",
                    vars.join(", ")
                );
                SeatPlan::new(at, PlanKind::Launch { why, launch })
            }
            LaunchView::NotReplayable { ref flags } => {
                let why = format!(
                    "it was started with {}, which kiwi up doesn't replay: start it yourself in its folder",
                    flags.join(", ")
                );
                SeatPlan::new(at, PlanKind::Launch { why, launch })
            }
            LaunchView::Unrecorded { .. } | LaunchView::Ready { .. } => {
                SeatPlan::new(at, PlanKind::Start(StartKind::RestoreClaude { launch }))
            }
        };
    }
    SeatPlan::new(
        at,
        PlanKind::Tool {
            harness: harness.into(),
            why: format!(
                "kiwi up doesn't restore {harness} seats yet: start it yourself in its folder"
            ),
        },
    )
}

pub(crate) fn primary(group: &[(String, Record)]) -> &(String, Record) {
    let mut best = &group[0];
    for p in &group[1..] {
        if truthy(&best.1, "hold") {
            continue;
        }
        if truthy(&p.1, "hold") || n(&p.1, "at").unwrap_or(0) > n(&best.1, "at").unwrap_or(0) {
            best = p;
        }
    }
    best
}

/// `planUp`: one plan per seat, in config order.
pub fn plan_up(
    cfg: &Map<String, Value>,
    io: &PlanIo,
    choose: &dyn Fn(&Startable, &Record) -> Choice,
) -> Vec<SeatPlan> {
    let mut order: Vec<(String, String)> = Vec::new();
    let mut groups: HashMap<(String, String), Vec<(String, Record)>> = HashMap::new();
    for (dir, b) in placed(cfg) {
        let (Some(alias), Some(as_)) = (s(&b, "alias"), s(&b, "as")) else {
            continue;
        };
        if !has_channel(cfg, alias) {
            continue;
        }
        let key = (alias.to_string(), as_.to_string());
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        groups.entry(key).or_default().push((dir, b));
    }
    order
        .into_iter()
        .map(|key| {
            let group = &groups[&key];
            let (dir, record) = primary(group);
            let at = SeatAt {
                alias: key.0.clone(),
                as_: key.1.clone(),
                dir: dir.clone(),
            };
            let plan = plan_one(&at, record, io);
            let PlanKind::Start(kind) = &plan.kind else {
                return plan;
            };
            let st = Startable {
                at: at.clone(),
                kind: kind.clone(),
            };
            match choose(&st, record) {
                Choice::Start => plan,
                Choice::Idle(why) => SeatPlan::new(
                    &at,
                    PlanKind::Idle {
                        why,
                        start: st.kind,
                    },
                ),
                Choice::Stopped(why) => SeatPlan::new(
                    &at,
                    PlanKind::Stopped {
                        why,
                        start: st.kind,
                    },
                ),
            }
        })
        .collect()
}

fn key(alias: &str, as_: &str) -> String {
    format!("{alias}\u{0}{as_}")
}

/// `runningAtShutdown`: start the seats that ran before this boot; offer the ones that stopped
/// during it. `clock` gives local HH:MM for a time.
pub fn running_at_shutdown<'a>(
    seats: Option<&[(String, String)]>,
    stopped: &'a [StoppedSeat],
    clock: &'a dyn Fn(i64) -> String,
) -> impl Fn(&Startable, &Record) -> Choice + 'a {
    let ran: Option<HashSet<String>> = seats.map(|s| s.iter().map(|(a, h)| key(a, h)).collect());
    let gone: HashMap<String, &StoppedSeat> =
        stopped.iter().map(|s| (key(&s.alias, &s.as_), s)).collect();
    move |p, _| {
        let k = key(&p.at.alias, &p.at.as_);
        if ran.as_ref().is_some_and(|r| r.contains(&k)) {
            return Choice::Start;
        }
        if let Some(s) = gone.get(&k) {
            return Choice::Stopped(format!(
                "it stopped at {}, after this computer started: {}",
                clock(s.at),
                s.why
            ));
        }
        Choice::Idle(if ran.is_none() {
            NO_SAMPLE.into()
        } else {
            "it wasn't running when this computer went down".into()
        })
    }
}

/// `usedSince`: start seats used at or after `after`.
pub fn used_since<'a>(
    after: i64,
    used: &'a dyn Fn(&Record) -> i64,
) -> impl Fn(&Startable, &Record) -> Choice + 'a {
    move |_, b| {
        let last = used(b);
        if last >= after {
            Choice::Start
        } else {
            let day = jiff::Timestamp::from_millisecond(last)
                .map(|t| t.strftime("%Y-%m-%d").to_string())
                .unwrap_or_default();
            Choice::Idle(format!("idle since {day}"))
        }
    }
}

fn start_line(at: &SeatAt, k: &StartKind) -> String {
    printed_line(&Startable {
        at: at.clone(),
        kind: k.clone(),
    })
}

/// `dryRunLine`.
pub fn dry_run_line(p: &SeatPlan) -> String {
    let at = format!("{} in {} ({})", p.at.as_, p.at.alias, p.at.dir);
    match &p.kind {
        PlanKind::Start(k) => format!("start    {at}: {}", start_line(&p.at, k)),
        PlanKind::Running { why } => format!("running  {at}: {why}"),
        PlanKind::Stopped { why, start } => format!(
            "offer    {at}: {why}; to bring it back: {}",
            start_line(&p.at, start)
        ),
        PlanKind::Idle { why, start } => format!(
            "skip     {at}: {why}; to bring it back: {}",
            start_line(&p.at, start)
        ),
        PlanKind::Launch { why, .. }
        | PlanKind::Unsupported { why }
        | PlanKind::Tool { why, .. }
        | PlanKind::Unknown { why }
        | PlanKind::Skipped { why, .. } => format!("skip     {at}: {why}"),
    }
}

fn launch_fields(m: &mut Map<String, Value>, v: &LaunchView) {
    match v {
        LaunchView::Unrecorded { .. } => {
            m.insert("launch".into(), json!("unrecorded"));
        }
        LaunchView::Ready { vars, checked, .. } => {
            m.insert(
                "launch".into(),
                json!(if *checked { "replayable" } else { "unchecked" }),
            );
            if !vars.is_empty() {
                m.insert("vars".into(), json!(vars));
            }
        }
        LaunchView::NeedsLauncher { vars } => {
            m.insert("launch".into(), json!("needs-launcher"));
            m.insert("vars".into(), json!(vars));
        }
        LaunchView::NotReplayable { .. } => {
            m.insert("launch".into(), json!("not-replayable"));
        }
    }
}

/// `planJson`: the row `up --dry-run --json` writes for a seat.
pub fn plan_json(p: &SeatPlan, before: bool, nickname: Option<&str>) -> Value {
    let mut m = row(&p.at.alias, &p.at.as_, &p.at.dir);
    m.insert("before".into(), json!(before));
    if let Some(nick) = nickname.filter(|n| !n.is_empty()) {
        m.insert("nickname".into(), json!(nick));
    }
    let mut put = |result: &str, why: String, skip: Option<&str>| {
        m.insert("result".into(), json!(result));
        m.insert("why".into(), json!(why));
        if let Some(k) = skip {
            m.insert("skip".into(), json!(k));
        }
    };
    match &p.kind {
        PlanKind::Start(k) => {
            put("planned", start_line(&p.at, k), None);
            if let StartKind::RestoreClaude { launch } = k {
                launch_fields(&mut m, launch);
            } else if let StartKind::RestoreMcode { .. } = k {
                m.insert("launch".into(), json!("unrecorded"));
            }
        }
        PlanKind::Launch { why, launch } => {
            put("skipped", why.clone(), Some("launch"));
            launch_fields(&mut m, launch);
        }
        PlanKind::Running { why } => put("running", why.clone(), None),
        PlanKind::Unsupported { why } => put("skipped", why.clone(), Some("unsupported")),
        PlanKind::Tool { why, .. } => put("skipped", why.clone(), Some("tool")),
        PlanKind::Unknown { why } => put("skipped", why.clone(), Some("unknown")),
        PlanKind::Idle { why, start } => put(
            "skipped",
            format!("{why}; to bring it back: {}", start_line(&p.at, start)),
            Some("idle"),
        ),
        PlanKind::Stopped { why, start } => {
            put("planned", start_line(&p.at, start), None);
            m.insert("stopped".into(), json!(why));
        }
        PlanKind::Skipped { why, reason } => put(
            "skipped",
            why.clone(),
            Some(match reason {
                SkipReason::Left => "left",
                SkipReason::Unverified => "unverified",
            }),
        ),
    }
    Value::Object(m)
}

/// `withMembers`: seats whose member left, whose channel closed, or whose roster couldn't be
/// read are skipped.
pub fn with_members(
    plans: &[SeatPlan],
    member: &dyn Fn(&str, &str) -> Membership,
) -> Vec<SeatPlan> {
    plans
        .iter()
        .map(|p| {
            if !p.wants_member() {
                return p.clone();
            }
            let (why, reason) = match member(&p.at.alias, &p.at.as_) {
                Membership::Member { .. } => return p.clone(),
                Membership::Left => (
                    "it left the channel or was removed".to_string(),
                    SkipReason::Left,
                ),
                Membership::Closed => {
                    ("the owner closed its channel".to_string(), SkipReason::Left)
                }
                Membership::Unverified(w) => (
                    format!("its membership couldn't be checked: {w}"),
                    SkipReason::Unverified,
                ),
            };
            SeatPlan::new(&p.at, PlanKind::Skipped { why, reason })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::up::launch_record::launch_view;

    fn cfg(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    fn io_with<'a>(live: &'a dyn Fn(&Record) -> Liveness) -> PlanIo<'a> {
        PlanIo {
            live,
            holder_gone: &|_| true,
            mcode_here: &|_, _| false,
            view: &|b, _| launch_view(b, None),
        }
    }

    // "seats kiwi up can't start are reported by name, never started"
    #[test]
    fn plans_each_kind() {
        let c = cfg(json!({
            "channels": {"a": {"roomId": "r"}},
            "bindings": {
                "/w/one": {"alias": "a", "as": "claudy", "harness": "claude", "session": "s1"},
                "/w/two": [
                    {"alias": "a", "as": "plain", "plain": true},
                    {"alias": "a", "as": "codexy", "harness": "codex", "session": "s2"},
                    {"alias": "a", "as": "looper", "harness": "codex", "loop": true},
                    {"alias": "a", "as": "nohar"},
                    {"alias": "a", "as": "live", "harness": "claude", "pid": 9, "started": "x"},
                    {"alias": "a", "as": "held", "harness": "claude", "hold": {"key": "k"}},
                    {"alias": "zz", "as": "gone", "harness": "claude"}
                ]
            }
        }));
        let live = |b: &Record| {
            if s(b, "as") == Some("live") {
                Liveness::Alive
            } else {
                Liveness::Dead
            }
        };
        let io = io_with(&live);
        let plans = plan_up(&c, &io, &|_, _| Choice::Start);
        let lines: Vec<String> = plans.iter().map(dry_run_line).collect();
        assert_eq!(
            lines,
            vec![
                "start    claudy in a (/w/one): channels channel up --seat claudy -c a",
                "skip     plain in a (/w/two): it was joined from a plain terminal, not an agent's session",
                "skip     codexy in a (/w/two): kiwi up doesn't restore codex seats yet: start it yourself in its folder",
                "start    looper in a (/w/two): cd /w/two && channels agent loop --harness codex -c a --as looper",
                "skip     nohar in a (/w/two): it records no harness to start",
                "running  live in a (/w/two): its session is still running",
                &format!("skip     held in a (/w/two): {OLDER_LOOP}"),
            ]
        );
        let row = plan_json(&plans[0], true, Some("Claudy"));
        assert_eq!(
            serde_json::to_string(&row).unwrap(),
            r#"{"channel":"a","handle":"claudy","folder":"/w/one","before":true,"nickname":"Claudy","result":"planned","why":"channels channel up --seat claudy -c a","launch":"unrecorded"}"#
        );
    }

    #[test]
    fn a_headless_agent_is_never_started() {
        let held = json!({"key": "k", "at": 1, "holder": {"pid": 9, "started": "x"}});
        let c = cfg(json!({
            "channels": {"a": {}},
            "bindings": {"/w": [
                {"alias": "a", "as": "kept", "harness": "claude", "runner": true, "hold": held},
                {"alias": "a", "as": "looper", "harness": "claude", "hold": held}
            ]}
        }));
        let live = |_: &Record| Liveness::Dead;
        let plans = plan_up(&c, &io_with(&live), &|_, _| Choice::Start);
        let lines: Vec<String> = plans.iter().map(dry_run_line).collect();
        assert_eq!(
            lines,
            vec![
                format!("running  kept in a (/w): {HEADLESS}"),
                "start    looper in a (/w): cd /w && channels agent loop --harness claude -c a --as looper"
                    .to_string(),
            ]
        );
    }

    // "only seats running at shutdown start; with no sample (first run after the upgrade) nothing starts and each seat gets its line"
    #[test]
    fn chooses_by_shutdown_sample() {
        let c = cfg(json!({
            "channels": {"a": {}},
            "bindings": {"/w": [
                {"alias": "a", "as": "x", "harness": "claude", "session": "s"},
                {"alias": "a", "as": "y", "harness": "claude", "session": "s"},
                {"alias": "a", "as": "z", "harness": "claude", "session": "s"}
            ]}
        }));
        let live = |_: &Record| Liveness::Dead;
        let io = io_with(&live);
        let clock = |_: i64| "09:30".to_string();
        let ran = vec![("a".to_string(), "x".to_string())];
        let stopped = vec![StoppedSeat {
            alias: "a".into(),
            as_: "y".into(),
            at: 5,
            why: "its session's process ended".into(),
        }];
        let choose = running_at_shutdown(Some(&ran), &stopped, &clock);
        let plans = plan_up(&c, &io, &choose);
        assert!(matches!(plans[0].kind, PlanKind::Start(_)));
        assert_eq!(
            plans[1].kind,
            PlanKind::Stopped {
                why:
                    "it stopped at 09:30, after this computer started: its session's process ended"
                        .into(),
                start: StartKind::RestoreClaude {
                    launch: LaunchView::Unrecorded { launcher: None }
                }
            }
        );
        assert!(
            matches!(&plans[2].kind, PlanKind::Idle { why, .. } if why == "it wasn't running when this computer went down")
        );
        let none = running_at_shutdown(None, &[], &clock);
        let plans = plan_up(&c, &io, &none);
        assert!(matches!(&plans[0].kind, PlanKind::Idle { why, .. } if why == NO_SAMPLE));
        let used = |b: &Record| {
            if s(b, "as") == Some("x") {
                2_000_000_000_000
            } else {
                0
            }
        };
        let since = used_since(1_000_000_000_000, &used);
        let plans = plan_up(&c, &io, &since);
        assert!(matches!(plans[0].kind, PlanKind::Start(_)));
        assert!(
            matches!(&plans[1].kind, PlanKind::Idle { why, .. } if why == "idle since 1970-01-01")
        );
        let j = plan_json(&plans[1], false, None);
        assert_eq!(j["skip"], "idle");
        assert_eq!(
            j["why"],
            "idle since 1970-01-01; to bring it back: channels channel up --seat y -c a"
        );
    }

    // "the picker's plan carries each member's nickname ...; a seat in a channel the owner closed goes like a member who left"
    #[test]
    fn members() {
        let mut m = HashMap::new();
        m.insert("x".to_string(), (true, Some("Ex".to_string())));
        m.insert("y".to_string(), (false, None));
        let roll = Roll::Members(m);
        assert_eq!(
            membership_in("a", Some(&roll), "x"),
            Membership::Member {
                nickname: Some("Ex".into())
            }
        );
        assert_eq!(membership_in("a", Some(&roll), "y"), Membership::Left);
        assert_eq!(membership_in("a", Some(&roll), "q"), Membership::Left);
        assert_eq!(
            membership_in("a", Some(&Roll::Closed), "x"),
            Membership::Closed
        );
        assert_eq!(
            membership_in("a", None, "x"),
            Membership::Unverified("a's members weren't read".into())
        );
        let at = SeatAt {
            alias: "a".into(),
            as_: "y".into(),
            dir: "/w".into(),
        };
        let p = SeatPlan {
            at,
            kind: PlanKind::Start(StartKind::Loop {
                harness: "codex".into(),
                stale_hold: false,
            }),
        };
        let out = with_members(&[p], &|_, _| Membership::Closed);
        assert_eq!(
            out[0].kind,
            PlanKind::Skipped {
                why: "the owner closed its channel".into(),
                reason: SkipReason::Left
            }
        );
        assert_eq!(plan_json(&out[0], false, None)["skip"], "left");
    }
}
