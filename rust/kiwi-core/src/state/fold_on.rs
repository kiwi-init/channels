//! Port of packages/core/src/state/fold-on.ts.
//!
//! `folded(...)`: a fold that stays open, so a batch of new messages steps on from where
//! it stopped instead of folding the whole log again. `next` answers `None` when the
//! batch can't simply step on (the caller folds again from the start).
//!
//! The TS version shares unchanged maps and objects between states (`shared`, `kept`,
//! `reused`) and, with `verify`, checks its tracked maps against a mirror (`misses`).
//! Both are about object identity in JavaScript: here every state is its own value, so
//! `misses` stays empty.

use std::sync::Arc;

use crate::state::fold::{Cursor, Finishing, MsgX};
use crate::state::types::{ChannelState, FoldBase, GuardFloor, RoomsFloor, Roster};
use crate::wire::Message;

pub struct OpenFold {
    c: Box<Cursor>,
}

impl OpenFold {
    pub fn start(
        messages: &[Message],
        roster: &Roster,
        now: i64,
        rooms_floor: Option<&RoomsFloor>,
        guard_floor: Option<&GuardFloor>,
        given: Option<&FoldBase>,
    ) -> (OpenFold, ChannelState) {
        let mut c = Box::new(Cursor::new(
            messages,
            roster,
            rooms_floor,
            guard_floor,
            given,
            true,
        ));
        let state = c.publish(now);
        (OpenFold { c }, state)
    }

    pub fn base(&self) -> Option<&FoldBase> {
        self.c.from.as_ref()
    }

    pub fn step(&mut self, batch: &[Message], at: i64) -> Option<ChannelState> {
        if !follows(&self.c, batch) || batch.iter().any(tells_what_was) {
            return None;
        }
        self.c.now = 0;
        go_on(&mut self.c, batch);
        Some(self.c.publish(at))
    }
}

/// `Folded`: the state so far, and a way to step on.
pub struct Folded {
    open: OpenFold,
    state: ChannelState,
    misses: Vec<String>,
}

impl Folded {
    pub fn state(&self) -> &ChannelState {
        &self.state
    }

    pub fn misses(&self) -> &[String] {
        &self.misses
    }

    /// `next(batch, now)`: step on through `batch`, or `None` when it can't.
    pub fn next(&mut self, batch: &[Message], at: i64) -> Option<&ChannelState> {
        if !batch.is_empty() && !more(&mut self.open.c, batch) {
            return None;
        }
        self.state = self.open.c.publish(at);
        Some(&self.state)
    }
}

/// `folded(messages, roster, now, roomsFloor, guardFloor, given, verify)`.
pub fn folded(
    messages: &[Message],
    roster: &Roster,
    now: i64,
    rooms_floor: Option<&RoomsFloor>,
    guard_floor: Option<&GuardFloor>,
    given: Option<&FoldBase>,
    _verify: bool,
) -> Folded {
    let (open, state) = OpenFold::start(messages, roster, now, rooms_floor, guard_floor, given);
    Folded {
        open,
        state,
        misses: Vec::new(),
    }
}

/// `more(batch)`: whether the batch steps on from the cursor, and if so, step it.
fn more(c: &mut Cursor, batch: &[Message]) -> bool {
    if !follows(c, batch) {
        return false;
    }
    for m in batch {
        if m.kind == "event" && (m.op() != Some("react") || m.newer.is_some()) {
            return false;
        }
        if m.permission().is_some() || m.has_perm() || m.has_settled() {
            return false;
        }
    }
    go_on(c, batch);
    true
}

fn follows(c: &Cursor, batch: &[Message]) -> bool {
    let mut top = c.head;
    batch.iter().all(|m| {
        let next = m.seq > top && !c.seen.contains(&m.seq) && !c.forward.contains(&m.seq);
        top = m.seq;
        next
    })
}

fn tells_what_was(m: &Message) -> bool {
    matches!(m.op(), Some("scope.set" | "power.set"))
}

fn go_on(c: &mut Cursor, batch: &[Message]) {
    for m in batch {
        c.seen.insert(m.seq);
        if (m.kind == "ask" || m.kind == "blocking") && m.permission().is_none() {
            c.askers.insert(m.seq, m.from.clone());
            if m.esc == Some(true) {
                c.decisions.insert(m.seq);
            }
        }
    }
    for m in batch {
        c.step(Arc::new(m.clone()));
    }
}

impl Cursor {
    /// `publish(at)`: the state now, finalized on copies so the cursor can step on.
    pub(crate) fn publish(&mut self, at: i64) -> ChannelState {
        self.now = at;
        let open_asks = self.open_asks_in(&self.members);
        let mut v = Finishing {
            own: false,
            members: self.members.clone(),
            tasks: self.tasks.clone(),
            facts: self.facts.clone(),
            leases: self.leases.clone(),
            scopes_by_key: self.scopes_by_key.clone(),
            floors: self.floors.clone(),
            role_floors: self.role_floors.clone(),
            lead: self.lead.clone(),
            guards: self.guards.clone(),
            charter: self.charter.clone(),
            hold: self.hold.clone(),
            repos: self.repos.clone(),
        };
        let the_lead = self.finalize(&mut v, at);
        self.swap_finishing(&mut v);
        let state = self.state_now(the_lead, open_asks);
        self.swap_finishing(&mut v);
        state
    }

    fn swap_finishing(&mut self, v: &mut Finishing) {
        std::mem::swap(&mut self.members, &mut v.members);
        std::mem::swap(&mut self.tasks, &mut v.tasks);
        std::mem::swap(&mut self.facts, &mut v.facts);
        std::mem::swap(&mut self.leases, &mut v.leases);
        std::mem::swap(&mut self.scopes_by_key, &mut v.scopes_by_key);
        std::mem::swap(&mut self.floors, &mut v.floors);
        std::mem::swap(&mut self.role_floors, &mut v.role_floors);
        std::mem::swap(&mut self.lead, &mut v.lead);
        std::mem::swap(&mut self.guards, &mut v.guards);
        std::mem::swap(&mut self.charter, &mut v.charter);
        std::mem::swap(&mut self.hold, &mut v.hold);
        std::mem::swap(&mut self.repos, &mut v.repos);
    }
}
