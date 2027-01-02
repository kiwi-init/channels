//! Port of packages/core/src/state/asks.ts.

use std::collections::HashSet;

use indexmap::{IndexMap, IndexSet};
use serde_json::Value;

use crate::js;
use crate::personality::asks_people;
use crate::room_rules::{root_of, sent_here};
use crate::serde_util::OMap;
use crate::state::authors::{Authors, pack_authors, unpack_authors};
use crate::state::people::{answers_ask, is_person};
use crate::state::places::{RoomThen, Whereabouts, place_key};
use crate::state::specs::{commented_spec, talk_of};
use crate::state::types::{AskHead, ChannelState, Place, Spec, Task};
use crate::wire::{GENERAL_ROOM, Message, Step, ignored, is_decision_kind, well_formed_area};

const ASK_WORDS_MAX: usize = 200;

pub fn ask_words_in(body: &str) -> String {
    js::slice_to(js::trim(body), ASK_WORDS_MAX).to_owned()
}

pub fn ask_head_of(
    seq: i64,
    from: &str,
    pk: &str,
    body: &str,
    at: i64,
    room: Option<&String>,
) -> AskHead {
    AskHead {
        id: seq,
        by: from.to_owned(),
        pk: Some(pk.to_owned()),
        on_issue: false,
        words: Some(ask_words_in(body)),
        at: Some(at),
        room: room.cloned(),
        goal: None,
        goal_by: None,
    }
}

const ON_ISSUE: &str = "#";

pub fn pack_asks<'a>(heads: impl Iterator<Item = &'a AskHead>) -> Authors {
    let said = |h: &AskHead| {
        let pk = match h.on_issue {
            true => ON_ISSUE,
            false => h.pk.as_deref().unwrap_or_default(),
        };
        let room = h.room.as_deref().unwrap_or_default();
        format!("{pk} {room} {}", h.by)
    };
    pack_authors(&heads.map(|h| (h.id, said(h))).collect())
}

pub fn unpack_asks(packed: &Value) -> Vec<AskHead> {
    let given = |part: &str| (!part.is_empty()).then(|| part.to_owned());
    let head = |(id, said): (i64, String)| {
        let mut parts = said.splitn(3, ' ');
        let (pk, room, by) = (parts.next()?, parts.next()?, given(parts.next()?)?);
        Some(AskHead {
            id,
            by,
            pk: given(pk).filter(|pk| pk != ON_ISSUE),
            on_issue: pk == ON_ISSUE,
            words: None,
            at: None,
            room: given(room),
            goal: None,
            goal_by: None,
        })
    };
    let list = unpack_authors(packed).unwrap_or_default();
    list.into_iter().filter_map(head).collect()
}

pub fn with_room(
    mut head: AskHead,
    room_of: &OMap<i64, String>,
    tasks: &OMap<i64, Task>,
) -> AskHead {
    if let Some(room) = room_of.get(&head.id) {
        head.room = Some(room.clone());
    } else if tasks.contains_key(&head.id) {
        head.room = Some(GENERAL_ROOM.to_owned());
    }
    head
}

pub fn ask_words<'a>(state: &ChannelState, head: &'a AskHead, me: Option<&str>) -> Option<&'a str> {
    let words = head.words.as_deref()?;
    sent_here(state, head.room.as_deref()?, me?).then_some(words)
}

pub fn words_gone(state: &ChannelState, head: &AskHead, me: Option<&str>) -> bool {
    let room = head.room.as_deref();
    head.words.is_none() && room.zip(me).is_some_and(|(r, me)| sent_here(state, r, me))
}

/// What `askOfMessage` and `fileTask` look things up in: `Pick<ChannelState, "askHeads" |
/// "threadOf" | "placeOf" | "tasks" | "specs">`, borrowed so the fold can build one over
/// its own fields.
pub struct AskLookup<'a> {
    pub ask_heads: &'a OMap<i64, AskHead>,
    pub thread_of: &'a OMap<i64, i64>,
    pub place_of: &'a OMap<i64, Place>,
    pub room_of: &'a OMap<i64, String>,
    pub older: Option<&'a OMap<i64, Whereabouts>>,
    pub tasks: &'a OMap<i64, Task>,
    pub specs: &'a OMap<i64, Spec>,
}

impl<'a> AskLookup<'a> {
    /// The lookup over a whole channel state.
    pub fn of(state: &'a ChannelState) -> Self {
        Self::with(state, None)
    }

    pub fn over(state: &'a ChannelState, older: &'a OMap<i64, Whereabouts>) -> Self {
        Self::with(state, Some(older))
    }

