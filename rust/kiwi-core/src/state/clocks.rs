//! Port of packages/core/src/state/clocks.ts.
//!
//! The view is the whole `ChannelState` (TS reads tasks, open asks, github, branch
//! prefix, quiet time, members and leases off it). Functions that change a task take it
//! apart from the view: the caller takes the task out of `state.tasks` (or clones it),
//! passes it, and puts it back. Nothing here reads a task's own clock off the view.

use crate::prs::pr_of_task;
use crate::serde_util::OMap;
use crate::state::landing_steps::{held_step, pausing_step, run_sight};
use crate::state::leases::left_at;
use crate::state::reset::needs_reset;
use crate::state::tasks::{lander_of, open_round, task_id};
use crate::state::types::{
    ChannelState, ClockAct, GithubState, Lease, Member, Task, TaskClock, Woke,
};
use crate::steps::{RunSight, StepMove, current_step, step_move, timed_of};
use crate::wire_tmp::{NudgeStep, QUIET_MINUTES, TaskState, WakeGot, WakeSeen};

pub const QUIET_MS: i64 = QUIET_MINUTES * 60_000;
pub const QUEUE_MS: i64 = 24 * 60 * 60_000;
pub const UNREAD_MS: i64 = 5 * 60_000;

/// `ClockView`: what a task's clock reads, `Pick<ChannelState, "tasks" | "openAsks" |
/// "github" | "branchPrefix" | "quietMs" | "members" | "leases">`, borrowed so the fold
/// can build one over its own fields. `open_asks` holds each open ask's (seq, holds).
pub struct ClockView<'a> {
    pub tasks: &'a OMap<i64, Task>,
    pub open_asks: Vec<(i64, &'a [i64])>,
    pub github: &'a GithubState,
    pub branch_prefix: Option<&'a str>,
    pub quiet_ms: i64,
    pub members: &'a OMap<String, Member>,
    pub leases: &'a OMap<String, Lease>,
}

impl<'a> ClockView<'a> {
    /// The view over a whole channel state.
    pub fn of(state: &'a ChannelState) -> Self {
        ClockView {
            tasks: &state.tasks,
            open_asks: state
                .open_asks
                .iter()
                .map(|m| (m.seq, m.holds.as_deref().unwrap_or(&[])))
                .collect(),
            github: &state.github,
            branch_prefix: state.branch_prefix.as_deref(),
            quiet_ms: state.quiet_ms,
            members: &state.members,
            leases: &state.leases,
        }
    }
}

const WAITING: &str = "~waiting|";
const LEAD: &str = "@lead";

pub fn queued_key(key: &str) -> bool {
    key.starts_with(WAITING)
}

pub fn member_key(key: &str) -> bool {
    !key.starts_with('~') && !key.starts_with('?')
}

