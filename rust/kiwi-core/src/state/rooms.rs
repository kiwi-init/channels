//! Port of packages/core/src/state/rooms.ts.
//!
//! `newRoomId` draws random bytes, so it stays with the caller (kiwi-core has no
//! randomness); it is not ported here.

use serde_json::Value;

use crate::js;
use crate::membership::inline_text;
use crate::room_rules::sent_here;
use crate::state::specs::spec_title_of;
use crate::state::types::{ChannelState, Room};
use crate::wire::{GENERAL_ROOM, MAX_ROOM_NAME, Message};

/// `roomOfMessage`: `m` as its seq and room.
pub fn room_of_message(state: &ChannelState, seq: i64, room: Option<&str>) -> String {
    state
        .room_of
        .get(&seq)
        .map(String::as_str)
        .or(room)
        .unwrap_or(GENERAL_ROOM)
        .to_owned()
}

pub fn message_sent_to(state: &ChannelState, m: &Message, name: &str) -> bool {
    sent_here(
        state,
        &room_of_message(state, m.seq, m.room.as_deref()),
        name,
    )
}

/// `openToAll`: everyone in the channel is sent what is said in this room.
pub fn open_to_all(state: &ChannelState, id: &str) -> bool {
    id == GENERAL_ROOM || state.rooms.get(id).is_some_and(|r| r.members.is_none())
}

pub const OUTSIDE_ROOM: &str = "from a room you are not in";

pub fn unless_outside(
    state: &ChannelState,
    messages: &[&Message],
    me: &str,
    text: String,
) -> String {
    match messages.iter().all(|m| message_sent_to(state, m, me)) {
        true => text,
        false => OUTSIDE_ROOM.to_owned(),
    }
}

/// `roomName`: a room name from anything; not a string gives "".
pub fn room_name(name: &Value) -> String {
    match name {
        Value::String(s) => inline_text(s, MAX_ROOM_NAME as i64),
        _ => String::new(),
    }
}

fn typed_room(name_or_id: &str) -> &str {
    let trimmed = js::trim(name_or_id);
    trimmed.strip_prefix('#').unwrap_or(trimmed)
}

pub fn find_room<'a>(state: &'a ChannelState, name_or_id: &str) -> Option<&'a Room> {
    let t = typed_room(name_or_id);
    let lower = js::lower(t);
    state.rooms.get(t).or_else(|| {
        state
            .rooms
            .values()
            .find(|r| r.spec.is_none() && js::lower(&r.name) == lower)
    })
}

pub fn spec_room_id(ask: i64) -> String {
    format!("spec:{ask}")
}

/// `.toLowerCase().replace(/[^a-z0-9]+/g, "-")`.
fn slugged(s: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for c in js::lower(s).chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap {
                out.push('-');
                gap = false;
            }
            out.push(c);
        } else {
            gap = true;
        }
    }
    if gap {
        out.push('-');
    }
    out
}

fn earlier_names(ask: i64, text: &str) -> Vec<String> {
    let slug = slugged(&spec_title_of(text).unwrap_or_default());
    let slug = slug.trim_matches('-');
    let slug = slug[..slug.len().min(MAX_ROOM_NAME)].trim_end_matches('-');
    if slug.is_empty() {
        return Vec::new();
    }
    let tail = format!("-{ask}");
    let keep = &slug[..slug.len().min(MAX_ROOM_NAME.saturating_sub(tail.len()))];
    vec![
        slug.to_owned(),
        format!("{}{tail}", keep.trim_end_matches('-')),
    ]
}

pub fn no_room(state: &ChannelState, name_or_id: &str) -> String {
    let lower = js::lower(typed_room(name_or_id));
    let mut asks: Vec<i64> = state
        .rooms
        .values()
        .filter_map(|r| r.spec.map(|ask| (ask, &r.name)))
        .filter(|(ask, name)| {
            **name == lower
                || state
                    .specs
                    .get(ask)
                    .is_some_and(|s| earlier_names(*ask, &s.text).contains(&lower))
        })
        .map(|(ask, _)| ask)
        .collect();
    asks.sort_unstable();
    let ids: Vec<String> = asks
        .into_iter()
        .map(|ask| format!("#{}", spec_room_id(ask)))
        .collect();
    let hint = if ids.is_empty() {
        String::new()
    } else {
        format!(". A spec's room goes by its number: {}", ids.join(", "))
    };
    format!("no room {name_or_id}: kiwi rooms lists them{hint}")
}

pub fn spec_room(ask: i64, by: &str, at: i64) -> Room {
    Room {
        id: spec_room_id(ask),
        name: format!("spec-{ask}"),
        created_by: Some(by.to_owned()),
        at,
        posters: None,
        members: None,
        dm: false,
        self_: false,
        spec: Some(ask),
        forked_from: None,
    }
}

pub fn named_by_number(mut room: Room) -> Room {
    if let Some(ask) = room.spec {
        room.name = format!("spec-{ask}");
    }
    room
}

/// What `wireRoom` puts on the wire: a spec's room by its spec, any other by its id.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WireRoom {
    pub room: Option<String>,
    pub spec: Option<i64>,
}

pub fn wire_room(state: &ChannelState, room: Option<&str>) -> WireRoom {
    let spec = room.and_then(|r| state.rooms.get(r)).and_then(|r| r.spec);
    match (spec, room) {
        (Some(spec), _) => WireRoom {
            room: None,
            spec: Some(spec),
        },
        (None, Some(room)) => WireRoom {
            room: Some(room.to_owned()),
            spec: None,
        },
        (None, None) => WireRoom::default(),
    }
}
