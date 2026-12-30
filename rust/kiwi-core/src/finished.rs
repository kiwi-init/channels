//! Port of packages/core/src/finished.ts: whether an agent was ended.

use crate::membership::inline_text;
use crate::state::ChannelState;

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

pub fn all_ended(state: &ChannelState) -> Vec<String> {
    let names = state.facts.keys().filter_map(|k| k.strip_prefix("ended."));
    names
        .filter(|name| is_ended(state, name))
        .map(str::to_owned)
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