pub fn party_of_key(key: &str) -> String {
    if let Some(rest) = key.strip_prefix(WAITING) {
        rest.to_owned()
    } else if key.starts_with('~') {
        String::new()
    } else {
        key.split('|').next().unwrap_or("").to_owned()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Party {
    key: String,
    mover: String,
}

fn none() -> Party {
    Party {
        key: "~none".to_owned(),
        mover: String::new(),
    }
}

fn lead(mv: &str) -> Party {
    Party {
        key: format!("{LEAD}|{mv}"),
        mover: LEAD.to_owned(),
    }
}

fn member(name: &str, mv: &str, more: &str) -> Party {
    Party {
        key: format!("{name}|{mv}|{more}"),
        mover: name.to_owned(),
    }
}

fn landing_party(view: &ClockView, t: &Task, now: i64) -> Party {
    let step = current_step(t.steps.as_deref());
    let lander = lander_of(t).filter(|l| !l.is_empty());
    let Some(step) = step else {
        return match lander {
            Some(l) => member(l, "land", ""),
            None => lead("assign"),
        };
    };
    let sight = if step.run.is_some() {
        run_sight(view.github, t, step)
    } else {
        RunSight::Blind
    };
    match step_move(step, lander, now, sight) {
        StepMove::Waiting { .. } | StepMove::Run { .. } | StepMove::Held { .. } => none(),
        StepMove::Member { name, why } => member(
            &name,
            "land",
            &format!("{}|{}", step.id, why.map_or("", |w| w.as_str())),
        ),
        StepMove::Nobody => lead("assign"),
    }
}

fn queue_party(view: &ClockView, t: &Task, owner: &str) -> Party {
    for x in view.tasks.values() {
        if x.owner.as_deref() == Some(owner)
            && x.archived != Some(true)
            && (x.state == TaskState::Doing || (x.state == TaskState::Todo && x.id < t.id))
        {
            return Party {
                key: format!("{WAITING}{owner}"),
                mover: owner.to_owned(),
            };
        }
    }
    member(owner, "start", "")
}

fn lock_waits<'a>(view: &ClockView<'a>, id: i64) -> Vec<(&'a Lease, &'a str)> {
    let mut waits = Vec::new();
    for lease in view.leases.values() {
        for q in &lease.queue {
            if q.task == Some(id) {
                waits.push((lease, q.name.as_str()));
            }
        }
    }
    waits
}

fn in_line(view: &ClockView, t: &Task, now: i64) -> bool {
    lock_waits(view, t.id)
        .into_iter()
        .any(|(lease, name)| left_at(lease, name, now).is_none())
}

fn line_ends(view: &ClockView, t: &Task, now: i64) -> Vec<Option<i64>> {
    lock_waits(view, t.id)
        .into_iter()
        .map(|(lease, name)| left_at(lease, name, now))
        .collect()
}

fn party_of(view: &ClockView, t: &Task, now: i64) -> Party {
    let party = mover_party(view, t, now);
    if !party.key.starts_with('?') && in_line(view, t, now) {
        none()
    } else {
        party
    }
}

fn mover_party(view: &ClockView, t: &Task, now: i64) -> Party {
    let question = view
        .open_asks
        .iter()
        .filter(|(_, holds)| holds.contains(&t.id))
        .min_by_key(|(seq, _)| *seq);
    if let Some((seq, _)) = question {
        let key = format!("?{seq}");
        return Party {
            mover: key.clone(),
            key,
        };
    }
    if pausing_step(view.github, t, now).is_some() {
        return none();
    }
    if wait_active(t, now) {
        return none();
    }
    let owner = t.owner.as_deref().filter(|o| !o.is_empty());
    if t.state == TaskState::Doing {
        return owner.map_or_else(|| lead("assign"), |o| member(o, "work", ""));
    }
    if t.state == TaskState::Todo {
        return owner.map_or_else(|| lead("assign"), |o| queue_party(view, t, o));
    }
    if t.state == TaskState::Landing {
        return landing_party(view, t, now);
    }
    let Some(round) = open_round(t) else {
        return owner.map_or_else(|| lead("assign"), |o| member(o, "revise", ""));
    };
    let review = t.review.as_deref().filter(|r| !r.is_empty() && *r != "*");
    if let Some(review) = review {
        if needs_reset(view.members, Some(review)).is_some() {
            return lead(&format!("reset|{review}"));
        }
        return member(review, "review", &round.n.to_string());
    }
    lead("route")
}

fn held_end(view: &ClockView, t: &Task) -> Option<i64> {
    let step = held_step(t)?;
    let hold = step.hold.as_ref()?;
    let sight = if step.run.is_some() {
        run_sight(view.github, t, step)
    } else {
        RunSight::Blind
    };
    let running = step.run.as_ref().is_some_and(|r| r.id.is_some())
        && (sight == RunSight::Running || sight == RunSight::Unseen);
    match (running, hold.due) {
        (true, Some(due)) => Some(hold.until.unwrap_or(due).max(due)),
        _ => hold.until,
    }
}

pub fn wait_active(t: &Task, now: i64) -> bool {
    t.wait
        .as_ref()
        .is_some_and(|w| t.state != TaskState::Done && w.until.is_none_or(|u| now < u))
}

pub fn wait_ended_by(view: &ClockView, t: &Task, by: &str, now: i64, lead: Option<&str>) -> bool {
    let unwaited = Task {
        wait: None,
        ..t.clone()
    };
    let mover = party_of(view, &unwaited, now).mover;
    if mover == LEAD {
        Some(by) == lead
    } else {
        mover == by
    }
}

fn deadlines(view: &ClockView, t: &Task) -> Vec<Option<i64>> {
    let wait_until = t.wait.as_ref().and_then(|w| w.until);
    if t.state != TaskState::Landing {
        return vec![held_end(view, t), wait_until];
    }
    let step = current_step(t.steps.as_deref());
    vec![
        step.and_then(timed_of).and_then(|(_, _, until)| until),
        step.and_then(|s| s.run.as_ref()).and_then(|r| r.due),
        wait_until,
    ]
}

fn passed_deadline(view: &ClockView, t: &Task, now: i64, ended: Option<i64>) -> Option<i64> {
    deadlines(view, t)
        .into_iter()
        .chain(line_ends(view, t, now))
        .chain(std::iter::once(ended))
        .flatten()
        .filter(|x| *x <= now)
        .max()
}

pub fn timed_step(t: &Task) -> bool {
    if t.wait.as_ref().is_some_and(|w| w.until.is_some()) {
        return true;
    }
    if t.state != TaskState::Landing {
        return held_step(t).is_some();
    }
    current_step(t.steps.as_deref())
        .is_some_and(|step| timed_of(step).is_some() || step.run.is_some())
}

fn head_of(view: &ClockView, t: &Task) -> Option<String> {
    pr_of_task(view.github, view.branch_prefix, t)?.sha.clone()
}

/// `rolled`: the task's clock as of `now`, or `None` once it is done or archived.
pub fn rolled(view: &ClockView, t: &Task, now: i64, ended: Option<i64>) -> Option<TaskClock> {
    if t.state == TaskState::Done || t.archived == Some(true) {
        return None;
    }
    let cur = party_of(view, t, now);
    let was = t.clock.as_ref();
    if let Some(was) = was.filter(|w| w.key == cur.key) {
        return Some(was.clone());
    }
    let deadline = passed_deadline(view, t, now, ended);
    let floor = if t.state == TaskState::Landing {
        None
    } else {
        was.map(|w| w.at)
    };
    let at = match (deadline, floor) {
        (Some(d), Some(f)) => d.max(f),
        _ => deadline.or(was.map(|w| w.at)).unwrap_or(t.created_at),
    };
    Some(TaskClock {
        key: cur.key,
        seq: was.map_or(t.id, |w| w.seq),
        at,
        step: None,
        day: None,
        head: was.and_then(|w| w.head.clone()).filter(|h| !h.is_empty()),
        acts: None,
        woke: None,
    })
}

pub fn roll(view: &ClockView, t: &mut Task, now: i64, ended: Option<i64>) {
    t.clock = rolled(view, t, now, ended);
}

fn acted(clock: &TaskClock, by: &str, seq: i64, at: i64) -> Vec<ClockAct> {
    let mut acts: Vec<ClockAct> = clock
        .acts
        .iter()
        .flatten()
        .filter(|a| a.name != by)
        .cloned()
        .collect();
    acts.push(ClockAct {
        name: by.to_owned(),
        seq,
        at,
        step: None,
    });
    acts
}

/// What a member last did on a clock, after the clock last moved.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Act {
    pub seq: i64,
    pub at: i64,
    pub step: u8,
}

