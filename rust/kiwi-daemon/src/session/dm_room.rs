use super::holds::{Caller, agent_calls, caller};
use super::relay_api::Refusal;
use super::send::{Post, SendError};
use super::state::{Session, View};
use crate::store::{Store, now_ms};
use kiwi_core::ChannelState;
use kiwi_core::agent_state::{Delivery, wants_with};
use kiwi_core::dm_plan::{DmPlan, Hold, between_people, dm_members, dm_plan};
use kiwi_core::member_record::RecordMember;
use kiwi_core::room_rules::{is_person, root_of};
use kiwi_core::serde_util::OMap;
use kiwi_core::state::asks::AskLookup;
use kiwi_core::state::outside::{Outside, elsewhere, unplaced, without_direct};
use kiwi_core::state::places::{Whereabouts, surely_in};
use kiwi_core::wire::{Message, RoomMember};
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

pub const TWO_READ: &str = "Kiwi shows this only to the two of you. It isn't locked: an older Kiwi or another program of somebody else in the channel could still show it.";

pub const WAITS: &str = "A direct conversation has something new. An agent's session doesn't show it, so it stays unread: read it in a plain terminal or in the app.";

pub fn two_read(state: &ChannelState, me: &str, room: &str) -> Option<&'static str> {
    other_in(state, me, room)
        .filter(|_| !state.secret.contains_key(room))
        .map(|_| TWO_READ)
}

pub(super) fn kept_from_agent(
    me: &str,
    m: &Message,
    state: &ChannelState,
    d: &Delivery,
    older: &OMap<i64, Whereabouts>,
) -> bool {
    let wants = |d| wants_with(me, m, Some(state), d, Some(older));
    let person = Delivery {
        by_agent: false,
        ..d.clone()
    };
    d.by_agent && m.kind != "event" && !wants(d) && wants(&person)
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
        m: &Message,
    ) -> Result<(), SendError> {
        let older = self.saved_places();
        let look = AskLookup::over(state, &older);
        let room = surely_in(state, &look, m);
        if let Some(why) = Outside::of(state, look, Some(self.me())).why_hidden(m) {
            return Err(rejected(format!("{why}: nothing was sent")));
        }
        self.by_own_hand(state, room.as_deref()).await
    }

    pub(super) async fn read_by_an_agent(&self, state: &ChannelState) -> bool {
        let person = state.members.get(self.me()).is_some_and(is_person);
        person && (matches!(caller(), Some(Caller::Hook { .. })) || agent_calls().await)
    }

    pub async fn view_to_show(&mut self, store: &Store, now: i64) -> Result<View, Refusal> {
        let view = self.state_to_read(store, now).await?;
        Ok(self.for_caller(view).await)
    }

    pub async fn for_caller(&self, mut view: View) -> View {
        if Box::pin(self.read_by_an_agent(&view.state)).await {
            without_direct(&mut view.state);
        }
        view
    }

    pub fn direct_waits(&mut self, first: Option<i64>) -> Option<&'static str> {
        let told = std::mem::replace(&mut self.direct_told, first);
        first.filter(|_| told != first).map(|_| WAITS)
    }

    pub async fn not_here(&self, state: &ChannelState, what: &str) -> String {
        match self.read_by_an_agent(state).await {
            true => format!(
                "{what} is in a direct conversation, which an agent's session doesn't show: read it in a plain terminal or in the app"
            ),
            false => elsewhere(what),
        }
    }

    pub async fn no_longer_placed(&self, state: &ChannelState, what: &str) -> String {
        match self.read_by_an_agent(state).await {
            true => format!(
                "Kiwi no longer knows which conversation {what} belongs to. It may be a direct one, which an agent's session doesn't show: read it in a plain terminal or in the app"
            ),
            false => unplaced(what),
        }
    }

    pub(super) fn places_by_direct_rooms(&self, state: &ChannelState) -> OMap<i64, Whereabouts> {
        match state.rooms.values().any(|r| r.dm) {
            true => self.saved_places(),
            false => OMap::default(),
        }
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