    pub fn with(state: &'a ChannelState, older: Option<&'a OMap<i64, Whereabouts>>) -> Self {
        AskLookup {
            ask_heads: &state.ask_heads,
            thread_of: &state.thread_of,
            place_of: &state.place_of,
            room_of: &state.room_of,
            older,
            tasks: &state.tasks,
            specs: &state.specs,
        }
    }

    pub fn top_of(&self, seq: i64) -> i64 {
        if let Some(root) = self.thread_of.get(&seq) {
            return *root;
        }
        if let Some(then) = self.older.and_then(|o| o.get(&seq)) {
            return then.root.unwrap_or(seq);
        }
        if self.older.is_none() || self.place_of.contains_key(&seq) {
            return seq;
        }
        talk_of(self.specs, seq).unwrap_or(seq)
    }

    pub fn is_lost(&self, seq: i64) -> bool {
        self.older
            .and_then(|o| o.get(&seq))
            .is_some_and(|then| then.room == RoomThen::Unknown)
    }

    pub fn holds(&self, seq: i64) -> bool {
        self.place_of.contains_key(&seq) || self.older.is_some_and(|o| o.contains_key(&seq))
    }

    pub fn room_at(&self, seq: i64) -> Option<&'a String> {
        self.room_of
            .get(&seq)
            .or_else(|| self.older?.get(&seq)?.known_room())
    }

    pub fn place_at(&self, seq: i64) -> Option<&'a Place> {
        let older = self.older;
        self.place_of
            .get(&seq)
            .or_else(|| Some(&older?.get(&seq)?.place))
            .or_else(|| older.and_then(|_| talk_of(self.specs, seq).map(|_| &Place::Main)))
    }
}

pub fn too_old_to_file_under(seq: i64) -> String {
    format!(
        "#{seq} is too old to file a task under: no person's message that a channel still knows holds it. Nothing was filed: use --from T7 or --issue N instead, or have it asked again"
    )
}

pub fn ask_of_message(look: &AskLookup, seq: i64) -> Option<i64> {
    if let Some(spec) = commented_spec(look.specs, seq) {
        return Some(spec);
    }
    let root = look.top_of(seq);
    let said: &[i64] = if root == seq { &[seq] } else { &[seq, root] };
    for s in said {
        let held = match look.place_at(*s) {
            Some(Place::Task { task }) => look.tasks.get(task).and_then(|t| t.ask),
            _ => None,
        };
        if held.is_some() {
            return held;
        }
    }
    if look.ask_heads.contains_key(&root) {
        return Some(root);
    }
    look.ask_heads.contains_key(&seq).then_some(seq)
}

/// `fileTask`: the ask a new task goes under. Files the task as its own ask when a person
/// (or an issue) filed it with nothing above it: then the head to add
/// (`look.askHeads.set`) comes back beside it, for the caller to add.
pub fn file_task(
    look: &AskLookup,
    task: &Task,
    re: Option<i64>,
    by_person: bool,
    at: i64,
) -> (Option<i64>, Option<AskHead>) {
    if let Some(from_message) = re.and_then(|re| ask_of_message(look, re)) {
        return (Some(from_message), None);
    }
    if let Some(from_parent) = task
        .from
        .and_then(|f| look.tasks.get(&f))
        .and_then(|t| t.ask)
    {
        return (Some(from_parent), None);
    }
    if !by_person && task.issue.is_none() {
        return (None, None);
    }
    (Some(task.id), Some(head_of_task(task, at)))
}

fn head_of_task(task: &Task, at: i64) -> AskHead {
    AskHead {
        id: task.id,
        by: task.created_by.clone(),
        pk: None,
        on_issue: task.issue.is_some(),
        words: Some(js::slice_to(&task.title, ASK_WORDS_MAX).to_owned()),
        at: Some(at),
        room: Some(GENERAL_ROOM.to_owned()),
        goal: None,
        goal_by: None,
    }
}

pub fn mark_issues(heads: &mut [AskHead], tasks: &OMap<i64, Task>) {
    for head in heads.iter_mut().filter(|h| h.pk.is_none()) {
        head.on_issue |= tasks.get(&head.id).is_some_and(|t| t.issue.is_some());
    }
}

pub fn gone_heads(heads: &[AskHead], is_agent: impl Fn(&str) -> bool) -> HashSet<i64> {
    let gone = heads.iter().filter(|h| !h.on_issue && is_agent(&h.by));
    gone.map(|h| h.id).collect()
}

