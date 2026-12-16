//! A seat posting a message: the send path of src/agent/messaging.ts (send, resolveTo,
//! replyPlaced) and the room checks of packages/core/src/client/send.ts. The payload
//! and its refusals are kiwi-core's (`kiwi_core::send`); this reads the channel, picks the
//! room and thread, works out whom to wake, and posts through [`Session::send`].

use super::relay_api::Refusal;
use super::send::{Post, SendError, uuid};
use super::state::Session;
use crate::store::Store;
use kiwi_core::ChannelState;
use kiwi_core::agent_state::EVERYONE;
use kiwi_core::room_rules::{is_person, person_of};
use kiwi_core::send::SendOptions;
use kiwi_core::state::people::answers_decisions;
use kiwi_core::state::types::{Member, Place};
use kiwi_core::wire::{GENERAL_ROOM, Message};

/// push.ts MAX_WAKE: the most members one post wakes.
pub const MAX_WAKE: usize = 32;
/// messaging.ts ANSWERING_TTL: how long a reply holds `re:N`, in milliseconds.
pub const ANSWERING_TTL: i64 = 600_000;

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
            .ok_or_else(|| format!("no room {n}: kiwi rooms lists them")),
    }
}

/// phone-wake.ts wakeList: the people an escalation wakes on their phones (their seats'
/// keys), never the sender's own person, at most [`MAX_WAKE`].
pub fn wake_list(state: &ChannelState, me: &str, s: &SendOptions) -> Vec<String> {
    if !s.esc || s.kind.as_deref() == Some("event") || s.ev.is_some() {
        return Vec::new();
    }
    let members = &state.members;
    let mut named: Vec<String> = s.to.clone().unwrap_or_default();
    if s.handoff.is_none() && s.permission.is_none() && s.step.is_none() {
        for m in members.values() {
            if answers_decisions(members, &m.name) && !named.contains(&m.name) {
                named.push(m.name.clone());
            }
        }
    }
    let seats: Vec<&Member> = members.values().collect();
    let mut people: Vec<String> = Vec::new();
    for name in &named {
        if let Some(seat) = members.get(name)
            && seat.active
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
            x.active && is_person(*x) && x.name != me && people.contains(&person_of(*x, &seats))
        })
        .map(|x| x.pk.clone())
        .take(MAX_WAKE)
        .collect()
}

/// Where a reply went: its seq, and the answer it went under when someone else's answer
/// already held the thread (`under: (answer, by)`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placed {
    pub seq: i64,
    pub under: Option<(i64, String)>,
}

impl Session {
    /// Whether this seat's reader knows room `id` (client send.ts `known`).
    fn knows_room(&self, id: &str) -> bool {
        let c = &self.reader.rooms;
        c.public_rooms.as_ref().is_some_and(|r| r.contains(id))
            || c.member_rooms.as_ref().is_some_and(|r| r.contains_key(id))
            || c.room_now.get(id).is_some_and(|r| r.meta.is_some())
    }

    /// The members of private room `id` as this seat holds them, if it is one.
    fn inside(&self, id: &str) -> Option<Vec<String>> {
        let c = &self.reader.rooms;
        c.member_rooms
            .as_ref()
            .and_then(|r| r.get(id))
            .map(|r| r.members.iter().map(|m| m.name.clone()).collect())
            .or_else(|| {
                c.room_now
                    .get(id)
                    .and_then(|r| r.meta.as_ref())
                    .map(|m| m.members.iter().map(|m| m.name.clone()).collect())
            })
    }

