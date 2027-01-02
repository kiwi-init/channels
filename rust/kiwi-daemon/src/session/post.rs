//! A seat posting a message: the send path of src/agent/messaging.ts (send, resolveTo,
//! replyPlaced) and the room checks of packages/core/src/client/send.ts. The payload
//! and its refusals are kiwi-core's (`kiwi_core::send`); this reads the channel, picks the
//! room and thread, works out whom to wake, and posts through [`Session::send`].

use super::dm_room::two_read;
use super::doc_write::{DocLine, DocPlace, LineEnd, doc_place_of, goes_to_general};
use super::holds::agent_calls;
use super::not_shown::not_shown;
use super::relay_api::Refusal;
use super::send::{Post, SendError, uuid};
use super::state::{Session, View};
use super::where_is::{Whereabouts, open_to};
use crate::store::Store;
use kiwi_core::ChannelState;
use kiwi_core::agent_state::EVERYONE;
use kiwi_core::dm_plan::strays_from_direct;
use kiwi_core::room_rules::{is_person, person_of, root_of, sent_to};
use kiwi_core::send::SendOptions;
use kiwi_core::state::asks::AskLookup;
use kiwi_core::state::people::answers_decisions;
use kiwi_core::state::places::{Answered, Outgoing, open_direct};
use kiwi_core::state::types::{Member, Place, Room};
use kiwi_core::wire::{GENERAL_ROOM, Message, ignored};
use serde_json::json;

/// push.ts MAX_WAKE: the most members one post wakes.
pub const MAX_WAKE: usize = 32;
/// messaging.ts ANSWERING_TTL: how long a reply holds `re:N`, in milliseconds.
pub const ANSWERING_TTL: i64 = 600_000;

fn in_main_chat(look: &AskLookup, seq: i64) -> bool {
    !matches!(
        look.place_at(seq),
        Some(Place::Task { .. }) | Some(Place::Dm { .. })
    )
}

fn main_chat_closed_to(state: &ChannelState, me: &str) -> bool {
    state.main_lead_only
        && state.members.get(me).is_some_and(|m| !is_person(m))
        && state.lead.as_deref() != Some(me)
}

fn rejected(t: impl Into<String>) -> SendError {
    SendError::Rejected(t.into())
}

/// messaging.ts resolveTo: `all`/`everyone`/`*` is everyone; `role:X` is every member whose
/// persona answers to X; other names stay as given.
pub fn resolve_to(
    state: &ChannelState,
    to: Option<&[String]>,
) -> Result<Option<Vec<String>>, String> {
    let Some(to) = to else { return Ok(None) };
    if to
        .iter()
        .any(|t| EVERYONE.contains(&t.to_lowercase().as_str()))
    {
        return Ok(Some(vec!["*".into()]));
    }
    if to.is_empty() || !to.iter().any(|t| t.starts_with("role:")) {
        return Ok(Some(to.to_vec()));
    }
    let mut out: Vec<String> = Vec::new();
    let mut add = |n: &str| {
        if !out.iter().any(|x| x == n) {
            out.push(n.to_string());
        }
    };
    for t in to {
        let Some(role) = t.strip_prefix("role:") else {
            add(t);
            continue;
        };
        let role = role.to_lowercase();
        for m in state.members.values() {
            let persona = m.persona.as_ref().map(|p| (p.name.as_str(), p.role));
            if kiwi_core::personality::persona_answers(persona, &role) {
                add(&m.name);
            }
        }
    }
    if out.is_empty() {
        let roles: Vec<&str> = to
            .iter()
            .filter(|t| t.starts_with("role:"))
            .map(String::as_str)
            .collect();
        return Err(format!("no member has role {}", roles.join(", ")));
    }
    Ok(Some(out))
}

/// state.ts roomId: `#general` when none is named, else the room by name or id.
pub fn room_id(state: &ChannelState, name_or_id: Option<&str>) -> Result<String, String> {
    match name_or_id.filter(|n| !n.is_empty()) {
        None => Ok(GENERAL_ROOM.into()),
        Some(n) => kiwi_core::state::rooms::find_room(state, n)
            .map(|r| r.id.clone())
            .ok_or_else(|| kiwi_core::state::rooms::no_room(state, n)),
    }
}

fn called_by(state: &ChannelState, me: &str, s: &SendOptions, room: Option<&Room>) -> Vec<String> {
    let members = &state.members;
    let mut named = s.to.clone().unwrap_or_default();
    if s.esc {
        if s.handoff.is_none() && s.permission.is_none() && s.step.is_none() {
            named.extend(
                members
                    .keys()
                    .filter(|name| answers_decisions(members, name))
                    .cloned(),
            );
        }
        return named;
    }
    if !members.get(me).is_some_and(is_person) {
        return Vec::new();
    }
    if room.is_some_and(|r| r.dm) {
        return members
            .keys()
            .filter(|name| sent_to(room, me, members) && sent_to(room, name, members))
            .cloned()
            .collect();
    }
    if s.kind.as_deref() != Some("ask") {
        named.clear();
    }
    named
}