pub fn file_unfiled(
    tasks: &mut OMap<i64, Task>,
    by_person: impl Fn(&Task) -> bool,
) -> Vec<AskHead> {
    let unfiled: Vec<i64> = tasks
        .values()
        .filter(|t| t.ask.is_none())
        .map(|t| t.id)
        .collect();
    let mut heads = Vec::new();
    for id in unfiled {
        let task = &tasks[&id];
        let above = task
            .from
            .and_then(|from| tasks.get(&from))
            .and_then(|t| t.ask);
        if above.is_none() && task.issue.is_none() && !by_person(task) {
            continue;
        }
        if above.is_none() {
            heads.push(head_of_task(task, task.created_at));
        }
        tasks[&id].ask = Some(above.unwrap_or(id));
    }
    heads
}

/// What a new task is anchored to.
#[derive(Clone, Copy, Debug, Default)]
pub struct Anchors {
    pub re: Option<i64>,
    pub from: Option<i64>,
    pub issue: bool,
}

pub fn ask_refusal(
    state: &ChannelState,
    look: &AskLookup,
    me: &str,
    anchors: Anchors,
    fix: &str,
) -> Option<String> {
    let member = state.members.get(me);
    if member.is_some_and(is_person) || anchors.from.is_some() || anchors.issue {
        return None;
    }
    let Some(re) = anchors.re else {
        return Some(format!("a task is filed under the ask it serves: {fix}"));
    };
    if !state.place_of.contains_key(&re) || ask_of_message(look, re).is_some() {
        return None;
    }
    Some(format!(
        "#{re} isn't a person's message or a reply under one, so no ask holds it: {fix}"
    ))
}

pub fn may_name_goal(state: &ChannelState, me: &str, head: &AskHead) -> bool {
    state.lead.as_deref() == Some(me)
        || state.members.get(me).is_some_and(|m| m.owner)
        || head.by == me
}

/// Tasks grouped under the ask they serve.
#[derive(Clone, Debug, PartialEq)]
pub struct AskGroup<'a> {
    pub head: Option<&'a AskHead>,
    pub tasks: Vec<&'a Task>,
}

pub fn ask_groups<'a>(state: &'a ChannelState, tasks: &[&'a Task]) -> Vec<AskGroup<'a>> {
    let mut groups: IndexMap<Option<i64>, Vec<&'a Task>> = IndexMap::new();
    for t in tasks {
        let key = t.ask.filter(|a| state.ask_heads.contains_key(a));
        groups.entry(key).or_default().push(t);
    }
    let mut list: Vec<(Option<i64>, Vec<&Task>)> = groups.into_iter().collect();
    list.sort_by(|(a, _), (b, _)| match (a, b) {
        (None, None) => std::cmp::Ordering::Equal,
        (None, _) => std::cmp::Ordering::Greater,
        (_, None) => std::cmp::Ordering::Less,
        (Some(a), Some(b)) => a.cmp(b),
    });
    list.into_iter()
        .map(|(key, tasks)| AskGroup {
            head: key.and_then(|k| state.ask_heads.get(&k)),
            tasks,
        })
        .collect()
}

/// `heldBy`: the open work a message holds, from its task and holds.
pub fn held_by(state: &ChannelState, task: Option<i64>, holds: Option<&[i64]>) -> Vec<i64> {
    let ids: IndexSet<i64> = task
        .into_iter()
        .chain(holds.unwrap_or(&[]).iter().copied())
        .collect();
    ids.into_iter()
        .filter(|id| match state.tasks.get(id) {
            Some(t) => t.state != crate::wire::TaskState::Done,
            None => state.ask_heads.contains_key(id),
        })
        .collect()
}

fn held_by_message(state: &ChannelState, m: &Message) -> Vec<i64> {
    held_by(state, m.task, m.holds.as_deref())
}

pub fn put_to(state: &ChannelState, me: &str, re: &[i64]) -> Option<i64> {
    let mine = root_of(me, &state.members);
    let theirs = |a: &&Message| {
        let named = a.to.iter().flatten();
        root_of(&a.from, &state.members) != mine
            && (named
                .into_iter()
                .any(|n| root_of(n, &state.members) == mine)
                || a.is_esc() && answers_ask(&state.members, a, me))
    };
    let mut open = state.open_asks.iter().filter(|a| re.contains(&a.seq));
    open.find(theirs).map(|a| a.seq)
}

pub fn asked_of_people_by_others<'a>(state: &'a ChannelState, me: &str) -> Vec<&'a Message> {
    state
        .open_asks
        .iter()
        .filter(|a| {
            let to = a.to.as_deref().unwrap_or(&[]);
            a.from != me
                && !to.is_empty()
                && !to.iter().any(|n| n == me)
                && to.iter().any(|n| is_people_target(state, n))
        })
        .collect()
}

