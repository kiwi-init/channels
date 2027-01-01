//! Port of packages/core/src/state/specs.ts.

use indexmap::IndexSet;
use serde::{Deserialize, Serialize};

use crate::js;
use crate::serde_util::OMap;
use crate::state::asks::{AskLookup, ask_of_message};
use crate::state::people::{is_person, same_author};
use crate::state::tasks::open_round;
use crate::state::types::{
    AskHead, ChannelState, Member, MemberKind, Spec, SpecApproved, SpecBack, SpecComment, SpecMark,
    SpecReady, SpecResult, Task,
};
use crate::wire::{SpecVerdict, TaskState};

const MAX_BACKS: usize = 20;
const MAX_EDITORS: usize = 40;
const MAX_COMMENTS: usize = 100;
const OLD_TITLE_MAX: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpecStage {
    Draft,
    Queued,
    Working,
    Delivered,
    Accepted,
    Dropped,
}

/// The spec events `foldSpec` takes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op")]
pub enum SpecEvent {
    #[serde(rename = "spec.set")]
    Set {
        ask: i64,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        v: Option<i64>,
    },
    #[serde(rename = "spec.approve")]
    Approve { ask: i64, v: i64 },
    #[serde(rename = "spec.ready")]
    Ready { ask: i64, v: i64 },
    #[serde(rename = "spec.unready")]
    Unready { ask: i64, v: i64 },
    #[serde(rename = "spec.result")]
    Result {
        ask: i64,
        verdict: SpecVerdict,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        v: Option<i64>,
    },
    #[serde(rename = "spec.delete")]
    Delete {
        ask: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        why: Option<String>,
    },
}

impl SpecEvent {
    pub fn ask(&self) -> i64 {
        match self {
            SpecEvent::Set { ask, .. }
            | SpecEvent::Approve { ask, .. }
            | SpecEvent::Ready { ask, .. }
            | SpecEvent::Unready { ask, .. }
            | SpecEvent::Result { ask, .. }
            | SpecEvent::Delete { ask, .. } => *ask,
        }
    }
}

pub fn spec_lease(ask: i64) -> String {
    format!("spec/{ask}")
}

fn verdict_word(v: SpecVerdict) -> &'static str {
    if v == SpecVerdict::Accepted {
        "accepted"
    } else {
        "dropped"
    }
}

pub fn spec_gate(specs: &OMap<i64, Spec>, ask: Option<i64>) -> Option<String> {
    let Some(ask) = ask else {
        return Some("a task is a step of a spec: file it under the person's message whose approved spec it serves (--ask N)".to_owned());
    };
    let Some(spec) = specs.get(&ask) else {
        return Some(format!(
            "#{ask} has no spec yet: write one (kiwi spec write {ask} --file spec.md), and a person approves it before any task is filed"
        ));
    };
    if let Some(result) = &spec.result {
        return Some(format!(
            "#{ask}'s spec is {}: no new work goes under it",
            verdict_word(result.verdict)
        ));
    }
    if spec.approved.is_none() {
        return Some(format!(
            "#{ask}'s spec isn't approved yet: a person approves it, then its tasks are filed"
        ));
    }
    if changed_since_approval(spec) {
        return Some(format!(
            "#{ask}'s spec changed since it was approved: a person approves the change before new work goes under it"
        ));
    }
    None
}

/// `taskSpecRefusal`: `re` and `from` are the anchors.
pub fn task_spec_refusal(
    state: &ChannelState,
    look: &AskLookup,
    re: Option<i64>,
    from: Option<i64>,
) -> Option<String> {
    state.specs_only?;
    let ask = match (re, from) {
        (Some(re), _) => ask_of_message(look, re),
        (None, Some(from)) => state.tasks.get(&from).and_then(|t| t.ask),
        (None, None) => None,
    };
    spec_gate(&state.specs, ask)
}