    /// client send.ts send, from the options to the post: kiwi-core's refusals and
    /// payload, a room this seat doesn't know refused (after one fresh look), the wake list
    /// kept to a private room's members, then signed, sealed and posted.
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
        let inside = named.and_then(|r| self.inside(r));
        let wake: Vec<String> = if opts.ev.is_some() {
            Vec::new()
        } else {
            opts.wake
                .clone()
                .unwrap_or_default()
                .into_iter()
                .filter(|w| inside.as_ref().is_none_or(|i| i.contains(w)))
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
        let now = crate::store::now_ms();
        let view = self.state(store, now).await?;
        let state = view.state;
        let me = self.me().to_string();
        let to = resolve_to(&state, opts.to.as_deref()).map_err(SendError::Rejected)?;
        let kind = opts
            .kind
            .clone()
            .unwrap_or_else(|| if opts.ev.is_some() { "event" } else { "msg" }.into());
        if let Some(why) = kiwi_core::send::may_i(
            &state,
            &me,
            &kind,
            opts.ev.as_ref(),
            to.as_deref().unwrap_or(&[]),
        ) {
            return Err(rejected(why));
        }
        let first_re = opts.re.as_ref().and_then(|r| r.first().copied());
        let named_room = opts.room.as_deref().filter(|r| !r.is_empty());
        let parent = if named_room.is_none() {
            first_re.and_then(|s| state.room_of.get(&s).cloned())
        } else {
            None
        };
        let room: Option<String> = if opts.ev.is_some() {
            None
        } else {
            match parent {
                Some(p) => Some(p),
                None => Some(room_id(&state, named_room).map_err(SendError::Rejected)?),
            }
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
        let in_thread = first_re.is_some();
        let wire = kiwi_core::state::rooms::wire_room(&state, room.as_deref());
        let about_spec = wire.spec.filter(|_| !in_thread && opts.task.is_none());
        let thread = if in_thread { first_re } else { about_spec };
        let parent_place = thread.and_then(|t| state.place_of.get(&t));
        let to_main = opts.ev.is_none()
            && wire.room.as_deref().unwrap_or(GENERAL_ROOM) == GENERAL_ROOM
            && match thread {
                Some(_) => !matches!(
                    parent_place,
                    Some(Place::Task { .. }) | Some(Place::Dm { .. })
                ),
                None => opts.task.is_none() && !opts.dm,
            };
        let seat = state.members.get(&me);
        if state.main_lead_only
            && to_main
            && seat.is_some_and(|m| !is_person(m))
            && state.lead.as_deref() != Some(me.as_str())
            && !opts.esc
            && opts.permission.is_none()
        {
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
        sending.wake = Some(wake_list(&state, &me, &sending));
        self.post_payload(store, body, &sending).await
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
        let now = crate::store::now_ms();
        let view = self.state(store, now).await?;
        let (messages, state) = (view.messages, view.state);
        let me = self.me().to_string();
        let Some(orig) = messages.iter().find(|m| m.seq == seq).cloned() else {
            return Err(rejected(format!("no message #{seq}")));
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
        if let Some(why) =
            kiwi_core::send::may_i(&state, &me, kind, None, to.as_deref().unwrap_or(&[]))
        {
            return Err(rejected(why));
        }
        let room_of = state
            .room_of
            .get(&seq)
            .cloned()
            .or_else(|| orig.room.clone());
        let mut replying = extra;
        replying.to = to;
        replying.kind = Some(kind.into());
        replying.re = Some(vec![seq]);
        replying.side = true;
        replying.room = kiwi_core::state::rooms::wire_room(&state, room_of.as_deref()).room;
        replying.wake = Some(wake_list(&state, &me, &replying));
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
        match self
            .post_payload(store, body, &with(seq, shared && !asked))
            .await
        {
            Ok(s) => Ok(Placed {
                seq: s,
                under: None,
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
                let answers = |m: &Message| {
                    m.kind != "event" && m.re.as_deref().is_some_and(|r| r.contains(&seq))
                };
                let held = (holds > 0)
                    .then(|| messages.iter().find(|m| m.seq == holds))
                    .flatten();
                let first = held.filter(|h| h.from != me).and_then(|h| {
                    messages
                        .iter()
                        .find(|m| m.from == h.from && answers(m))
                        .or_else(|| answers(h).then_some(h))
                });
                let Some(first) = first.cloned() else {
                    let s = self.post_payload(store, body, &with(seq, false)).await?;
                    return Ok(Placed {
                        seq: s,
                        under: None,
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
                })
            }
            Err(e) => Err(e),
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
}