pub fn open_asks_on_work<'a>(state: &'a ChannelState, holds: &[i64]) -> Vec<&'a Message> {
    if holds.is_empty() {
        return vec![];
    }
    state
        .open_asks
        .iter()
        .filter(|a| {
            a.is_esc()
                && !a.has_permission()
                && !a.has_handoff()
                && !a.has_step()
                && a.decision.as_deref() != Some("irreversible")
                && a.to.iter().flatten().any(|n| is_people_target(state, n))
                && held_by_message(state, a)
                    .iter()
                    .any(|id| holds.contains(id))
        })
        .collect()
}

/// An ask on the work, and the answer that decided it.
#[derive(Clone, Debug, PartialEq)]
pub struct Decided<'a> {
    pub ask: &'a Message,
    pub answer: &'a Message,
}

pub fn decided_on_work<'a>(
    state: &ChannelState,
    messages: &'a [Message],
    holds: &[i64],
    limit: usize,
) -> Vec<Decided<'a>> {
    if holds.is_empty() {
        return vec![];
    }
    let open: IndexSet<i64> = state.open_asks.iter().map(|a| a.seq).collect();
    let kept = |m: &Message| {
        !state.rejected.contains_key(&m.seq) && !ignored(state.trust.get(&m.seq).copied())
    };
    let mut asks: IndexMap<i64, &Message> = IndexMap::new();
    for m in messages {
        let held = m.task.into_iter().chain(m.holds.iter().flatten().copied());
        if m.is_esc()
            && !m.has_permission()
            && !m.has_handoff()
            && !open.contains(&m.seq)
            && kept(m)
            && held.into_iter().any(|id| holds.contains(&id))
        {
            asks.insert(m.seq, m);
        }
    }
    let mut decided = Vec::new();
    for r in messages {
        if r.kind == "event"
            || !kept(r)
            || (state.tap_to_answer && !r.is_pick() && !r.has_step_reply())
        {
            continue;
        }
        for seq in r.re.iter().flatten() {
            let Some(ask) = asks.get(seq).copied() else {
                continue;
            };
            if !answers_ask(&state.members, ask, &r.from) {
                continue;
            }
            asks.shift_remove(seq);
            decided.push(Decided { ask, answer: r });
        }
    }
    let cut = decided.len().saturating_sub(limit);
    decided.split_off(cut)
}

pub fn asks_on_same_work<'a>(
    state: &'a ChannelState,
    me: &str,
    to: &[String],
    holds: &[i64],
) -> Vec<&'a Message> {
    if holds.is_empty() {
        return vec![];
    }
    asked_of_people_by_others(state, me)
        .into_iter()
        .filter(|a| {
            a.to.iter().flatten().any(|n| to.contains(n))
                && held_by_message(state, a)
                    .iter()
                    .any(|id| holds.contains(id))
        })
        .collect()
}

fn other_lead<'a>(state: &'a ChannelState, me: &str) -> Option<&'a crate::state::types::Member> {
    let lead = state.lead.as_deref().filter(|l| *l != me)?;
    state.members.get(lead)
}

pub fn lead_for_ask(state: &ChannelState, me: &str) -> Option<String> {
    let persona = state.members.get(me)?.persona.as_ref()?;
    let lead = other_lead(state, me);
    if asks_people(persona) {
        return None;
    }
    let lead = lead.filter(|l| l.active && !is_person(l))?;
    Some(lead.name.clone())
}

pub fn lead_holds_for(state: &ChannelState, me: &str) -> Option<String> {
    use crate::state::types::Role;
    let role = state.members.get(me)?.persona.as_ref()?.role;
    if role != Role::Builder && role != Role::Reviewer {
        return None;
    }
    let lead = other_lead(state, me)?;
    (lead.active && !is_person(lead)).then(|| lead.name.clone())
}

/// `leadAnswerOf`: (to, author) when this message answers an ask the lead owns.
pub fn lead_answer_of(
    state: &ChannelState,
    seq: i64,
    re: Option<&[i64]>,
) -> Option<(String, String)> {
    for r in re.unwrap_or(&[]) {
        if let Some(owned) = state.lead_owned.get(r) {
            if let Some(answer) = owned.answer.as_ref().filter(|a| a.seq == seq) {
                return Some((answer.to.clone(), owned.author.clone()));
            }
        }
    }
    None
}

