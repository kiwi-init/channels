//! Port of src/agent/state.ts: the pure session rules (`poisoned`, `strangers`). The rest of
//! that file is the session itself (relay calls, the cache), which stays with the caller.
//! Also holds src/agent/wants.ts (which messages wake a seat: `narrows`, `waitingTask`,
//! `wants`) and the `Delivery` options and `EVERYONE` from src/agent/shared.ts.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::changes::mentions_of;
use crate::client::{is_directed_at, is_for_agent};
use crate::duty::{names_off_duty_lead, off_duty_leads};
use crate::js;
use crate::personality::persona_answers;
use crate::room_rules::{root_of, sent_here, sent_to};
use crate::serde_util::{OMap, is_false};
use crate::state::asks::AskLookup;
use crate::state::asks::lead_answer_of;
use crate::state::outside::Outside;
use crate::state::people::is_person;
use crate::state::places::{Whereabouts, thread_members};
use crate::state::rooms::message_sent_to;
use crate::state::specs::{
    changed_after_approval, free_agents, hears_about_spec, on_spec, spec_of_comment,
};
use crate::state::tasks::open_round;
use crate::state::types::{FoldBase, MemberKind, Place, RosterMember, RoundResult, Task};
use crate::state::{ChannelState, Role};
use crate::wire::{GENERAL_ROOM, Message, TaskState, ignored, truthy};

/// What the fold says of a message from a name that isn't on the roster.
pub const NOT_A_MEMBER: &str = " isn't a member";

/// `poisoned(base, roster)`: a kept base that called someone on the roster now (a person or an
/// agent, not a computer) a non-member, so it was folded under a short roster and must be
/// rebuilt.
pub fn poisoned(base: &FoldBase, roster: &[RosterMember]) -> bool {
    let names: HashSet<&str> = roster
        .iter()
        .filter(|r| r.kind != Some(MemberKind::Computer))
        .map(|r| r.name.as_str())
        .collect();
    base.rejected.iter().any(|(_, why)| {
        why.strip_suffix(NOT_A_MEMBER)
            .is_some_and(|name| names.contains(name))
    })
}

/// `strangers(rejected, after)`: whether anything after `after` was refused as from a
/// non-member or as unsigned by its key, which a newer roster might explain.
pub fn strangers<I, S>(rejected: I, after: i64) -> bool
where
    I: IntoIterator<Item = (i64, S)>,
    S: AsRef<str>,
{
    rejected.into_iter().any(|(seq, why)| {
        let why = why.as_ref();
        seq > after && (why.ends_with(NOT_A_MEMBER) || why.starts_with("not signed by "))
    })
}

// ---- src/agent/shared.ts ----

/// `EVERYONE`: the names that address the whole channel.
pub const EVERYONE: [&str; 3] = ["all", "everyone", "*"];

/// `Delivery`: how a seat reads the channel, which widens or narrows what `wants` lets through.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    /// Everything that reaches the seat's rooms.
    #[serde(default, skip_serializing_if = "is_false")]
    pub all: bool,
    /// Every chat message, not only those for the seat.
    #[serde(default, skip_serializing_if = "is_false")]
    pub chat: bool,
    /// Only what is addressed to the seat.
    #[serde(default, skip_serializing_if = "is_false")]
    pub for_me: bool,
    /// Only one thread, by any of its messages' seq.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<i64>,
    /// Only one room.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    /// A loop session: while its round waits on a verdict, only what changes its work.
    #[serde(default, rename = "loop", skip_serializing_if = "is_false")]
    pub loop_: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub by_agent: bool,
}

// ---- src/agent/wants.ts ----

/// `narrows(d)`: whether a delivery keeps to less than the seat's usual view.
pub fn narrows(d: &Delivery) -> bool {
    d.thread.is_some() || d.room.is_some() || d.for_me || d.loop_ || d.by_agent
}

/// `waitingTask(state, me)`: the first task `me` owns that isn't done and has a round open for
/// someone else's verdict.
pub fn waiting_task(state: &ChannelState, me: &str) -> Option<i64> {
    state
        .tasks
        .values()
        .find(|t| {
            t.owner.as_deref() == Some(me)
                && t.state != TaskState::Done
                && t.review.as_deref() != Some(me)
                && open_round(t).is_some()
        })
        .map(|t| t.id)
}

/// A JSON number read as a `Map` key or `===` operand: only a whole number matches a seq.
fn num(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    v.as_i64().or_else(|| {
        v.as_f64()
            .filter(|f| f.fract() == 0.0 && f.abs() < 9.0e15)
            .map(|f| f as i64)
    })
}

fn ev_field<'a>(m: &'a Message, key: &str) -> Option<&'a Value> {
    m.ev.as_ref()?.get(key)
}