pub fn judges_spec(members: &OMap<String, Member>, head_by: &str, name: &str) -> bool {
    let Some(m) = members.get(name) else {
        return false;
    };
    is_person(m)
        && (m.owner
            || same_author(members.get(head_by), Some(m))
            || m.answers_decisions == Some(true))
}

const JUDGES: &str = "only the person who asked, the owner or a person who answers decisions approves a spec or judges what it delivered";

#[allow(clippy::too_many_arguments)]
pub fn fold_spec(
    specs: &mut OMap<i64, Spec>,
    ask_heads: &OMap<i64, AskHead>,
    seq: i64,
    from: &str,
    ev: &SpecEvent,
    at: i64,
    judge: bool,
    lead: bool,
) -> Option<String> {
    let ask = ev.ask();
    if ask >= seq || !ask_heads.contains_key(&ask) {
        return Some(format!(
            "#{ask} isn't a person's message that a spec is written for"
        ));
    }
    if let SpecEvent::Delete { .. } = ev {
        if !specs.contains_key(&ask) {
            return Some(format!("#{ask} has no spec to delete"));
        }
        if !lead && !judge {
            return Some("only the lead, or a person who approves the spec, deletes it".to_owned());
        }
        specs.delete(&ask);
        return None;
    }
    let spec = specs.get(&ask).cloned();
    if let Some(result) = spec.as_ref().and_then(|s| s.result.as_ref()) {
        return Some(format!(
            "#{ask}'s spec is {}, so it no longer changes",
            verdict_word(result.verdict)
        ));
    }
    let mark = SpecMark {
        seq,
        by: from.to_owned(),
        at,
    };
    if let SpecEvent::Set { text, v, .. } = ev {
        if v.is_some() && *v != spec.as_ref().map(|s| s.v) {
            return Some(format!(
                "#{ask}'s spec changed since that version: read it again, then change it"
            ));
        }
        let Some(spec) = spec else {
            specs.insert(
                ask,
                Spec {
                    ask,
                    text: text.clone(),
                    v: seq,
                    by: from.to_owned(),
                    at,
                    started: mark,
                    edits: 1,
                    editors: vec![from.to_owned()],
                    ready: None,
                    approved: None,
                    result: None,
                    backs: vec![],
                    comments: None,
                    changes: None,
                    words_at: Some(seq),
                    room: None,
                    title_only: false,
                },
            );
            return None;
        };
        let editors = if spec.editors.iter().any(|e| e == from) {
            spec.editors.clone()
        } else {
            let mut e = spec.editors.clone();
            e.push(from.to_owned());
            tail(e, MAX_EDITORS)
        };
        let mut next = spec.clone();
        if let Some(approved) = &spec.approved {
            if !changed_since_approval(&spec) && (lead || judge) {
                next.approved = Some(SpecApproved {
                    v: seq,
                    text: text.clone(),
                    ..approved.clone()
                });
            }
            if unticked(text) != unticked(&spec.text) {
                let mut changes = spec.changes.clone().unwrap_or_default();
                changes.push(seq);
                next.changes = Some(tail(changes, MAX_BACKS));
            }
        }
        if moved_on(&spec.text, text) {
            next.words_at = Some(seq);
        }
        next.text = text.clone();
        next.v = seq;
        next.by = from.to_owned();
        next.at = at;
        next.edits = spec.edits + 1;
        next.editors = editors;
        specs.insert(ask, next);
        return None;
    }
    let Some(spec) = spec else {
        return Some(format!("#{ask} has no spec yet"));
    };
    let edits_it = lead || judge || spec.editors.iter().any(|e| e == from);
    match ev {
        SpecEvent::Ready { v, .. } => {
            if !edits_it {
                return Some(
                    "only who wrote the spec, the lead or a person who approves it marks it ready"
                        .to_owned(),
                );
            }
            if *v != spec.v {
                return Some(format!(
                    "#{ask}'s spec changed since that version: read it again, then mark it ready"
                ));
            }
            let mut next = spec;
            next.ready = Some(SpecReady {
                seq,
                by: from.to_owned(),
                at,
                v: *v,
            });
            specs.insert(ask, next);
            None
        }
        SpecEvent::Unready { v, .. } => {
            if !edits_it {
                return Some("only who wrote the spec, the lead or a person who approves it takes back its ready mark".to_owned());
            }
            if *v != spec.v {
                return Some(format!(
                    "#{ask}'s spec changed since that version: read it again, then take back its ready mark"
                ));
            }
            if spec.ready.as_ref().map(|r| r.v) != Some(spec.v) {
                return Some(format!(
                    "#{ask}'s spec isn't marked ready at this version, so there's no mark to take back"
                ));
            }
            let mut next = spec;
            next.ready = None;
            specs.insert(ask, next);
            None
        }
        SpecEvent::Approve { v, .. } => {
            if !judge {
                return Some(JUDGES.to_owned());
            }
            if *v != spec.v {
                return Some(format!(
                    "#{ask}'s spec changed since that version: read it again, then approve"
                ));
            }
            let mut next = spec;
            next.approved = Some(SpecApproved {
                seq,
                by: from.to_owned(),
                at,
                v: *v,
                text: next.text.clone(),
            });
            specs.insert(ask, next);
            None
        }
        SpecEvent::Result {
            verdict, note, v, ..
        } => {
            if !judge {
                if !lead || *verdict == SpecVerdict::Back {
                    return Some(JUDGES.to_owned());
                }
                if *verdict == SpecVerdict::Accepted && spec.approved.is_none() {
                    return Some(format!(
                        "#{ask}'s spec isn't approved: a person approves it before the lead closes it"
                    ));
                }
                if *verdict == SpecVerdict::Accepted && !all_ticked(&spec.text) {
                    return Some(format!(
                        "#{ask}'s spec has boxes left to tick under Done when: the lead closes it once every one is ticked"
                    ));
                }
            }
            if v.zip(spec.words_at).is_some_and(|(v, at)| v < at) {
                return Some(format!(
                    "#{ask}'s spec changed since that version: read it again, then decide"
                ));
            }
            let mut next = spec;
            if *verdict == SpecVerdict::Back {
                if next.approved.is_none() {
                    return Some(format!(
                        "#{ask}'s spec isn't approved, so nothing was delivered to send back"
                    ));
                }
                next.backs.push(SpecBack {
                    seq,
                    by: from.to_owned(),
                    at,
                    note: note.clone().unwrap_or_default(),
                });
                next.backs = tail(std::mem::take(&mut next.backs), MAX_BACKS);
                specs.insert(ask, next);
                return None;
            }
            next.result = Some(SpecResult {
                seq,
                by: from.to_owned(),
                at,
                verdict: *verdict,
                note: note.clone().filter(|n| !n.is_empty()),
                auto: false,
            });
            specs.insert(ask, next);
            None
        }
        SpecEvent::Set { .. } | SpecEvent::Delete { .. } => None,
    }
}