/// phone-wake.ts wakeList: the people a message wakes on their phones (their seats'
/// keys) when they are sent what its room holds, never the sender's own person, at most
/// [`MAX_WAKE`].
pub fn wake_list(state: &ChannelState, me: &str, s: &SendOptions) -> Vec<String> {
    if s.kind.as_deref() == Some("event") || s.ev.is_some() {
        return Vec::new();
    }
    let members = &state.members;
    let named_room = s.room.as_deref().unwrap_or(GENERAL_ROOM);
    let room = state.rooms.get(named_room);
    let named = called_by(state, me, s, room);
    let seats: Vec<&Member> = members.values().collect();
    let mut people: Vec<String> = Vec::new();
    for name in &named {
        if let Some(seat) = members.get(name)
            && is_person(seat)
        {
            people.push(person_of(seat, &seats));
        }
    }
    if let Some(mine) = members.get(me) {
        let p = person_of(mine, &seats);
        people.retain(|x| *x != p);
    }
    seats
        .iter()
        .copied()
        .filter(|x| {
            x.active
                && is_person(*x)
                && x.name != me
                && people.contains(&person_of(*x, &seats))
                && (named_room == GENERAL_ROOM || sent_to(room, &x.name, members))
        })
        .map(|x| x.pk.clone())
        .take(MAX_WAKE)
        .collect()
}

async fn woken_by(state: &ChannelState, me: &str, s: &SendOptions) -> Vec<String> {
    let woken = wake_list(state, me, s);
    if !s.esc && !woken.is_empty() && agent_calls().await {
        return Vec::new();
    }
    woken
}

/// Where a reply went: its seq, and the answer it went under when someone else's answer
/// already held the thread (`under: (answer, by)`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placed {
    pub seq: i64,
    pub under: Option<(i64, String)>,
    pub general: bool,
    pub read_by: Option<&'static str>,
    pub line: Option<LineEnd>,
}

/// protocol.ts HANDOFF_MAX_SECONDS: the longest a browser handoff link lasts.
pub const HANDOFF_MAX_SECONDS: i64 = 3600;

pub const NOT_DIRECT_ASK: &str = "a question to a person goes to the channel's people, so it can't go with --dm: leave out --dm to ask them, or write to one member with kiwi send --dm NAME; nothing was sent";

/// What an escalation asks besides its text (messaging.ts escalate's `ask`, `handoff`).
#[derive(Debug, Clone, Default)]
pub struct EscalateAsk {
    pub choices: Option<Vec<String>>,
    pub task: Option<i64>,
    pub holds: Option<Vec<i64>>,
    pub decision: Option<String>,
    pub area: Option<String>,
    pub step: Option<kiwi_core::wire::Step>,
    pub id: Option<String>,
    pub permission: Option<serde_json::Value>,
    pub direct: Option<String>,
    /// A browser handoff (`{url, vendor, expiresAt, …}`).
    pub handoff: Option<serde_json::Value>,
}

/// Where an escalation went: its seq, whom it went to, the other deciders who see it,
/// and the Lead when it was handed to the Lead instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Escalated {
    pub seq: i64,
    pub to: Vec<String>,
    pub also: Vec<String>,
    pub lead: Option<String>,
    pub tell: Option<String>,
}

struct Cleared {
    state: ChannelState,
    parent: Option<Whereabouts>,
    sending: SendOptions,
}

struct Replying {
    messages: Vec<Message>,
    state: ChannelState,
    orig: Message,
    parent: Whereabouts,
    sending: SendOptions,
}

impl Session {
    pub async fn answering(&mut self, store: &Store, seq: i64) -> Result<(), SendError> {
        let View { messages, state } = self.state(store, crate::store::now_ms()).await?;
        let trusted = !ignored(state.trust.get(&seq).copied());
        let said = self.message(seq, &messages, &state).await?;
        let Some(said) = said.filter(|_| trusted) else {
            return Err(SendError::Rejected(not_shown(seq)));
        };
        Box::pin(self.by_own_hand_on(&state, &said)).await?;
        let key = format!("answering #{seq}");
        let ev = json!({ "op": "fact.set", "key": key, "value": self.me(), "ttl": ANSWERING_TTL / 1000 });
        let post = Post {
            slot: Some((format!("re:{seq}"), ANSWERING_TTL)),
            ..Default::default()
        };
        match self.event(store, ev, &key, &[], None, &post).await {
            Ok(at) => self.confirm(store, at).await.map(drop),
            Err(e) => Err(self
                .taken(store, e, |who| {
                    format!("{who} is already answering #{seq}; a reply of yours still goes out, under theirs")
                })
                .await),
        }
    }

