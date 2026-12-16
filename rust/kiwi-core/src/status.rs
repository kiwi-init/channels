//! Port of packages/core/src/status.ts: one word for where a task stands.

use crate::stage::{Stage, TaskStage, stage_of};
use crate::state::github::release_of;
use crate::state::places::tasks_awaiting_people;
use crate::state::types::{ChannelState, PrState, Task};
use crate::wire::TaskState;

/// `Status`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Planned,
    Working,
    NeedsYou,
    Done,
    Shipped,
    Cancelled,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Planned => "planned",
            Status::Working => "working",
            Status::NeedsYou => "needs you",
            Status::Done => "done",
            Status::Shipped => "shipped",
            Status::Cancelled => "cancelled",
        }
    }
}

/// `TaskStatus`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskStatus {
    pub status: Status,
    pub release: Option<String>,
    pub stage: TaskStage,
}

/// `needsYou`: whether an open escalation holds task `id`. (TS caches the set per
/// `openAsks`; this works it out each call.)
pub fn needs_you(state: &ChannelState, id: i64) -> bool {
    tasks_awaiting_people(state).contains(&id)
}

pub fn status_of(state: &ChannelState, t: &Task) -> TaskStatus {
    let stage = stage_of(state, t);
    let of = |status| TaskStatus {
        status,
        release: None,
        stage: stage.clone(),
    };
    if stage.stage == Stage::Dropped {
        return of(Status::Cancelled);
    }
    if stage.stage == Stage::Done {
        let release = stage
            .pr
            .as_ref()
            .and_then(|pr| release_of(&state.github, pr));
        return match release {
            Some(r) => TaskStatus {
                status: Status::Shipped,
                release: Some(r.tag.clone()),
                stage,
            },
            None => of(Status::Done),
        };
    }
    if needs_you(state, t.id) {
        return of(Status::NeedsYou);
    }
    if t.state != TaskState::Todo || stage.pr.as_ref().is_some_and(|p| p.state == PrState::Open) {
        return of(Status::Working);
    }
    of(Status::Planned)
}

/// `versionName`: a tag without its `v` before a digit.
pub fn version_name(tag: &str) -> String {
    match tag.strip_prefix('v') {
        Some(rest) if rest.starts_with(|c: char| c.is_ascii_digit()) => rest.to_owned(),
        _ => tag.to_owned(),
    }
}

/// `statusWord`: the status, or "shipped in 1.2.0".
pub fn status_word(status: Status, release: Option<&str>) -> String {
    match (status, release.filter(|r| !r.is_empty())) {
        (Status::Shipped, Some(r)) => format!("shipped in {}", version_name(r)),
        _ => status.as_str().to_owned(),
    }
}
