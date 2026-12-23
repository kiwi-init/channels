//! Port of packages/core/src/finished.ts: whether an agent was ended.

use crate::state::ChannelState;
use crate::state::types::{Fact, TurnMark};

pub fn ended_key(name: &str) -> String {
    format!("ended.{name}")
}

pub fn is_ended(state: &ChannelState, name: &str) -> bool {
    state
        .facts
        .get(&ended_key(name))
        .is_some_and(|f| state.members.get(name).map_or(0, |m| m.joined) <= f.ts)
}

pub fn back_after_end(ended: &Fact, last: Option<&TurnMark>, session: &str) -> bool {
    last.is_some_and(|t| t.seq > ended.seq || t.session != session)
}