    /// Whether this seat's reader knows room `id` (client send.ts `known`).
    fn knows_room(&self, id: &str) -> bool {
        let c = &self.reader.rooms;
        c.public_rooms.contains(id)
            || c.member_rooms.contains_key(id)
            || c.room_now.get(id).is_some_and(|r| r.meta.is_some())
    }

    /// client send.ts send, from the options to the post: kiwi-core's refusals and
    /// payload, a room this seat doesn't know refused (after one fresh look), then signed,
    /// sealed and posted.
    pub async fn post_payload(
        &mut self,
        store: &Store,
        body: &str,
        opts: &SendOptions,
    ) -> Result<i64, SendError> {
        let now = crate::store::now_ms();
        let id = opts.id.clone().unwrap_or_else(uuid);
        let payload = kiwi_core::send::payload(self.me(), body, opts, &id, now)
            .map_err(SendError::Rejected)?;
        let named = opts
            .room
            .as_deref()
            .filter(|r| !r.is_empty() && *r != GENERAL_ROOM);
        if let Some(r) = named
            && !self.knows_room(r)
        {
            self.look_again();
            let _ = self.state(store, now).await;
            if !self.knows_room(r) {
                return Err(rejected(format!(
                    "this app doesn't know a room {r} yet, so it won't send there: fetch the channel and try again"
                )));
            }
        }
        let wake: Vec<String> = if opts.ev.is_some() {
            Vec::new()
        } else {
            opts.wake
                .clone()
                .unwrap_or_default()
                .into_iter()
                .take(MAX_WAKE)
                .collect()
        };
        let post = Post {
            slot: opts.slot.as_ref().map(|s| (s.name.clone(), s.ttl)),
            free: opts.free.clone().unwrap_or_default(),
            wake,
            occurrence: opts.occurrence.clone(),
            after: opts.after.as_ref().map(|a| (a.head, a.at)),
            cid: opts.cid.clone(),
        };
        self.send(store, payload, &post).await
    }

    /// messaging.ts send: a message from this seat. `opts.room` is a room's name or id
    /// (`#general` when missing); a reply (`opts.re`) goes to its thread's room. Refused
    /// as TS refuses: the owner's scopes and the hold (`mayI`), an unknown task, a direct
    /// message not to exactly one other active member, and an agent posting to `#general`'s
    /// main thread while only the Lead may.
    pub async fn post_msg(
        &mut self,
        store: &Store,
        body: &str,
        opts: SendOptions,
    ) -> Result<i64, SendError> {
        let sending = self.cleared(store, opts).await?.sending;
        self.post_payload(store, body, &sending).await
    }

    pub async fn may_post(&mut self, store: &Store, opts: SendOptions) -> Result<(), SendError> {
        self.cleared(store, opts).await.map(|_| ())
    }

    pub async fn may_post_in(
        &mut self,
        store: &Store,
        at: &DocPlace,
        opts: SendOptions,
    ) -> Result<(), SendError> {
        let room = opts.room.clone();
        let re = opts.re.clone().unwrap_or_default();
        let Cleared { state, parent, .. } = self.cleared(store, opts).await?;
        if parent.is_some()
            && doc_place_of(&state, None, false, room.as_deref(), parent.as_ref()).as_ref()
                != Some(at)
        {
            return Err(rejected(format!(
                "#{} is in another conversation than this shared doc: nothing was sent",
                re.first().copied().unwrap_or(0)
            )));
        }
        Ok(())
    }

