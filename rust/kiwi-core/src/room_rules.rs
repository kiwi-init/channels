//! Port of packages/core/src/room-rules.ts.
//!
//! Who's in a sealed room, whose seats are one person's, and who a room's messages
//! reach.

use indexmap::{IndexMap, IndexSet};

use crate::serde_util::OMap;
use crate::state::types::{ChannelState, Member, MemberKind, Room, SecretRoom};
use crate::wire::{GENERAL_ROOM, Message};
pub use crate::wire::{RoomMember, RoomMeta, RoomSeal};

pub const MAX_ROOM_MEMBERS: usize = 200;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RoomLetter {
    pub room: String,
    pub n: i64,
    pub iv: String,
    pub ct: String,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RoomNow {
    pub n: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<RoomMeta>,
}

/// A seat, as the room rules read one. `Member` is one; tests and callers with less
/// can implement it on their own shapes.
pub trait Seat {
    fn name(&self) -> &str;
    fn pk(&self) -> &str;
    /// "human", "agent", "computer", or none.
    fn kind(&self) -> Option<&str>;
    fn owner(&self) -> bool;
    fn active(&self) -> bool;
    fn sponsor_user(&self) -> Option<&str>;
    fn sponsor_handle(&self) -> Option<&str>;
}

impl Seat for Member {
    fn name(&self) -> &str {
        &self.name
    }
    fn pk(&self) -> &str {
        &self.pk
    }
    fn kind(&self) -> Option<&str> {
        self.kind.map(MemberKind::as_str)
    }
    fn owner(&self) -> bool {
        self.owner
    }
    fn active(&self) -> bool {
        self.active
    }
    fn sponsor_user(&self) -> Option<&str> {
        self.sponsor.as_ref().map(|s| s.user.as_str())
    }
    fn sponsor_handle(&self) -> Option<&str> {
        self.sponsor.as_ref().and_then(|s| s.handle.as_deref())
    }
}

/// JavaScript truthiness of an optional string.
fn truthy(s: Option<&str>) -> Option<&str> {
    s.filter(|s| !s.is_empty())
}

pub fn is_person<S: Seat + ?Sized>(s: &S) -> bool {
    s.owner() || s.kind() == Some("human")
}

/// "person:USER" for a person whose seat (or the device seat beside the owner's) names
/// their user, else "seat:PK".
pub fn person_of<S: Seat>(s: &S, seats: &[&S]) -> String {
    if !is_person(s) {
        return format!("seat:{}", s.pk());
    }
    if let Some(user) = truthy(s.sponsor_user()) {
        return format!("person:{user}");
    }
    let device = if s.owner() {
        seats.iter().find(|x| {
            !x.owner()
                && x.kind() == Some("human")
                && truthy(x.sponsor_user()).is_some()
                && x.sponsor_handle() == Some(s.name())
        })
    } else {
        None
    };
    match device.and_then(|d| truthy(d.sponsor_user())) {
        Some(user) => format!("person:{user}"),
        None => format!("seat:{}", s.pk()),
    }
}

fn root_name<'a, S: Seat>(s: &'a S, seats: &[&'a S]) -> &'a str {
    let handle = if is_person(s) {
        s.sponsor_handle()
    } else {
        None
    };
    let handle = match truthy(handle) {
        Some(h) if h != s.name() => h,
        _ => return s.name(),
    };
    let base = seats.iter().find(|x| x.name() == handle);
    let person = person_of(s, seats);
    match base {
        Some(base) if person.starts_with("person:") && person_of(*base, seats) == person => handle,
        _ => s.name(),
    }
}

fn seats_of<S: Seat>(members: &OMap<String, S>) -> Vec<&S> {
    members.values().collect()
}

/// The name a member's seats all go by: a person's device seat roots at the seat their
/// handle names, when both carry the same person.
pub fn root_of<S: Seat>(name: &str, members: &OMap<String, S>) -> String {
    match members.get(name) {
        Some(seat) => root_name(seat, &seats_of(members)).to_string(),
        None => name.to_string(),
    }
}

/// Whether a seal that drops members is one where only the people leaving left.
pub fn leave_seal<S: Seat>(
    known: Option<&SecretRoom>,
    opened: &RoomMeta,
    n: i64,
    members: &OMap<String, S>,
) -> bool {
    let Some(known) = known else { return false };
    let Some(meta) = &known.meta else {
        return false;
    };
    let leaving = match &known.leaving {
        Some(l) if !l.is_empty() => l,
        _ => return false,
    };
    let yes = |b: Option<bool>| b == Some(true);
    if yes(meta.dm) || yes(meta.self_) || yes(opened.dm) || yes(opened.self_) {
        return false;
    }
    if n != known.n + 1 || opened.name != meta.name {
        return false;
    }
    let staying: Vec<&RoomMember> = meta
        .members
        .iter()
        .filter(|m| !leaving.contains(&root_of(&m.name, members)))
        .collect();
    if staying.len() == meta.members.len() || staying.len() != opened.members.len() {
        return false;
    }
    staying.iter().all(|m| {
        opened
            .members
            .iter()
            .any(|o| o.name == m.name && o.pk == m.pk)
    })
}

/// Whether a room's members are two people, one of them the sender.
pub fn dm_pair<S: Seat>(
    members_of_room: &[RoomMember],
    sender: &str,
    members: &OMap<String, S>,
) -> bool {
    let seats = seats_of(members);
    let mut people: IndexSet<&str> = IndexSet::new();
    for m in members_of_room {
        let Some(seat) = members.get(&m.name) else {
            return false;
        };
        if seat.pk() != m.pk || !is_person(seat) {
            return false;
        }
        people.insert(root_name(seat, &seats));
    }
    people.len() == 2 && people.contains(root_of(sender, members).as_str())
}

/// Whether every member of a room is one of the sender's own seats.
pub fn self_only<S: Seat>(
    members_of_room: &[RoomMember],
    sender: &str,
    members: &OMap<String, S>,
) -> bool {
    let seats = seats_of(members);
    let mine = root_of(sender, members);
    !members_of_room.is_empty()
        && members_of_room.iter().all(|m| match members.get(&m.name) {
            Some(seat) => seat.pk() == m.pk && is_person(seat) && root_name(seat, &seats) == mine,
            None => false,
        })
}

/// The picked members plus every active seat of the same people.
pub fn with_seats<P: Clone, S: Seat>(
    seats: &[S],
    picked: &[P],
    pk_of: impl Fn(&P) -> &str,
    pick_of: impl Fn(&S) -> P,
) -> Vec<P> {
    let refs: Vec<&S> = seats.iter().collect();
    let mut by_pk: IndexMap<&str, &S> = IndexMap::new();
    for s in seats {
        by_pk.insert(s.pk(), s);
    }
    let people: IndexSet<String> = picked
        .iter()
        .map(|p| match by_pk.get(pk_of(p)) {
            Some(s) => person_of(*s, &refs),
            None => format!("seat:{}", pk_of(p)),
        })
        .collect();
    let mut out: IndexMap<String, P> = IndexMap::new();
    for p in picked {
        out.insert(pk_of(p).to_string(), p.clone());
    }
    for s in seats {
        if s.active()
            && is_person(s)
            && people.contains(&person_of(s, &refs))
            && !out.contains_key(s.pk())
        {
            out.insert(s.pk().to_string(), pick_of(s));
        }
    }
    out.into_values().collect()
}

/// Whether a message in `room` reaches `name`: a room with no member list reaches everyone.
pub fn sent_to<S: Seat>(room: Option<&Room>, name: &str, members: &OMap<String, S>) -> bool {
    let Some(room) = room else { return false };
    match &room.members {
        None => true,
        Some(list) => list
            .iter()
            .any(|m| m.name == name || root_of(&m.name, members) == root_of(name, members)),
    }
}

pub fn sent_here(state: &ChannelState, room: &str, name: &str) -> bool {
    sent_to(state.rooms.get(room), name, &state.members)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shut {
    Unknown,
    Members,
    Own,
}

impl Shut {
    pub fn why(self, room: &str) -> String {
        match self {
            Shut::Unknown => format!("no room {room}"),
            Shut::Members => "only its members post in a members-only room".to_owned(),
            Shut::Own => "a person's own room carries no messages".to_owned(),
        }
    }
}

pub fn shut_to<S: Seat>(
    rooms: &OMap<String, Room>,
    id: &str,
    name: &str,
    members: &OMap<String, S>,
) -> Option<Shut> {
    let Some(room) = rooms.get(id) else {
        return Some(Shut::Unknown);
    };
    if id != GENERAL_ROOM && !sent_to(Some(room), name, members) {
        return Some(Shut::Members);
    }
    room.self_.then_some(Shut::Own)
}

pub fn in_room(members_of_room: &[RoomMember], name: &str, pk: Option<&str>) -> bool {
    match pk {
        Some(pk) if !pk.is_empty() => members_of_room.iter().any(|m| m.name == name && m.pk == pk),
        _ => false,
    }
}

/// The messages as anyone may see them: sealed ones left out, and what opening a room
/// learned taken off the rest.
pub fn public_view(messages: &[Message]) -> Vec<Message> {
    messages
        .iter()
        .filter(|m| m.sealed.is_none())
        .map(|m| {
            if m.opened.is_some() || m.proven.is_some() {
                let mut m = m.clone();
                m.opened = None;
                m.proven = None;
                m
            } else {
                m.clone()
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    //! Ported from test/dm-devices.test.ts (rootOf) and written from room-rules.ts.
    use super::*;

    #[derive(Clone, Debug, Default)]
    pub(crate) struct S {
        pub name: String,
        pub pk: String,
        pub kind: Option<&'static str>,
        pub owner: bool,
        pub active: bool,
        pub user: Option<&'static str>,
        pub handle: Option<&'static str>,
    }
    impl Seat for S {
        fn name(&self) -> &str {
            &self.name
        }
        fn pk(&self) -> &str {
            &self.pk
        }
        fn kind(&self) -> Option<&str> {
            self.kind
        }
        fn owner(&self) -> bool {
            self.owner
        }
        fn active(&self) -> bool {
            self.active
        }
        fn sponsor_user(&self) -> Option<&str> {
            self.user
        }
        fn sponsor_handle(&self) -> Option<&str> {
            self.handle
        }
    }

    fn seat(name: &str) -> S {
        S {
            name: name.into(),
            pk: format!("pk-{name}"),
            kind: Some("human"),
            active: true,
            ..S::default()
        }
    }
    fn sponsored(name: &str, user: &'static str, handle: &'static str) -> S {
        S {
            user: Some(user),
            handle: Some(handle),
            ..seat(name)
        }
    }
    fn map(seats: Vec<S>) -> OMap<String, S> {
        seats.into_iter().map(|s| (s.name.clone(), s)).collect()
    }
    fn rm(name: &str) -> RoomMember {
        RoomMember {
            name: name.into(),
            pk: format!("pk-{name}"),
        }
    }

    #[test]
    fn a_device_seat_belongs_to_the_seat_its_record_names_only_with_the_same_person() {
        let members = map(vec![
            S {
                owner: true,
                ..seat("jow")
            },
            sponsored("jow-2", "p-jow", "jow"),
            sponsored("tia", "p-tia", "tia"),
            sponsored("tia-2", "p-tia", "tia"),
        ]);
        let roots: Vec<_> = ["jow", "jow-2", "tia", "tia-2"]
            .iter()
            .map(|n| root_of(n, &members))
            .collect();
        assert_eq!(roots, ["jow", "jow", "tia", "tia"]);
        assert_eq!(root_of("nobody", &members), "nobody");
    }

    #[test]
    fn a_colliding_handle_stays_itself_and_an_agent_never_folds_into_its_person() {
        let members = map(vec![
            sponsored("tia", "p-tia", "tia"),
            sponsored("eve", "p-eve", "tia"),
            S {
                kind: Some("agent"),
                ..sponsored("ana", "p-tia", "tia")
            },
        ]);
        let roots: Vec<_> = ["eve", "ana"]
            .iter()
            .map(|n| root_of(n, &members))
            .collect();
        assert_eq!(roots, ["eve", "ana"]);
    }

    #[test]
    fn dm_pairs_self_rooms_and_seats() {
        let members = map(vec![
            S {
                owner: true,
                ..seat("jow")
            },
            sponsored("jow-2", "p-jow", "jow"),
            sponsored("tia", "p-tia", "tia"),
            S {
                kind: Some("agent"),
                ..seat("bot")
            },
        ]);
        assert!(dm_pair(&[rm("jow"), rm("tia")], "jow-2", &members));
        assert!(!dm_pair(&[rm("jow"), rm("jow-2")], "jow", &members));
        assert!(!dm_pair(&[rm("jow"), rm("bot")], "jow", &members));
        assert!(self_only(&[rm("jow"), rm("jow-2")], "jow", &members));
        assert!(!self_only(&[], "jow", &members));
        assert!(!self_only(&[rm("jow"), rm("tia")], "jow", &members));
        assert!(in_room(&[rm("jow")], "jow", Some("pk-jow")));
        assert!(!in_room(&[rm("jow")], "jow", None));

        let seats: Vec<S> = members.values().cloned().collect();
        let picked = vec![rm("jow"), rm("bot")];
        let all = with_seats(
            &seats,
            &picked,
            |p| &p.pk,
            |s| RoomMember {
                name: s.name.clone(),
                pk: s.pk.clone(),
            },
        );
        let names: Vec<_> = all.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, ["jow", "bot", "jow-2"]);
    }

    #[test]
    fn a_seal_that_drops_only_the_people_leaving_is_theirs() {
        let members = map(vec![seat("a"), seat("b"), seat("c")]);
        let meta = |names: &[&str]| RoomMeta {
            name: "r".into(),
            members: names.iter().map(|n| rm(n)).collect(),
            prev: None,
            dm: None,
            self_: None,
        };
        let known = SecretRoom {
            n: 3,
            seals: vec![],
            meta: Some(meta(&["a", "b", "c"])),
            leaving: Some(vec!["c".into()]),
        };
        assert!(leave_seal(Some(&known), &meta(&["a", "b"]), 4, &members));
        assert!(!leave_seal(Some(&known), &meta(&["a", "b"]), 5, &members));
        assert!(!leave_seal(Some(&known), &meta(&["a"]), 4, &members));
        assert!(!leave_seal(None, &meta(&["a", "b"]), 4, &members));
    }
}
