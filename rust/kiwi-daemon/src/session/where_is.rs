use super::send::SendError;
use super::state::Session;
use kiwi_core::ChannelState;
use kiwi_core::room_rules::root_of;
use kiwi_core::send::SendOptions;
use kiwi_core::state::places::{MAIN, own_place, place_parent, spec_room_of};
use kiwi_core::state::types::Place;
use kiwi_core::wire::{GENERAL_ROOM, Message, ignored};

const THREAD_STEPS: usize = 100;

pub struct Whereabouts {
    pub room: Option<String>,
    pub lands: Option<String>,
    pub place: Place,
    pub start: i64,
    pub kept: bool,
}

impl Whereabouts {
    pub fn stay(
        &self,
        state: &ChannelState,
        me: &str,
        sending: &mut SendOptions,
    ) -> Result<(), SendError> {
        if self.kept {
            return Ok(());
        }
        match &self.place {
            Place::Main => {}
            Place::Task { task } => sending.task = Some(*task),
            Place::Dm { with } => {
                let me = root_of(me, &state.members);
                let other = match with {
                    [a, b] if *a == me => b,
                    [a, b] if *b == me => a,
                    _ => {
                        return Err(SendError::Rejected(
                            "that message is in a direct thread between two others: nothing was sent"
                                .into(),
                        ));
                    }
                };
                let seats = match sending.to.as_deref() {
                    None | Some([]) => std::slice::from_ref(other),
                    Some(to) => to,
                };
                if seats.iter().any(|n| root_of(n, &state.members) != *other) {
                    return Err(SendError::Rejected(format!(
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
    pub async fn where_is(
        &mut self,
        seq: i64,
        messages: &[Message],
        state: &ChannelState,
    ) -> Result<Whereabouts, SendError> {
        let at = state.place_of.get(&seq);
        let from = |start: i64, room: Option<String>, found: Place| {
            let gone = matches!(found, Place::Task { task } if !state.tasks.contains_key(&task));
            let lands = room
                .clone()
                .filter(|r| r != GENERAL_ROOM)
                .or_else(|| {
                    spec_room_of(&state.place_of, &state.tasks, &state.specs, Some(seq), None)
                })
                .or_else(|| room.clone());
            Whereabouts {
                room,
                lands,
                place: at.cloned().unwrap_or(if gone { MAIN } else { found }),
                start,
                kept: at.is_some(),
            }
        };
        let mut up = seq;
        for _ in 0..THREAD_STEPS {
            let place = state.place_of.get(&up);
            if let (Some(place), Some(room)) = (place, state.room_of.get(&up)) {
                return Ok(from(up, Some(room.clone()), place.clone()));
            }
            let Some(m) = self.message(up, messages, state).await? else {
                break;
            };
            if !m.sig_ok || ignored(state.trust.get(&up).copied()) || m.op() == Some("room.msg") {
                break;
            }
            if let Some(room) = m.room.as_ref().filter(|r| *r != GENERAL_ROOM) {
                return Ok(from(up, Some(room.clone()), MAIN));
            }
            let Some(parent) = place_parent(&m) else {
                let room = (m.kind != "event").then(|| GENERAL_ROOM.to_owned());
                let own = || own_place(&state.tasks, &state.members, &m);
                return Ok(from(up, room, place.cloned().unwrap_or_else(own)));
            };
            up = parent;
        }
        Err(SendError::Rejected(format!(
            "#{seq} can't be opened here, so this can't tell which room it is in: nothing was sent"
        )))
    }
}