pub fn handed_to_lead(state: &ChannelState, seq: i64) -> Option<&Message> {
    state.open_asks.iter().find(|a| {
        a.seq == seq
            && state.lead_asks.contains_key(&seq)
            && read_handed_over(&a.body).is_some_and(|h| h.from == a.from)
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct DirectStart {
    pub first: i64,
    pub whole: bool,
}

pub fn direct_thread_start(state: &ChannelState, seq: i64, place: &Place) -> DirectStart {
    let key = place_key(place);
    let mut first = seq;
    let mut held = 0;
    for (at, p) in &state.place_of {
        if place_key(p) != key {
            continue;
        }
        first = first.min(*at);
        if !ignored(state.trust.get(at).copied()) {
            held += 1;
        }
    }
    let count = state.places.get(&key).map_or(0, |p| p.count);
    DirectStart {
        first,
        whole: state.place_of.contains_key(&first) && count == held,
    }
}

/// What `handedOver` writes under the question.
#[derive(Clone, Debug, Default)]
pub struct HandedOver<'a> {
    pub choices: Option<&'a [String]>,
    pub holds: Option<&'a [String]>,
    pub decision: Option<&'a str>,
    pub area: Option<&'a str>,
    pub step: Option<&'a Step>,
}

fn list(title: &str, items: Option<&[String]>) -> Vec<String> {
    match items {
        Some(items) if !items.is_empty() => std::iter::once(title.to_owned())
            .chain(items.iter().map(|i| format!("- {i}")))
            .collect(),
        _ => vec![],
    }
}

pub fn handed_over(from: &str, body: &str, ask: &HandedOver) -> String {
    let mut lines = vec![js::trim(body).to_owned(), String::new()];
    if let Some(step) = ask.step {
        lines.push(format!("A step for a person: {}", step.why));
        lines.push(format!("Why an agent can't do it: {}", step.needs_person));
        lines.extend(list("Do:", step.do_.as_deref()));
        lines.extend(list("Run:", step.run.as_deref()));
        if let Some(expect) = step.expect.as_deref().filter(|e| !e.is_empty()) {
            lines.push(format!("Expect: {expect}"));
        }
        lines.extend(list("Links:", step.links.as_deref()));
    }
    lines.extend(list("Options:", ask.choices));
    if let Some(d) = ask.decision.filter(|d| !d.is_empty()) {
        lines.push(format!("Kind: {d}"));
    }
    if let Some(a) = ask.area.filter(|a| !a.is_empty()) {
        lines.push(format!("Area: {a}"));
    }
    if let Some(holds) = ask.holds.filter(|h| !h.is_empty()) {
        lines.push(format!("Holds: {}", holds.join(", ")));
    }
    let then = if ask.step.is_some() {
        "Pass it to a person with kiwi ask-human --step, or say why it isn't needed."
    } else {
        "Decide it yourself, or ask a person with kiwi ask-human."
    };
    lines.push(format!(
        "Handed to you, the Lead: {from} doesn't ask people. {then}"
    ));
    lines.join("\n")
}

/// A question an agent handed to the lead, read back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Handed {
    pub from: String,
    pub question: String,
    pub choices: Vec<String>,
    pub holds: Vec<String>,
    pub decision: Option<String>,
    pub area: Option<String>,
    pub step: Option<Step>,
}

const HANDED_HEAD: &str = "Handed to you, the Lead: ";
const HANDED_TAIL: &str = " doesn't ask people. ";

/// `HANDED.exec(line)?.[1]`: `^Handed to you, the Lead: (.+) doesn't ask people\. `.
fn handed_from(line: &str) -> Option<&str> {
    let rest = line.strip_prefix(HANDED_HEAD)?;
    // `.` stops at line terminators, so the name ends before the first one.
    let stop = rest
        .find(['\n', '\r', '\u{2028}', '\u{2029}'])
        .unwrap_or(rest.len());
    let at = (1..=stop)
        .rev()
        .find(|i| rest.is_char_boundary(*i) && rest[*i..].starts_with(HANDED_TAIL))?;
    Some(&rest[..at])
}

pub fn read_handed_over(body: &str) -> Option<Handed> {
    let cut = body.rfind("\n\n")?;
    let lines: Vec<&str> = body[cut + 2..].split('\n').collect();
    let from = handed_from(lines.last().copied().unwrap_or(""))?;
    if from.is_empty() {
        return None;
    }
    const KEYS: [&str; 4] = ["Do:", "Run:", "Links:", "Options:"];
    let mut lists: [Vec<String>; 4] = Default::default();
    let mut said: IndexMap<&str, &str> = IndexMap::new();
    let mut list: Option<usize> = None;
    for line in &lines[..lines.len() - 1] {
        if let Some(k) = KEYS.iter().position(|k| k == line) {
            list = Some(k);
        } else if let (Some(k), Some(item)) = (list, line.strip_prefix("- ")) {
            lists[k].push(item.to_owned());
        } else {
            // TS's `line in lists` also matches Object.prototype names ("toString", …) and
            // then throws on the next "- " line; here such a line is plain text.
            list = None;
            if let Some(at) = line.find(": ").filter(|at| *at > 0) {
                said.insert(&line[..at], &line[at + 2..]);
            }
        }
    }
    let [do_, run, links, options] = lists;
    let some = |items: Vec<String>| (!items.is_empty()).then_some(items);
    let why = said.get("A step for a person");
    let needs_person = said.get("Why an agent can't do it");
    let kind = said.get("Kind").copied();
    let area = said.get("Area").copied();
    let expect = said.get("Expect").filter(|e| !e.is_empty());
    let step = match (why, needs_person) {
        (Some(why), Some(needs)) => Some(Step {
            why: (*why).to_owned(),
            needs_person: (*needs).to_owned(),
            do_: some(do_),
            run: some(run),
            expect: expect.map(|e| (*e).to_owned()),
            links: some(links),
        }),
        _ => None,
    };
    Some(Handed {
        from: from.to_owned(),
        question: body[..cut].to_owned(),
        choices: options,
        holds: said
            .get("Holds")
            .map(|h| h.split(", ").map(str::to_owned).collect())
            .unwrap_or_default(),
        decision: is_decision_kind(kind).then(|| kind.unwrap_or_default().to_owned()),
        area: well_formed_area(area).then(|| area.unwrap_or_default().to_owned()),
        step,
    })
}

/// `handedAskOf`: the handed-over ask this one replies to, if any.
pub fn handed_ask_of<'a>(
    from: &str,
    re: Option<&[i64]>,
    find: &dyn Fn(i64) -> Option<&'a Message>,
) -> Option<&'a Message> {
    for seq in re.unwrap_or(&[]) {
        let Some(handed) = find(*seq) else {
            continue;
        };
        let to_me = handed.to.iter().flatten().any(|n| n == from);
        let last = handed.body.split('\n').next_back().unwrap_or("");
        if to_me && handed_from(last) == Some(handed.from.as_str()) {
            return Some(handed);
        }
    }
    None
}