/// `list.slice(-n)`.
fn tail<T>(mut list: Vec<T>, n: usize) -> Vec<T> {
    if list.len() > n {
        list.drain(..list.len() - n);
    }
    list
}

pub fn commented_spec(specs: &OMap<i64, Spec>, seq: i64) -> Option<i64> {
    if specs.get(&seq).is_some_and(|s| s.result.is_none()) {
        return Some(seq);
    }
    specs
        .values()
        .find(|s| s.result.is_none() && s.comments.iter().flatten().any(|c| c.seq == seq))
        .map(|s| s.ask)
}

pub fn talk_of(specs: &OMap<i64, Spec>, seq: i64) -> Option<i64> {
    if specs.contains_key(&seq) {
        return Some(seq);
    }
    specs
        .values()
        .find(|s| s.comments.iter().flatten().any(|c| c.seq == seq))
        .map(|s| s.ask)
}

pub fn note_spec_comment(
    specs: &mut OMap<i64, Spec>,
    parent: Option<i64>,
    root: i64,
    seq: i64,
    from: &str,
) {
    let Some(parent) = parent else {
        return;
    };
    let ask = commented_spec(specs, parent).or_else(|| {
        if root < seq {
            commented_spec(specs, root)
        } else {
            None
        }
    });
    let Some(spec) = ask.and_then(|a| specs.get_mut(&a)) else {
        return;
    };
    let mut comments = spec.comments.take().unwrap_or_default();
    comments.push(SpecComment {
        seq,
        by: from.to_owned(),
    });
    spec.comments = Some(tail(comments, MAX_COMMENTS));
}

