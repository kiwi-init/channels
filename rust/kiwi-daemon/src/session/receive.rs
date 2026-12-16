//! From an opened envelope to the message a session keeps: history.ts decrypt, settle
//! and unseal. What a payload means (well-formed, the message it becomes, a seal's
//! proof, a letter's opening) is kiwi-core's; this holds the per-session bookkeeping
//! around it: the private-room cache, and the seqs that were malformed or hidden.

use super::history::Opened;
use kiwi_core::private_room::{self, MemberRoom, RoomCache};
use kiwi_core::room_rules::RoomLetter;
use kiwi_core::wire::{self, Message, SealedMark};
use serde_json::Value;
use std::collections::BTreeSet;

/// One session's reading state (ChannelCore's roomKeys, memberRooms, malformed, hidden).
pub struct Reader {
    pub me: String,
    pub rooms: RoomCache,
    /// Seqs whose payload opened but wasn't a well-formed message.
    pub malformed: BTreeSet<i64>,
    /// Seqs in a private room this seat can't open.
    pub hidden: BTreeSet<i64>,
}

impl Reader {
    /// A reader for `room_id` as `me`, opening private rooms with `xsk` when held.
    pub fn new(room_id: &str, me: &str, xsk: Option<&str>) -> Reader {
        let mut rooms = RoomCache::new(room_id, xsk);
        rooms.member_rooms = Some(Default::default());
        rooms.public_rooms = Some(Default::default());
        Reader {
            me: me.to_string(),
            rooms,
            malformed: BTreeSet::new(),
            hidden: BTreeSet::new(),
        }
    }

    fn opens_rooms(&self) -> bool {
        self.rooms.xsk.is_some()
    }

    /// decrypt: an opened envelope as a message, or None (malformed, hidden, forged).
    pub fn message(&mut self, o: &Opened) -> Option<Message> {
        let Some(m) = wire::receive(&o.payload, o.seq, o.rts, o.sig_ok, o.occ.as_deref()) else {
            self.malformed.insert(o.seq);
            return None;
        };
        self.unseal(m)
    }

    /// settle: a message as the room cache sees it, learning rooms and seals.
    pub fn settle(&mut self, m: &Message) -> Message {
        self.learn_room(m);
        if m.op() != Some("room.seal") || !self.opens_rooms() {
            return m.clone();
        }
        private_room::settle_seal(&mut self.rooms, m)
    }

    /// unseal: a `room.msg` letter opened with its room key; anything else as is.
    fn unseal(&mut self, m: Message) -> Option<Message> {
        if m.op() != Some("room.msg") {
            return Some(m);
        }
        let letter: Option<RoomLetter> =
            m.ev.as_ref()
                .and_then(|ev| serde_json::from_value(ev.clone()).ok());
        let key = letter.as_ref().and_then(|l| {
            self.rooms
                .room_keys
                .get(&format!("{}/{}", l.room, l.n))
                .filter(|_| self.opens_rooms())
                .cloned()
        });
        let (Some(letter), Some(key)) = (letter, key) else {
            self.hidden.insert(m.seq);
            return None;
        };
        let inner = private_room::open_letter(&self.rooms.room_id, &letter, &key);
        let Some(inner) = inner.filter(wire::well_formed) else {
            self.malformed.insert(m.seq);
            return None;
        };
        if inner.get("from").and_then(Value::as_str) != Some(m.from.as_str()) {
            return None;
        }
        let sig_ok = kiwi_proto::identity::verify(&inner);
        let mut opened = wire::received(
            inner.as_object()?,
            m.seq,
            Some(m.rts.unwrap_or(m.ts)),
            sig_ok,
            m.rocc.as_deref(),
        )
        .ok()?;
        if opened.pk != m.pk {
            return None;
        }
        opened.room = Some(letter.room.clone());
        opened.sealed = Some(SealedMark {
            room: letter.room,
            n: letter.n,
        });
        Some(opened)
    }