/// Who an answer goes to, and what it replies to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AnswerAddress {
    pub to: Vec<String>,
    pub re: Vec<i64>,
}

pub fn answer_address<'a>(
    seq: i64,
    from: &str,
    re: Option<&[i64]>,
    find: &dyn Fn(i64) -> Option<&'a Message>,
) -> AnswerAddress {
    match handed_ask_of(from, re, find) {
        Some(handed) => AnswerAddress {
            to: vec![from.to_owned(), handed.from.clone()],
            re: vec![seq, handed.seq],
        },
        None => AnswerAddress {
            to: vec![from.to_owned()],
            re: vec![seq],
        },
    }
}

/// An open ask handed to this member, read back.
#[derive(Clone, Debug, PartialEq)]
pub struct HandedAsk<'a> {
    pub ask: &'a Message,
    pub handed: Handed,
}

pub fn handed_to<'a>(state: &'a ChannelState, me: &str) -> Vec<HandedAsk<'a>> {
    let mut out: Vec<HandedAsk> = state
        .open_asks
        .iter()
        .filter_map(|ask| {
            let mine = if state.lead_asks.contains_key(&ask.seq) {
                state.lead.as_deref() == Some(me)
            } else {
                ask.to.iter().flatten().any(|n| n == me)
            };
            if ask.from == me || !mine {
                return None;
            }
            let handed = read_handed_over(&ask.body)?;
            (handed.from == ask.from).then_some(HandedAsk { ask, handed })
        })
        .collect();
    out.sort_by_key(|h| h.ask.seq);
    out
}

fn is_people_target(state: &ChannelState, name: &str) -> bool {
    state.members.get(name).is_some_and(is_person)
}

