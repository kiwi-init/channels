use super::holds::agent_calls;
use super::send::{Post, SendError};
use super::state::Session;
use crate::store::{Store, now_ms};
use kiwi_core::ChannelState;
use kiwi_core::dm_plan::{DmPlan, Hold, between_people, dm_members, dm_plan};
use kiwi_core::member_record::RecordMember;
use kiwi_core::room_rules::{is_person, root_of};
use kiwi_core::state::asks::AskLookup;
use kiwi_core::state::places::EVERYONE_READS;
use kiwi_core::wire::RoomMember;
use serde_json::json;

fn rejected(t: String) -> SendError {
    SendError::Rejected(t)
}

fn held(why: Hold, name: &str) -> SendError {
    rejected(match why {
        Hold::Left => format!("{name} has left this channel: nothing was sent"),
        Hold::Old => format!(
            "{name}'s version of Kiwi is too old for a room for the two of you: nothing was sent, and it works once {name} has updated"
        ),
        Hold::Other => format!("{name} is somebody else now: nothing was sent"),
        Hold::Unclear => format!(
            "two people in this channel have gone by {name}, so it isn't clear whom you mean: nothing was sent"
        ),
    })
}

fn not_an_agents(name: &str) -> SendError {
    rejected(format!(
        "This is an agent's session, so it can't write to {name} as you. Nothing was sent. Run it in a plain terminal."
    ))
}

pub fn other_in(state: &ChannelState, me: &str, room: &str) -> Option<String> {
    let room = state.rooms.get(room).filter(|r| r.dm)?;
    let mine = root_of(me, &state.members);
    room.members
        .iter()
        .flatten()
        .map(|m| root_of(&m.name, &state.members))
        .find(|root| *root != mine)
}

pub fn everyone_reads(state: &ChannelState, me: &str, room: &str) -> Option<&'static str> {
    other_in(state, me, room)
        .filter(|_| !state.secret.contains_key(room))
        .map(|_| EVERYONE_READS)
}

impl Session {
    pub(super) async fn by_own_hand(
        &self,
        state: &ChannelState,
        room: Option<&str>,
    ) -> Result<(), SendError> {
        let me = self.me();
        let other = room.and_then(|room| other_in(state, me, room));
        match other {
            Some(name) if state.members.get(me).is_some_and(is_person) && agent_calls().await => {
                Err(not_an_agents(&name))
            }
            _ => Ok(()),
        }
    }

    pub(super) async fn by_own_hand_on(
        &self,
        state: &ChannelState,
        seq: i64,
    ) -> Result<(), SendError> {
        let older = self.saved_places();
        let room = AskLookup::over(state, &older).room_at(seq).cloned();
        self.by_own_hand(state, room.as_deref()).await
    }

    pub async fn room_for_two(
        &mut self,
        store: &Store,
        name: &str,
    ) -> Result<Option<String>, SendError> {
        let state = self.state(store, now_ms()).await?.state;
        let me = self.me().to_owned();
        if !between_people(&state, &me, name) {
            return Ok(None);
        }
        if agent_calls().await {
            return Err(not_an_agents(name));
        }
        if !state.members.get(name).is_some_and(|m| m.active) {
            return Err(held(Hold::Left, name));
        }
        let owner = self.access.id.pk == self.access.owner_pk;
        let mut roster = super::members::fetch(&mut self.access, store, &self.home, owner).await?;
        roster.retain(|r| !r.unverified);
        let plan = dm_plan(&me, &state.rooms, &state.members, &roster, name, None);
        let (seat, aim) = match plan {
            DmPlan::Room { room, .. } => return Ok(Some(room)),
            DmPlan::Open { .. } => return Err(held(Hold::Other, name)),
            DmPlan::Hold(why) => return Err(held(why, name)),
            DmPlan::Make { seat, aim } => (seat, aim),
        };
        let state = self
            .make_room_for_two(store, seat, &roster)
            .await
            .map_err(|e| {
                rejected(format!(
                    "the room for you and {name} couldn't be made, so nothing was sent: {}",
                    e.text()
                ))
            })?;
        match dm_plan(&me, &state.rooms, &state.members, &roster, name, Some(&aim)) {
            DmPlan::Room { room, .. } => Ok(Some(room)),
            DmPlan::Hold(why) => Err(held(why, name)),
            DmPlan::Open { .. } | DmPlan::Make { .. } => Err(rejected(format!(
                "the room for you and {name} isn't there yet: nothing was sent, so send it again"
            ))),
        }
    }

    async fn make_room_for_two(
        &mut self,
        store: &Store,
        other: &RecordMember,
        roster: &[RecordMember],
    ) -> Result<ChannelState, SendError> {
        let both = [
            (self.me(), self.access.id.pk.as_str()),
            (other.name.as_str(), other.pk.as_str()),
        ]
        .map(|(name, pk)| RoomMember {
            name: name.to_owned(),
            pk: pk.to_owned(),
        });
        let ev = json!({
            "op": "room.create",
            "id": kiwi_proto::crypto::new_room_id(),
            "name": "",
            "members": dm_members(roster, &both),
            "dm": true,
        });
        let say = "started a direct conversation";
        let seq = self
            .event(store, ev, say, &[], None, &Post::default())
            .await?;
        self.look_again();
        self.confirm(store, seq).await
    }
}
