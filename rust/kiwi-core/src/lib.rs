//! kiwi-core: channel state and the rules on it. Pure: it folds kiwi-proto events into
//! `ChannelState` and answers questions about it. No I/O, no clocks (callers pass `now`),
//! no randomness. Checked against vectors TypeScript writes from the same fixtures.
//!
//! Owner: the core thread. Contract: see rust/README.md.

pub mod checkpoint_schedule;
pub mod js;
pub mod schedules;

use kiwi_proto::wire::{Event, Handle};
use std::collections::BTreeMap;

/// Everything kiwi knows about one channel, folded from its events.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ChannelState {
    /// The last event folded in.
    pub seq: u64,
    pub lead: Option<Handle>,
    pub members: BTreeMap<Handle, serde_json::Value>,
}

impl ChannelState {
    /// Fold one event in. Events must arrive in `seq` order; an older one is ignored.
    pub fn apply(&mut self, event: &Event) {
        if event.seq <= self.seq && self.seq != 0 {
            return;
        }
        self.seq = event.seq;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folding_skips_events_already_seen() {
        let ev = |seq| Event {
            seq,
            from: Handle("a".into()),
            at: 0,
            op: "msg".into(),
            body: Default::default(),
        };
        let mut s = ChannelState::default();
        s.apply(&ev(2));
        s.apply(&ev(1));
        assert_eq!(s.seq, 2);
    }
}
