//! TEMPORARY: the protocol types kiwi-core reads, mirrored from
//! `packages/core/src/protocol.ts` until kiwi-proto's `wire::{Message, Event}`
//! land. Names match what kiwi-proto announced, so switching is an import change.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// How far to trust who a message says it's from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Trust {
    Verified,
    Forged,
    Refused,
}

/// Whether a message is one to leave out: forged, or against what the owner allows.
pub fn ignored(trust: Option<Trust>) -> bool {
    matches!(trust, Some(Trust::Forged | Trust::Refused))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Approved,
    Rejected,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskState {
    Todo,
    Doing,
    Review,
    Landing,
    Done,
}

impl TaskState {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskState::Todo => "todo",
            TaskState::Doing => "doing",
            TaskState::Review => "review",
            TaskState::Landing => "landing",
            TaskState::Done => "done",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpecVerdict {
    Accepted,
    Back,
    Dropped,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum KeptHow {
    SameTree,
    CleanMerge,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Power {
    AddsAgents,
    AnswersDecisions,
    ManagesAgents,
}

pub const POWERS: [Power; 3] = [
    Power::AddsAgents,
    Power::AnswersDecisions,
    Power::ManagesAgents,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Msg,
    Ask,
    Blocking,
    Ack,
    Status,
    Done,
    Event,
}

/// A colour id (red, orange, …). Kept as text: the fold checks it with `is_color`.
pub type Color = String;
/// How a task lands: merge, release:tag, release:npm:PKG@VER, run, none.
pub type Landing = String;

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct IssueRef {
    pub repo: String,
    pub number: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForkedFrom {
    pub room: String,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckpointOwed {
    pub agent: String,
    pub tasks: Vec<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemberPicture {
    pub mime: String,
    pub data: String,
}

/// What a member says about itself. Every field is optional and short.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fresh: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    /// Fields a newer client added: the fold keeps a card as it came.
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoomMember {
    pub name: String,
    pub pk: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoomMeta {
    pub name: String,
    pub members: Vec<RoomMember>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dm: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "self")]
    pub self_: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedBox {
    pub iv: String,
    pub ct: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoomSeal {
    pub id: String,
    pub n: i64,
    pub keys: Vec<String>,
    pub meta: SealedBox,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proof: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedMark {
    pub room: String,
    pub n: i64,
}

/// A decrypted message from a room's log. The typed fields are the ones
/// kiwi-core reads; everything else rides in `rest` so it round-trips.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub v: i64,
    pub id: String,
    pub from: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ops: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<Vec<String>>,
    /// One of `Kind` on a well-formed message; kept as text so an odd one folds as TS does.
    pub kind: String,
    pub body: String,
    /// Sequence numbers this replies to. Anything but an array reads as none, as `m.re?.[0]` does.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "lenient_seqs"
    )]
    pub re: Option<Vec<i64>>,
    /// The event, typed by kiwi-proto once it lands; raw JSON until then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ev: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dm: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pick: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub esc: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holds: Option<Vec<i64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub area: Option<String>,
    #[serde(default)]
    pub ts: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub newer: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened: Option<RoomMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proven: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed: Option<SealedMark>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lean: Option<bool>,
    pub seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rts: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rocc: Option<String>,
    pub sig_ok: bool,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

fn lenient_seqs<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<i64>>, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(v.as_array()
        .map(|a| a.iter().filter_map(Value::as_i64).collect()))
}

impl Message {
    /// The message's kind, when it is one this build knows.
    pub fn kind(&self) -> Option<Kind> {
        serde_json::from_value(Value::String(self.kind.clone())).ok()
    }

    /// The event's op, if this message carries one.
    pub fn op(&self) -> Option<&str> {
        self.ev.as_ref()?.get("op")?.as_str()
    }
}

// ---- added by helpers port A ----

impl Message {
    /// Whether a field this mirror doesn't type yet (`handoff`, `step`, `permission`…)
    /// is set, the way JavaScript reads `!!m.field`.
    pub fn has_extra(&self, key: &str) -> bool {
        match self.rest.get(key) {
            None | Some(Value::Null) | Some(Value::Bool(false)) => false,
            Some(Value::String(s)) => !s.is_empty(),
            Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
            Some(_) => true,
        }
    }
}
