//! Port of packages/core/src/finished.ts: whether an agent was ended.

use crate::state::ChannelState;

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
