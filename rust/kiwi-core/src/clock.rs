//! Port of packages/core/src/clock.ts: a task's clock as status reads it (`clockOf`,
//! `quietText`), and the nudges that are due now (`nudgesDue`). The refusal check
//! (`nudgeRefusal`) and `skipsDue` stay in TS for now.

use crate::membership::inline_text;
use crate::mover::{Mover, channel_owner, mover_of};
use crate::state::clocks::{
    ClockView, QUEUE_MS, act_of, member_key, party_of_key, queued_key, rolled, woke_for,
};
use crate::state::people::is_person;
use crate::state::types::{ChannelState, Task, Woke};
use crate::steps::span_text;
use crate::wire::TaskState;

/// `Clock`: whose move a task waits on, since when, and how far the nudges went.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Clock {
    pub mover: String,
    pub party: String,
    pub epoch: i64,
    pub since: i64,
    pub quiet: i64,
    pub paged: bool,
    pub step: u8,
    pub woke: Option<Woke>,
}

/// `clockOf`: task `t`'s clock at `now`, when a member has the move.
pub fn clock_of(state: &ChannelState, t: &Task, now: i64) -> Option<Clock> {
    let c = rolled(&ClockView::of(state), t, now, None);
    let mover = mover_of(state, t, now);
    let (Some(c), Some(Mover::Member(mover))) = (c, mover) else {
        return None;
    };
    let member = state.members.get(&mover.name);
    let paged = member_key(&c.key) && member.is_some_and(|m| !is_person(m));
    let own = act_of(&c, &mover.name);
    let (seq, at) = own.map_or((c.seq, c.at), |a| (a.seq, a.at));
    let woke = woke_for(&c, seq).cloned();
    Some(Clock {
        party: party_of_key(&c.key),
        epoch: seq,
        since: at,
        quiet: (now - at).max(0),
        paged,
        step: own.map_or(c.step.unwrap_or(0), |a| a.step),
        woke,
        mover: mover.name,
    })
}

/// `DUE_WORDS`.
const DUE_WORDS: [&str; 4] = [
    "a wake is due",
    "",
    "told to the lead",
    "in the owner's Needs you",
];

fn wake_text(woke: Option<&Woke>, now: i64) -> String {
    let Some(woke) = woke else {
        return "no wake attempted".to_owned();
    };
    format!(
        "wake attempted {} ago, {}, {}",
        span_text((now - woke.at).max(0)),
        if woke.delivered.is_none() {
            "not delivered"
        } else {
            "delivered"
        },
        if woke.read.is_none() {
            "not read"
        } else {
            "read"
        }
    )
}

/// `quietText`: "quiet 2h with win (…)", once a paged clock has been quiet `every` ms.
pub fn quiet_text(clock: &Clock, every: i64) -> Option<String> {
    if !clock.paged || clock.quiet < every {
        return None;
    }
    let told = if clock.step == 0 && clock.woke.is_none() {
        DUE_WORDS[0].to_owned()
    } else {
        [
            DUE_WORDS
                .get(clock.step as usize)
                .copied()
                .unwrap_or("")
                .to_owned(),
            wake_text(clock.woke.as_ref(), clock.since + clock.quiet),
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("; ")
    };
    Some(format!(
        "quiet {} with {} ({told})",
        span_text(clock.quiet),
        inline_text(&clock.mover, 40)
    ))
}

/// `NudgeDue`: a nudge the clock says is due now, and whose move it is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NudgeDue {
    pub task: i64,
    pub mover: String,
    pub since: i64,
    pub step: u8,
    pub day: Option<i64>,
    pub waited: Option<String>,
    pub to: Option<String>,
}

fn leader_here(state: &ChannelState) -> Option<String> {
    let lead = state.lead.as_ref()?;
    state
        .members
        .get(lead)
        .is_some_and(|m| m.active)
        .then(|| lead.clone())
}

fn nudge_target(state: &ChannelState, mover: &str, step: u8) -> Option<String> {
    if step == 1 {
        return Some(mover.to_string());
    }
    match leader_here(state) {
        Some(lead) if step == 2 && lead != mover => Some(lead),
        _ => channel_owner(state),
    }
}

fn ladder_step(quiet: i64, every: i64) -> u8 {
    if quiet >= 3 * every {
        3
    } else if quiet >= 2 * every {
        2
    } else if quiet >= every {
        1
    } else {
        0
    }
}

fn quiet_due(state: &ChannelState, t: &Task, now: i64, every: i64) -> Option<NudgeDue> {
    let clock = clock_of(state, t, now)?;
    if !clock.paged {
        return None;
    }
    let step = ladder_step(clock.quiet, every);
    if step == 0 || clock.step >= step {
        return None;
    }
    if step == 1 && clock.woke.is_some() {
        return None;
    }
    let waited = t
        .wait
        .as_ref()
        .filter(|w| clock.step == 0 && w.until == Some(clock.since))
        .map(|w| w.reason.clone());
    Some(NudgeDue {
        task: t.id,
        mover: clock.party,
        since: clock.epoch,
        step,
        day: None,
        waited,
        to: nudge_target(state, &clock.mover, step),
    })
}

fn queue_due(state: &ChannelState, now: i64) -> Vec<NudgeDue> {
    let view = ClockView::of(state);
    let mut oldest: Vec<(String, i64, i64, i64, i64)> = Vec::new();
    for t in state.tasks.values() {
        let Some(c) = (t.state == TaskState::Todo)
            .then(|| rolled(&view, t, now, None))
            .flatten()
        else {
            continue;
        };
        if !queued_key(&c.key) {
            continue;
        }
        let owner = party_of_key(&c.key);
        let Some(who) = state.members.get(&owner) else {
            continue;
        };
        if !who.active || is_person(who) {
            continue;
        }
        let entry = (owner.clone(), t.id, c.seq, c.at, c.day.unwrap_or(0));
        if let Some(first) = oldest.iter_mut().find(|e| e.0 == owner) {
            if t.id < first.1 {
                *first = entry;
            }
        } else {
            oldest.push(entry);
        }
    }
    oldest
        .into_iter()
        .filter_map(|(owner, task, seq, at, day_before)| {
            let day = (now - at).div_euclid(QUEUE_MS);
            (day >= 1 && day > day_before).then(|| NudgeDue {
                task,
                mover: owner,
                since: seq,
                step: 0,
                day: Some(day),
                waited: None,
                to: leader_here(state).or_else(|| channel_owner(state)),
            })
        })
        .collect()
}

/// `nudgesDue(state, now)`: the open tasks' quiet nudges, then the queued tasks' daily nudges.
pub fn nudges_due(state: &ChannelState, now: i64) -> Vec<NudgeDue> {
    let every = state.quiet_ms;
    let mut out: Vec<NudgeDue> = state
        .tasks
        .values()
        .filter(|t| t.state != TaskState::Done && t.archived != Some(true))
        .filter_map(|t| quiet_due(state, t, now, every))
        .collect();
    out.extend(queue_due(state, now));
    out
}