    async fn cleared(&mut self, store: &Store, opts: SendOptions) -> Result<Cleared, SendError> {
        let now = crate::store::now_ms();
        let view = self.state(store, now).await?;
        let state = view.state;
        let me = self.me().to_string();
        let to = resolve_to(&state, opts.to.as_deref()).map_err(SendError::Rejected)?;
        let kind = opts
            .kind
            .clone()
            .unwrap_or_else(|| if opts.ev.is_some() { "event" } else { "msg" }.into());
        let older = self.saved_places();
        let look = AskLookup::over(&state, &older);
        let re = opts.re.clone().unwrap_or_default();
        let named_room = opts.room.as_deref().filter(|r| !r.is_empty());
        let (parent, ordered) = if opts.ev.is_some() {
            (None, None)
        } else {
            self.where_all(&re, &view.messages, &state, &look)
                .await?
                .unzip()
        };
        let mut said_room = None;
        let room: Option<String> = if opts.ev.is_some() {
            None
        } else {
            let named = room_id(&state, named_room).map_err(SendError::Rejected)?;
            let found = parent.as_ref().and_then(|p| p.room.clone());
            if named_room.is_some() && found.as_ref().is_some_and(|r| *r != named) {
                return Err(rejected(format!(
                    "#{} is in another room than the one named, and a reply stays in its message's room: nothing was sent (leave the room out)",
                    re[0]
                )));
            }
            said_room = named_room.map(|_| named.clone());
            Some(found.unwrap_or(named))
        };
        if let Some(t) = opts.task
            && !state.tasks.contains_key(&t)
        {
            return Err(rejected(format!(
                "no task {}",
                kiwi_core::state::tasks::task_id(t)
            )));
        }
        if opts.dm {
            let ok = match to.as_deref() {
                Some([one]) => *one != me && state.members.get(one).is_some_and(|m| m.active),
                _ => false,
            };
            if !ok {
                return Err(rejected(
                    "a direct message goes to exactly one other member: --to @name",
                ));
            }
        }
        let only = opts.direct.as_deref().or_else(|| {
            to.as_ref()
                .filter(|_| opts.dm && !opts.esc)
                .and_then(|t| t.first())
                .map(String::as_str)
        });
        if let Some(name) = only {
            let why = if opts.esc || opts.ev.is_some() {
                Some(NOT_DIRECT_ASK.to_owned())
            } else {
                let out = Outgoing {
                    to: to.as_deref(),
                    re: &re,
                    room: named_room,
                    task: opts.task,
                    dm: opts.dm,
                };
                strays_from_direct(&state, &look, &me, name, &out)
            };
            if let Some(why) = why {
                return Err(rejected(why));
            }
        }
        let in_thread = !re.is_empty();
        let wire = kiwi_core::state::rooms::wire_room(&state, room.as_deref());
        let about_spec = wire.spec.filter(|_| !in_thread && opts.task.is_none());
        let to_main = opts.ev.is_none()
            && wire.room.as_deref().unwrap_or(GENERAL_ROOM) == GENERAL_ROOM
            && match (&parent, about_spec) {
                (Some(p), _) => p.place == Place::Main,
                (None, Some(spec)) => in_main_chat(&look, spec),
                (None, None) => opts.task.is_none() && !opts.dm,
            };
        if to_main && main_chat_closed_to(&state, &me) && !opts.esc && opts.permission.is_none() {
            return Err(rejected(kiwi_core::state::people::MAIN_LEAD_ONLY));
        }
        let mut sending = opts;
        sending.to = to;
        sending.room = wire.room;
        if let Some(spec) = about_spec {
            sending.re = Some(vec![spec]);
        }
        if in_thread {
            sending.task = None;
            sending.dm = false;
        }
        if ordered.is_some() {
            sending.re = ordered;
        }
        let about = match parent.as_ref().map(|p| &p.place) {
            Some(Place::Task { task }) => Some(*task),
            Some(_) => None,
            None => sending.task,
        };
        sending.on = self.speaks_on(store, &state, about).await;
        if let Some(parent) = &parent {
            parent.stay(&state, &me, &mut sending)?;
            parent.stays_there(&state, &look, &me, &sending, said_room.as_deref())?;
        }
        if sending.ev.is_none() {
            open_to(&state, &look, &me, &sending)?;
            Box::pin(self.by_own_hand(&state, sending.room.as_deref())).await?;
            let re = sending.re.as_deref().unwrap_or(&[]);
            Box::pin(self.answers_by_hand(&state, re)).await?;
        }
        let to = sending.to.as_deref().unwrap_or(&[]);
        if let Some(why) = kiwi_core::send::may_i(&state, &me, &kind, sending.ev.as_ref(), to) {
            return Err(rejected(why));
        }
        sending.wake = Some(woken_by(&state, &me, &sending).await);
        Ok(Cleared {
            state,
            parent,
            sending,
        })
    }

    /// messaging.ts replyPlaced: a reply to `seq` in its thread and room. When the
    /// thread is shared and this seat wasn't asked, the reply takes `re:N` for
    /// [`ANSWERING_TTL`]; if another member's answer holds it, this one goes under that
    /// answer instead (Placed.under). `extra` carries `settled`, `files`, `block`.
    pub async fn reply_placed(
        &mut self,
        store: &Store,
        seq: i64,
        body: &str,
        kind: &str,
        extra: SendOptions,
    ) -> Result<Placed, SendError> {
        self.reply_to(store, seq, body, kind, extra, false).await
    }

    pub async fn may_reply(
        &mut self,
        store: &Store,
        seq: i64,
        kind: &str,
    ) -> Result<(), SendError> {
        let extra = SendOptions::default();
        self.replying(store, seq, kind, extra).await.map(|_| ())
    }

