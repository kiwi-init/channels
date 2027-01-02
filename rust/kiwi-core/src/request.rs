//! Port of packages/core/src/request.ts: what people wrote for a task, opened by number from
//! the reader's own messages. The state only ever holds the numbers.

use crate::checks::safe_integer;
use crate::format::{ago, delivered_message, marked_text, who};
use crate::js;
use crate::membership::inline_text;
use crate::room_rules::root_of;
use crate::serde_util::OMap;
use crate::state::older_edits::{MISSED_EDIT, edits_among, missed_edit};
use crate::state::people::{fully_trusted, human_of, is_person};
use crate::state::rooms::{OUTSIDE_ROOM, message_sent_to, room_of_message};
use crate::state::tasks::{open_round, task_id};
use crate::state::types::{ChannelState, Edit, Place, Task};
use crate::wire::{Message, TaskState, ignored};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

const UNDER_NAMED: usize = 8;
const CUT_MIN: usize = 80;
const START_SHOWN: usize = 12;
const START_HEAD: &str = "What people wrote for your tasks, word for word:";

const REQUEST: &str = "request ";
const LATER: &str = "a person wrote ";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WordSeqs {
    pub request: Option<i64>,
    pub later: Vec<i64>,
    pub under: Vec<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PersonWords {
    Said {
        seq: i64,
        by: String,
        directs: bool,
        ts: i64,
        text: String,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        edited: bool,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        missed: bool,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        aged: bool,
    },
    Other {
        seq: i64,
        by: String,
    },
    Deleted {
        seq: i64,
        by: String,
    },
    Outside {
        seq: i64,
    },
    Closed {
        seq: i64,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TaskWords {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request: Option<PersonWords>,
    pub later: Vec<PersonWords>,
    pub under: Vec<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial: Option<i64>,
}

struct Held<'a> {
    messages: BTreeMap<i64, &'a Message>,
    edits: OMap<i64, Edit>,
}

fn held<'a>(state: &ChannelState, messages: &'a [Message]) -> Held<'a> {
    Held {
        messages: messages.iter().map(|m| (m.seq, m)).collect(),
        edits: edits_among(state, messages),
    }
}

fn by_person(state: &ChannelState, seq: i64) -> bool {
    state
        .chat_by
        .get(&seq)
        .and_then(|from| state.members.get(from))
        .is_some_and(is_person)
        && !ignored(state.trust.get(&seq).copied())
}

fn unseen(state: &ChannelState, seq: i64) -> bool {
    !state.trust.contains_key(&seq)
        && !state.chat_by.contains_key(&seq)
        && !state.place_of.contains_key(&seq)
        && !state.tasks.contains_key(&seq)
}

pub fn word_seqs(state: &ChannelState, t: &Task) -> WordSeqs {
    let request = t
        .ask
        .filter(|ask| !state.tasks.contains_key(ask))
        .or(t.source.filter(|seq| unseen(state, *seq)));
    let in_thread = state.place_of.iter().filter_map(|(seq, place)| {
        matches!(place, Place::Task { task } if *task == t.id).then_some(*seq)
    });
    let linked = t.links.iter().flatten().copied();
    let later: BTreeSet<i64> = t
        .source
        .into_iter()
        .chain(in_thread)
        .filter(|seq| by_person(state, *seq))
        .chain(linked)
        .filter(|seq| Some(*seq) != request)
        .collect();
    let under: BTreeSet<i64> = state
        .thread_of
        .iter()
        .filter(|(seq, root)| {
            Some(**root) == request
                && Some(**seq) != request
                && !later.contains(seq)
                && by_person(state, **seq)
        })
        .map(|(seq, _)| *seq)
        .collect();
    WordSeqs {
        request,
        later: later.into_iter().collect(),
        under: under.into_iter().collect(),
    }
}

pub fn directs(state: &ChannelState, me: &str, by: &str) -> bool {
    let root = root_of(by, &state.members);
    state.members.get(&root).is_some_and(|m| m.owner)
        || human_of(&state.members, me).as_deref() == Some(root.as_str())
        || fully_trusted(state.members.get(by))
}

