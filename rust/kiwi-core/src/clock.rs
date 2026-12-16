//! Port of packages/core/src/clock.ts: a task's clock as status reads it (`clockOf`,
//! `quietText`). The nudge ladder in that file (`nudgeRefusal`, `nudgesDue`, `skipsDue`)
//! stays in TS for now.

use crate::membership::inline_text;
use crate::mover::{Mover, mover_of};
use crate::state::clocks::{ClockView, act_of, member_key, party_of_key, rolled, woke_for};
use crate::state::people::is_person;
use crate::state::types::{ChannelState, Task, Woke};
use crate::steps::span_text;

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