    async fn replying(
        &mut self,
        store: &Store,
        seq: i64,
        kind: &str,
        extra: SendOptions,
    ) -> Result<Replying, SendError> {
        let now = crate::store::now_ms();
        let view = self.state(store, now).await?;
        let (messages, state) = (view.messages, view.state);
        let me = self.me().to_string();
        let Some(orig) = self.message(seq, &messages, &state).await? else {
            return Err(rejected(not_shown(seq)));
        };
        if orig.from != me
            && let Some(lead) = kiwi_core::state::asks::lead_holds_for(&state, &me)
            && kiwi_core::state::asks::handed_to_lead(&state, seq).is_some()
        {
            return Err(rejected(format!(
                "#{seq} is handed to {lead}, the Lead: only the Lead or a person answers it, so tell @{lead} what you know in a message instead"
            )));
        }
        let to: Option<Vec<String>> = if orig.from == me {
            orig.to.clone()
        } else {
            Some(vec![orig.from.clone()])
        };
        let older = self.saved_places();
        let look = AskLookup::over(&state, &older);
        let parent = self.where_is(seq, &messages, &state, &look).await?;
        let room = kiwi_core::state::rooms::wire_room(&state, parent.room.as_deref()).room;
        if parent.place == Place::Main
            && room.as_deref().unwrap_or(GENERAL_ROOM) == GENERAL_ROOM
            && main_chat_closed_to(&state, &me)
        {
            let asker = (orig.from != me).then_some(orig.from.as_str());
            return Err(rejected(kiwi_core::state::people::main_chat_reply_refusal(
                asker,
            )));
        }
        let mut replying = extra;
        replying.to = to;
        replying.kind = Some(kind.into());
        replying.re = Some(vec![seq]);
        replying.side = true;
        let about = match &parent.place {
            Place::Task { task } => Some(*task),
            _ => None,
        };
        replying.on = self.speaks_on(store, &state, about).await;
        replying.room = room;
        parent.stay(&state, &me, &mut replying)?;
        parent.stays_there(&state, &look, &me, &replying, None)?;
        open_to(&state, &look, &me, &replying)?;
        Box::pin(self.by_own_hand(&state, replying.room.as_deref())).await?;
        Box::pin(self.answers_by_hand(&state, &[seq])).await?;
        let to = replying.to.as_deref().unwrap_or(&[]);
        if let Some(why) = kiwi_core::send::may_i(&state, &me, kind, None, to) {
            return Err(rejected(why));
        }
        Ok(Replying {
            messages,
            state,
            orig,
            parent,
            sending: replying,
        })
    }

    pub async fn reply_to(
        &mut self,
        store: &Store,
        seq: i64,
        body: &str,
        kind: &str,
        extra: SendOptions,
        into_doc: bool,
    ) -> Result<Placed, SendError> {
        let Replying {
            messages,
            state,
            orig,
            parent,
            sending: mut replying,
        } = self.replying(store, seq, kind, extra).await?;
        let me = self.me().to_string();
        let general = goes_to_general(None, false, None, Some(&parent));
        let read_by = open_direct(
            &state,
            &AskLookup::over(&state, &self.saved_places()),
            &me,
            Some(Answered {
                place: &parent.place,
                room: parent.room.as_deref(),
                re: &[seq],
            }),
            None,
        )
        .or_else(|| two_read(&state, &me, replying.room.as_deref()?));
        let at = (into_doc && kind == "msg")
            .then(|| doc_place_of(&state, None, false, None, Some(&parent)))
            .flatten();
        let line = at.map(|at| {
            let agent = !state.members.get(&me).is_some_and(is_person);
            DocLine::new(at, body, agent)
        });
        replying.block = line.as_ref().map(DocLine::block).or(replying.block);
        replying.wake = Some(woken_by(&state, &me, &replying).await);
        let seat = state.members.get(&me);
        let to_only_me = orig
            .to
            .as_deref()
            .is_some_and(|t| t.len() == 1 && t[0] == me);
        let shared = orig.from != me && !to_only_me && !seat.is_some_and(is_person);
        let asked = state.lead.as_deref() == Some(me.as_str())
            || orig.to.as_deref().is_some_and(|t| t.contains(&me))
            || kiwi_core::changes::mentions_of(&orig.body).contains(&me.to_lowercase());
        let with = |re: i64, claim: bool| {
            let mut o = replying.clone();
            o.re = Some(vec![re]);
            o.slot = claim.then(|| kiwi_core::send::SendSlot {
                name: format!("re:{seq}"),
                ttl: ANSWERING_TTL,
            });
            o
        };
        let placed: Result<Placed, SendError> = async {
        match self
            .post_payload(store, body, &with(seq, shared && !asked))
            .await
        {
            Ok(s) => Ok(Placed {
                seq: s,
                under: None,
general,
read_by,
line: None,
            }),
            Err(SendError::Refused(Refusal::Relay(e))) if e.tag == "Taken" => {
                let holds: i64 = e
                    .message
                    .split('#')
                    .nth(1)
                    .and_then(|r| {
                        r.chars()
                            .take_while(char::is_ascii_digit)
                            .collect::<String>()
                            .parse()
                            .ok()
                    })
                    .unwrap_or(0);
                let older = self.saved_places();
                let look = AskLookup::over(&state, &older);
                let answers = |m: &Message| {
                    let first_re = m.re.as_deref().and_then(|r| r.first());
                    let place = look.place_at(m.seq);
                    m.kind != "event"
                        && first_re == Some(&seq)
                        && place.is_some()
                        && place == look.place_at(seq)
                };
                let held = self
                    .message(holds, &messages, &state)
                    .await
                    .unwrap_or_default();
                let first = held.as_ref().filter(|h| h.from != me).and_then(|h| {
                    messages
                        .iter()
                        .find(|m| m.from == h.from && answers(m))
                        .or_else(|| answers(h).then_some(h))
                });
                let first = match first.cloned() {
                    Some(first) => {
                        let mut near = messages.clone();
                        near.push(first.clone());
                        self.where_is(first.seq, &near, &state, &look)
                            .await
                            .is_ok_and(|under| under.agrees && under.same_conversation(&parent))
                            .then_some(first)
                    }
                    None => None,
                };
                let Some(first) = first else {
                    let s = self.post_payload(store, body, &with(seq, false)).await?;
                    return Ok(Placed {
                        seq: s,
                        under: None,
general,
read_by,
line: None,
                    });
                };
                if let Some(mine) = messages.iter().find(|m| {
                    m.from == me && m.re.as_deref().is_some_and(|r| r.contains(&first.seq))
                }) {
                    return Err(rejected(format!(
                        "you already added #{} under {}'s answer to #{seq}: carry on there with kiwi reply {} \"…\"",
                        mine.seq, first.from, mine.seq
                    )));
                }
                let s = self
                    .post_payload(store, body, &with(first.seq, false))
                    .await?;
                Ok(Placed {
                    seq: s,
                    under: Some((first.seq, first.from.clone())),
general,
read_by,
line: None,
                })
            }
            Err(e) => Err(e),
        }
        }
        .await;
        let mut placed = placed?;
        if let Some(line) = &line {
            placed.line = Some(self.line_of(store, state.head, line, placed.seq).await);
        }
        Ok(placed)
    }

