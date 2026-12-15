//! Messages (`Payload` and `Message` in protocol.ts): what a sealed envelope
//! holds once opened, and what a client keeps after checking it.
//!
//! Signatures cover the JSON exactly as sent, unknown fields included, so
//! verify the opened `serde_json::Value` with [`crate::identity::verify`]
//! before reading it into these types; [`Payload::rest`] keeps fields this
//! build doesn't know so they survive a round trip.

use crate::event::{CheckAsk, Event, RoomMember};
use crate::json::serialize_num;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

fn is_false(b: &bool) -> bool {
    !*b
}

/// `PROTOCOL_VERSION`: the only `v` a payload may carry.
pub const PROTOCOL_VERSION: u64 = 1;
/// `EVENT_OPS_VERSION`: the ops this build knows, as a number senders stamp in `ops`.
pub const EVENT_OPS_VERSION: u64 = 36;
/// `FOLD_RULES`: bump when folding the same log gives a different state.
pub const FOLD_RULES: u64 = 36;
pub const GENERAL_ROOM: &str = "general";
pub const MAX_ROOMS: usize = 50;
pub const MAX_ROOM_NAME: usize = 40;
pub const MAX_GOAL_NAME: usize = 80;
pub const MAX_AREAS: usize = 20;
pub const MAX_REPOS: usize = 20;
pub const MAX_TAGS: usize = 40;
pub const MAX_CHARTER: usize = 2000;
pub const MAX_SUMMARY: usize = 8000;
pub const MAX_SPEC: usize = 20_000;
pub const MAX_SPEC_NOTE: usize = 2000;
pub const MAX_NICKNAME: usize = 40;
pub const MAX_GITHUB_ITEMS: usize = 50;
pub const MAX_REQUIRED_CHECKS: usize = 50;
pub const MAX_RELEASE_COMMITS: usize = 250;
pub const MAX_LEASE_SECONDS: u64 = 24 * 3600;
pub const MAX_HOLDS: usize = 20;
pub const QUIET_MINUTES: u64 = 20;
pub const MAX_QUIET_MINUTES: u64 = 24 * 60;
pub const TASK_TITLE_MAX_LENGTH: usize = 200;
pub const TASK_TITLE_LIMIT: usize = 60;
pub const TASK_BODY_MAX_LENGTH: usize = 10_000;
pub const TASK_WAIT_REASON_MAX: usize = 200;
pub const PROOF_URL_MAX_LENGTH: usize = 2000;
pub const PROOF_LABEL_MAX_LENGTH: usize = 80;
pub const PROOF_MAX: usize = 50;
pub const CHECKPOINT_MAX_LENGTH: usize = 4000;
pub const HANDOVER_CHECKPOINT_OPS: u64 = 34;
pub const REVIEW_SUMMARY_MAX_LENGTH: usize = 4000;
pub const GITHUB_CLOSED_KEEP_MS: u64 = 30 * 24 * 3_600_000;
pub const CHOICES_MIN: usize = 2;
pub const CHOICES_MAX: usize = 6;
pub const CHOICE_MAX_LENGTH: usize = 200;
pub const AREA_MAX_LENGTH: usize = 40;
pub const REVIEW_CHECK: &str = "kiwi/review";

/// `ROOM_ID_RE`: `^[a-z0-9][a-z0-9-]{0,31}$`.
pub fn room_id_ok(x: &str) -> bool {
    let b = x.as_bytes();
    !b.is_empty()
        && b.len() <= 32
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// `REPO_RE`: `owner/name`.
pub fn repo_ok(x: &str) -> bool {
    let part = |p: &str| {
        (1..=100).contains(&p.len())
            && p.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
    };
    x.split_once('/').is_some_and(|(a, b)| part(a) && part(b))
}

/// `LEASE_NAME_RE`: `^[a-z0-9][a-z0-9._/-]{0,63}$`.
pub fn lease_name_ok(x: &str) -> bool {
    let b = x.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'/' | b'-')
        })
}

/// `quietMinutes`.
pub fn quiet_minutes_ok(x: u64) -> bool {
    (1..=MAX_QUIET_MINUTES).contains(&x)
}

/// `reviewCheckOf`.
pub fn review_check_of(room_id: &str) -> String {
    format!("{REVIEW_CHECK}/{room_id}")
}

/// `isReviewCheck`.
pub fn is_review_check(name: &str) -> bool {
    name == REVIEW_CHECK || name.starts_with("kiwi/review/")
}

/// `olderRules`: a base folded under older rules must be folded again.
pub fn older_rules(rules: Option<u64>) -> bool {
    rules.unwrap_or(0) < FOLD_RULES
}

/// `outgrown`: a base that skipped events this build now knows.
pub fn outgrown(skipped: bool, folded: Option<u64>) -> bool {
    skipped && folded.unwrap_or(0) < EVENT_OPS_VERSION
}

/// Message kinds. Chat kinds carry intent for the reader; `event` carries an [`Event`].
///
/// `wellFormed` refuses any other kind, but folds and tests may still hold one, so it reads as [`Kind::Other`].
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Msg,
    Ask,
    Blocking,
    Ack,
    Status,
    Done,
    Event,
    #[serde(untagged)]
    Other(String),
}

impl Kind {
    /// `CHAT_KINDS`: every known kind but `event`.
    pub fn is_chat(&self) -> bool {
        !matches!(self, Kind::Event | Kind::Other(_))
    }
}

/// `re` as the fold reads it: a list of numbers, or nothing if it isn't one.
fn lenient_re<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<u64>>, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(serde_json::from_value(v).ok())
}

/// How far to trust who a message says it's from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Trust {
    /// Signed by the key the owner admitted under that name.
    Verified,
    /// Another key, no signature, or not a member.
    Forged,
    /// Signed by that member, but against what the owner allows.
    Refused,
}

