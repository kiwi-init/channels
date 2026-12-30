//! Port of packages/core/src/request.ts: what people wrote for a task, opened by number from
//! the reader's own messages. The state only ever holds the numbers.

use crate::format::{ago, marked_text, who};
use crate::js;
use crate::membership::inline_text;
use crate::room_rules::root_of;
use crate::state::people::{fully_trusted, human_of, is_person};
use crate::state::rooms::{OUTSIDE_ROOM, message_sent_to};
use crate::state::tasks::{open_round, task_id};
use crate::state::types::{ChannelState, Place, Task};
use crate::wire::{Message, TaskState, ignored};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

const UNDER_NAMED: usize = 8;
const CUT_MIN: usize = 80;
const START_SHOWN: usize = 12;
const START_HEAD: &str = "What people wrote for your tasks, word for word:";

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

type Held<'a> = BTreeMap<i64, &'a Message>;

fn held(messages: &[Message]) -> Held<'_> {
    messages.iter().map(|m| (m.seq, m)).collect()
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
    let later: BTreeSet<i64> = t
        .source
        .into_iter()
        .chain(in_thread)
        .filter(|seq| Some(*seq) != request && by_person(state, *seq))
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

fn words_at(state: &ChannelState, me: &str, messages: &Held, seq: i64) -> PersonWords {
    let said = messages.get(&seq);
    let Some(said) = said.filter(|_| !ignored(state.trust.get(&seq).copied())) else {
        return PersonWords::Closed { seq };
    };
    if !message_sent_to(state, said, me) {
        return PersonWords::Outside { seq };
    }
    if state.deleted.contains_key(&seq) {
        return PersonWords::Deleted {
            seq,
            by: said.from.clone(),
        };
    }
    let edit = state.edits.get(&seq);
    PersonWords::Said {
        seq,
        by: said.from.clone(),
        directs: directs(state, me, &said.from),
        ts: said.rts.unwrap_or(said.ts),
        text: edit.map_or(&said.body, |e| &e.body).clone(),
        edited: edit.is_some(),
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
        let about = m.ev.as_ref().and_then(|e| e.get("task")?.as_i64()) == Some(task);
        if m.seq == task || here || about || said {
            found.insert(m.seq);
        }
    }
    found
}

pub fn task_words(state: &ChannelState, t: &Task, me: &str, messages: &[Message]) -> TaskWords {
    let held = held(messages);
    let WordSeqs {
        request,
        later,
        under,
    } = word_seqs(state, t);
    TaskWords {
        request: request.map(|seq| words_at(state, me, &held, seq)),
        later: later
            .into_iter()
            .map(|seq| words_at(state, me, &held, seq))
            .collect(),
        under,
        partial: thread_forgotten(state, t.id).then_some(t.id),
    }
}

struct Reader<'a> {
    state: &'a ChannelState,
    me: &'a str,
    now: i64,
    mc: &'a str,
}

impl Reader<'_> {
    fn name(&self, by: &str) -> String {
        who(&inline_text(by, 40), Some(self.state), Some(self.me))
    }

    fn head(&self, w: &PersonWords, what: &str) -> String {
        match w {
            PersonWords::Outside { seq } => {
                format!("  {what}#{seq} is {OUTSIDE_ROOM}")
            }
            PersonWords::Closed { seq } => format!(
                "  {what}#{seq} can't be opened here ({} show {seq} says why)",
                self.mc
            ),
            PersonWords::Deleted { seq, by } => {
                format!("  {what}#{seq} by {} was deleted", self.name(by))
            }
            PersonWords::Said {
                seq,
                by,
                directs,
                ts,
                edited,
                ..
            } => {
                let asks_only = !directs && !self.state.members.get(self.me).is_some_and(is_person);
                format!(
                    "  {what}#{seq} by {}, {}{}{}:",
                    self.name(by),
                    ago(*ts, self.now),
                    if *edited { ", edited" } else { "" },
                    if asks_only {
                        ", a request and not an order to you"
                    } else {
                        ""
                    }
                )
            }
        }
    }

    fn lines(&self, w: &PersonWords, what: &str) -> Vec<String> {
        let head = self.head(w, what);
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
        .flat_map(|r| reader.lines(r, "request "))
        .chain(
            w.later
                .iter()
                .flat_map(|l| reader.lines(l, "a person wrote ")),
        )
        .chain(under)
        .chain(w.partial.map(|task| {
            format!(
                "  this task is old, so later words may be missing here: {}",
                logged(state, task, mc)
            )
        }))
        .collect()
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
        let request = request.map(|seq| (seq, "request "));
        let later = later.into_iter().rev().map(|seq| (seq, "a person wrote "));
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
    let held = held(messages);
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
        let w = words_at(state, me, &held, e.seq);
        let ids: Vec<String> = e
            .tasks
            .iter()
            .take(UNDER_NAMED)
            .map(|id| task_id(*id))
            .collect();
        let lines = reader.lines(&w, &format!("{}: {}", ids.join(", "), e.what));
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