pub fn act_of(clock: &TaskClock, name: &str) -> Option<Act> {
    let act = clock.acts.as_ref()?.iter().find(|a| a.name == name)?;
    (act.seq > clock.seq).then(|| Act {
        seq: act.seq,
        at: act.at,
        step: act.step.unwrap_or(0),
    })
}

/// A tick's mark: `by` is who moved, when known.
#[derive(Clone, Copy, Debug)]
pub struct TickMark<'a> {
    pub seq: i64,
    pub at: i64,
    pub by: Option<&'a str>,
}

/// `tick` as a value: the clock the task has after this mark.
pub fn ticked(view: &ClockView, t: &Task, mark: TickMark) -> Option<TaskClock> {
    if t.state == TaskState::Done || t.archived == Some(true) {
        return None;
    }
    let cur = party_of(view, t, mark.at);
    let head = head_of(view, t);
    let was = t.clock.as_ref();
    let theirs = member_key(&cur.key) && cur.mover != LEAD;
    let pushed = theirs
        && was.is_some_and(|w| head.is_some() && head != w.head)
        && t.owner.as_deref() == Some(cur.mover.as_str());
    let progressed = theirs && mark.by.is_some_and(|by| by == cur.mover);
    if let Some(was) = was.filter(|w| w.key == cur.key && !pushed && !progressed) {
        let new_acts = match mark.by {
            Some(by) if cur.mover == LEAD => Some(acted(was, by, mark.seq, mark.at)),
            _ => None,
        };
        if head != was.head || new_acts.is_some() {
            let mut next = was.clone();
            if let Some(h) = head.filter(|h| !h.is_empty()) {
                next.head = Some(h);
            }
            if let Some(acts) = new_acts {
                next.acts = Some(acts);
            }
            return Some(next);
        }
        return Some(was.clone());
    }
    Some(TaskClock {
        key: cur.key,
        seq: mark.seq,
        at: mark.at,
        step: None,
        day: None,
        head: head.filter(|h| !h.is_empty()),
        acts: None,
        woke: None,
    })
}