fn result_seq(r: &RoundResult) -> Option<i64> {
    match r {
        RoundResult::Open => None,
        RoundResult::Approved { seq, .. }
        | RoundResult::Rejected { seq, .. }
        | RoundResult::Withdrawn { seq } => Some(*seq),
    }
}

/// `endsMyWait`: the update that closed the seat's round, or that took the task from it.
fn ends_my_wait(me: &str, seq: i64, task: Option<&Task>) -> bool {
    let Some(task) = task else { return false };
    if let Some(round) = task.rounds.last() {
        if result_seq(&round.result) == Some(seq)
            && (round.by == me || task.owner.as_deref() == Some(me))
        {
            return true;
        }
    }
    task.handed_off
        .as_ref()
        .is_some_and(|h| h.seq == seq && h.from == me)
}

/// `inMyThread`: the seat is one of the people in the message's thread.
fn in_my_thread(state: Option<&ChannelState>, seq: i64, me: &str) -> bool {
    state.is_some_and(|s| {
        let root = s.thread_of.get(&seq).copied().unwrap_or(seq);
        s.thread_people
            .get(&root)
            .is_some_and(|people| people.contains(me))
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Standing {
    persona: Option<(String, Role)>,
    lead: Option<String>,
    off_duty: Vec<String>,
    waiting: Option<i64>,
    free: bool,
    rooms: Vec<(String, bool, bool)>,
    threads: Vec<i64>,
    tasks: Vec<i64>,
    specs: Vec<(i64, usize)>,
    answers: Vec<(i64, String)>,
}

pub fn standing(state: &ChannelState, me: &str, upto: i64) -> Standing {
    let mine = |people: &[String]| people.iter().any(|p| p == me);
    Standing {
        persona: state
            .members
            .get(me)
            .and_then(|m| m.persona.as_ref())
            .map(|p| (p.name.clone(), p.role)),
        lead: state.lead.clone(),
        off_duty: off_duty_leads(state),
        waiting: waiting_task(state, me),
        free: free_agents(state, None).iter().any(|a| a == me),
        rooms: state
            .rooms
            .iter()
            .map(|(id, room)| {
                let posts = room.posters.as_ref().is_some_and(|p| mine(p));
                (id.clone(), sent_here(state, id, me), posts)
            })
            .filter(|(_, sent, posts)| *sent || *posts)
            .collect(),
        threads: state
            .thread_people
            .iter()
            .filter(|(root, people)| **root <= upto && people.contains(me))
            .map(|(root, _)| *root)
            .collect(),
        tasks: state
            .tasks
            .keys()
            .copied()
            .filter(|task| {
                *task <= upto && mine(&thread_members(state, &Place::Task { task: *task }))
            })
            .collect(),
        specs: state
            .specs
            .iter()
            .filter(|(ask, _)| **ask <= upto && on_spec(state, **ask).contains(me))
            .map(|(ask, spec)| {
                let changes = spec.changes.iter().flatten().filter(|seq| **seq <= upto);
                (*ask, changes.count())
            })
            .collect(),
        answers: state
            .lead_owned
            .values()
            .filter_map(|owned| owned.answer.as_ref())
            .filter(|answer| answer.seq <= upto)
            .map(|answer| (answer.seq, answer.to.clone()))
            .collect(),
    }
}

pub fn mentions_me(m: &Message, me: &str) -> bool {
    mentions_of(&m.body).contains(&js::lower(me))
}

fn wants_while_waiting(me: &str, m: &Message, state: Option<&ChannelState>, task: i64) -> bool {
    if m.kind == "event" {
        return (m.op() == Some("task.update") && num(ev_field(m, "task")) == Some(task))
            || m.op() == Some("hold.set");
    }
    let place = state.and_then(|s| s.place_of.get(&m.seq));
    is_directed_at(m, me)
        || mentions_me(m, me)
        || in_my_thread(state, m.seq, me)
        || matches!(place, Some(Place::Task { task: t }) if *t == task)
}

fn starts_spec(m: &Message) -> bool {
    m.op() == Some("spec.approve")
        || (m.op() == Some("spec.result")
            && ev_field(m, "verdict").and_then(Value::as_str) == Some("back"))
}

fn spec_news(me: &str, m: &Message, state: &ChannelState) -> bool {
    let op = m.op();
    if !matches!(op, Some("spec.set" | "spec.approve" | "spec.result")) {
        return false;
    }
    let Some(ask) = num(ev_field(m, "ask")) else {
        return false;
    };
    let Some(spec) = state.specs.get(&ask) else {
        return false;
    };
    if state.rejected.contains_key(&m.seq) {
        return false;
    }
    if op == Some("spec.set") && !changed_after_approval(spec, m.seq) {
        return false;
    }
    if op == Some("spec.result") && ev_field(m, "verdict").and_then(Value::as_str) != Some("back") {
        return false;
    }
    if on_spec(state, ask).contains(me) {
        return true;
    }
    starts_spec(m)
        && (state.lead.as_deref() == Some(me) || free_agents(state, None).iter().any(|a| a == me))
}

fn spec_comment(me: &str, m: &Message, state: &ChannelState) -> bool {
    if m.kind == "event" {
        return false;
    }
    spec_of_comment(state, m.seq).is_some_and(|spec| hears_about_spec(state, spec.ask, me))
}

/// `sentTo(m.ev, me, state.members)` for a room event's own member list.
fn ev_sent_to(list: &Value, me: &str, state: &ChannelState) -> bool {
    let Some(list) = list.as_array() else {
        // TypeScript would throw on `.some` of a non-array; nothing such folds.
        return false;
    };
    let mine = root_of(me, &state.members);
    list.iter().any(|x| {
        x.get("name")
            .and_then(Value::as_str)
            .is_some_and(|n| n == me || root_of(n, &state.members) == mine)
    })
}

fn room_of<'a>(state: Option<&'a ChannelState>, m: &'a Message) -> &'a str {
    state
        .and_then(|s| s.room_of.get(&m.seq))
        .map(String::as_str)
        .or(m.room.as_deref())
        .unwrap_or(GENERAL_ROOM)
}

/// `wants(me, m, state, d)`: whether message `m` should reach seat `me`, given the folded
/// channel (`None` before there is one) and how the seat reads it.
pub fn wants(me: &str, m: &Message, state: Option<&ChannelState>, d: &Delivery) -> bool {
    wants_with(me, m, state, d, None)
}

/// `wants` with the places of older lines that a saved state keeps.
pub fn wants_with(
    me: &str,
    m: &Message,
    state: Option<&ChannelState>,
    d: &Delivery,
    older: Option<&OMap<i64, Whereabouts>>,
) -> bool {
    let event = m.kind == "event";
    if m.from == me {
        return false;
    }
    if ignored(state.and_then(|s| s.trust.get(&m.seq).copied())) {
        return false;
    }
    if event && !d.all && state.is_some_and(|s| s.rejected.contains_key(&m.seq)) {
        return false;
    }
    if event && matches!(m.op(), Some("room.create" | "room.members")) {
        if let (Some(list), Some(s)) = (ev_field(m, "members"), state) {
            if truthy(Some(list)) && !ev_sent_to(list, me, s) {
                return false;
            }
        }
    }
    if let Some(s) = state {
        let outside = |who| Outside::of(s, AskLookup::with(s, older), who);
        if outside(Some(me)).surely_hides(m) || (d.by_agent && outside(None).hides(m)) {
            return false;
        }
    }
    if !event {
        if let Some(s) = state {
            if !message_sent_to(s, m, me) {
                return false;
            }
        }
    }
    if let Some(room) = &d.room {
        if !event && room_of(state, m) != room {
            return false;
        }
    }
    if d.all {
        let plain = || Delivery {
            all: false,
            ..d.clone()
        };
        let look = |s| Outside::of(s, AskLookup::with(s, older), Some(me));
        return !state.is_some_and(|s| look(s).unsure(m))
            || wants_with(me, m, state, &plain(), older);
    }
    if let Some(thread) = d.thread {
        let root = |seq: i64| {
            state
                .and_then(|s| s.thread_of.get(&seq).copied())
                .unwrap_or(seq)
        };
        return !event && root(m.seq) == root(thread);
    }
    if d.loop_
        && event
        && m.op() == Some("task.update")
        && ends_my_wait(
            me,
            m.seq,
            state.and_then(|s| num(ev_field(m, "task")).and_then(|t| s.tasks.get(&t))),
        )
    {
        return true;
    }
    let waiting = if d.loop_ {
        state.and_then(|s| waiting_task(s, me))
    } else {
        None
    };
    if let Some(task) = waiting {
        return wants_while_waiting(me, m, state, task);
    }
    if let Some(s) = state {
        if spec_news(me, m, s) || spec_comment(me, m, s) {
            return true;
        }
    }
    let settled = match state {
        Some(s) if !event => lead_answer_of(s, m.seq, m.re.as_deref()),
        _ => None,
    };
    if let Some((to, author)) = &settled {
        if to == me {
            return true;
        }
        if author == me && !mentions_me(m, me) {
            return false;
        }
    }
    let persona = state
        .and_then(|s| s.members.get(me))
        .and_then(|x| x.persona.as_ref())
        .map(|p| (p.name.as_str(), p.role));
    let to = m.to.as_deref();
    let addressed = is_directed_at(m, me)
        || to.is_some_and(|to| to.iter().any(|t| t == "*"))
        || to.is_some_and(|to| {
            to.iter().any(|t| {
                t.strip_prefix("role:")
                    .is_some_and(|role| persona_answers(persona, role))
            })
        });
    if event {
        return addressed
            || matches!(
                m.op(),
                Some(
                    "hello"
                        | "room.create"
                        | "room.rename"
                        | "charter.set"
                        | "repos.set"
                        | "hold.set"
                )
            );
    }
    if d.chat {
        return true;
    }
    if mentions_me(m, me) {
        return true;
    }
    if let Some(s) = state {
        if s.lead.as_deref() == Some(me) && names_off_duty_lead(s, m) {
            return true;
        }
    }
    let in_thread = in_my_thread(state, m.seq, me);
    if let Some(s) = state {
        if let Some(place) = s.place_of.get(&m.seq) {
            if !matches!(place, Place::Main) {
                return is_directed_at(m, me)
                    || thread_members(s, place).iter().any(|n| n == me)
                    || in_thread;
            }
        }
    }
    let asking = is_for_agent(m, me) && (m.kind == "ask" || m.kind == "blocking");
    if d.for_me {
        return addressed || asking;
    }
    let room = room_of(state, m);
    let here = state.and_then(|s| s.rooms.get(room));
    let sender = state.and_then(|s| s.members.get(&m.from));
    let lead_hears = here.is_some_and(|h| h.members.is_none())
        && state.is_some_and(|s| s.lead.as_deref() == Some(me))
        && sender.is_some_and(is_person);
    let mine = room == GENERAL_ROOM
        || here.is_some_and(|h| {
            h.posters
                .as_ref()
                .is_some_and(|p| p.iter().any(|x| x == me))
        })
        || here
            .and_then(|h| h.spec)
            .is_some_and(|ask| state.is_some_and(|s| on_spec(s, ask).contains(me)))
        || (here.is_some_and(|h| h.members.is_some())
            && state.is_some_and(|s| sent_to(here, me, &s.members)))
        || lead_hears;
    addressed || asking || in_thread || (mine && to.is_none_or(|to| to.is_empty()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(name: &str, kind: Option<MemberKind>) -> RosterMember {
        serde_json::from_value(serde_json::json!({
            "name": name, "pk": "pk", "owner": false, "at": 0, "active": true,
            "kind": kind.map(MemberKind::as_str),
        }))
        .unwrap()
    }

    fn base(rejected: &[(i64, &str)]) -> FoldBase {
        let mut b: FoldBase = serde_json::from_value(serde_json::json!({
            "n": 0, "members": [], "lead": null, "charter": null, "hold": null,
            "compact": null, "compactProposal": null, "scopesByKey": [], "scopeSets": [],
            "roleSets": [], "tasks": [], "facts": [], "leases": [], "reactions": [],
            "reactSeqs": [], "chatBy": [], "edits": [], "deleted": [], "trust": [],
            "rejected": [], "asks": [], "answered": [], "threadOf": [], "threadPeople": [],
            "rooms": [], "roomOf": [], "placeOf": [],
        }))
        .unwrap();
        b.rejected = rejected.iter().map(|(s, w)| (*s, w.to_string())).collect();
        b
    }

    // test/trim-roster.test.ts: "a cached base that called a current member a non-member is
    // dropped and rebuilt from the relay (T1004)".
    #[test]
    fn a_base_that_called_a_current_member_a_non_member_is_poisoned() {
        let roster = vec![
            member("human", Some(MemberKind::Human)),
            member("gentle", None),
        ];
        assert!(poisoned(&base(&[(3, "gentle isn't a member")]), &roster));
        assert!(!poisoned(&base(&[(3, "stranger isn't a member")]), &roster));
        assert!(!poisoned(&base(&[]), &roster));
        assert!(!poisoned(&base(&[(3, "gentle isn't trusted")]), &roster));
    }

    // test/trim-roster.test.ts: "a base that rejected a computer's name isn't treated as
    // poisoned, so nothing refetches (T1004)".
    #[test]
    fn a_base_that_rejected_a_computers_name_is_not_poisoned() {
        let roster = vec![
            member("human", Some(MemberKind::Human)),
            member("laptop", Some(MemberKind::Computer)),
        ];
        assert!(!poisoned(&base(&[(9, "laptop isn't a member")]), &roster));
    }

    #[test]
    fn strangers_are_refusals_after_the_mark() {
        let rejected = [(4, "ana isn't a member"), (7, "not signed by bo's key")];
        assert!(strangers(rejected, 0));
        assert!(strangers(rejected, 6));
        assert!(!strangers(rejected, 7));
        assert!(!strangers([(9, "only the owner sets the charter")], 0));
        assert!(!strangers(Vec::<(i64, String)>::new(), 0));
    }

    // ---- wants (src/agent/wants.ts) ----

    use crate::duty::{names_off_duty_lead, off_duty_leads};
    use crate::state::fold::fold;
    use crate::state::types::Roster;
    use crate::wire::Message;
    use serde_json::{Value, json};

    const T0: i64 = 1_760_000_000_000;

    /// A signed-looking log: every message carries its sender's roster key.
    struct Log {
        roster: Roster,
        msgs: Vec<Message>,
    }

    impl Log {
        /// `[name, kind, role]` seats; the first is the owner.
        fn new(seats: &[(&str, &str, Option<&str>)]) -> Log {
            let roster = seats
                .iter()
                .enumerate()
                .map(|(i, (name, kind, role))| {
                    serde_json::from_value(json!({
                        "name": name, "pk": format!("pk-{name}"), "owner": i == 0, "at": i,
                        "active": true, "kind": kind, "role": role,
                    }))
                    .unwrap()
                })
                .collect();
            Log {
                roster,
                msgs: Vec::new(),
            }
        }

        fn say(&mut self, from: &str, kind: &str, body: &str, extra: Value) -> Message {
            let seq = self.msgs.len() as i64 + 1;
            let mut m = json!({
                "v": 1, "id": format!("s{seq}"), "from": from, "kind": kind, "body": body,
                "ts": T0 + seq * 1000, "ops": 37, "pk": format!("pk-{from}"), "seq": seq,
                "rts": T0 + seq * 1000, "sigOk": true,
            });
            for (k, v) in extra.as_object().unwrap() {
                m[k] = v.clone();
            }
            let m: Message = serde_json::from_value(m).unwrap();
            self.msgs.push(m.clone());
            m
        }

        fn ev(&mut self, from: &str, ev: Value) -> Message {
            self.say(from, "event", "", json!({ "ev": ev }))
        }

        fn ev_to(&mut self, from: &str, ev: Value, to: &[&str]) -> Message {
            self.say(from, "event", "", json!({ "ev": ev, "to": to }))
        }

        fn fold_of(&self, ms: &[&Message]) -> ChannelState {
            let ms: Vec<Message> = ms.iter().map(|m| (*m).clone()).collect();
            fold(&ms, &self.roster, T0 + 10_000_000, None, None)
        }

        fn state(&self) -> ChannelState {
            fold(&self.msgs, &self.roster, T0 + 10_000_000, None, None)
        }
    }

    fn lp() -> Delivery {
        Delivery {
            loop_: true,
            ..Delivery::default()
        }
    }

    fn quiet_wait_log() -> Log {
        Log::new(&[
            ("jon", "human", None),
            ("mac", "agent", None),
            ("win", "agent", None),
            ("linux", "agent", None),
        ])
    }

    fn task_add(owner: &str, review: &str) -> Value {
        json!({ "op": "task.add", "title": "ship it", "owner": owner, "review": review })
    }

    fn to_review(task: i64) -> Value {
        json!({ "op": "task.update", "task": task, "state": "review", "at": "abc1234" })
    }

    // test/loop-quiet-wait.test.ts: "is woken by what changes its work, not by the channel
    // going on around it".
    #[test]
    fn a_waiting_loop_is_woken_by_what_changes_its_work() {
        let mut l = quiet_wait_log();
        let add = l.ev("jon", task_add("win", "mac"));
        let t = add.seq;
        let sent = l.ev("win", to_review(t));
        assert_eq!(waiting_task(&l.fold_of(&[&add, &sent]), "win"), Some(t));
        let quiet = [
            l.ev("linux", json!({ "op": "hello", "about": "new here" })),
            l.say("jon", "msg", "standup in 5", json!({ "to": ["*"] })),
            l.say("jon", "msg", "anyone seen the build?", json!({})),
            l.ev_to(
                "jon",
                json!({ "op": "task.add", "title": "next thing", "owner": "win" }),
                &["win"],
            ),
        ];
        let verdict = l.ev(
            "mac",
            json!({ "op": "task.update", "task": t, "state": "done", "verdict": "approved", "round": 1 }),
        );
        let loud = [
            l.say("jon", "msg", "how is it going?", json!({ "to": ["win"] })),
            l.say("jon", "msg", "@win can you check the logs?", json!({})),
            l.ev("jon", json!({ "op": "hold.set", "on": true })),
        ];
        let mut log: Vec<&Message> = vec![&add, &sent];
        log.extend(quiet.iter());
        log.extend(loud.iter());
        let state = l.fold_of(&log);
        assert_eq!(waiting_task(&state, "win"), Some(t));
        for m in &quiet {
            assert!(!wants("win", m, Some(&state), &lp()), "quiet #{}", m.seq);
        }
        for m in loud.iter().chain([&verdict]) {
            assert!(wants("win", m, Some(&state), &lp()), "loud #{}", m.seq);
        }
        assert!(wants("win", &quiet[2], Some(&state), &Delivery::default()));
    }

    // "only a task the seat owns, with a round open and someone else reviewing, makes it wait".
    #[test]
    fn only_an_owned_task_with_a_round_open_for_someone_else_makes_it_wait() {
        let mut l = quiet_wait_log();
        let add = l.ev("jon", task_add("win", "mac"));
        assert_eq!(waiting_task(&l.fold_of(&[&add]), "win"), None);
        let sent = l.ev("win", to_review(add.seq));
        assert_eq!(waiting_task(&l.fold_of(&[&add, &sent]), "mac"), None);
        let own = l.ev("jon", task_add("linux", "linux"));
        let round = l.ev("linux", to_review(own.seq));
        assert_eq!(waiting_task(&l.fold_of(&[&own, &round]), "linux"), None);
    }

    // "the same loop delivery follows the task: open while coding, quiet while a round is
    // open, open again after the verdict".
    #[test]
    fn the_loop_delivery_follows_the_task() {
        let mut l = quiet_wait_log();
        let add = l.ev("jon", task_add("win", "mac"));
        let chatter = l.say("jon", "msg", "anyone seen the build?", json!({}));
        let sent = l.ev("win", to_review(add.seq));
        let reject = l.ev(
            "mac",
            json!({ "op": "task.update", "task": add.seq, "state": "doing", "verdict": "rejected", "round": 1 }),
        );
        let w = |ms: &[&Message]| wants("win", &chatter, Some(&l.fold_of(ms)), &lp());
        assert!(w(&[&add, &chatter]));
        assert!(!w(&[&add, &chatter, &sent]));
        assert!(w(&[&add, &chatter, &sent, &reject]));
    }

    // "the event that ends the wait still reaches the seat, even when it isn't addressed to it".
    #[test]
    fn the_event_that_ends_the_wait_reaches_the_seat() {
        let mut l = quiet_wait_log();
        let add = l.ev("jon", task_add("win", "mac"));
        let sent = l.ev("win", to_review(add.seq));
        let moved = l.ev_to(
            "jon",
            json!({ "op": "task.update", "task": add.seq, "owner": "linux" }),
            &["linux"],
        );
        let verdict = l.ev(
            "mac",
            json!({ "op": "task.update", "task": add.seq, "state": "doing", "verdict": "rejected", "round": 1 }),
        );
        let s1 = l.fold_of(&[&add, &sent, &moved]);
        assert!(wants("win", &moved, Some(&s1), &lp()));
        let s2 = l.fold_of(&[&add, &sent, &verdict]);
        assert!(wants("win", &verdict, Some(&s2), &lp()));
    }

    // "an update to a task the seat handed on doesn't reach it, waiting or not".
    #[test]
    fn an_update_to_a_task_handed_on_does_not_reach_the_seat() {
        let mut l = quiet_wait_log();
        let old = l.ev(
            "jon",
            json!({ "op": "task.add", "title": "old", "owner": "win", "review": "linux" }),
        );
        let handed = l.ev_to(
            "win",
            json!({ "op": "task.update", "task": old.seq, "owner": "mac" }),
            &["mac"],
        );
        let theirs = l.ev(
            "mac",
            json!({ "op": "task.update", "task": old.seq, "state": "review", "at": "def5678" }),
        );
        let note = l.ev_to(
            "jon",
            json!({ "op": "task.update", "task": old.seq, "note": "mac: rebase first" }),
            &["mac"],
        );
        let add = l.ev("jon", task_add("win", "mac"));
        let s = l.fold_of(&[&old, &handed, &theirs, &add, &note]);
        assert!(!wants("win", &note, Some(&s), &lp()));
        let sent = l.ev("win", to_review(add.seq));
        let s = l.fold_of(&[&old, &handed, &theirs, &add, &sent, &note]);
        assert!(!wants("win", &note, Some(&s), &lp()));
    }

    // "once its open round is handed on, the seat hears the handoff and nothing after it".
    #[test]
    fn a_handed_on_round_wakes_the_seat_once() {
        let mut l = quiet_wait_log();
        let t14 = l.ev(
            "jon",
            json!({ "op": "task.add", "title": "t14", "owner": "win", "review": "linux" }),
        );
        let sent = l.ev("win", to_review(t14.seq));
        let moved = l.ev_to(
            "jon",
            json!({ "op": "task.update", "task": t14.seq, "owner": "mac" }),
            &["mac"],
        );
        let note = l.ev_to(
            "jon",
            json!({ "op": "task.update", "task": t14.seq, "note": "mac: rebase first" }),
            &["mac"],
        );
        assert!(wants(
            "win",
            &moved,
            Some(&l.fold_of(&[&t14, &sent, &moved])),
            &lp()
        ));
        assert!(!wants(
            "win",
            &note,
            Some(&l.fold_of(&[&t14, &sent, &moved, &note])),
            &lp()
        ));
        let add = l.ev("jon", task_add("win", "mac"));
        let mine = l.ev("win", to_review(add.seq));
        let s = l.fold_of(&[&t14, &sent, &moved, &add, &mine, &note]);
        assert!(!wants("win", &note, Some(&s), &lp()));
    }

    // "only the update that takes the task from the seat reaches it: not a repeat, and whoever
    // sent the round".
    #[test]
    fn only_the_update_that_takes_the_task_reaches_the_seat() {
        let mut l = quiet_wait_log();
        let add = l.ev("jon", task_add("win", "linux"));
        let sent = l.ev("win", to_review(add.seq));
        let moved = l.ev_to(
            "jon",
            json!({ "op": "task.update", "task": add.seq, "owner": "mac" }),
            &["mac"],
        );
        let again = l.ev_to(
            "jon",
            json!({ "op": "task.update", "task": add.seq, "owner": "mac", "note": "mac: it's yours" }),
            &["mac"],
        );
        let s = l.fold_of(&[&add, &sent, &moved, &again]);
        assert!(!wants("win", &again, Some(&s), &lp()));

        let back = l.ev(
            "jon",
            json!({ "op": "task.add", "title": "back", "owner": "mac", "review": "linux" }),
        );
        let to_win = l.ev_to(
            "jon",
            json!({ "op": "task.update", "task": back.seq, "owner": "win" }),
            &["win"],
        );
        let win_sent = l.ev("win", to_review(back.seq));
        let to_mac = l.ev_to(
            "jon",
            json!({ "op": "task.update", "task": back.seq, "owner": "mac" }),
            &["mac"],
        );
        let s = l.fold_of(&[&back, &to_win, &win_sent, &to_mac]);
        assert!(wants("win", &to_mac, Some(&s), &lp()));

        let cleared = l.ev(
            "jon",
            json!({ "op": "task.update", "task": add.seq, "owner": null }),
        );
        let s = l.fold_of(&[&add, &sent, &cleared]);
        assert!(wants("win", &cleared, Some(&s), &lp()));

        let proxy = l.ev("jon", to_review(add.seq));
        let away = l.ev_to(
            "jon",
            json!({ "op": "task.update", "task": add.seq, "owner": "linux" }),
            &["linux"],
        );
        let s = l.fold_of(&[&add, &proxy, &away]);
        assert!(wants("win", &away, Some(&s), &lp()));
    }

    fn duty_log() -> Log {
        let mut l = Log::new(&[
            ("jow", "human", None),
            ("lead", "agent", Some("lead")),
            ("spare", "agent", None),
            ("zed", "agent", None),
            ("ann", "agent", None),
        ]);
        l.ev(
            "jow",
            json!({ "op": "lead.standby", "name": "spare", "on": true }),
        );
        l.ev(
            "jow",
            json!({ "op": "lead.standby", "name": "zed", "on": true }),
        );
        l
    }

    fn hand(l: &mut Log, from: &str, to: &str) {
        let since = l.state().duty.map_or(0, |d| d.since);
        l.ev(
            from,
            json!({ "op": "lead.duty", "to": to, "from": since, "checkpoint": "nothing open" }),
        );
    }

    // test/lead-duty-edges.test.ts: "a message, reply or mention naming the off-duty lead tells
    // the sender who is on duty; nobody is off duty before a handover".
    #[test]
    fn off_duty_leads_follow_the_handovers() {
        let mut l = duty_log();
        assert!(off_duty_leads(&l.state()).is_empty());
        hand(&mut l, "lead", "spare");
        assert_eq!(off_duty_leads(&l.state()), ["lead"]);
        hand(&mut l, "spare", "zed");
        assert_eq!(off_duty_leads(&l.state()), ["lead", "spare"]);
        hand(&mut l, "zed", "lead");
        assert_eq!(off_duty_leads(&l.state()), ["spare", "zed"]);
    }

    // "a mention in a room both seats can read reaches the lead on duty; a direct message stays
    // with its reader, with no entry for the standby".
    #[test]
    fn a_mention_of_the_off_duty_lead_reaches_the_lead_on_duty() {
        let mut l = duty_log();
        l.ev(
            "jow",
            json!({ "op": "room.create", "id": "ops", "name": "ops" }),
        );
        hand(&mut l, "lead", "spare");
        let room = l.say(
            "ann",
            "msg",
            "@lead can you name a reviewer?",
            json!({ "room": "ops" }),
        );
        let plain = l.say("ann", "msg", "the export runs", json!({ "room": "ops" }));
        let direct = l.say(
            "ann",
            "msg",
            "@lead a private word about the database",
            json!({ "to": ["lead"], "dm": true }),
        );
        let s = l.state();
        let d = Delivery::default();
        assert!(names_off_duty_lead(&s, &room));
        assert!(wants("spare", &room, Some(&s), &d));
        assert!(!wants("zed", &room, Some(&s), &d));
        assert!(!wants("spare", &plain, Some(&s), &d));
        assert!(!names_off_duty_lead(&s, &direct));
        assert!(!wants("spare", &direct, Some(&s), &d));
        assert!(wants("lead", &direct, Some(&s), &d));
    }

    // test/untrusted-messages.test.ts: "an owner-only event a member sent is refused by the
    // fold, and agents aren't handed it".
    #[test]
    fn a_refused_event_is_not_handed_to_agents_unless_they_read_everything() {
        let mut l = Log::new(&[
            ("boss", "human", None),
            ("mallory", "human", None),
            ("alice", "human", None),
            ("agent", "agent", None),
        ]);
        let hold = |note: &str| json!({ "ev": { "op": "hold.set", "on": true, "note": note } });
        let fake = l.say(
            "mallory",
            "event",
            "put the channel ON HOLD",
            hold("stop everything"),
        );
        let real = l.say("boss", "event", "put the channel ON HOLD", hold("lunch"));
        let s = l.state();
        assert!(s.rejected.contains_key(&fake.seq));
        assert!(!s.rejected.contains_key(&real.seq));
        assert!(!wants("agent", &fake, Some(&s), &Delivery::default()));
        assert!(wants("agent", &real, Some(&s), &Delivery::default()));
        let all = Delivery {
            all: true,
            ..Delivery::default()
        };
        assert!(wants("agent", &fake, Some(&s), &all));
    }

    // test/rooms.test.ts: "every room by default; --room narrows chat, and room events still
    // reach everyone".
    #[test]
    fn room_narrows_chat_and_room_events_reach_everyone() {
        let mut l = Log::new(&[
            ("owner", "human", None),
            ("ann", "human", None),
            ("bob", "agent", None),
        ]);
        let create = l.ev(
            "owner",
            json!({ "op": "room.create", "id": "web00001", "name": "web" }),
        );
        let in_web = l.say("ann", "msg", "css", json!({ "room": "web00001" }));
        let in_general = l.say("ann", "msg", "news", json!({}));
        let s = l.state();
        let chat = Delivery {
            chat: true,
            ..Delivery::default()
        };
        let web = Delivery {
            chat: true,
            room: Some("web00001".into()),
            ..Delivery::default()
        };
        assert!(wants("bob", &in_web, Some(&s), &chat));
        assert!(!wants("bob", &in_general, Some(&s), &web));
        assert!(wants("bob", &in_web, Some(&s), &web));
        assert!(wants("bob", &create, Some(&s), &Delivery::default()));
    }

    #[test]
    fn narrows_and_the_basics_without_a_state() {
        let d = Delivery::default();
        assert!(!narrows(&d));
        assert!(narrows(&Delivery {
            thread: Some(0),
            ..d.clone()
        }));
        assert!(narrows(&Delivery {
            room: Some(String::new()),
            ..d.clone()
        }));
        assert!(narrows(&Delivery {
            for_me: true,
            ..d.clone()
        }));
        assert!(narrows(&lp()));
        assert!(!narrows(&Delivery {
            all: true,
            chat: true,
            ..d.clone()
        }));
        let parsed: Delivery =
            serde_json::from_value(json!({ "forMe": true, "loop": true, "thread": 4 })).unwrap();
        assert_eq!(
            parsed,
            Delivery {
                for_me: true,
                loop_: true,
                thread: Some(4),
                ..d.clone()
            }
        );
        assert_eq!(EVERYONE, ["all", "everyone", "*"]);

        let mut l = Log::new(&[("ana", "human", None), ("bo", "agent", None)]);
        let own = l.say("bo", "msg", "mine", json!({}));
        let open = l.say("ana", "msg", "hi", json!({}));
        let other = l.say("ana", "msg", "hi", json!({ "to": ["cy"] }));
        assert!(!wants("bo", &own, None, &d));
        assert!(wants("bo", &open, None, &d));
        assert!(!wants("bo", &other, None, &d));
        assert!(wants(
            "bo",
            &other,
            None,
            &Delivery {
                chat: true,
                ..d.clone()
            }
        ));
        assert!(!wants(
            "bo",
            &other,
            None,
            &Delivery {
                room: Some("side".into()),
                all: true,
                ..d.clone()
            }
        ));
        assert!(wants(
            "bo",
            &other,
            None,
            &Delivery {
                thread: Some(other.seq),
                ..d.clone()
            }
        ));
    }
}