/// `holdsWork`: `m` as who sent it, its task and holds, and whether it is a permission
/// or handoff ask.
pub fn holds_work(
    state: &ChannelState,
    from: &str,
    task: Option<i64>,
    holds: Option<&[i64]>,
    permission: bool,
    handoff: bool,
) -> bool {
    state.members.get(from).is_some_and(is_person)
        || permission
        || handoff
        || !held_by(state, task, holds).is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_handed_line() {
        assert_eq!(
            handed_from("Handed to you, the Lead: a doesn't ask people. b doesn't ask people. x"),
            Some("a doesn't ask people. b")
        );
        assert_eq!(
            handed_from("Handed to you, the Lead:  doesn't ask people. "),
            None
        );
        assert_eq!(
            handed_from("Handed to you, the Lead: a\r doesn't ask people. "),
            None
        );
    }

    // ask-hand-over.test.ts
    use crate::state::test_util::message;
    use serde_json::json;

    fn strs(x: &[&str]) -> Vec<String> {
        x.iter().map(|s| (*s).to_owned()).collect()
    }

    fn sign_step() -> Step {
        Step {
            why: "the release waits on it".into(),
            needs_person: "the key is on your Mac".into(),
            do_: Some(strs(&["Open Keychain"])),
            run: Some(strs(&["bun run sign"])),
            expect: Some("signed".into()),
            links: Some(strs(&["https://example.com/keys"])),
        }
    }

    #[test]
    fn a_decision_keeps_its_options_its_kind_and_what_it_holds() {
        let choices = strs(&["A: glass", "B: flat"]);
        let holds = strs(&["T7", "#18"]);
        let ask = HandedOver {
            choices: Some(&choices),
            holds: Some(&holds),
            decision: Some("taste"),
            ..Default::default()
        };
        assert_eq!(
            handed_over("wren", " Which look? ", &ask),
            [
                "Which look?",
                "",
                "Options:",
                "- A: glass",
                "- B: flat",
                "Kind: taste",
                "Holds: T7, #18",
                "Handed to you, the Lead: wren doesn't ask people. Decide it yourself, or ask a person with kiwi ask-human.",
            ]
            .join("\n")
        );
    }

    #[test]
    fn a_step_keeps_why_why_an_agent_cant_and_how() {
        let holds = strs(&["T7"]);
        let step = sign_step();
        let ask = HandedOver {
            holds: Some(&holds),
            step: Some(&step),
            ..Default::default()
        };
        assert_eq!(
            handed_over("wren", "Sign the build", &ask),
            [
                "Sign the build",
                "",
                "A step for a person: the release waits on it",
                "Why an agent can't do it: the key is on your Mac",
                "Do:",
                "- Open Keychain",
                "Run:",
                "- bun run sign",
                "Expect: signed",
                "Links:",
                "- https://example.com/keys",
                "Holds: T7",
                "Handed to you, the Lead: wren doesn't ask people. Pass it to a person with kiwi ask-human --step, or say why it isn't needed.",
            ]
            .join("\n")
        );
    }

    #[test]
    fn a_bare_question_is_the_question_and_whose_it_is() {
        assert_eq!(
            handed_over("wren", "Ship it?", &HandedOver::default()),
            "Ship it?\n\nHanded to you, the Lead: wren doesn't ask people. Decide it yourself, or ask a person with kiwi ask-human."
        );
    }

    #[test]
    fn a_decision_reads_back_as_it_was_asked() {
        let choices = strs(&["A: glass", "B: flat"]);
        let holds = strs(&["T7", "#18"]);
        let ask = HandedOver {
            choices: Some(&choices),
            holds: Some(&holds),
            decision: Some("taste"),
            ..Default::default()
        };
        let question = "Which look?\n\nThe top bar is flat already.";
        assert_eq!(
            read_handed_over(&handed_over("wren", question, &ask)),
            Some(Handed {
                from: "wren".into(),
                question: question.into(),
                choices,
                holds,
                decision: Some("taste".into()),
                area: None,
                step: None,
            })
        );
    }

    #[test]
    fn a_step_reads_back_with_why_why_an_agent_cant_and_how() {
        let holds = strs(&["T7"]);
        let step = sign_step();
        let ask = HandedOver {
            holds: Some(&holds),
            step: Some(&step),
            ..Default::default()
        };
        assert_eq!(
            read_handed_over(&handed_over("wren", "Sign the build", &ask)),
            Some(Handed {
                from: "wren".into(),
                question: "Sign the build".into(),
                choices: vec![],
                holds: holds.clone(),
                decision: None,
                area: None,
                step: Some(step),
            })
        );
        let bare = Step {
            do_: None,
            run: None,
            expect: None,
            ..sign_step()
        };
        let ask = HandedOver {
            holds: Some(&holds),
            step: Some(&bare),
            ..Default::default()
        };
        assert_eq!(
            read_handed_over(&handed_over("wren", "Sign the build", &ask)).and_then(|h| h.step),
            Some(bare.clone())
        );
    }

    #[test]
    fn an_area_reads_back_and_one_that_isnt_a_short_line_is_dropped() {
        let choices = strs(&["A: after", "B: right"]);
        let ask = HandedOver {
            choices: Some(&choices),
            area: Some("Tab strip"),
            ..Default::default()
        };
        assert_eq!(
            read_handed_over(&handed_over("wren", "Count where?", &ask)).and_then(|h| h.area),
            Some("Tab strip".into())
        );
        let long = "x".repeat(41);
        let ask = HandedOver {
            area: Some(&long),
            ..Default::default()
        };
        assert_eq!(
            read_handed_over(&handed_over("wren", "Count where?", &ask)).and_then(|h| h.area),
            None
        );
    }

    #[test]
    fn the_hand_over_an_ask_passes_on_is_the_one_sent_to_its_asker_by_its_own_asker() {
        let handed = message(json!({ "seq": 4, "from": "wren", "to": ["puma"],
            "body": handed_over("wren", "Count where?", &HandedOver::default()) }));
        let other =
            message(json!({ "seq": 5, "from": "otter", "to": ["puma"], "body": "Count where?" }));
        let all = [handed.clone(), other];
        let by_number = |seq: i64| all.iter().find(|m| m.seq == seq);
        assert_eq!(handed_ask_of("puma", Some(&[4]), &by_number), Some(&all[0]));
        assert_eq!(handed_ask_of("puma", Some(&[5]), &by_number), None);
        assert_eq!(handed_ask_of("scout", Some(&[4]), &by_number), None);
        assert_eq!(handed_ask_of("puma", None, &by_number), None);
    }

    #[test]
    fn an_answer_to_a_handed_ask_goes_to_the_lead_and_the_asker_on_both_asks() {
        let handed = message(json!({ "seq": 4, "from": "wren", "to": ["puma"],
            "body": handed_over("wren", "Count where?", &HandedOver::default()) }));
        let all = [handed];
        let by_number = |seq: i64| all.iter().find(|m| m.seq == seq);
        let addr = |to: &[&str], re: &[i64]| AnswerAddress {
            to: strs(to),
            re: re.to_vec(),
        };
        assert_eq!(
            answer_address(7, "puma", Some(&[4]), &by_number),
            addr(&["puma", "wren"], &[7, 4])
        );
        assert_eq!(
            answer_address(8, "puma", Some(&[5]), &by_number),
            addr(&["puma"], &[8])
        );
        assert_eq!(
            answer_address(9, "puma", None, &by_number),
            addr(&["puma"], &[9])
        );
    }

    #[test]
    fn a_bare_question_and_a_message_that_isnt_a_hand_over() {
        assert_eq!(
            read_handed_over(&handed_over("wren", "Ship it?", &HandedOver::default())),
            Some(Handed {
                from: "wren".into(),
                question: "Ship it?".into(),
                choices: vec![],
                holds: vec![],
                decision: None,
                area: None,
                step: None,
            })
        );
        assert_eq!(read_handed_over("Ship it?"), None);
        assert_eq!(
            read_handed_over("Ship it?\n\nOptions:\n- A: yes\n- B: no"),
            None
        );
    }

    #[test]
    fn only_asks_handed_to_me_by_their_own_asker_count_oldest_first() {
        let choices = strs(&["A: glass", "B: flat"]);
        let t7 = strs(&["T7"]);
        let t8 = strs(&["T8"]);
        let look = handed_over(
            "wren",
            "Which look?",
            &HandedOver {
                choices: Some(&choices),
                holds: Some(&t7),
                decision: Some("taste"),
                ..Default::default()
            },
        );
        let step = Step {
            why: "the release waits on it".into(),
            needs_person: "the key is on your Mac".into(),
            do_: None,
            run: None,
            expect: None,
            links: None,
        };
        let sign = handed_over(
            "finch",
            "Sign the build",
            &HandedOver {
                holds: Some(&t8),
                step: Some(&step),
                ..Default::default()
            },
        );
        let ask = |seq: i64, from: &str, to: &str, body: &str| {
            message(
                json!({ "seq": seq, "ts": 1000 * seq, "from": from, "to": [to], "kind": "blocking", "body": body }),
            )
        };
        let state = ChannelState {
            open_asks: vec![
                ask(30, "finch", "puma", &sign),
                ask(12, "wren", "puma", &look),
                ask(20, "jon", "puma", "Ship it?"),
                ask(25, "otter", "puma", &look),
                ask(40, "wren", "jon", &look),
            ],
            ..Default::default()
        };
        let listed: Vec<(i64, String, String)> = handed_to(&state, "puma")
            .into_iter()
            .map(|h| (h.ask.seq, h.handed.from, h.handed.question))
            .collect();
        assert_eq!(
            listed,
            [
                (12, "wren".into(), "Which look?".into()),
                (30, "finch".into(), "Sign the build".into())
            ]
        );
        let jon: Vec<i64> = handed_to(&state, "jon").iter().map(|h| h.ask.seq).collect();
        assert_eq!(jon, [40]);
        assert!(handed_to(&state, "wren").is_empty());
    }
}