pub fn spec_of_comment(state: &ChannelState, seq: i64) -> Option<&Spec> {
    state
        .specs
        .values()
        .find(|s| s.result.is_none() && s.comments.iter().flatten().any(|c| c.seq == seq))
}

pub fn on_spec(state: &ChannelState, ask: i64) -> IndexSet<String> {
    let Some(spec) = state.specs.get(&ask) else {
        return IndexSet::new();
    };
    let tasks = spec_tasks(&state.tasks, ask);
    let named = state
        .ask_heads
        .get(&ask)
        .map(|h| &h.by)
        .into_iter()
        .chain(&spec.editors)
        .chain(spec.comments.iter().flatten().map(|c| &c.by))
        .chain(tasks.iter().filter_map(|t| t.owner.as_ref()))
        .chain(state.lead.iter());
    named
        .filter(|n| !n.is_empty() && state.members.get(n.as_str()).is_some_and(|m| m.active))
        .cloned()
        .collect()
}

/// Whether `me` answers what's said about a spec: the lead, or everyone on it while there is none.
pub fn hears_about_spec(state: &ChannelState, ask: i64, me: &str) -> bool {
    let lead = state
        .lead
        .as_deref()
        .filter(|l| state.members.get(*l).is_some_and(|m| m.active));
    lead.map_or_else(|| on_spec(state, ask).contains(me), |l| l == me)
}

pub fn unanswered_comments(spec: &Spec, me: &str) -> Vec<i64> {
    let comments = spec.comments.as_deref().unwrap_or(&[]);
    let answered = |i: usize| {
        let c = &comments[i];
        comments[i + 1..].iter().any(|l| l.by != c.by) || (spec.v > c.seq && spec.by != c.by)
    };
    comments
        .iter()
        .enumerate()
        .filter(|(i, c)| c.by != me && !answered(*i))
        .map(|(_, c)| c.seq)
        .collect()
}

fn all_ticked(text: &str) -> bool {
    done_when(text).iter().all(|b| b.done)
}

/// `closesOnItsOwn(state, spec)`: reads only the state's tasks.
pub fn closes_on_its_own(tasks: &OMap<i64, Task>, spec: &Spec) -> bool {
    spec.result.is_none()
        && !done_when(&spec.text).is_empty()
        && spec_stage(tasks, spec) == SpecStage::Delivered
}

pub fn cancelled_with_spec(tasks: &OMap<i64, Task>, ask: i64) -> Vec<&Task> {
    spec_tasks(tasks, ask)
        .into_iter()
        .filter(|t| t.state != TaskState::Done && t.archived != Some(true))
        .collect()
}

/// `/^#\s+\S/` then `/^#\s+/` stripped.
fn heading_title(line: &str) -> Option<&str> {
    let rest = line.strip_prefix('#')?;
    let after = rest.trim_start_matches(js::is_space);
    if after.len() == rest.len() || after.is_empty() {
        return None;
    }
    Some(after)
}

pub fn spec_title_of(text: &str) -> Option<String> {
    let line = text.split('\n').find_map(heading_title)?;
    Some(js::trim(line).to_owned())
}

