use super::send::SendError;
use super::state::Session;
use kiwi_core::ChannelState;
use kiwi_core::room_rules::root_of;
use kiwi_core::send::SendOptions;
use kiwi_core::state::places::dm_place;
use kiwi_core::state::types::Place;
use kiwi_core::wire::{GENERAL_ROOM, Message, ignored};
use serde_json::Value;

const THREAD_STEPS: usize = 100;

pub struct Whereabouts {
    pub room: String,
    pub place: Place,
    pub kept: bool,
}

fn own_place(m: &Message, state: &ChannelState) -> Place {
    let task = match m.op() {
        Some("task.add") => Some(m.seq),
        _ => {
            m.ev.as_ref()
                .and_then(|e| e.get("task"))
                .and_then(Value::as_i64)
                .or(m.task)
        }
    };
    if let Some(task) = task.filter(|t| state.tasks.contains_key(t)) {
        return Place::Task { task };
    }
    match m.to.as_deref() {
        Some([to]) if m.dm == Some(true) && state.members.contains_key(to) => {
            let (a, b) = (
                root_of(&m.from, &state.members),
                root_of(to, &state.members),
            );
            if a == b {
                Place::Main
            } else {
                dm_place(&a, &b)
            }
        }
        _ => Place::Main,
    }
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
                let one = match sending.to.as_deref() {
                    None | Some([]) => other.clone(),
                    Some([one]) if root_of(one, &state.members) == *other => one.clone(),
                    _ => {
                        return Err(SendError::Rejected(format!(
                            "that message is in a direct thread with @{other}, and an answer there goes to @{other} only: nothing was sent"
                        )));
                    }
                };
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
        let mut at = seq;
        for _ in 0..THREAD_STEPS {
            if let Some(place) = state.place_of.get(&at) {
                return Ok(Whereabouts {
                    room: state
                        .room_of
                        .get(&at)
                        .cloned()
                        .unwrap_or_else(|| GENERAL_ROOM.into()),
                    place: place.clone(),
                    kept: at == seq,
                });
            }
            let Some(m) = self.message(at, messages, state).await? else {
                break;
            };
            if !m.sig_ok || ignored(state.trust.get(&at).copied()) || m.op() == Some("room.msg") {
                break;
            }
            if let Some(room) = m.room.as_ref().filter(|r| *r != GENERAL_ROOM) {
                return Ok(Whereabouts {
                    room: room.clone(),
                    place: Place::Main,
                    kept: false,
                });
            }
            let up = m.re.as_deref().and_then(|r| r.first().copied());
            match up.filter(|up| m.kind != "event" && *up < at) {
                Some(up) => at = up,
                None => {
                    return Ok(Whereabouts {
                        room: GENERAL_ROOM.into(),
                        place: own_place(&m, state),
                        kept: false,
                    });
                }
            }
        }
        Err(SendError::Rejected(format!(
            "#{seq} can't be opened here, so this can't tell which room it is in: nothing was sent"
        )))
    }
}
