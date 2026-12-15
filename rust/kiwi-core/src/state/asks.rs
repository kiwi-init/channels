//! Port of packages/core/src/state/asks.ts.

use indexmap::{IndexMap, IndexSet};

use crate::js;
use crate::state::places::place_key;
use crate::state::shims_c::{answers_ask, asks_people, is_person};
use crate::state::specs::commented_spec;
use crate::state::types::{AskHead, ChannelState, Place, Task};
use crate::wire_tmp::{Message, Step, ignored, is_decision_kind, well_formed_area};

const ASK_WORDS_MAX: usize = 200;

pub fn ask_head_of(seq: i64, from: &str, body: &str, at: i64) -> AskHead {
    AskHead {
        id: seq,
        by: from.to_owned(),
        words: js::slice_to(js::trim(body), ASK_WORDS_MAX).to_owned(),
        at,
        goal: None,
        goal_by: None,
    }
}

pub fn ask_of_message(look: &ChannelState, seq: i64) -> Option<i64> {
    if let Some(spec) = commented_spec(&look.specs, seq) {
        return Some(spec);
    }
    let root = look.thread_of.get(&seq).copied().unwrap_or(seq);
    let said: &[i64] = if root == seq { &[seq] } else { &[seq, root] };
    for s in said {
        let held = match look.place_of.get(s) {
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
/// (or an issue) filed it with nothing above it.
pub fn file_task(
    look: &mut ChannelState,
    task: &Task,
    re: Option<i64>,
    by_person: bool,
    at: i64,
) -> Option<i64> {
    if let Some(from_message) = re.and_then(|re| ask_of_message(look, re)) {
        return Some(from_message);
    }
    if let Some(from_parent) = task
        .from
        .and_then(|f| look.tasks.get(&f))
        .and_then(|t| t.ask)
    {
        return Some(from_parent);
    }
    if !by_person && task.issue.is_none() {
        return None;
    }
    look.ask_heads.insert(
        task.id,
        AskHead {
            id: task.id,
            by: task.created_by.clone(),
            words: js::slice_to(&task.title, ASK_WORDS_MAX).to_owned(),
            at,
            goal: None,
            goal_by: None,
        },
    );
    Some(task.id)
}

/// What a new task is anchored to.
#[derive(Clone, Copy, Debug, Default)]
pub struct Anchors {
    pub re: Option<i64>,
    pub from: Option<i64>,
    pub issue: bool,
}

pub fn ask_refusal(state: &ChannelState, me: &str, anchors: Anchors, fix: &str) -> Option<String> {
    let member = state.members.get(me);
    if member.is_some_and(is_person) || anchors.from.is_some() || anchors.issue {
        return None;
    }
    let Some(re) = anchors.re else {
        return Some(format!("a task is filed under the ask it serves: {fix}"));
    };
    if !state.place_of.contains_key(&re) || ask_of_message(state, re).is_some() {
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
            Some(t) => t.state != crate::wire_tmp::TaskState::Done,
            None => state.ask_heads.contains_key(id),
        })
        .collect()
}

fn held_by_message(state: &ChannelState, m: &Message) -> Vec<i64> {
    held_by(state, m.task, m.holds.as_deref())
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

pub fn direct_thread_start(state: &ChannelState, seq: i64) -> Option<i64> {
    let place = state.place_of.get(&seq)?;
    if !matches!(place, Place::Dm { .. }) {
        return None;
    }
    let key = place_key(place);
    let mut first = seq;
    for (at, p) in &state.place_of {
        if *at < first && matches!(p, Place::Dm { .. }) && place_key(p) == key {
            first = *at;
        }
    }
    Some(first)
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
}