pub fn with_title_only(spec: &Spec) -> Spec {
    let title = spec_title_of(&spec.text).unwrap_or_default();
    let title = js::slice_to(&title, OLD_TITLE_MAX);
    let old = spec.clone();
    Spec {
        text: match title {
            "" => String::new(),
            title => format!("# {title}"),
        },
        ready: None,
        approved: None,
        result: old.result.map(|r| SpecResult { note: None, ..r }),
        backs: Vec::new(),
        comments: old.comments.filter(|_| spec.room.is_some()),
        changes: None,
        words_at: None,
        title_only: true,
        ..old
    }
}

fn lines_of(text: &str) -> impl Iterator<Item = &str> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
}

/// A `- [ ] words` line: (lead, mark, rest).
fn box_line(line: &str) -> Option<(&str, char, &str)> {
    let lead_ws = line.trim_start_matches(js::is_space);
    let bullet = lead_ws
        .chars()
        .next()
        .filter(|c| matches!(c, '-' | '*' | '+'))?;
    let after_bullet = &lead_ws[bullet.len_utf8()..];
    let after_ws = after_bullet.trim_start_matches(js::is_space);
    if after_ws.len() == after_bullet.len() {
        return None;
    }
    let lead = &line[..line.len() - after_ws.len()];
    let mut cs = after_ws.chars();
    if cs.next() != Some('[') {
        return None;
    }
    let mark = cs.next().filter(|c| matches!(c, ' ' | 'x' | 'X'))?;
    if cs.next() != Some(']') {
        return None;
    }
    let after_box = cs.as_str();
    let rest = after_box.trim_start_matches(js::is_space);
    if rest.len() == after_box.len() {
        return None;
    }
    // `(.*)$`: `.` stops at line terminators.
    if rest.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    Some((lead, mark, rest))
}

fn unticked(text: &str) -> String {
    let lines: Vec<String> = lines_of(text)
        .map(|l| {
            let l = match box_line(l) {
                Some((lead, _, rest)) => format!("{lead}[ ] {rest}"),
                None => l.to_owned(),
            };
            js::trim_end(&l).to_owned()
        })
        .collect();
    js::trim(&lines.join("\n")).to_owned()
}

fn moved_on(before: &str, after: &str) -> bool {
    let done_at = |text: &str| -> Vec<bool> {
        lines_of(js::trim_start(text))
            .map(|l| box_line(l).is_some_and(|(_, mark, _)| mark != ' '))
            .collect()
    };
    let now = done_at(after);
    unticked(before) != unticked(after)
        || done_at(before)
            .iter()
            .enumerate()
            .any(|(line, done)| *done && !now.get(line).copied().unwrap_or(false))
}

pub fn changed_after_approval(spec: &Spec, seq: i64) -> bool {
    spec.changes.as_ref().is_some_and(|c| c.contains(&seq))
}

pub fn changed_since_approval(spec: &Spec) -> bool {
    spec.approved
        .as_ref()
        .is_some_and(|a| unticked(&spec.text) != unticked(&a.text))
}

/// A box under "Done when".
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DoneWhen {
    pub text: String,
    pub done: bool,
}

/// `/^#{1,6}\s/`: the text after the hashes, for a heading.
fn heading(line: &str) -> Option<&str> {
    let rest = line.trim_start_matches('#');
    let hashes = line.len() - rest.len();
    ((1..=6).contains(&hashes) && rest.starts_with(js::is_space)).then_some(rest)
}

/// `/^#{1,6}\s+done\b/i`.
fn done_heading(line: &str) -> bool {
    let Some(rest) = heading(line) else {
        return false;
    };
    let rest = rest.trim_start_matches(js::is_space);
    let Some(word) = rest.get(..4) else {
        return false;
    };
    word.eq_ignore_ascii_case("done")
        && rest[4..]
            .chars()
            .next()
            .is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '_'))
}