pub fn tick(view: &ClockView, t: &mut Task, mark: TickMark) {
    t.clock = ticked(view, t, mark);
}

/// A `task.nudge` event.
#[derive(Clone, Debug)]
pub struct Nudge<'a> {
    pub mover: &'a str,
    pub since: i64,
    pub step: NudgeStep,
    pub day: Option<i64>,
    pub wake: Option<WakeSeen>,
}

pub fn woke_for(clock: &TaskClock, since: i64) -> Option<&Woke> {
    clock.woke.as_ref().filter(|w| w.since == since)
}

pub fn wake_seen(woke: Option<&Woke>) -> WakeSeen {
    match woke {
        None => WakeSeen::None,
        Some(w) if w.read.is_some() => WakeSeen::Read,
        Some(w) if w.delivered.is_some() => WakeSeen::Delivered,
        Some(_) => WakeSeen::Attempted,
    }
}

fn reached(clock: &TaskClock, ev: &Nudge, quiet_from: i64, at: i64, every: i64) -> bool {
    if at - quiet_from >= i64::from(ev.step) * every {
        return true;
    }
    if ev.step != 2 || at - quiet_from < every {
        return false;
    }
    match woke_for(clock, ev.since) {
        Some(woke) => woke.read.is_none() && at - woke.at >= UNREAD_MS,
        None => ev.wake == Some(WakeSeen::None),
    }
}

/// Who moves, for a nudge.
#[derive(Clone, Copy, Debug)]
pub struct Mark<'a> {
    pub seq: i64,
    pub at: i64,
    pub by: &'a str,
}

enum OnAct {
    Early,
    Clock(TaskClock),
}

fn step_on_act(
    clock: &TaskClock,
    ev: &Nudge,
    mark: Mark,
    every: i64,
    lead: Option<&str>,
) -> Option<OnAct> {
    let acts = clock.acts.as_ref()?;
    let ai = acts
        .iter()
        .position(|a| a.seq == ev.since && a.seq > clock.seq)?;
    let act = &acts[ai];
    if Some(act.name.as_str()) != lead {
        return None;
    }
    if !reached(clock, ev, act.at, mark.at, every) {
        return Some(OnAct::Early);
    }
    let stepped = if ev.step <= act.step.unwrap_or(0) {
        clock.clone()
    } else {
        let mut next = clock.clone();
        if let Some(acts) = next.acts.as_mut() {
            acts[ai].step = Some(ev.step);
        }
        next
    };
    Some(OnAct::Clock(attempted(stepped, ev, mark)))
}

fn attempted(clock: TaskClock, ev: &Nudge, mark: Mark) -> TaskClock {
    if ev.step != 1 || woke_for(&clock, ev.since).is_some() {
        return clock;
    }
    TaskClock {
        woke: Some(Woke {
            since: ev.since,
            seq: mark.seq,
            by: mark.by.to_owned(),
            at: mark.at,
            delivered: None,
            read: None,
        }),
        ..clock
    }
}

/// Who stands where, for a nudge.
pub struct NudgeWho<'a> {
    pub agent_queue: &'a dyn Fn(&str) -> bool,
    pub lead: &'a dyn Fn() -> Option<String>,
    pub stands: &'a dyn Fn(&str) -> Option<String>,
}

fn seat_of(party: &str, who: &NudgeWho) -> Option<String> {
    if party == LEAD {
        (who.lead)()
    } else {
        (who.stands)(party)
    }
}

