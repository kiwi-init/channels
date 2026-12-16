//! Port of packages/core/src/load.ts: how busy each member is, read from the task board.

use serde_json::{Value, json};

use crate::js;
use crate::state::tasks::task_id;
use crate::state::types::{ChannelState, Member, MemberKind, Task};
use crate::wire::TaskState;

/// `LoadLevel`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoadLevel {
    Free,
    Busy,
    Overloaded,
}

impl LoadLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            LoadLevel::Free => "free",
            LoadLevel::Busy => "busy",
            LoadLevel::Overloaded => "overloaded",
        }
    }
}

/// `Load`: the tasks a member is on (`current`), has queued, and has waiting on review.
#[derive(Clone, Debug, PartialEq)]
pub struct Load<'a> {
    pub level: LoadLevel,
    pub current: Vec<&'a Task>,
    pub queued: Vec<&'a Task>,
    pub waiting: Vec<&'a Task>,
}

/// `showsLoad`: people (and an owner) show load only when they hold tasks; agents always do.
pub fn shows_load(member: Option<&Member>, l: &Load) -> bool {
    let person = member.is_some_and(|m| m.kind == Some(MemberKind::Human) || m.owner);
    !person || l.level != LoadLevel::Free || !l.waiting.is_empty()
}

/// `loadSummary`: "free", or "busy: doing T12 Fix login · 2 queued".
pub fn load_summary(l: &Load) -> String {
    let line = load_line(l, 40);
    if line == "free" {
        "free".to_owned()
    } else {
        format!("{}: {line}", l.level.as_str())
    }
}

const OVERLOADED_DOING: usize = 2;
const OVERLOADED_TOTAL: usize = 4;

pub fn member_load<'a>(state: &'a ChannelState, name: &str) -> Load<'a> {
    let mut mine: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| t.owner.as_deref() == Some(name))
        .collect();
    mine.sort_by_key(|t| t.id);
    let of =
        |s: TaskState| -> Vec<&Task> { mine.iter().copied().filter(|t| t.state == s).collect() };
    let current = of(TaskState::Doing);
    let queued = of(TaskState::Todo);
    let waiting = of(TaskState::Review);
    let level =
        if current.len() >= OVERLOADED_DOING || current.len() + queued.len() >= OVERLOADED_TOTAL {
            LoadLevel::Overloaded
        } else if current.len() + queued.len() > 0 {
            LoadLevel::Busy
        } else {
            LoadLevel::Free
        };
    Load {
        level,
        current,
        queued,
        waiting,
    }
}

/// `loadLine`: "doing T12 Fix login · 2 queued", or "free". (TS default `max_title`: 40.)
pub fn load_line(l: &Load, max_title: usize) -> String {
    let mut parts = Vec::new();
    if let Some((first, more)) = l.current.split_first() {
        let title = if js::len(&first.title) > max_title {
            format!(
                "{}…",
                js::slice_to(&first.title, max_title.saturating_sub(1))
            )
        } else {
            first.title.clone()
        };
        let more = if more.is_empty() {
            String::new()
        } else {
            format!(" (+{})", more.len())
        };
        parts.push(format!("doing {} {title}{more}", task_id(first.id)));
    }
    if !l.queued.is_empty() {
        parts.push(format!("{} queued", l.queued.len()));
    }
    if !l.waiting.is_empty() {
        parts.push(format!("{} waiting", l.waiting.len()));
    }
    if parts.is_empty() {
        "free".to_owned()
    } else {
        parts.join(" · ")
    }
}

/// `loadJson`: the same, as plain data for --json.
pub fn load_json(l: &Load) -> Value {
    let row = |t: &&Task| json!({ "id": task_id(t.id), "title": t.title });
    json!({
        "level": l.level.as_str(),
        "current": l.current.iter().map(row).collect::<Vec<_>>(),
        "queued": l.queued.iter().map(row).collect::<Vec<_>>(),
        "waiting": l.waiting.iter().map(|t| json!({ "id": task_id(t.id), "title": t.title, "state": t.state.as_str() })).collect::<Vec<_>>(),
    })
}
