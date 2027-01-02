//! Port of packages/core/src/state/outside.ts.

use crate::room_rules::sent_to;
use crate::state::asks::AskLookup;
use crate::state::places::{event_number, surely_in};
use crate::state::types::{ChannelState, Room};
use crate::wire::{GENERAL_ROOM, Message};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Seen {
    Shown,
    Hidden,
    Unsure,
}

pub struct Outside<'a> {
    state: &'a ChannelState,
    look: AskLookup<'a>,
    me: Option<&'a str>,
    since: Option<i64>,
}

pub fn elsewhere(what: &str) -> String {
    format!("{what} is in a direct conversation you aren't part of, so it isn't shown here")
}

pub fn unplaced(what: &str) -> String {
    format!(
        "Kiwi no longer knows which conversation {what} belongs to. It may be a direct one you aren't part of, so it isn't shown here"
    )
}

pub fn left_out(lines: usize) -> Option<String> {
    let (are, belong) = match lines {
        0 => return None,
        1 => ("1 line is".to_owned(), "it belongs"),
        n => (format!("{n} lines are"), "they belong"),
    };
    Some(format!(
        "{are} left out: Kiwi no longer knows which conversation {belong} to. It may be a direct one you aren't part of."
    ))
}

pub fn answering(key: &str) -> Option<i64> {
    let digits = key.strip_prefix("answering #")?;
    let number = digits.bytes().all(|b| b.is_ascii_digit());
    number.then(|| digits.parse().ok())?
}

impl<'a> Outside<'a> {
    pub fn of(state: &'a ChannelState, look: AskLookup<'a>, me: Option<&'a str>) -> Self {
        let mut outside = Outside {
            state,
            look,
            me,
            since: None,
        };
        let shut = state.rooms.values().filter(|r| outside.shuts(r));
        outside.since = shut.map(|r| r.at).min();
        outside
    }

    fn shuts(&self, room: &Room) -> bool {
        let inside = |me| sent_to(Some(room), me, &self.state.members);
        room.dm && !self.me.is_some_and(inside)
    }

    pub fn hides_room(&self, id: &str) -> bool {
        self.state.rooms.get(id).is_some_and(|r| self.shuts(r))
    }

    fn at(&self, seq: i64) -> Option<String> {
        if let Some(room) = self.look.room_at(seq) {
            return Some(room.clone());
        }
        let known = self.look.holds(seq) || self.state.tasks.contains_key(&seq);
        (known && !self.look.is_lost(seq)).then(|| GENERAL_ROOM.to_owned())
    }

    fn room_of(&self, m: &Message) -> Option<String> {
        let said = |key: &str| m.ev.as_ref()?.get(key)?.as_str();
        match m.op() {
            Some("react" | "msg.edit" | "msg.delete") => self.at(event_number(m, "seq")?),
            Some("ask.name" | "ask.close") => self.at(event_number(m, "ask")?),
            Some("room.create" | "room.members" | "room.rename" | "room.leave" | "room.seal") => {
                said("id").map(str::to_owned)
            }
            Some("room.msg") => said("room").map(str::to_owned),
            Some("fact.set" | "fact.del") => match said("key").and_then(answering) {
                Some(seq) => self.at(seq),
                None => Some(GENERAL_ROOM.to_owned()),
            },
            _ => surely_in(self.state, &self.look, m),
        }
    }

    fn sees(&self, m: &Message) -> Seen {
        let Some(since) = self.since else {
            return Seen::Shown;
        };
        match self.room_of(m) {
            Some(id) if self.hides_room(&id) => Seen::Hidden,
            Some(id) if id == GENERAL_ROOM || self.state.rooms.contains_key(&id) => Seen::Shown,
            _ if m.rts.unwrap_or(m.ts) < since => Seen::Shown,
            _ => Seen::Unsure,
        }
    }

    pub fn hides(&self, m: &Message) -> bool {
        self.sees(m) != Seen::Shown
    }

    pub fn surely_hides(&self, m: &Message) -> bool {
        self.sees(m) == Seen::Hidden
    }

    pub fn unsure(&self, m: &Message) -> bool {
        self.sees(m) == Seen::Unsure
    }

    pub fn why_hidden(&self, m: &Message) -> Option<String> {
        let what = format!("#{}", m.seq);
        match self.sees(m) {
            Seen::Shown => None,
            Seen::Hidden => Some(elsewhere(&what)),
            Seen::Unsure => Some(unplaced(&what)),
        }
    }

    pub fn hides_fact(&self, key: &str) -> bool {
        let room = answering(key).and_then(|seq| self.at(seq));
        room.is_some_and(|id| self.hides_room(&id))
    }
}

pub fn without_direct(state: &mut ChannelState) {
    let direct: Vec<Room> = state.rooms.values().filter(|r| r.dm).cloned().collect();
    for mut room in direct {
        room.members = Some(Vec::new());
        state.rooms.insert(room.id.clone(), room);
    }
}
