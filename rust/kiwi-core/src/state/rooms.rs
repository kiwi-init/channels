//! Port of packages/core/src/state/rooms.ts.
//!
//! `newRoomId` draws random bytes, so it stays with the caller (kiwi-core has no
//! randomness); it is not ported here.

use serde_json::Value;

use crate::js;
use crate::membership::inline_text;
use crate::serde_util::OMap;
use crate::state::specs::spec_title;
use crate::state::types::{AskHead, ChannelState, Room};
use crate::wire::{GENERAL_ROOM, MAX_ROOM_NAME};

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

/// `roomName`: a room name from anything; not a string gives "".
pub fn room_name(name: &Value) -> String {
    match name {
        Value::String(s) => inline_text(s, MAX_ROOM_NAME as i64),
        _ => String::new(),
    }
}

pub fn find_room<'a>(state: &'a ChannelState, name_or_id: &str) -> Option<&'a Room> {
    let trimmed = js::trim(name_or_id);
    let t = trimmed.strip_prefix('#').unwrap_or(trimmed);
    let lower = js::lower(t);
    let named: Vec<&Room> = state
        .rooms
        .values()
        .filter(|r| js::lower(&r.name) == lower)
        .collect();
    state
        .rooms
        .get(t)
        .or_else(|| named.iter().find(|r| r.spec.is_none()).copied())
        .or_else(|| named.first().copied())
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

pub fn without_deleted_name(mut room: Room, deleted: &OMap<i64, i64>) -> Room {
    if let Some(ask) = room.spec.filter(|ask| deleted.contains_key(ask)) {
        room.name = format!("spec-{ask}");
    }
    room
}

/// `specRoom`: the room a spec's talk goes in. `spec` as its ask and text.
pub fn spec_room(
    rooms: &OMap<String, Room>,
    ask: i64,
    text: &str,
    head: Option<&AskHead>,
    by: &str,
    at: i64,
) -> Room {
    let id = spec_room_id(ask);
    let slug = slugged(&spec_title(ask, text, head));
    let slug = slug.trim_matches('-');
    let slug = &slug[..slug.len().min(MAX_ROOM_NAME)];
    let slug = slug.trim_end_matches('-');
    let slug = if slug.is_empty() {
        format!("spec-{ask}")
    } else {
        slug.to_owned()
    };
    let taken = |name: &str| {
        rooms
            .values()
            .any(|r| r.members.is_none() && js::lower(&r.name) == name)
    };
    let tail = format!("-{ask}");
    let name = if taken(&slug) {
        let keep = &slug[..slug.len().min(MAX_ROOM_NAME.saturating_sub(tail.len()))];
        format!("{}{tail}", keep.trim_end_matches('-'))
    } else {
        slug
    };
    Room {
        id,
        name,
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
