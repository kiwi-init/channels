use super::send::SendError;
use super::state::Session;
use kiwi_core::ChannelState;
use kiwi_core::room_rules::{Shut, root_of, shut_to};
use kiwi_core::send::SendOptions;
use kiwi_core::serde_util::OMap;
use kiwi_core::state::asks::AskLookup;
use kiwi_core::state::places::{
    MAIN, NewRoom, Whereabouts as SavedPlace, own_place, place_of_message, place_parent,
    room_of_new, spec_room_of, unpack_places,
};
use kiwi_core::state::rooms::{find_room, wire_room};
use kiwi_core::state::types::Place;
use kiwi_core::wire::{GENERAL_ROOM, Message, ignored};

const THREAD_STEPS: usize = 100;
const BETWEEN_OTHERS: &str =
    "that message is in a direct thread between two others: nothing was sent";
const UNSURE: &str = "that message answers an older one from another conversation, so an answer could land in the wrong place: nothing was sent (write a new message instead)";

#[derive(Clone, Debug)]
pub struct Whereabouts {
    pub room: Option<String>,
    pub lands: Option<String>,
    pub place: Place,
    pub start: i64,
    pub kept: bool,
    pub agrees: bool,
}

fn rejected(t: impl Into<String>) -> SendError {
    SendError::Rejected(t.into())
}

pub fn wired(state: &ChannelState, room: &str) -> String {
    wire_room(state, Some(room))
        .room
        .unwrap_or_else(|| GENERAL_ROOM.to_owned())
}

fn real(state: &ChannelState, place: Place) -> Place {
    match place {
        Place::Task { task } if !state.tasks.contains_key(&task) => MAIN,
        place => place,
    }
}

fn spec_room(state: &ChannelState, ask: i64) -> Option<&String> {
    state.specs.get(&ask)?.room.as_ref()
}

fn found(
    state: &ChannelState,
    look: &AskLookup,
    seq: i64,
    start: i64,
    asked: Option<&String>,
    room: Option<String>,
    top: Place,
) -> Whereabouts {
    let place = real(state, top);
    let at = look.place_at(seq);
    let at_room = look.room_at(seq);
    let same_place = at.is_none_or(|at| real(state, at.clone()) == place);
    let same_room = match (at_room, &room) {
        (Some(kept), Some(room)) => wired(state, kept) == wired(state, room),
        _ => true,
    };
    let said = match room {
        Some(room) if room != GENERAL_ROOM => Some(room),
        room => at_room.cloned().or(room),
    };
    let in_general = said.as_deref().is_none_or(|r| r == GENERAL_ROOM);
    let of_spec = in_general
        .then(|| {
            let here = |_| Some(place.clone());
            spec_room_of(here, &state.tasks, &state.specs, Some(seq), None)
        })
        .flatten();
    let above = (in_general && at_room.is_none() && place == Place::Main)
        .then(|| asked.or_else(|| spec_room(state, start)).cloned())
        .flatten();
    let known = said.is_some();
    let lands = of_spec.or(above).or(said);
    Whereabouts {
        room: lands.clone().filter(|_| known),
        lands,
        place,
        start,
        kept: look.place_of.contains_key(&seq),
        agrees: same_place && same_room,
    }
}

fn unsent(me: &str, sending: &SendOptions) -> Message {
    let mut next = serde_json::json!({
        "v": 1, "id": "", "from": me, "kind": "msg", "body": "", "ts": 0, "sigOk": true, "seq": i64::MAX
    });
    let fields = next.as_object_mut().expect("an object");
    fields.extend(
        [
            ("re", sending.re.as_ref().map(|re| serde_json::json!(re))),
            ("room", sending.room.as_ref().map(|r| serde_json::json!(r))),
            ("task", sending.task.map(|t| serde_json::json!(t))),
            ("to", sending.to.as_ref().map(|to| serde_json::json!(to))),
            ("dm", sending.dm.then(|| serde_json::json!(true))),
        ]
        .into_iter()
        .filter_map(|(k, v)| Some((k.to_owned(), v?))),
    );
    serde_json::from_value(next).expect("an unsent message")
}