pub fn done_when(text: &str) -> Vec<DoneWhen> {
    let mut under = false;
    let mut all: Vec<(DoneWhen, bool)> = Vec::new();
    for line in lines_of(text) {
        if heading(line).is_some() {
            under = done_heading(line);
            continue;
        }
        if let Some((_, mark, rest)) = box_line(line) {
            all.push((
                DoneWhen {
                    text: js::trim(rest).to_owned(),
                    done: mark != ' ',
                },
                under,
            ));
        }
    }
    let any_under = all.iter().any(|(_, u)| *u);
    all.into_iter()
        .filter(|(_, u)| !any_under || *u)
        .map(|(b, _)| b)
        .collect()
}

pub fn spec_tasks(tasks: &OMap<i64, Task>, ask: i64) -> Vec<&Task> {
    let mut out: Vec<&Task> = tasks.values().filter(|t| t.ask == Some(ask)).collect();
    out.sort_by_key(|t| t.id);
    out
}

fn working(t: &Task) -> bool {
    t.state != TaskState::Done && t.archived != Some(true) && t.cancelled != Some(true)
}

pub fn spec_stage(tasks: &OMap<i64, Task>, spec: &Spec) -> SpecStage {
    if let Some(result) = &spec.result {
        return if result.verdict == SpecVerdict::Accepted {
            SpecStage::Accepted
        } else {
            SpecStage::Dropped
        };
    }
    if spec.approved.is_none() {
        return SpecStage::Draft;
    }
    let work: Vec<&Task> = spec_tasks(tasks, spec.ask)
        .into_iter()
        .filter(|t| t.cancelled != Some(true))
        .collect();
    if work.iter().any(|t| working(t)) {
        return SpecStage::Working;
    }
    let back = spec.backs.last().map_or(0, |b| b.seq);
    let closed = work
        .iter()
        .map(|t| t.closed_seq.unwrap_or(0))
        .fold(0, i64::max);
    if !work.is_empty() && closed > back && done_when(&spec.text).iter().all(|b| b.done) {
        SpecStage::Delivered
    } else {
        SpecStage::Queued
    }
}

fn queued_since(spec: &Spec) -> i64 {
    spec.approved
        .as_ref()
        .map_or(0, |a| a.seq)
        .max(spec.backs.last().map_or(0, |b| b.seq))
}

pub fn spec_queue(state: &ChannelState) -> Vec<&Spec> {
    let mut out: Vec<&Spec> = state
        .specs
        .values()
        .filter(|s| spec_stage(&state.tasks, s) == SpecStage::Queued && !changed_since_approval(s))
        .collect();
    out.sort_by_key(|s| queued_since(s));
    out
}

fn spec_of_task(state: &ChannelState, task: i64) -> Option<&Spec> {
    let ask = state.tasks.get(&task)?.ask?;
    state.specs.get(&ask)
}

pub fn set_aside_by_spec(state: &ChannelState, task: i64) -> bool {
    spec_of_task(state, task)
        .and_then(|s| s.result.as_ref())
        .is_some_and(|r| r.verdict == SpecVerdict::Dropped)
}

pub type Reaches<'a> = &'a dyn Fn(&str) -> bool;

pub fn free_agents(state: &ChannelState, reaches: Option<Reaches>) -> Vec<String> {
    let mut busy = IndexSet::new();
    for t in state.tasks.values() {
        if t.state == TaskState::Done || t.archived == Some(true) {
            continue;
        }
        if let Some(owner) = t.owner.as_deref().filter(|o| !o.is_empty()) {
            busy.insert(owner);
        }
        if let Some(review) = t.review.as_deref() {
            if !review.is_empty() && review != "*" && open_round(t).is_some() {
                busy.insert(review);
            }
        }
    }
    state
        .members
        .values()
        .filter(|m| {
            m.active
                && !is_person(m)
                && m.kind != Some(MemberKind::Computer)
                && state.lead.as_deref() != Some(m.name.as_str())
                && !busy.contains(m.name.as_str())
                && !crate::finished::is_ended(state, &m.name)
                && reaches.is_none_or(|r| r(&m.name))
        })
        .map(|m| m.name.clone())
        .collect()
}