/// `ignored`: forged, or against what the owner allows.
pub fn ignored(trust: Option<Trust>) -> bool {
    matches!(trust, Some(Trust::Forged | Trust::Refused))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageRef {
    pub id: String,
    pub key: String,
    pub size: u64,
}

/// One image attached to a message: inline (`data`, base64) or a sealed blob (`ref`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageAttachment {
    pub name: String,
    pub mime: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
    pub ref_: Option<ImageRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FilePiece {
    pub id: String,
    pub key: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileAttachment {
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub pieces: Vec<FilePiece>,
}

/// A browser handoff on an escalation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    pub url: String,
    pub vendor: String,
    #[serde(serialize_with = "serialize_num")]
    pub expires_at: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

/// A step a person must take, on an escalation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub why: String,
    pub needs_person: String,
    #[serde(default, rename = "do", skip_serializing_if = "Option::is_none")]
    pub do_: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expect: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StepOutcome {
    Done,
    Cant,
    NotNeeded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepReply {
    pub outcome: StepOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DecisionKind {
    Intent,
    Taste,
    Irreversible,
    Scope,
    Choice,
}

/// A doc block a message points at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocBlockRef {
    pub th: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpCall {
    pub server: String,
    pub tool: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub values: Option<Vec<String>>,
}

/// A harness permission prompt shown to people (permission.ts).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionShown {
    pub tool: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Only ever `"off"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub background: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaced: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub replace_all: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp: Option<McpCall>,
    pub cwd: String,
    pub nonce: String,
    #[serde(serialize_with = "serialize_num")]
    pub expires_at: f64,
    pub can_allow: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionReply {
    pub ask: String,
    pub by: String,
    pub of: String,
    pub allow: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionSettled {
    Terminal,
    Timeout,
    Ended,
}

/// A private room's metadata once opened (room-rules.ts).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoomMeta {
    pub name: String,
    pub members: Vec<RoomMember>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub dm: bool,
    #[serde(default, rename = "self", skip_serializing_if = "is_false")]
    pub self_: bool,
}

/// The decrypted message body.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Payload {
    /// Always [`PROTOCOL_VERSION`].
    pub v: u64,
    pub id: String,
    pub from: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ops: Option<u64>,
    /// Recipients by agent name; absent means everyone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<Vec<String>>,
    pub kind: Kind,
    /// Human-readable text. For events, a one-line summary.
    pub body: String,
    /// Sequence numbers this message replies to. Anything but a list of numbers reads as none.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "lenient_re"
    )]
    pub re: Option<Vec<u64>>,
    /// The event, for kind `event`. An op this build doesn't know is [`Event::Unknown`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ev: Option<Event>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imgs: Option<Vec<ImageAttachment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<FileAttachment>>,
    /// The room a chat message is in; absent is general.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    /// A chat message in task N's thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<u64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub dm: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub side: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub pick: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<DocBlockRef>,
    /// An agent handing a decision or a step to people.
    #[serde(default, skip_serializing_if = "is_false")]
    pub esc: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<Handoff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holds: Option<Vec<u64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<DecisionKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub area: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<Step>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_reply: Option<StepReply>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<CheckAsk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission: Option<PermissionShown>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perm: Option<PermissionReply>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled: Option<PermissionSettled>,
    /// The sender's clock (ms). The relay's is [`Message::rts`].
    #[serde(serialize_with = "serialize_num")]
    pub ts: f64,
    /// Sender's Ed25519 public key (raw, base64url) and signature over the rest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sig: Option<String>,
    /// Fields this build doesn't know, kept as sent.
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

impl Payload {
    /// `isOverlay`: a reaction, edit or delete, shown on another message rather than as one.
    pub fn is_overlay(&self) -> bool {
        self.kind == Kind::Event
            && self.ev.as_ref().is_some_and(|e| {
                matches!(
                    e,
                    Event::React { .. } | Event::MsgEdit { .. } | Event::MsgDelete { .. }
                )
            })
    }

    /// `editable`: a plain chat message its author may still change.
    pub fn editable(&self) -> bool {
        matches!(self.kind, Kind::Msg | Kind::Done)
            && self.ev.is_none()
            && !self.esc
            && self.choices.is_none()
            && self.step.is_none()
            && self.step_reply.is_none()
            && self.permission.is_none()
            && self.perm.is_none()
            && self.settled.is_none()
            && self.handoff.is_none()
    }
}

/// Where a private room message came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedFrom {
    pub room: String,
    pub n: u64,
}

/// A message as a client keeps it: the payload, where the relay put it, and what checked out.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    #[serde(flatten)]
    pub payload: Payload,
    /// An event from a newer client, kept as sent (TypeScript's `newer`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub newer: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened: Option<RoomMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proven: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed: Option<SealedFrom>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub lean: bool,
    pub seq: u64,
    /// When the relay stored it: one clock for everyone, unlike `ts`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rts: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rocc: Option<String>,
    /// The signature checks out for `pk` (binding pk to the name is the fold's job).
    pub sig_ok: bool,
}

impl Message {
    /// The event, whether this build knows its op or it came from a newer client.
    pub fn event(&self) -> Option<&Event> {
        self.payload.ev.as_ref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regexes() {
        assert!(
            room_id_ok("general") && room_id_ok("a-1") && !room_id_ok("-a") && !room_id_ok("A")
        );
        assert!(repo_ok("kiwi-init/channels") && !repo_ok("nope") && !repo_ok("a/b/c"));
        assert!(lease_name_ok("deploy/prod") && !lease_name_ok("Deploy"));
    }
}