fn room_got(state: &ChannelState, look: &AskLookup, next: &Message) -> NewRoom {
    room_of_new(
        |p| look.place_at(p).cloned(),
        |p| look.room_at(p).cloned(),
        &state.rooms,
        &state.tasks,
        &state.specs,
        next,
    )
}

pub fn open_to(
    state: &ChannelState,
    look: &AskLookup,
    me: &str,
    sending: &SendOptions,
) -> Result<(), SendError> {
    let said = room_got(state, look, &unsent(me, sending)).said;
    let Some(shut) = shut_to(&state.rooms, &said, me, &state.members) else {
        return Ok(());
    };
    let name = find_room(state, &said).map_or(said.as_str(), |r| r.name.as_str());
    Err(rejected(match shut {
        Shut::Unknown => format!("there is no room #{name} here: nothing was sent"),
        Shut::Members => format!(
            "only the members of #{name} can write there, and you aren't one of them: nothing was sent"
        ),
        Shut::Own => {
            format!("#{name} is a person's own room, and it carries no messages: nothing was sent")
        }
    }))
}

fn strays_to(
    state: &ChannelState,
    look: &AskLookup,
    me: &str,
    sending: &SendOptions,
    place: &Place,
    room: Option<&str>,
) -> Option<String> {
    let next = unsent(me, sending);
    let lands = real(
        state,
        place_of_message(
            |p| look.place_at(p).cloned(),
            &state.tasks,
            &state.members,
            &next,
        ),
    );
    let gets = room_got(state, look, &next).room;
    let same_room = room.is_none_or(|room| match lands {
        Place::Main => gets == room,
        _ => wired(state, &gets) == wired(state, room),
    });
    (lands != *place || !same_room).then_some(gets)
}

impl Whereabouts {
    pub fn stays_there(
        &self,
        state: &ChannelState,
        look: &AskLookup,
        me: &str,
        sending: &SendOptions,
        named: Option<&str>,
    ) -> Result<(), SendError> {
        let room = self.room.as_deref().or(named);
        let Some(stray) = strays_to(state, look, me, sending, &self.place, room) else {
            return Ok(());
        };
        let name = |id: &str| {
            let name = find_room(state, id).map_or(id, |r| r.name.as_str());
            format!("#{name}")
        };
        let re = sending.re.as_deref().and_then(|re| re.first()).copied();
        let re = re.unwrap_or(self.start);
        Err(rejected(format!(
            "an answer to #{re} would land in {}, not in {}, because the channel no longer keeps where #{re} belongs: nothing was sent (answer a newer message there, or write in one of its tasks)",
            name(&stray),
            name(room.unwrap_or(GENERAL_ROOM))
        )))
    }

    pub fn partner(&self, state: &ChannelState, me: &str) -> Option<&str> {
        let me = root_of(me, &state.members);
        match &self.place {
            Place::Dm { with: [a, b] } if *a == me => Some(b),
            Place::Dm { with: [a, b] } if *b == me => Some(a),
            _ => None,
        }
    }

    pub fn same_conversation(&self, other: &Whereabouts) -> bool {
        self.place == other.place && self.room == other.room
    }

    pub fn stay(
        &self,
        state: &ChannelState,
        me: &str,
        sending: &mut SendOptions,
    ) -> Result<(), SendError> {
        if !self.agrees {
            return Err(rejected(UNSURE));
        }
        match &self.place {
            Place::Main => {}
            Place::Task { task } => {
                if !self.kept {
                    sending.task = Some(*task);
                }
            }
            Place::Dm { .. } => {
                let Some(other) = self.partner(state, me) else {
                    return Err(rejected(BETWEEN_OTHERS));
                };
                let alone = [other.to_owned()];
                let seats = match sending.to.as_deref() {
                    None | Some([]) => &alone[..],
                    Some(to) => to,
                };
                if seats.iter().any(|n| root_of(n, &state.members) != other) {
                    return Err(rejected(format!(
                        "that message is in a direct thread with @{other}, and an answer there goes to @{other} only: nothing was sent"
                    )));
                }
                let active = |n: &&String| state.members.get(*n).is_some_and(|m| m.active);
                let one = seats.iter().find(active).unwrap_or(&seats[0]).clone();
                sending.to = Some(vec![one]);
                sending.dm = true;
            }
        }
        Ok(())
    }
}

