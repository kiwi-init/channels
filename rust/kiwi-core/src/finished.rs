//! Port of packages/core/src/finished.ts: whether an agent was ended.

use crate::membership::inline_text;
use crate::state::ChannelState;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// The note of an agent a person stopped; any other text is why it was ended.
pub const STOPPED: &str = "stopped";

pub fn ended_key(name: &str) -> String {
    format!("ended.{name}")
}

/// When the agent was ended or stopped, unless it joined again since.
pub fn ended_at(state: &ChannelState, name: &str) -> Option<i64> {
    let at = state.facts.get(&ended_key(name))?.ts;
    let joined = state.members.get(name).map_or(0, |m| m.joined);
    (joined <= at).then_some(at)
}

pub fn is_ended(state: &ChannelState, name: &str) -> bool {
    ended_at(state, name).is_some()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct End {
    pub seq: i64,
    pub at: i64,
    pub joined: i64,
}

impl End {
    pub fn is_surely_after(&self, moment: i64, now: i64) -> bool {
        let settled = self.at < now - DOUBT_LASTS_MS;
        let doubt = if settled { 0 } else { CLOCKS_DIFFER_MS };
        moment <= self.at - doubt
    }
}

pub type Ends = BTreeMap<String, End>;

pub const CLOCKS_DIFFER_MS: i64 = 5 * 60_000;

pub const DOUBT_LASTS_MS: i64 = 60 * 60_000;

pub fn all_ended(state: &ChannelState) -> Ends {
    let facts = state.facts.iter();
    facts
        .filter_map(|(key, fact)| {
            let name = key.strip_prefix("ended.")?;
            let at = ended_at(state, name)?;
            let joined = state.members.get(name).map_or(0, |m| m.joined);
            let seq = fact.seq;
            Some((name.to_owned(), End { seq, at, joined }))
        })
        .collect()
}

/// `endWords`: what status says of an agent that was stopped or ended.
pub fn end_words(state: &ChannelState, name: &str) -> Option<String> {
    ended_at(state, name)?;
    let why = &state.facts.get(&ended_key(name))?.value;
    Some(if why == STOPPED {
        STOPPED.to_owned()
    } else {
        format!("ended: {}", inline_text(why, 200))
    })
}