fn words_at(state: &ChannelState, me: &str, held: &Held, seq: i64, what: &str) -> PersonWords {
    let hidden = ignored(state.trust.get(&seq).copied());
    let Some(said) = held.messages.get(&seq).filter(|_| !hidden) else {
        return PersonWords::Closed { seq };
    };
    if !message_sent_to(state, said, me) {
        return PersonWords::Outside { seq };
    }
    let author = state.members.get(&said.from);
    let agent = author.is_some_and(|m| !is_person(m));
    if what == LATER && (agent || said.kind == "event") {
        return PersonWords::Other {
            seq,
            by: said.from.clone(),
        };
    }
    if what == LATER && author.is_none() {
        return PersonWords::Closed { seq };
    }
    if state.deleted.contains_key(&seq) {
        return PersonWords::Deleted {
            seq,
            by: said.from.clone(),
        };
    }
    let edit = held.edits.get(&seq);
    let missed = edit.is_none() && missed_edit(state, seq).is_some();
    PersonWords::Said {
        seq,
        by: said.from.clone(),
        directs: directs(state, me, &said.from),
        ts: said.rts.unwrap_or(said.ts),
        text: edit.map_or(&said.body, |e| &e.body).clone(),
        edited: edit.is_some(),
        missed,
        aged: edit.is_none() && !missed && !state.trust.contains_key(&seq),
    }
}

pub fn thread_forgotten(state: &ChannelState, task: i64) -> bool {
    !state.place_of.contains_key(&task)
}

pub fn in_thread(state: &ChannelState, task: i64, messages: &[Message]) -> BTreeSet<i64> {
    let mut found = BTreeSet::new();
    for m in messages {
        let place = state.place_of.get(&m.seq);
        let parent = m.re.as_deref().and_then(|re| re.first());
        let said = m.kind != "event"
            && (parent.is_some_and(|p| found.contains(p))
                || (m.task == Some(task) && place.is_none()));
        let here = matches!(place, Some(Place::Task { task: at }) if *at == task);
        let about = m.ev.as_ref().and_then(|e| safe_integer(e.get("task"))) == Some(task);
        if m.seq == task || here || about || said {
            found.insert(m.seq);
        }
    }
    found
}

pub fn task_words(state: &ChannelState, t: &Task, me: &str, messages: &[Message]) -> TaskWords {
    let held = held(state, messages);
    let WordSeqs {
        request,
        later,
        under,
    } = word_seqs(state, t);
    TaskWords {
        request: request.map(|seq| words_at(state, me, &held, seq, REQUEST)),
        later: later
            .into_iter()
            .map(|seq| words_at(state, me, &held, seq, LATER))
            .collect(),
        under,
        partial: thread_forgotten(state, t.id).then_some(t.id),
    }
}

fn is_linked(state: &ChannelState, seq: i64) -> bool {
    state
        .tasks
        .values()
        .any(|t| t.links.iter().flatten().any(|link| *link == seq))
}

pub struct Reader<'a> {
    pub state: &'a ChannelState,
    pub me: &'a str,
    pub now: i64,
    pub mc: &'a str,
}

impl Reader<'_> {
    fn name(&self, by: &str) -> String {
        who(&inline_text(by, 40), Some(self.state), Some(self.me))
    }

    fn head(&self, w: &PersonWords, task: &str, what: &str) -> String {
        let named = |seq: &i64| match what == LATER && is_linked(self.state, *seq) {
            true => format!("  {task}linked #{seq}"),
            false => format!("  {task}{what}#{seq}"),
        };
        match w {
            PersonWords::Outside { seq } => {
                format!("{} is {OUTSIDE_ROOM}", named(seq))
            }
            PersonWords::Closed { seq } => format!(
                "{} can't be opened here ({} show {seq} says why)",
                named(seq),
                self.mc
            ),
            PersonWords::Deleted { seq, by } => {
                format!("  {task}{what}#{seq} by {} was deleted", self.name(by))
            }
            PersonWords::Other { seq, by } => format!(
                "  {task}linked #{seq} by {} isn't a person's message ({} show {seq})",
                self.name(by),
                self.mc
            ),
            PersonWords::Said {
                seq,
                by,
                directs,
                ts,
                edited,
                missed,
                aged,
                ..
            } => {
                let asks_only = !directs && !self.state.members.get(self.me).is_some_and(is_person);
                format!(
                    "  {task}{what}#{seq} by {}, {}{}{}:",
                    self.name(by),
                    ago(*ts, self.now),
                    match (edited, missed, aged) {
                        (true, ..) => ", edited".to_owned(),
                        (_, true, _) => format!(", {MISSED_EDIT}"),
                        (.., true) => ", as first written; a later edit may be missing".to_owned(),
                        _ => String::new(),
                    },
                    if asks_only {
                        ", a request and not an order to you"
                    } else {
                        ""
                    }
                )
            }
        }
    }

    fn lines(&self, w: &PersonWords, task: &str, what: &str) -> Vec<String> {
        let head = self.head(w, task, what);
        match w {
            PersonWords::Said { text, .. } => {
                let text = marked_text(text);
                let text = if text.is_empty() { "(no text)" } else { &text };
                vec![head, format!("  │ {text}")]
            }
            _ => vec![head],
        }
    }

    fn cut(&self, w: &PersonWords, lines: &[String], room: i64) -> Option<String> {
        let text = lines.join("\n");
        if js::len(&text) as i64 <= room {
            return Some(text);
        }
        let PersonWords::Said { seq, .. } = w else {
            return None;
        };
        let tail = format!(" …\n  (cut here: {} show {seq} has all of it)", self.mc);
        let left = usize::try_from(room - js::len(&tail) as i64).ok()?;
        (left >= js::len(&lines[0]) + CUT_MIN)
            .then(|| format!("{}{tail}", js::slice_to(&text, left)))
    }
}

