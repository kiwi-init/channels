//! Port of packages/core/src/state/checkpoint-asks.ts.

use serde::{Deserialize, Serialize};

use crate::checkpoint_schedule::{CheckpointDaily, within_window};
use crate::serde_util::OMap;
use crate::state::lead::lead_checkpoint_key;
use crate::state::people::is_person;
use crate::state::types::{ChannelState, CheckpointAsk, Fact, Member, MemberKind, Task};
use crate::wire::{CheckpointOwed, TaskState};

const CHECKPOINT_ASKS_KEPT: usize = 20;
pub const CHECKPOINT_ASK_TTL_MS: i64 = 86_400_000;

fn owes_checkpoints(m: &Member) -> bool {
    !is_person(m) && m.kind != Some(MemberKind::Computer)
}

/// Who a checkpoint request asks, and who it can't reach.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskBody {
    pub asks: Vec<CheckpointOwed>,
    pub unreachable: Vec<String>,
}

/// `checkpointAskFor`: reads the state's members, tasks and lead.
pub fn checkpoint_ask_for(view: &ChannelState, running: &dyn Fn(&str) -> bool) -> Option<AskBody> {
    let owed: Vec<CheckpointOwed> = view
        .members
        .values()
        .filter(|m| m.active && owes_checkpoints(m))
        .map(|m| {
            let mut tasks: Vec<i64> = view
                .tasks
                .values()
                .filter(|t| {
                    t.owner.as_deref() == Some(m.name.as_str())
                        && t.state != TaskState::Done
                        && t.archived != Some(true)
                })
                .map(|t| t.id)
                .collect();
            tasks.sort_unstable();
            CheckpointOwed {
                agent: m.name.clone(),
                tasks,
                lead: (view.lead.as_deref() == Some(m.name.as_str())).then_some(true),
            }
        })
        .filter(|o| !o.tasks.is_empty() || o.lead == Some(true))
        .collect();
    if owed.is_empty() {
        return None;
    }
    let unreachable = owed
        .iter()
        .filter(|o| !running(&o.agent))
        .map(|o| o.agent.clone())
        .collect();
    let asks = owed.into_iter().filter(|o| running(&o.agent)).collect();
    Some(AskBody { asks, unreachable })
}

/// What a checkpoint request is checked against.
pub struct AskView<'a> {
    pub members: &'a OMap<String, Member>,
    pub gone: &'a OMap<String, i64>,
    pub trusted: &'a dyn Fn(&str, &Member) -> bool,
    pub checkpoint_daily: Option<&'a CheckpointDaily>,
    pub checkpoint_asks: &'a [CheckpointAsk],
}

/// A `checkpoint.ask` event.
#[derive(Clone, Debug, Default)]
pub struct AskEvent<'a> {
    pub asks: &'a [CheckpointOwed],
    pub unreachable: &'a [String],
    pub occurrence: Option<&'a str>,
}

fn named_refusal(c: &AskView, ev: &AskEvent) -> Option<String> {
    let names = ev
        .asks
        .iter()
        .map(|a| a.agent.as_str())
        .chain(ev.unreachable.iter().map(String::as_str));
    for name in names {
        let Some(named) = c.members.get(name).filter(|m| !c.gone.contains_key(&m.pk)) else {
            return Some(format!("no member named {name}"));
        };
        if !owes_checkpoints(named) {
            return Some(format!(
                "{name} isn't an agent: only agents are asked for checkpoints"
            ));
        }
    }
    None
}

fn daily_refusal(
    c: &AskView,
    rts: Option<i64>,
    rocc: Option<&str>,
    occurrence: &str,
) -> Option<String> {
    let Some(daily) = c.checkpoint_daily else {
        return Some("this channel has no daily checkpoint time".to_owned());
    };
    if rocc != Some(occurrence) {
        return Some(format!(
            "the relay didn't take this message as the daily checkpoint request for {occurrence}"
        ));
    }
    if !rts.is_some_and(|rts| within_window(daily, occurrence, rts)) {
        return Some(format!(
            "the daily checkpoint request for {occurrence} came outside its time"
        ));
    }
    if c.checkpoint_asks
        .iter()
        .any(|a| a.occurrence.as_deref() == Some(occurrence))
    {
        return Some(format!(
            "the daily checkpoint request for {occurrence} was already made"
        ));
    }
    None
}

/// `checkpointAskRefusal`: `m` as its pk, rts and rocc.
pub fn checkpoint_ask_refusal(
    c: &AskView,
    pk: Option<&str>,
    rts: Option<i64>,
    rocc: Option<&str>,
    ev: &AskEvent,
    member: &Member,
) -> Option<String> {
    if let Some(named) = named_refusal(c, ev) {
        return Some(named);
    }
    if let Some(occurrence) = ev.occurrence {
        return daily_refusal(c, rts, rocc, occurrence);
    }
    if member.owner || (c.trusted)(pk.unwrap_or(""), member) {
        return None;
    }
    Some("only the owner or a person they trust asks every agent for its checkpoints".to_owned())
}

