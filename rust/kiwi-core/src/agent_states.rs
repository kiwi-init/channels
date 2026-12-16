//! Port of packages/core/src/agent-state.ts: what each agent is doing, or what it waits on.
//! (Named `agent_states` because `agent_state` already holds src/agent/state.ts.)

use std::collections::HashMap;

use serde::Serialize;
use serde_json::{Value, json};

use crate::membership::inline_text;
use crate::mover::{MoveFor, Mover, mover_of};
use crate::state::people::is_person;
use crate::state::tasks::task_id;
use crate::state::types::{ChannelState, MemberKind, Task};
use crate::steps::span_text;
use crate::wire::TaskState;

/// `Gate`: what an agent's first task waits on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Gate {
    Decision {
        ask: i64,
        by: String,
    },
    Check {
        step: String,
        left: i64,
    },
    Time {
        step: String,
        reason: String,
        left: i64,
    },
    Wait {
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        left: Option<i64>,
    },
    Lease {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        holder: Option<String>,
    },
    Member {
        name: String,
        #[serde(rename = "move")]
        move_: String,
    },
    Queue {
        ahead: i64,
    },
    Nobody,
}

/// `AgentState`'s states.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AgentDoing {
    Working { task: i64 },
    Waiting { task: i64, gate: Gate },
    Idle,
    Away,
}

/// `AgentState`: an agent and what it is doing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentState {
    pub name: String,
    pub state: AgentDoing,
}

impl AgentDoing {
    pub fn as_str(&self) -> &'static str {
        match self {
            AgentDoing::Working { .. } => "working",
            AgentDoing::Waiting { .. } => "waiting",
            AgentDoing::Idle => "idle",
            AgentDoing::Away => "away",
        }
    }
}

/// `ORDER`.
fn order(s: TaskState) -> usize {
    match s {
        TaskState::Doing => 0,
        TaskState::Landing => 1,
        TaskState::Review => 2,
        TaskState::Todo => 3,
        TaskState::Done => usize::MAX,
    }
}

fn open(t: &Task) -> bool {
    t.state != TaskState::Done && t.archived != Some(true)
}

/// `GATE_RUNNING`: `^gate (\S+): running$`, the gate's name.
fn gate_running(reason: &str) -> Option<&str> {
    let name = reason.strip_prefix("gate ")?.strip_suffix(": running")?;
    (!name.is_empty() && !name.chars().any(crate::js::is_space)).then_some(name)
}

fn gate_of(m: &Mover) -> Gate {
    match m {
        Mover::Run { step, left, .. } => Gate::Check {
            step: step.clone(),
            left: *left,
        },
        Mover::Hold {
            step, reason, left, ..
        } => Gate::Time {
            step: step.clone(),
            reason: reason.clone(),
            left: *left,
        },
        Mover::Wait { reason, left, .. } => match gate_running(reason) {
            Some(gate) => Gate::Check {
                step: format!("gate {gate}"),
                left: left.unwrap_or(0),
            },
            None => Gate::Wait {
                reason: reason.clone(),
                left: *left,
            },
        },
        Mover::Waiting { ahead, .. } => Gate::Queue { ahead: *ahead },
        Mover::Nobody { .. } => Gate::Nobody,
        Mover::Member(mm) => match (mm.move_, mm.question) {
            (MoveFor::Answer, Some(ask)) => Gate::Decision {
                ask,
                by: mm.name.clone(),
            },
            _ => Gate::Member {
                name: mm.name.clone(),
                move_: mm.move_.as_str().to_owned(),
            },
        },
    }
}

fn agent_names(state: &ChannelState) -> Vec<String> {
    let mut names: Vec<String> = state
        .members
        .values()
        .filter(|m| m.active && !is_person(m) && m.kind != Some(MemberKind::Computer))
        .map(|m| m.name.clone())
        .collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names
}

fn member_named<'a>(m: &'a Mover, name: &str) -> Option<&'a crate::mover::MemberMove> {
    match m {
        Mover::Member(mm) if mm.name == name => Some(mm),
        _ => None,
    }
}