    /// messaging.ts escalate: ask the channel's people (or, while a Lead leads, the Lead)
    /// to decide or do something, optionally in answer to `re`.
    pub async fn escalate(
        &mut self,
        store: &Store,
        body: &str,
        re: Option<i64>,
        ask: EscalateAsk,
    ) -> Result<Escalated, SendError> {
        if ask.direct.is_some() {
            return Err(rejected(NOT_DIRECT_ASK));
        }
        use kiwi_core::state::asks::{HandedOver, handed_over, lead_for_ask};
        if body.trim().is_empty() {
            let what = if ask.step.is_some() {
                "doing"
            } else {
                "deciding"
            };
            return Err(rejected(format!(
                "say what needs {what}: the text is empty"
            )));
        }
        let view = self.state(store, crate::store::now_ms()).await?;
        let (messages, state) = (view.messages, view.state);
        let me = self.me().to_string();
        if state.members.get(&me).is_some_and(is_person) {
            return Err(rejected(
                "escalating is for agents: you're a person, so you decide",
            ));
        }
        if let Some(h) = &ask.handoff {
            let exp = h
                .get("expiresAt")
                .and_then(serde_json::Value::as_i64)
                .unwrap_or(0);
            if exp - crate::store::now_ms() > HANDOFF_MAX_SECONDS * 1000 + 5000 {
                return Err(rejected(format!(
                    "a browser handoff link lasts at most {} minutes",
                    HANDOFF_MAX_SECONDS / 60
                )));
            }
        }
        let asked = match re {
            Some(r) => Some(
                self.message(r, &messages, &state)
                    .await?
                    .ok_or_else(|| rejected(not_shown(r)))?,
            ),
            None => None,
        };
        let parent = match re {
            Some(r) => {
                let older = self.saved_places();
                let look = AskLookup::over(&state, &older);
                Some(self.where_is(r, &messages, &state, &look).await?)
            }
            None => None,
        };
        let people = kiwi_core::state::people::escalation_targets(&state.members, &me);
        if people.is_empty() {
            return Err(rejected("there's no person in this channel to escalate to"));
        }
        let partner = parent
            .as_ref()
            .and_then(|p| p.partner(&state, &me))
            .map(str::to_owned);
        if let Some(p) = &parent
            && (!p.agrees || (matches!(p.place, Place::Dm { .. }) && partner.is_none()))
        {
            p.stay(&state, &me, &mut SendOptions::default())?;
        }
        let seats: Vec<String> = people
            .iter()
            .filter(|n| Some(root_of(n, &state.members)) == partner)
            .cloned()
            .collect();
        let to = if partner.is_none() {
            people
        } else {
            let wrote = seats
                .iter()
                .find(|n| asked.as_ref().is_some_and(|m| m.from == **n));
            let one = wrote.or(seats.first()).unwrap_or(&people[0]);
            vec![one.clone()]
        };
        if ask.choices.is_some() && ask.handoff.is_some() {
            return Err(rejected(
                "a browser handoff has its own Done and Couldn't answers; leave out the options",
            ));
        }
        if let Some(unknown) = ask
            .holds
            .iter()
            .flatten()
            .find(|id| !state.tasks.contains_key(*id) && !state.ask_heads.contains_key(*id))
        {
            return Err(rejected(format!(
                "{unknown} is neither a task nor a person's message here: --holds names tasks like T7 and asks like #18"
            )));
        }
        if let (Some(task), Some(r)) = (ask.task, re) {
            let place = parent.as_ref().map(|p| &p.place);
            if !matches!(place, Some(Place::Task { task: t }) if *t == task) {
                let tid = kiwi_core::state::tasks::task_id;
                let where_ = match place {
                    Some(Place::Task { task: t }) => format!("in {}'s thread", tid(*t)),
                    Some(Place::Dm { .. }) => "in a direct thread".into(),
                    _ => "in the main conversation".into(),
                };
                return Err(rejected(format!(
                    "#{r} is {where_}, and an answer to it goes there, not in {}'s thread: leave out the task or the message it answers",
                    tid(task)
                )));
            }
        }
        let lead = if ask.handoff.is_some()
            || ask.permission.is_some()
            || ask.decision.as_deref() == Some("irreversible")
        {
            None
        } else {
            lead_for_ask(&state, &me)
        };
        let with_person = partner
            .as_ref()
            .filter(|p| state.members.get(*p).is_some_and(is_person));
        let opener_person = match (&parent, with_person) {
            (Some(at), Some(partner)) if lead.is_some() => {
                self.person_opened(at, partner, &messages, &state).await?
            }
            _ => false,
        };
        if let Some(lead) = lead.filter(|_| !opener_person) {
            let holds: Option<Vec<String>> = ask.holds.as_ref().map(|hs| {
                hs.iter()
                    .map(|id| {
                        if state.tasks.contains_key(id) {
                            kiwi_core::state::tasks::task_id(*id)
                        } else {
                            format!("#{id}")
                        }
                    })
                    .collect()
            });
            let text = handed_over(
                &me,
                body,
                &HandedOver {
                    choices: ask.choices.as_deref(),
                    holds: holds.as_deref().filter(|h| !h.is_empty()),
                    decision: ask.decision.as_deref(),
                    area: ask.area.as_deref(),
                    step: ask.step.as_ref(),
                },
            );
            let tell = partner.filter(|p| *p != lead);
            let opts = SendOptions {
                to: Some(vec![lead.clone()]),
                kind: Some("blocking".into()),
                task: ask.task,
                dm: tell.is_some(),
                re: re.filter(|_| tell.is_none()).map(|r| vec![r]),
                ..SendOptions::default()
            };
            let seq = self.post_msg(store, &text, opts).await?;
            self.confirm(store, seq).await?;
            return Ok(Escalated {
                seq,
                to: vec![lead.clone()],
                also: Vec::new(),
                lead: Some(lead),
                tell,
            });
        }
        let tell = partner.filter(|_| seats.is_empty());
        let quiet = ask.handoff.is_some() || ask.permission.is_some() || ask.step.is_some();
        let opts = SendOptions {
            to: Some(to.clone()),
            kind: Some("blocking".into()),
            esc: true,
            handoff: ask.handoff,
            choices: ask.choices,
            task: ask.task,
            holds: ask.holds.filter(|h| !h.is_empty()),
            decision: ask.decision,
            area: ask.area,
            step: ask.step.as_ref().and_then(|s| serde_json::to_value(s).ok()),
            id: ask.id,
            permission: ask.permission,
            dm: tell.is_some(),
            re: re.filter(|_| tell.is_none()).map(|r| vec![r]),
            ..SendOptions::default()
        };
        let seq = self.post_msg(store, body, opts).await?;
        self.confirm(store, seq).await?;
        let also = if quiet {
            Vec::new()
        } else {
            state
                .members
                .values()
                .filter(|x| answers_decisions(&state.members, &x.name) && !to.contains(&x.name))
                .map(|x| x.name.clone())
                .collect()
        };
        Ok(Escalated {
            seq,
            to,
            also,
            lead: None,
            tell,
        })
    }