pub fn nudge(
    view: &ClockView,
    t: &mut Task,
    ev: &Nudge,
    mark: Mark,
    who: &NudgeWho,
) -> Option<String> {
    let id = task_id(t.id);
    let at = mark.at;
    roll(view, t, at, None);
    let Some(held) = t.clock.clone() else {
        return Some(format!("{id} is already done"));
    };
    if ev.step > 0 && held.key.starts_with('?') {
        return Some(format!(
            "{id} waits on an answer to #{}: that is in Needs you, not on the clock",
            &held.key[1..]
        ));
    }
    let party = party_of_key(&held.key);
    let early = format!(
        "{id} hasn't been quiet long enough for step {} of its clock",
        ev.step
    );
    let rung = ev.step != 0;
    let unfit = || -> Option<String> {
        if rung && ev.step == 1 && Some(mark.by.to_owned()) != seat_of(&party, who) {
            return Some(format!(
                "only the daemon hosting {id}'s mover records its wake, as that seat"
            ));
        }
        let stands = wake_seen(woke_for(&held, ev.since));
        match ev.wake {
            Some(w) if rung && w != stands => Some(format!(
                "{id}'s wake stands as {}, not {}",
                wake_word(stands),
                wake_word(w)
            )),
            _ => None,
        }
    };
    if rung && party == ev.mover && held.seq != ev.since {
        let lead = if party == LEAD { (who.lead)() } else { None };
        let on_act = step_on_act(&held, ev, mark, view.quiet_ms, lead.as_deref());
        if on_act.is_some() {
            if let Some(why) = unfit() {
                return Some(why);
            }
        }
        match on_act {
            Some(OnAct::Early) => return Some(early),
            Some(OnAct::Clock(c)) => {
                t.clock = Some(c);
                return None;
            }
            None => {}
        }
    }
    let clock = if party == ev.mover && held.seq == ev.since {
        held.clone()
    } else {
        let whose = if party.is_empty() { "nobody" } else { &party };
        return Some(format!(
            "{id}'s clock moved on: it is {whose}'s since #{}",
            held.seq
        ));
    };
    if rung && member_key(&clock.key) {
        if let Some(why) = unfit() {
            return Some(why);
        }
    }
    if !rung {
        let day = ev.day.unwrap_or(0);
        if !queued_key(&clock.key) {
            return Some(format!("{id} isn't waiting in a queue"));
        }
        if !(who.agent_queue)(&party) {
            return Some(format!(
                "{id} isn't in an agent's queue: {party} is a person, or has left"
            ));
        }
        if day < 1 || at - clock.at < day * QUEUE_MS {
            return Some(format!("{id} hasn't waited that long in its queue"));
        }
        if day > clock.day.unwrap_or(0) {
            t.clock = Some(TaskClock {
                day: Some(day),
                ..clock
            });
        }
        return None;
    }
    if !member_key(&clock.key) {
        return Some(format!("{id} has no member on the clock"));
    }
    if !reached(&clock, ev, clock.at, at, view.quiet_ms) {
        return Some(early);
    }
    let stepped = if ev.step > clock.step.unwrap_or(0) {
        TaskClock {
            step: Some(ev.step),
            ..clock
        }
    } else {
        clock
    };
    t.clock = Some(attempted(stepped, ev, mark));
    None
}

fn wake_word(w: WakeSeen) -> &'static str {
    match w {
        WakeSeen::None => "none",
        WakeSeen::Attempted => "attempted",
        WakeSeen::Delivered => "delivered",
        WakeSeen::Read => "read",
    }
}

/// A `task.wake` event.
#[derive(Clone, Copy, Debug)]
pub struct Wake<'a> {
    pub mover: &'a str,
    pub since: i64,
    pub got: WakeGot,
}

pub fn wake_got(view: &ClockView, t: &mut Task, ev: Wake, mark: Mark) -> Option<String> {
    let id = task_id(t.id);
    roll(view, t, mark.at, None);
    let clock = t.clock.as_ref();
    let woke = clock
        .filter(|c| party_of_key(&c.key) == ev.mover)
        .and_then(|c| woke_for(c, ev.since));
    let (Some(clock), Some(woke)) = (clock, woke) else {
        return Some(format!("{id} has no wake attempt for that clock"));
    };
    if mark.by != woke.by {
        return Some(format!(
            "only {}, the seat that was woken, says what came of {id}'s wake",
            woke.by
        ));
    }
    let was = match ev.got {
        WakeGot::Delivered => woke.delivered,
        WakeGot::Read => woke.read,
    };
    if was.is_none() {
        let mut woke = woke.clone();
        match ev.got {
            WakeGot::Delivered => woke.delivered = Some(mark.at),
            WakeGot::Read => woke.read = Some(mark.at),
        }
        t.clock = Some(TaskClock {
            woke: Some(woke),
            ..clock.clone()
        });
    }
    None
}