pub fn spec_planner(state: &ChannelState, ask: i64) -> Option<String> {
    state.leases.get(&spec_lease(ask))?.holder.clone()
}

/// `tickDoneWhen`: `Ok` is the new text, `Err` why not.
pub fn tick_done_when(text: &str, words: &str, done: bool) -> Result<String, String> {
    let want = js::lower(js::trim(words));
    if want.is_empty() {
        return Err("say which box: a few words of its line".to_owned());
    }
    let hits: Vec<usize> = lines_of(text)
        .enumerate()
        .filter(|(_, l)| box_line(l).is_some_and(|(_, _, rest)| js::lower(rest).contains(&want)))
        .map(|(i, _)| i)
        .collect();
    if hits.is_empty() {
        return Err(format!("no box in the spec says “{}”", js::trim(words)));
    }
    if hits.len() > 1 {
        return Err(format!(
            "{} boxes say “{}”: use more of the line",
            hits.len(),
            js::trim(words)
        ));
    }
    let at = hits[0];
    let mut lines: Vec<String> = text.split('\n').map(str::to_owned).collect();
    if let Some((lead, _, rest)) = lines_of(text).nth(at).and_then(box_line) {
        let mark = if done { 'x' } else { ' ' };
        let end = if lines[at].ends_with('\r') { "\r" } else { "" };
        lines[at] = format!("{lead}[{mark}] {rest}{end}");
    }
    Ok(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_boxes_under_done_when() {
        let text = "# Title\n- [ ] a\n## Done when\n- [x] b\n * [ ]  c \n### Notes\n- [ ] d";
        assert_eq!(
            done_when(text),
            [
                DoneWhen {
                    text: "b".into(),
                    done: true
                },
                DoneWhen {
                    text: "c".into(),
                    done: false
                }
            ]
        );
        assert_eq!(spec_title_of(text).as_deref(), Some("Title"));
        assert_eq!(
            tick_done_when(text, "C", true).unwrap(),
            "# Title\n- [ ] a\n## Done when\n- [x] b\n * [x] c \n### Notes\n- [ ] d"
        );
    }

    // specs.test.ts: "Done when"
    const SPEC: &str = "# Export annotations as CSV\n\n## Done when\n- [ ] PR merged with ci-ok\n- [ ] Ana OKs a sample file\n\n## Out\n- batch export";

    fn boxes(x: &[(&str, bool)]) -> Vec<DoneWhen> {
        x.iter()
            .map(|(text, done)| DoneWhen {
                text: (*text).into(),
                done: *done,
            })
            .collect()
    }

    #[test]
    fn its_boxes_are_the_ones_under_a_done_when_heading_or_every_box() {
        assert_eq!(
            done_when(SPEC),
            boxes(&[
                ("PR merged with ci-ok", false),
                ("Ana OKs a sample file", false)
            ])
        );
        assert_eq!(
            done_when("# x\n- [x] one\n* [ ] two"),
            boxes(&[("one", true), ("two", false)])
        );
    }

    #[test]
    fn a_box_is_ticked_by_a_few_words_of_its_line_and_only_when_they_name_one_box() {
        assert_eq!(
            tick_done_when(SPEC, "MERGED", true),
            Ok(SPEC.replace("- [ ] PR merged", "- [x] PR merged"))
        );
        assert_eq!(
            tick_done_when(SPEC, "zzz", true),
            Err("no box in the spec says “zzz”".into())
        );
        assert_eq!(
            tick_done_when("- [ ] a b\n- [ ] a c", "a", true),
            Err("2 boxes say “a”: use more of the line".into())
        );
        assert_eq!(tick_done_when("- [x] a", "a", false), Ok("- [ ] a".into()));
    }
}