    /// core.ts learnRoom: which rooms are public and which are members-only.
    fn learn_room(&mut self, m: &Message) {
        let Some(ev) = m.ev.as_ref() else { return };
        let op = ev.get("op").and_then(Value::as_str);
        let Some(id) = ev.get("id").and_then(Value::as_str).map(str::to_string) else {
            return;
        };
        let members = ev.get("members").filter(|v| !v.is_null());
        let member_rooms = self.rooms.member_rooms.get_or_insert_with(Default::default);
        match (op, members) {
            (Some("room.create"), None) => {
                self.rooms
                    .public_rooms
                    .get_or_insert_with(Default::default)
                    .insert(id);
            }
            (Some("room.create" | "room.members"), Some(list)) => {
                let Ok(members) = serde_json::from_value(list.clone()) else {
                    return;
                };
                let had = member_rooms.get(&id);
                let was = if op == Some("room.members") {
                    had
                } else {
                    None
                };
                let flag = |k: &str| ev.get(k).and_then(Value::as_bool).filter(|b| *b);
                let (dm, self_) = match was {
                    Some(w) => (w.dm, w.self_),
                    None => (flag("dm"), flag("self")),
                };
                member_rooms.insert(id, MemberRoom { members, dm, self_ });
            }
            (Some("room.leave"), _) if m.from == self.me => {
                member_rooms.shift_remove(&id);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn opened(id: &kiwi_proto::Identity, seq: i64, p: Value) -> Opened {
        let signed = Value::Object(id.sign(p.as_object().unwrap()).unwrap());
        Opened {
            seq,
            rts: 1000 + seq,
            occ: None,
            sig_ok: kiwi_proto::identity::verify(&signed),
            payload: signed,
        }
    }

    #[test]
    fn a_message_reads_and_a_malformed_one_is_noted() {
        let id = kiwi_proto::Identity::generate("wren");
        let mut r = Reader::new("ROOM", "wren", None);
        let m = r
            .message(&opened(
                &id,
                4,
                json!({"v": 1, "id": "a", "from": "wren", "kind": "msg", "body": "hi", "ts": 5}),
            ))
            .unwrap();
        assert_eq!((m.seq, m.body.as_str(), m.sig_ok), (4, "hi", true));
        assert!(
            r.message(&opened(&id, 5, json!({"v": 1, "kind": 7})))
                .is_none()
        );
        assert!(r.malformed.contains(&5));
    }

    #[test]
    fn a_letter_without_its_room_key_is_hidden() {
        let id = kiwi_proto::Identity::generate("wren");
        let mut r = Reader::new("ROOM", "wren", Some("x"));
        let ev = json!({"op": "room.msg", "room": "r1", "n": 1, "iv": "AAAA", "ct": "AAAA"});
        let got = r.message(&opened(
            &id,
            9,
            json!({"v": 1, "id": "b", "from": "wren", "kind": "event", "body": "", "ts": 5, "ev": ev}),
        ));
        assert!(got.is_none());
        assert!(r.hidden.contains(&9) || r.malformed.contains(&9));
    }

    #[test]
    fn rooms_are_learned() {
        let id = kiwi_proto::Identity::generate("wren");
        let mut r = Reader::new("ROOM", "wren", None);
        let m = |seq, ev: Value| {
            let o = opened(
                &id,
                seq,
                json!({"v": 1, "id": format!("m{seq}"), "from": "wren", "kind": "event", "body": "", "ts": 5, "ev": ev}),
            );
            wire::receive(&o.payload, o.seq, o.rts, o.sig_ok, None)
        };
        {
            let pub_room = m(1, json!({"op": "room.create", "id": "r1", "name": "ops"}))
                .expect("a room.create reads");
            r.settle(&pub_room);
            assert!(r.rooms.public_rooms.as_ref().unwrap().contains("r1"));
        }
    }
}