pub fn keep_ask(kept: &[CheckpointAsk], ask: CheckpointAsk) -> Vec<CheckpointAsk> {
    let mut all: Vec<CheckpointAsk> = kept.to_vec();
    all.push(ask);
    let cut = all.len().saturating_sub(CHECKPOINT_ASKS_KEPT);
    all.split_off(cut)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemState {
    Saved,
    Pending,
    Closed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CheckpointItem {
    Task { task: i64, state: ItemState },
    Lead { state: ItemState },
}

impl CheckpointItem {
    fn state(&self) -> ItemState {
        match self {
            CheckpointItem::Task { state, .. } | CheckpointItem::Lead { state } => *state,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "reach", rename_all = "lowercase")]
pub enum AgentCheckpoints {
    Asked {
        agent: String,
        items: Vec<CheckpointItem>,
        saved: bool,
    },
    Unreachable {
        agent: String,
    },
}

fn task_item(tasks: &OMap<i64, Task>, agent: &str, id: i64, after: i64) -> CheckpointItem {
    let t = tasks.get(&id);
    let state = if t.is_some_and(|t| {
        t.notes
            .iter()
            .any(|n| n.checkpoint && n.by == agent && n.seq > after)
    }) {
        ItemState::Saved
    } else if t.is_none_or(|t| t.state == TaskState::Done || t.archived == Some(true)) {
        ItemState::Closed
    } else {
        ItemState::Pending
    };
    CheckpointItem::Task { task: id, state }
}

fn lead_item(facts: &OMap<String, Fact>, agent: &str, after: i64) -> CheckpointItem {
    let fact = facts.get(&lead_checkpoint_key(agent));
    let saved = fact.is_some_and(|f| f.by == agent && f.seq > after);
    CheckpointItem::Lead {
        state: if saved {
            ItemState::Saved
        } else {
            ItemState::Pending
        },
    }
}

fn owed_items(
    tasks: &OMap<i64, Task>,
    facts: &OMap<String, Fact>,
    owed: &CheckpointOwed,
    after: i64,
) -> Vec<CheckpointItem> {
    let mut items: Vec<CheckpointItem> = owed
        .tasks
        .iter()
        .map(|id| task_item(tasks, &owed.agent, *id, after))
        .collect();
    if owed.lead == Some(true) {
        items.push(lead_item(facts, &owed.agent, after));
    }
    items
}

/// `checkpointAskStatus`: reads the state's tasks and facts.
pub fn checkpoint_ask_status(view: &ChannelState, ask: &CheckpointAsk) -> Vec<AgentCheckpoints> {
    let asked = ask.asks.iter().map(|owed| {
        let items = owed_items(&view.tasks, &view.facts, owed, ask.seq);
        let saved = items.iter().all(|i| i.state() != ItemState::Pending);
        AgentCheckpoints::Asked {
            agent: owed.agent.clone(),
            items,
            saved,
        }
    });
    let unreachable = ask
        .unreachable
        .iter()
        .map(|agent| AgentCheckpoints::Unreachable {
            agent: agent.clone(),
        });
    asked.chain(unreachable).collect()
}

/// What a member still owes the last checkpoint request it was asked in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Owed<'a> {
    pub ask: &'a CheckpointAsk,
    pub tasks: Vec<i64>,
    pub lead: bool,
}

/// `owedBy`: reads the state's tasks, facts and checkpoint requests.
pub fn owed_by<'a>(view: &'a ChannelState, me: &str, now: i64) -> Option<Owed<'a>> {
    let ask = view
        .checkpoint_asks
        .iter()
        .rev()
        .find(|a| a.asks.iter().any(|o| o.agent == me))?;
    if now - ask.at >= CHECKPOINT_ASK_TTL_MS {
        return None;
    }
    let owed = ask.asks.iter().find(|o| o.agent == me)?;
    let pending: Vec<CheckpointItem> = owed_items(&view.tasks, &view.facts, owed, ask.seq)
        .into_iter()
        .filter(|i| i.state() == ItemState::Pending)
        .collect();
    if pending.is_empty() {
        return None;
    }
    Some(Owed {
        ask,
        tasks: pending
            .iter()
            .filter_map(|i| match i {
                CheckpointItem::Task { task, .. } => Some(*task),
                CheckpointItem::Lead { .. } => None,
            })
            .collect(),
        lead: pending
            .iter()
            .any(|i| matches!(i, CheckpointItem::Lead { .. })),
    })
}