    async fn person_opened(
        &mut self,
        at: &Whereabouts,
        partner: &str,
        messages: &[Message],
        state: &ChannelState,
    ) -> Result<bool, SendError> {
        let start = kiwi_core::state::asks::direct_thread_start(state, at.start, &at.place);
        let opener = if start.whole {
            self.message(start.first, messages, state).await?
        } else {
            None
        };
        match opener.and_then(|m| state.members.get(&m.from)) {
            Some(by) => Ok(is_person(by)),
            None => Err(rejected(format!(
                "this can't tell any more who started the direct thread with @{partner}, so it can't tell whether the question goes to @{partner} or to the Lead: nothing was sent (write to @{partner} with kiwi send --to @{partner} \"…\", or ask without --re)"
            ))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kiwi_core::state::types::Member;

    fn member(name: &str, pk: &str, human: bool, owner: bool) -> Member {
        serde_json::from_value(serde_json::json!({
            "name": name, "pk": pk, "active": true, "owner": owner,
            "kind": if human { "human" } else { "agent" },
            "scopes": ["post", "tasks"], "joined": 1, "lastSeen": 1, "messages": 0
        }))
        .unwrap_or_else(|e| panic!("member: {e}"))
    }

    fn state_with(ms: &[Member]) -> ChannelState {
        let mut s = ChannelState::default();
        for m in ms {
            s.members.insert(m.name.clone(), m.clone());
        }
        s
    }

    #[test]
    fn everyone_is_star_and_names_stay() {
        let s = state_with(&[]);
        assert_eq!(
            resolve_to(&s, Some(&["Everyone".into(), "ash".into()])).unwrap(),
            Some(vec!["*".into()])
        );
        assert_eq!(
            resolve_to(&s, Some(&["ash".into()])).unwrap(),
            Some(vec!["ash".into()])
        );
        assert_eq!(resolve_to(&s, None).unwrap(), None);
    }

    #[test]
    fn a_role_nobody_has_is_refused() {
        let s = state_with(&[member("ash", "pa", false, false)]);
        assert_eq!(
            resolve_to(&s, Some(&["role:reviewer".into()])).unwrap_err(),
            "no member has role role:reviewer"
        );
    }

    #[test]
    fn general_when_no_room_is_named() {
        let s = state_with(&[]);
        assert_eq!(room_id(&s, None).unwrap(), "general");
        assert_eq!(
            room_id(&s, Some("nowhere")).unwrap_err(),
            "no room nowhere: kiwi rooms lists them"
        );
    }

    #[test]
    fn only_escalations_wake_people_and_never_the_sender() {
        let s = state_with(&[
            member("jo", "pjo", true, true),
            member("ash", "pash", false, false),
        ]);
        let plain = SendOptions {
            to: Some(vec!["jo".into()]),
            ..SendOptions::default()
        };
        assert!(wake_list(&s, "ash", &plain).is_empty());
        let esc = SendOptions { esc: true, ..plain };
        assert_eq!(wake_list(&s, "ash", &esc), vec!["pjo".to_string()]);
        assert!(wake_list(&s, "jo", &esc).is_empty());
    }

    #[test]
    fn a_line_wakes_the_same_phones_as_in_the_app() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("../../../kiwi-core/vectors/phone_wake.json"))
                .unwrap();
        let mut s = state_with(&[]);
        s.members = serde_json::from_value(v["members"].clone()).unwrap();
        s.rooms = serde_json::from_value(v["rooms"].clone()).unwrap();
        let cases = v["cases"].as_array().unwrap();
        assert!(cases.len() > 300);
        for c in cases {
            let sent: SendOptions = serde_json::from_value(c["send"].clone()).unwrap();
            let me = c["me"].as_str().unwrap();
            assert_eq!(json!(wake_list(&s, me, &sent)), c["want"], "{c}");
        }
    }

    #[test]
    fn a_members_only_room_wakes_only_the_people_in_it() {
        let mut s = state_with(&[
            member("jo", "pjo", true, true),
            member("ash", "pash", false, false),
        ]);
        let seat = |n: &str| json!({ "name": n, "pk": format!("p{n}") });
        for (id, members) in [
            ("with-jo", json!([seat("jo"), seat("ash")])),
            ("without-jo", json!([seat("ash")])),
        ] {
            let room =
                json!({ "id": id, "name": id, "createdBy": "ash", "at": 1, "members": members });
            s.rooms
                .insert(id.into(), serde_json::from_value(room).unwrap());
        }
        let esc = |room: &str| SendOptions {
            to: Some(vec!["jo".into()]),
            room: Some(room.into()),
            esc: true,
            ..SendOptions::default()
        };
        assert_eq!(
            wake_list(&s, "ash", &esc("with-jo")),
            vec!["pjo".to_string()]
        );
        assert!(wake_list(&s, "ash", &esc("without-jo")).is_empty());
        assert!(wake_list(&s, "ash", &esc("not-known-yet")).is_empty());
        assert_eq!(
            wake_list(&s, "ash", &esc(GENERAL_ROOM)),
            vec!["pjo".to_string()]
        );
    }
}