/// `agentStates`: each active agent, what it is working on or waiting for. `online` says
/// whether a seat is listening; `now` is the clock (TS defaults it to `Date.now()`).
pub fn agent_states(
    state: &ChannelState,
    online: impl Fn(&str) -> bool,
    now: i64,
) -> Vec<AgentState> {
    let mut movers: Vec<(i64, Mover)> = Vec::new();
    let mut owned: HashMap<&str, Vec<&Task>> = HashMap::new();
    for t in state.tasks.values() {
        if !open(t) {
            continue;
        }
        if let Some(m) = mover_of(state, t, now) {
            movers.push((t.id, m));
        }
        if let Some(owner) = t.owner.as_deref() {
            owned.entry(owner).or_default().push(t);
        }
    }
    let mover = |id: i64| movers.iter().find(|(x, _)| *x == id).map(|(_, m)| m);
    agent_names(state)
        .into_iter()
        .map(|name| {
            let state_of = |s| AgentState {
                name: name.clone(),
                state: s,
            };
            if !online(&name) {
                return state_of(AgentDoing::Away);
            }
            let mut mine: Vec<&Task> = owned.get(name.as_str()).cloned().unwrap_or_default();
            mine.sort_by(|a, b| order(a.state).cmp(&order(b.state)).then(a.id.cmp(&b.id)));
            for lease in state.leases.values() {
                if let Some(q) = lease.queue.iter().find(|x| x.name == name) {
                    return state_of(AgentDoing::Waiting {
                        task: q.task.or(mine.first().map(|t| t.id)).unwrap_or(0),
                        gate: Gate::Lease {
                            name: lease.name.clone(),
                            holder: lease.holder.clone().filter(|h| !h.is_empty()),
                        },
                    });
                }
            }
            for t in &mine {
                if mover(t.id).and_then(|m| member_named(m, &name)).is_some() {
                    return state_of(AgentDoing::Working { task: t.id });
                }
            }
            for (id, m) in &movers {
                if member_named(m, &name).is_some_and(|mm| mm.move_ != MoveFor::Assign) {
                    return state_of(AgentDoing::Working { task: *id });
                }
            }
            if let Some(first) = mine.first() {
                if let Some(m) = mover(first.id) {
                    return state_of(AgentDoing::Waiting {
                        task: first.id,
                        gate: gate_of(m),
                    });
                }
            }
            state_of(AgentDoing::Idle)
        })
        .collect()
}

/// `unplacedTasks`: open tasks whose move is to give them an owner. `now` is the clock (TS
/// defaults it to `Date.now()`).
pub fn unplaced_tasks(state: &ChannelState, now: i64) -> Vec<i64> {
    let mut out: Vec<i64> = state
        .tasks
        .values()
        .filter(|t| open(t))
        .filter(|t| match mover_of(state, t, now) {
            Some(Mover::Member(mm)) => mm.move_ == MoveFor::Assign,
            Some(Mover::Nobody { move_ }) => move_ == MoveFor::Assign,
            _ => false,
        })
        .map(|t| t.id)
        .collect();
    out.sort();
    out
}

fn gate_text(g: &Gate) -> String {
    match g {
        Gate::Decision { ask, by } => format!("a decision from {} (#{ask})", inline_text(by, 40)),
        Gate::Check { step, left } => format!(
            "a run, step {} ({} left)",
            inline_text(step, 80),
            span_text(*left)
        ),
        Gate::Time { step, reason, left } => format!(
            "time, step {}: {} ({} left)",
            inline_text(step, 80),
            inline_text(reason, 80),
            span_text(*left)
        ),
        Gate::Wait { reason, left } => format!(
            "{}{}",
            inline_text(reason, 120),
            left.map(|l| format!(" (at most {})", span_text(l)))
                .unwrap_or_default()
        ),
        Gate::Lease { name, holder } => format!(
            "the lease {}{}",
            inline_text(name, 60),
            holder
                .as_deref()
                .filter(|h| !h.is_empty())
                .map(|h| format!(", held by {}", inline_text(h, 40)))
                .unwrap_or_default()
        ),
        Gate::Member { name, move_ } => format!("{} ({move_})", inline_text(name, 40)),
        Gate::Queue { ahead } => format!("its own work, {ahead} ahead"),
        Gate::Nobody => "nobody: no owner here".to_owned(),
    }
}

/// `waitingText`: "waiting on T7 for …", for an agent that waits.
pub fn waiting_text(a: &AgentState) -> Option<String> {
    match &a.state {
        AgentDoing::Waiting { task, gate } => Some(format!(
            "waiting{} for {}",
            if *task != 0 {
                format!(" on {}", task_id(*task))
            } else {
                String::new()
            },
            gate_text(gate)
        )),
        _ => None,
    }
}

/// `unplacedLine`: the tasks nobody has while agents sit idle.
pub fn unplaced_line(agents: &[AgentState], unplaced: &[i64]) -> Option<String> {
    let idle: Vec<&str> = agents
        .iter()
        .filter(|a| a.state == AgentDoing::Idle)
        .map(|a| a.name.as_str())
        .collect();
    if idle.is_empty() || unplaced.is_empty() {
        return None;
    }
    Some(format!(
        "unplaced work: {} has no owner while {} {} idle",
        unplaced
            .iter()
            .map(|id| task_id(*id))
            .collect::<Vec<_>>()
            .join(", "),
        idle.join(", "),
        if idle.len() == 1 { "is" } else { "are" }
    ))
}

/// `agentJson`: an agent as `kiwi status --json` gives it.
pub fn agent_json(a: &AgentState) -> Value {
    let task = match &a.state {
        AgentDoing::Working { task } | AgentDoing::Waiting { task, .. } if *task != 0 => {
            Value::String(task_id(*task))
        }
        _ => Value::Null,
    };
    let gate = match &a.state {
        AgentDoing::Waiting { gate, .. } => {
            let mut v = serde_json::to_value(gate).unwrap_or(Value::Null);
            if let Value::Object(o) = &mut v {
                o.insert("text".to_owned(), Value::String(gate_text(gate)));
            }
            v
        }
        _ => Value::Null,
    };
    json!({ "name": a.name, "state": a.state.as_str(), "task": task, "gate": gate })
}