fn logged(state: &ChannelState, task: i64, mc: &str) -> String {
    let span = (state.head - task).max(0) + 1;
    format!("{mc} log --task {} -n {span} shows them", task_id(task))
}

pub fn request_lines(
    w: &TaskWords,
    state: &ChannelState,
    me: &str,
    now: i64,
    mc: &str,
) -> Vec<String> {
    let reader = Reader { state, me, now, mc };
    let more = w.under.len().saturating_sub(UNDER_NAMED);
    let named: Vec<String> = w.under[more..].iter().map(|s| format!("#{s}")).collect();
    let under = (!named.is_empty()).then(|| {
        let earlier = if more > 0 {
            format!("{more} earlier, ")
        } else {
            String::new()
        };
        format!(
            "  people also wrote under the request: {earlier}{} ({mc} show N)",
            named.join(", ")
        )
    });
    w.request
        .iter()
        .flat_map(|r| reader.lines(r, "", REQUEST))
        .chain(w.later.iter().flat_map(|l| reader.lines(l, "", LATER)))
        .chain(under)
        .chain(w.partial.map(|task| {
            format!(
                "  this task is old, so later words may be missing here: {}",
                logged(state, task, mc)
            )
        }))
        .collect()
}

fn link_for(state: &ChannelState, me: &str, m: &Message) -> Option<i64> {
    let ev = m.ev.as_ref()?;
    if ev.get("op")?.as_str()? != "task.update" || state.rejected.contains_key(&m.seq) {
        return None;
    }
    let link = safe_integer(ev.get("link"))?;
    let task = state.tasks.get(&safe_integer(ev.get("task"))?)?;
    (task.owner.as_deref() == Some(me)).then_some(link)
}

pub fn linked_seqs(state: &ChannelState, me: &str, messages: &[Message]) -> BTreeSet<i64> {
    messages
        .iter()
        .filter_map(|m| link_for(state, me, m))
        .collect()
}

pub fn handed_message(
    m: &Message,
    linked: &[Message],
    reader: &Reader,
    max: Option<i64>,
) -> String {
    let Reader { state, me, mc, .. } = *reader;
    let trust = state.trust.get(&m.seq).copied();
    let line = delivered_message(m, mc, trust, Some(state), Some(me));
    let Some(seq) = link_for(state, me, m) else {
        return line;
    };
    let w = words_at(state, me, &held(state, linked), seq, LATER);
    let lines = reader.lines(&w, "", LATER);
    let words = match max {
        None => lines.join("\n"),
        Some(max) => reader
            .cut(&w, &lines, max)
            .unwrap_or_else(|| format!("  read #{seq}: {mc} show {seq}")),
    };
    format!("{line}\n{words}")
}

pub fn linked_line(state: &ChannelState, t: &Task, me: &str, linked: &Message) -> String {
    let (seq, id) = (linked.seq, task_id(t.id));
    let said = format!("linked #{seq} to {id}");
    let Some(owner) = t.owner.as_deref().filter(|o| !o.is_empty()) else {
        return format!("{said}: nobody is on it, and whoever takes it reads #{seq} there");
    };
    if owner == me {
        return format!("{said}, which is yours");
    }
    if message_sent_to(state, linked, owner) {
        return format!("{said}: {owner} is told and reads it in full");
    }
    let name = state
        .rooms
        .get(&room_of_message(state, seq, linked.room.as_deref()))
        .filter(|r| !r.name.is_empty() && message_sent_to(state, linked, me))
        .map(|r| format!(" #{}", inline_text(&r.name, 40)))
        .unwrap_or_default();
    format!(
        "{said}, but {owner} isn't in its room{name} and gets only the number. Tell them what they need, or give {id} to someone in that room"
    )
}