impl Session {
    pub fn saved_places(&self) -> OMap<i64, SavedPlace> {
        let saved = self.base.as_ref().and_then(|b| b.older_places.as_ref());
        saved.map(unpack_places).unwrap_or_default()
    }

    pub async fn where_is(
        &mut self,
        seq: i64,
        messages: &[Message],
        state: &ChannelState,
        look: &AskLookup<'_>,
    ) -> Result<Whereabouts, SendError> {
        let mut up = seq;
        let mut asked = None;
        for _ in 0..THREAD_STEPS {
            asked = asked.or_else(|| spec_room(state, up));
            let place = look.place_at(up);
            let root = look.top_of(up);
            if let Some(place) = place
                && look.holds(root)
                && look.top_of(root) == root
            {
                let room = look.room_at(up).or_else(|| look.room_at(root));
                if room.is_some() || *place != Place::Main {
                    return Ok(found(
                        state,
                        look,
                        seq,
                        root,
                        asked,
                        room.cloned(),
                        place.clone(),
                    ));
                }
            }
            if root < up {
                up = root;
                continue;
            }
            let Some(m) = self.message(up, messages, state).await? else {
                break;
            };
            if !m.sig_ok || ignored(state.trust.get(&up).copied()) || m.op() == Some("room.msg") {
                break;
            }
            if let Some(room) = m.room.as_ref().filter(|r| *r != GENERAL_ROOM) {
                let place = place.cloned().unwrap_or(MAIN);
                return Ok(found(
                    state,
                    look,
                    seq,
                    up,
                    asked,
                    Some(room.clone()),
                    place,
                ));
            }
            let Some(parent) = place_parent(&m) else {
                let room = look
                    .room_at(up)
                    .cloned()
                    .or_else(|| (m.kind != "event").then(|| GENERAL_ROOM.to_owned()));
                let own = || own_place(&state.tasks, &state.members, &m);
                let place = place.cloned().unwrap_or_else(own);
                return Ok(found(state, look, seq, up, asked, room, place));
            };
            up = parent;
        }
        Err(rejected(format!(
            "#{seq} can't be opened here, or answers one that can't, so this can't tell which conversation it is in: nothing was sent"
        )))
    }

    pub async fn where_all(
        &mut self,
        re: &[i64],
        messages: &[Message],
        state: &ChannelState,
        look: &AskLookup<'_>,
    ) -> Result<Option<(Whereabouts, Vec<i64>)>, SendError> {
        let mut all = Vec::with_capacity(re.len());
        for seq in re {
            all.push(self.where_is(*seq, messages, state, look).await?);
        }
        let Some(first) = all.first() else {
            return Ok(None);
        };
        if all.len() > 1
            && let Some(unsure) = all.iter().position(|at| !at.agrees)
        {
            return Err(rejected(format!(
                "#{} answers an older message from another conversation, so an answer could land in the wrong place: nothing was sent (leave it out of --re)",
                re[unsure]
            )));
        }
        let roomed = all.iter().position(|at| at.room.is_some());
        let room = roomed.and_then(|i| all[i].room.clone());
        let elsewhere = |at: &Whereabouts| at.place != first.place;
        if let Some(apart) = all
            .iter()
            .position(|at| elsewhere(at) || (at.room.is_some() && at.room != room))
        {
            let from = if elsewhere(&all[apart]) {
                0
            } else {
                roomed.unwrap_or(0)
            };
            return Err(rejected(format!(
                "#{} is in another conversation than #{}, and one message answers in one place: nothing was sent (answer them separately)",
                re[apart], re[from]
            )));
        }
        let of_spec = wire_room(state, room.as_deref()).spec.is_some();
        let leads = roomed.filter(|_| of_spec).unwrap_or(0);
        let mut ordered = re.to_vec();
        ordered[..=leads].rotate_right(1);
        let at = Whereabouts {
            lands: room.clone().or_else(|| first.lands.clone()),
            room,
            ..all[leads].clone()
        };
        Ok(Some((at, ordered)))
    }
}
