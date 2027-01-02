use indexmap::IndexSet;

use crate::member_record::RecordMember;
use crate::room_rules::{Seat, is_person, person_of, root_of, with_seats};
use crate::serde_util::OMap;
use crate::state::asks::AskLookup;
use crate::state::places::{Outgoing, not_direct};
use crate::state::types::{ChannelState, Member, MemberKind, Room};
use crate::wire::RoomMember;

impl Seat for RecordMember {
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Aim {
    pub pk: String,
    pub person: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Hold {
    Left,
    Old,
    Other,
    Unclear,
}

#[derive(Clone, Debug, PartialEq)]
pub enum DmPlan<'a> {
    Room { room: String, aim: Aim },
    Open { aim: Aim },
    Make { seat: &'a RecordMember, aim: Aim },
    Hold(Hold),
}

fn whose<S: Seat>(pk: &str, seats: &[&S]) -> String {
    seats
        .iter()
        .find(|s| s.pk() == pk)
        .map_or_else(|| format!("seat:{pk}"), |s| person_of(*s, seats))
}

pub fn dm_room_for(
    rooms: &OMap<String, Room>,
    members: &OMap<String, Member>,
    me: &str,
    pk: &str,
) -> Option<String> {
    let mine = root_of(me, members);
    let seats: Vec<&Member> = members.values().collect();
    let them = whose(pk, &seats);
    let between = |room: &&Room| {
        let Some(list) = room.members.as_ref().filter(|_| room.dm) else {
            return false;
        };
        let others: Vec<&RoomMember> = list
            .iter()
            .filter(|m| root_of(&m.name, members) != mine)
            .collect();
        !others.is_empty()
            && others.len() < list.len()
            && others.iter().all(|m| whose(&m.pk, &seats) == them)
    };
    rooms.values().find(between).map(|room| room.id.clone())
}

pub fn dm_plan<'a>(
    me: &str,
    rooms: &OMap<String, Room>,
    members: &OMap<String, Member>,
    roster: &'a [RecordMember],
    name: &str,
    aim: Option<&Aim>,
) -> DmPlan<'a> {
    let seats: Vec<&RecordMember> = roster.iter().collect();
    let named: Vec<&'a RecordMember> = roster.iter().filter(|r| r.name == name).collect();
    let people: IndexSet<String> = named.iter().map(|r| whose(&r.pk, &seats)).collect();
    if aim.is_none() && people.len() > 1 {
        return DmPlan::Hold(Hold::Unclear);
    }
    let seat = named.iter().copied().find(|r| r.active);
    let Some(latest) = seat.or_else(|| named.first().copied()) else {
        return DmPlan::Hold(Hold::Left);
    };
    let aim = aim.cloned().unwrap_or_else(|| Aim {
        pk: latest.pk.clone(),
        person: is_person(latest),
    });
    if seat.is_some_and(|s| {
        whose(&s.pk, &seats) != whose(&aim.pk, &seats) || aim.person && !is_person(s)
    }) {
        return DmPlan::Hold(Hold::Other);
    }
    if (aim.person || is_person(latest))
        && let Some(room) = dm_room_for(rooms, members, me, &aim.pk)
    {
        return DmPlan::Room { room, aim };
    }
    match seat {
        None => DmPlan::Hold(Hold::Left),
        Some(seat) if !is_person(seat) => DmPlan::Open { aim },
        Some(seat) if seat.xpk.is_empty() => DmPlan::Hold(Hold::Old),
        Some(seat) => DmPlan::Make { seat, aim },
    }
}

pub fn dm_members(roster: &[RecordMember], picked: &[RoomMember]) -> Vec<RoomMember> {
    let seats: Vec<RecordMember> = roster
        .iter()
        .filter(|r| !r.xpk.is_empty() && !r.unverified)
        .cloned()
        .collect();
    with_seats(
        &seats,
        picked,
        |p| &p.pk,
        |s| RoomMember {
            name: s.name.clone(),
            pk: s.pk.clone(),
        },
    )
}

pub fn between_people(state: &ChannelState, me: &str, name: &str) -> bool {
    let person = |n: &str| state.members.get(n).is_some_and(is_person);
    person(me) && person(name) && root_of(me, &state.members) != root_of(name, &state.members)
}

pub fn strays_from_direct(
    state: &ChannelState,
    look: &AskLookup,
    me: &str,
    name: &str,
    m: &Outgoing,
) -> Option<String> {
    let Some(them) = state
        .members
        .get(name)
        .filter(|_| between_people(state, me, name))
    else {
        return not_direct(state, look, me, name, m);
    };
    let room = dm_room_for(&state.rooms, &state.members, me, &them.pk);
    let in_their_room = |seq: &i64| room.is_some() && look.room_at(*seq) == room.as_ref();
    if !m.re.is_empty() {
        return if m.re.iter().all(in_their_room) {
            None
        } else {
            not_direct(state, look, me, name, m)
        };
    }
    let goes =
        them.active && m.task.is_none() && !m.dm && room.is_some() && m.room == room.as_deref();
    (!goes).then(|| {
        format!("who {name} is, or the room for the two of you, changed while this was on its way: nothing was sent, so send it again")
    })
}