fn own_open<'a>(state: &'a ChannelState, me: &str) -> Vec<&'a Task> {
    let mut mine: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| {
            t.owner.as_deref() == Some(me) && t.state != TaskState::Done && t.archived != Some(true)
        })
        .collect();
    mine.sort_by_key(|t| {
        let rank = match (open_round(t), t.state) {
            (Some(_), _) => 2,
            (None, TaskState::Doing) => 0,
            (None, _) => 1,
        };
        (rank, t.id)
    });
    mine
}

struct Entry {
    seq: i64,
    tasks: Vec<i64>,
    what: &'static str,
}

fn start_entries(state: &ChannelState, me: &str) -> Vec<Entry> {
    let mut entries: Vec<Entry> = Vec::new();
    for t in own_open(state, me) {
        let WordSeqs { request, later, .. } = word_seqs(state, t);
        let request = request.map(|seq| (seq, REQUEST));
        let later = later.into_iter().rev().map(|seq| (seq, LATER));
        for (seq, what) in request.into_iter().chain(later) {
            match entries.iter_mut().find(|e| e.seq == seq) {
                Some(seen) => seen.tasks.push(t.id),
                None => entries.push(Entry {
                    seq,
                    tasks: vec![t.id],
                    what,
                }),
            }
        }
    }
    entries
}

pub fn start_seqs(state: &ChannelState, me: &str) -> Vec<i64> {
    start_entries(state, me)
        .iter()
        .take(START_SHOWN)
        .map(|e| e.seq)
        .collect()
}

fn foot(left: &[Entry], mc: &str) -> Option<String> {
    let first = left.first()?;
    Some(format!(
        "  not shown here: {} of people ({mc} task show {})",
        match left.len() {
            1 => "1 message".to_owned(),
            n => format!("{n} messages"),
        },
        task_id(first.tasks[0])
    ))
}

pub fn start_words(
    state: &ChannelState,
    me: &str,
    messages: &[Message],
    now: i64,
    max: usize,
    mc: &str,
) -> Option<String> {
    let entries = start_entries(state, me);
    let old: Vec<i64> = own_open(state, me)
        .into_iter()
        .map(|t| t.id)
        .filter(|id| thread_forgotten(state, *id))
        .collect();
    let first = entries
        .first()
        .map(|e| e.tasks[0])
        .or(old.first().copied())?;
    let held = held(state, messages);
    let reader = Reader { state, me, now, mc };
    let mut out = vec![START_HEAD.to_owned()];
    out.extend(old.first().map(|task| {
        let named: Vec<String> = old
            .iter()
            .take(UNDER_NAMED)
            .map(|id| task_id(*id))
            .collect();
        let more = match old.len().saturating_sub(UNDER_NAMED) {
            0 => String::new(),
            n => format!(" and {n} more"),
        };
        format!(
            "  later words may be missing for {}{more}: {}",
            named.join(", "),
            logged(state, *task, mc)
        )
    }));
    let mut used = js::len(&out.join("\n")) as i64;
    let mut done = 0;
    for e in entries.iter().take(START_SHOWN) {
        let rest = foot(&entries[done + 1..], mc);
        let kept = rest.as_deref().map_or(0, |f| js::len(f) as i64 + 1);
        let free = max as i64 - used - 1 - kept;
        let room = if done == 0 && rest.is_some() {
            free.div_euclid(2)
        } else {
            free
        };
        let w = words_at(state, me, &held, e.seq, e.what);
        let ids: Vec<String> = e
            .tasks
            .iter()
            .take(UNDER_NAMED)
            .map(|id| task_id(*id))
            .collect();
        let lines = reader.lines(&w, &format!("{}: ", ids.join(", ")), e.what);
        let Some(text) = reader.cut(&w, &lines, room) else {
            break;
        };
        used += 1 + js::len(&text) as i64;
        out.push(text);
        done += 1;
    }
    out.extend(foot(&entries[done..], mc));
    let text = out.join("\n");
    if (done > 0 || entries.is_empty()) && js::len(&text) <= max {
        return Some(text);
    }
    let pointer = format!(
        "What people wrote for your tasks: {mc} task show {}",
        task_id(first)
    );
    (js::len(&pointer) <= max).then_some(pointer)
}
