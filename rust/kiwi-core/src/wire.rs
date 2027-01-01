//! The protocol types kiwi-core reads, mirrored from `packages/core/src/protocol.ts`.
//!
//! [`Message`] is the fold's view of a message: the event stays raw JSON (`ev`) because the
//! fold reads events field by field the way TypeScript does, malformed ones included. Callers
//! holding kiwi-proto's typed [`kiwi_proto::message::Message`] convert with `TryFrom`, which
//! keeps every field as sent. Types kiwi-proto already shares exactly ([`Trust`]) come from it.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub use kiwi_proto::message::{Trust, ignored};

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
    #[serde(
        default,
        deserialize_with = "lenient_i64",
        skip_serializing_if = "Option::is_none"
    )]
    pub on: Option<i64>,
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

fn lenient_i64<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
    Ok(Value::deserialize(d)?.as_i64())
}

fn lenient_seqs<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<i64>>, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(v.as_array()
        .map(|a| a.iter().filter_map(Value::as_i64).collect()))
}

/// A message kiwi-proto read, as the fold reads it. The event goes back to the JSON it came
/// from (kiwi-proto keeps unknown and malformed events whole), so nothing is lost; this fails
/// only on values the fold's integer fields can't hold (a fractional `ts`, a seq past `i64`).
impl TryFrom<&kiwi_proto::message::Message> for Message {
    type Error = serde_json::Error;

    fn try_from(m: &kiwi_proto::message::Message) -> Result<Self, Self::Error> {
        serde_json::from_value(serde_json::to_value(m)?)
    }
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
// ---- added by state port B ----

/// `GITHUB_EVENTS`: the GitHub webhooks a channel folds.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GithubEvent {
    PullRequest,
    CheckRun,
    Push,
    WorkflowRun,
    Issues,
}

pub const GITHUB_SYNCED: &str = "synced";
pub const GITHUB_CLOSED_KEEP_MS: i64 = 30 * 24 * 3_600_000;

/// One GitHub happening, as the owner's app posts it in a `github` event.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubNote {
    pub event: GithubEvent,
    pub repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub happened: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started: Option<i64>,
}

pub const MAX_REPOS: usize = 20;
/// `REPO_RE`: `/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/`.
pub fn repo_re(s: &str) -> bool {
    let part = |p: &str| {
        (1..=100).contains(&p.len())
            && p.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    };
    match s.split_once('/') {
        Some((owner, name)) => part(owner) && part(name),
        None => false,
    }
}

pub const CHECKPOINT_MAX_LENGTH: usize = 4000;

pub const REVIEW_CHECK: &str = "kiwi/review";

// ---- added by state port C ----

/// `GENERAL_ROOM`: the room a message without one is in.
pub const GENERAL_ROOM: &str = "general";
/// `MAX_ROOM_NAME`.
pub const MAX_ROOM_NAME: usize = 40;
/// `QUIET_MINUTES`: how long a task's mover may stay quiet before the clock nudges.
pub const QUIET_MINUTES: i64 = 20;

/// `NudgeStep`: 0 | 1 | 2 | 3.
pub type NudgeStep = u8;

/// `WakeGot`: what came of a wake.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WakeGot {
    Delivered,
    Read,
}

/// `WakeSeen`: how far a wake went.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WakeSeen {
    None,
    Attempted,
    Delivered,
    Read,
}

/// `DECISION_KINDS`.
pub const DECISION_KINDS: [&str; 5] = ["intent", "taste", "irreversible", "scope", "choice"];

/// `isDecisionKind`.
pub fn is_decision_kind(x: Option<&str>) -> bool {
    x.is_some_and(|x| DECISION_KINDS.contains(&x))
}

/// `AREA_MAX_LENGTH`.
pub const AREA_MAX_LENGTH: usize = 40;

/// `wellFormedArea`.
pub fn well_formed_area(area: Option<&str>) -> bool {
    area.is_some_and(|a| {
        let n = crate::js::len(a);
        n > 0 && n <= AREA_MAX_LENGTH && crate::js::trim(a) == a && !a.contains(['\r', '\n'])
    })
}

/// `Step`: a step for a person, on an escalation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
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

/// `sessionPrint`: `/^[A-Za-z0-9_-]{16}$/`.
pub fn session_print(x: Option<&str>) -> bool {
    x.is_some_and(|s| {
        s.len() == 16
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// `isReviewCheck`.
pub fn is_review_check(name: &str) -> bool {
    name == REVIEW_CHECK
        || name
            .strip_prefix(REVIEW_CHECK)
            .is_some_and(|rest| rest.starts_with('/'))
}

const HANDOFF_MAX_URL: usize = 2048;

fn unsafe_char(c: char) -> bool {
    let n = c as u32;
    n <= 0x20
        || (0x7f..=0x9f).contains(&n)
        || (0x2028..=0x202e).contains(&n)
        || (0x2060..=0x2069).contains(&n)
}

/// `handoffUrl`: a plain https link with no credentials and nothing that hides text.
///
/// TypeScript asks the WHATWG `URL` parser; this hand-written check follows what that
/// parser does for `https:` links (scheme, authority, credentials, port, IPv4 and IPv6
/// hosts, forbidden host code points). Hosts in other scripts are taken as the parser's
/// IDNA step would take most of them, without running IDNA.
pub fn handoff_url(x: &str) -> bool {
    let n = crate::js::len(x);
    if n == 0 || n > HANDOFF_MAX_URL || x.chars().any(unsafe_char) {
        return false;
    }
    let Some((scheme, rest)) = x.split_once(':') else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    let rest = rest.trim_start_matches(['/', '\\']);
    let end = rest.find(['/', '\\', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    let host_port = match authority.rfind('@') {
        Some(at) => {
            let userinfo = &authority[..at];
            if !userinfo.is_empty() && userinfo != ":" {
                // `https://:@host` has an empty name and password; anything else names one.
                let (user, pass) = userinfo.split_once(':').unwrap_or((userinfo, ""));
                if !user.is_empty() || !pass.is_empty() {
                    return false;
                }
            }
            &authority[at + 1..]
        }
        None => authority,
    };
    url_host_port_ok(host_port)
}

fn url_host_port_ok(hp: &str) -> bool {
    if hp.is_empty() {
        return false;
    }
    let (host, port) = if let Some(inner) = hp.strip_prefix('[') {
        let Some(close) = inner.find(']') else {
            return false;
        };
        let after = &inner[close + 1..];
        if !ipv6_ok(&inner[..close]) {
            return false;
        }
        match after.strip_prefix(':') {
            Some(p) => (None, Some(p)),
            None if after.is_empty() => (None, None),
            None => return false,
        }
    } else {
        match hp.split_once(':') {
            Some((h, p)) => (Some(h), Some(p)),
            None => (Some(hp), None),
        }
    };
    if let Some(p) = port {
        if !p.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        if !p.is_empty() && p.trim_start_matches('0').len() > 5 {
            return false;
        }
        if !p.is_empty() && p.parse::<u64>().map(|v| v > 65535).unwrap_or(true) {
            return false;
        }
    }
    match host {
        None => true,
        Some(h) => domain_ok(h),
    }
}

fn domain_ok(h: &str) -> bool {
    if h.is_empty() {
        return false;
    }
    let decoded = match percent_decode(h) {
        Some(d) => d,
        None => return false,
    };
    if decoded.chars().any(|c| {
        (c as u32) <= 0x20
            || c == '\u{7f}'
            || matches!(
                c,
                '#' | '%' | '/' | ':' | '<' | '>' | '?' | '@' | '[' | '\\' | ']' | '^' | '|'
            )
    }) {
        return false;
    }
    let lower = decoded.to_ascii_lowercase();
    if ends_in_number(&lower) {
        return ipv4_ok(&lower);
    }
    true
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && b[i + 1].is_ascii_hexdigit()
            && b[i + 2].is_ascii_hexdigit()
        {
            let v = u8::from_str_radix(&s[i + 1..i + 3], 16).ok()?;
            out.push(v);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn ends_in_number(h: &str) -> bool {
    let mut parts: Vec<&str> = h.split('.').collect();
    if parts.last() == Some(&"") {
        if parts.len() == 1 {
            return false;
        }
        parts.pop();
    }
    let last = parts.last().copied().unwrap_or("");
    if !last.is_empty() && last.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    match last.strip_prefix("0x") {
        Some(hex) => hex.bytes().all(|b| b.is_ascii_hexdigit()),
        None => false,
    }
}

fn ipv4_number(p: &str) -> Option<u64> {
    if p.is_empty() {
        return None;
    }
    let (digits, radix) = if let Some(hex) = p.strip_prefix("0x") {
        (hex, 16)
    } else if p.len() > 1 && p.starts_with('0') {
        (&p[1..], 8)
    } else {
        (p, 10)
    };
    if digits.is_empty() {
        return Some(0);
    }
    if digits.len() > 20 {
        return Some(u64::MAX);
    }
    u64::from_str_radix(digits, radix).ok()
}

fn ipv4_ok(h: &str) -> bool {
    let mut parts: Vec<&str> = h.split('.').collect();
    if parts.last() == Some(&"") && parts.len() > 1 {
        parts.pop();
    }
    if parts.len() > 4 {
        return false;
    }
    let mut nums = Vec::with_capacity(parts.len());
    for p in &parts {
        match ipv4_number(p) {
            Some(n) => nums.push(n),
            None => return false,
        }
    }
    let (last, first) = nums.split_last().expect("one part at least");
    if first.iter().any(|&n| n > 255) {
        return false;
    }
    *last < 256u64.pow(5 - nums.len() as u32)
}

fn ipv6_ok(s: &str) -> bool {
    // Up to eight groups of 1–4 hex digits, one `::`, and an optional dotted IPv4 tail.
    if s.is_empty() {
        return false;
    }
    let (head, tail, compressed) = match s.find("::") {
        Some(i) => {
            if s[i + 2..].contains("::") {
                return false;
            }
            (&s[..i], &s[i + 2..], true)
        }
        None => (s, "", false),
    };
    let groups = |part: &str| -> Option<(usize, bool)> {
        if part.is_empty() {
            return Some((0, false));
        }
        let pieces: Vec<&str> = part.split(':').collect();
        let mut n = 0;
        let mut v4 = false;
        for (i, g) in pieces.iter().enumerate() {
            if i == pieces.len() - 1 && g.contains('.') {
                let quads: Vec<&str> = g.split('.').collect();
                let ok = quads.len() == 4
                    && quads.iter().all(|q| {
                        !q.is_empty()
                            && q.len() <= 3
                            && q.bytes().all(|b| b.is_ascii_digit())
                            && !(q.len() > 1 && q.starts_with('0'))
                            && q.parse::<u32>().is_ok_and(|v| v <= 255)
                    });
                if !ok {
                    return None;
                }
                n += 2;
                v4 = true;
            } else {
                if g.is_empty() || g.len() > 4 || !g.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return None;
                }
                n += 1;
            }
        }
        Some((n, v4))
    };
    let Some((a, a4)) = groups(head) else {
        return false;
    };
    let Some((b, _)) = groups(tail) else {
        return false;
    };
    if a4 && (compressed || !tail.is_empty()) {
        return false;
    }
    if compressed { a + b <= 7 } else { a == 8 }
}

/// JavaScript truthiness of a JSON value (`!!x`).
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

impl Message {
    /// `!!m.permission`.
    pub fn has_permission(&self) -> bool {
        truthy(self.rest.get("permission"))
    }

    /// `!!m.handoff`.
    pub fn has_handoff(&self) -> bool {
        truthy(self.rest.get("handoff"))
    }

    /// `!!m.step`.
    pub fn has_step(&self) -> bool {
        truthy(self.rest.get("step"))
    }

    /// `!!m.stepReply`.
    pub fn has_step_reply(&self) -> bool {
        truthy(self.rest.get("stepReply"))
    }

    /// `!!m.esc`.
    pub fn is_esc(&self) -> bool {
        self.esc == Some(true)
    }

    /// `!!m.pick`.
    pub fn is_pick(&self) -> bool {
        self.pick == Some(true)
    }
}

// ---- added by fold port D ----
// Protocol helpers and constants the fold reads, copied from `packages/core/src/protocol.ts`.

pub const MAX_GOAL_NAME: usize = 80;
/// `MAX_AREAS`: how many areas a route may name.
pub const MAX_AREAS: usize = 20;
pub const MAX_ROOMS: usize = 50;
pub const MAX_CHARTER: usize = 2000;
pub const MAX_NICKNAME: usize = 40;
pub const MAX_TAGS: usize = 40;
pub const PROOF_MAX: usize = 50;
pub const TASK_TITLE_MAX_LENGTH: usize = 200;
pub const HANDOVER_CHECKPOINT_OPS: i64 = 34;
pub const NUMBERED_OPS: i64 = 38;
pub const EVENT_OPS_VERSION: i64 = 37;
pub const OPS_PARAM: &str = "ops";

pub fn speaking_query(query: &str) -> String {
    format!("{query}&{OPS_PARAM}={EVENT_OPS_VERSION}")
}

pub fn speaking(path: &str) -> String {
    format!("{path}?{OPS_PARAM}={EVENT_OPS_VERSION}")
}
pub const FOLD_RULES: i64 = 40;

/// `olderRules(base)`: a base folded under rules older than these.
pub fn older_rules(rules: Option<i64>) -> bool {
    rules.unwrap_or(0) < FOLD_RULES
}

pub fn overlaid(m: &Message) -> Option<i64> {
    m.ev.as_ref()?
        .get("seq")?
        .as_i64()
        .filter(|_| is_overlay(m))
}

/// `isOverlay(m)`: a reaction, an edit or a delete.
pub fn is_overlay(m: &Message) -> bool {
    m.kind == "event"
        && matches!(
            m.ev.as_ref()
                .and_then(|e| e.get("op"))
                .and_then(Value::as_str),
            Some("react" | "msg.edit" | "msg.delete")
        )
}

/// `editable(m)`: a plain chat message its author may edit or delete.
pub fn editable(m: &Message) -> bool {
    let set = |k: &str| truthy(m.rest.get(k));
    (m.kind == "msg" || m.kind == "done")
        && m.ev.as_ref().is_none_or(Value::is_null)
        && !m.esc.unwrap_or(false)
        && m.choices.is_none()
        && !set("step")
        && !set("stepReply")
        && !set("permission")
        && !set("perm")
        && !set("settled")
        && !set("handoff")
}

/// `powerChange(ev)`: which power a power.set names, and whether it gives it.
pub fn power_change(ev: &Value) -> (Power, bool) {
    let power = match ev.get("power").and_then(Value::as_str) {
        Some("addsAgents") => Power::AddsAgents,
        Some("answersDecisions") => Power::AnswersDecisions,
        _ => Power::ManagesAgents,
    };
    let on = match ev.get("on") {
        Some(Value::Bool(b)) => *b,
        Some(v) if !v.is_null() => truthy(Some(v)),
        _ => truthy(ev.get("managesAgents")),
    };
    (power, on)
}

/// `ROOM_ID_RE`: `^[a-z0-9][a-z0-9-]{0,31}$`.
pub fn room_id_ok(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 32
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// `hasLanding(then)`.
pub fn has_landing(then: Option<&str>) -> bool {
    then.is_some_and(|t| t != "none")
}

/// `cleanForkedFrom(x)`: a fork mark, kept only when well formed.
pub fn clean_forked_from(x: Option<&Value>) -> Option<ForkedFrom> {
    let f = x?.as_object()?;
    let room = f.get("room")?.as_str()?;
    if room.is_empty()
        || crate::js::len(room) > 64
        || room.chars().any(|c| (c as u32) <= 0x1f || c == '\u{7f}')
    {
        return None;
    }
    let at = f.get("at")?;
    let at = at
        .as_i64()
        .filter(|a| *a >= 0 && *a <= 9_007_199_254_740_991)?;
    Some(ForkedFrom {
        room: room.to_owned(),
        at,
    })
}

/// Evidence that an approval holds at a new head.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeptEvidence {
    pub head: String,
    pub approved: String,
    pub how: KeptHow,
    pub repo: String,
    #[serde(rename = "ref")]
    pub ref_: String,
    pub tip: String,
}

// ---- added by session port H ----
// `received` (packages/core/src/client/history.ts) and the attachment checks it reads from
// `packages/core/src/protocol.ts`.

/// `RASTER_MIMES`: raster images a message may carry. SVG is never one: it can carry script.
pub const RASTER_MIMES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_FILE_NAME: usize = 255;
const MAX_FILE_MIME: usize = 127;

/// `isRasterMime`.
pub fn is_raster_mime(mime: &str) -> bool {
    RASTER_MIMES.contains(&mime)
}

/// `BLOB_ID_RE`: `/^[0-9a-f]{64}$/`.
fn blob_id_ok(x: Option<&Value>) -> bool {
    x.and_then(Value::as_str).is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    })
}

/// `/^[A-Za-z0-9_-]{43}$/`: a blob's key.
fn blob_key_ok(x: Option<&Value>) -> bool {
    x.and_then(Value::as_str).is_some_and(|s| {
        s.len() == 43
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    })
}

/// `wellFormedRef`: a sealed blob an image points at.
fn well_formed_ref(x: Option<&Value>) -> bool {
    let Some(r) = x.and_then(Value::as_object) else {
        return false;
    };
    blob_id_ok(r.get("id"))
        && blob_key_ok(r.get("key"))
        && crate::checks::safe_integer(r.get("size"))
            .is_some_and(|n| n >= 0 && n <= kiwi_proto::wire::MAX_IMAGE_BYTES as i64)
}

/// `rasterAttachment`: an attachment worth keeping, a named raster image (inline or a blob).
pub fn raster_attachment(x: &Value) -> bool {
    let Some(i) = x.as_object() else {
        return false;
    };
    i.get("name").is_some_and(Value::is_string)
        && i.get("mime")
            .and_then(Value::as_str)
            .is_some_and(is_raster_mime)
        && match i.get("data") {
            Some(d) => d.is_string(),
            None => well_formed_ref(i.get("ref")),
        }
}

/// `filePieceSizes`: the size of each piece a file of `size` bytes is cut into.
pub fn file_piece_sizes(size: i64) -> Vec<i64> {
    let piece = kiwi_proto::wire::FILE_PIECE_BYTES as i64;
    let n = if size > 0 {
        (size + piece - 1) / piece
    } else {
        0
    };
    (0..n)
        .map(|i| {
            if i < n - 1 {
                piece
            } else {
                size - piece * (n - 1)
            }
        })
        .collect()
}

/// `wellFormedPiece`.
fn well_formed_piece(x: &Value, size: i64) -> bool {
    let Some(p) = x.as_object() else {
        return false;
    };
    blob_id_ok(p.get("id"))
        && blob_key_ok(p.get("key"))
        && p.get("size")
            .and_then(Value::as_f64)
            .is_some_and(|s| s == size as f64)
}

/// `fileAttachment`: a named file whose pieces are the sizes its size says.
pub fn file_attachment(x: &Value) -> bool {
    let Some(f) = x.as_object() else {
        return false;
    };
    let Some(name) = f.get("name").and_then(Value::as_str) else {
        return false;
    };
    if crate::js::trim(name).is_empty() || crate::js::len(name) > MAX_FILE_NAME {
        return false;
    }
    let Some(mime) = f.get("mime").and_then(Value::as_str) else {
        return false;
    };
    if mime.is_empty() || crate::js::len(mime) > MAX_FILE_MIME {
        return false;
    }
    let Some(size) = crate::checks::safe_integer(f.get("size")) else {
        return false;
    };
    if size < 1 || size > kiwi_proto::wire::MAX_FILE_BYTES as i64 {
        return false;
    }
    let Some(pieces) = f.get("pieces").and_then(Value::as_array) else {
        return false;
    };
    let sizes = file_piece_sizes(size);
    pieces.len() == sizes.len()
        && pieces
            .iter()
            .zip(&sizes)
            .all(|(p, s)| well_formed_piece(p, *s))
}

/// `isEvent(ev)`: `eventCheck(ev) !== null`, so false only for an op this build doesn't know.
pub fn is_event(ev: &Value) -> bool {
    event_check(ev).is_some()
}

/// `received(p, seq, rts, sigOk, rocc)` from client/history.ts: a decrypted payload as a client
/// keeps it. The sender's own `rts` and `rocc` are dropped (the relay's stand instead), an op
/// this build doesn't know moves to `newer`, and only well-formed attachments are kept.
///
/// TypeScript calls it only on `wellFormed` payloads. This fails only where such a payload
/// still has a value [`Message`]'s integer fields can't hold (a fractional `ts`), as
/// `TryFrom` does; a JSON `null` event reads as none.
pub fn received(
    p: &Map<String, Value>,
    seq: i64,
    rts: Option<i64>,
    sig_ok: bool,
    rocc: Option<&str>,
) -> Result<Message, serde_json::Error> {
    let mut out: Map<String, Value> = p
        .iter()
        .filter(|(k, _)| !matches!(k.as_str(), "ev" | "rts" | "rocc"))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    if let Some(ev) = p.get("ev") {
        let key = if is_event(ev) { "ev" } else { "newer" };
        out.insert(key.into(), ev.clone());
    }
    for (key, keep) in [
        ("imgs", raster_attachment as fn(&Value) -> bool),
        ("files", file_attachment),
    ] {
        let kept: Option<Vec<Value>> = p
            .get(key)
            .and_then(Value::as_array)
            .map(|a| a.iter().filter(|x| keep(x)).cloned().collect());
        match kept {
            Some(k) if !k.is_empty() => {
                out.insert(key.into(), Value::Array(k));
            }
            _ => {
                out.remove(key);
            }
        }
    }
    out.insert("seq".into(), seq.into());
    if let Some(rts) = rts {
        out.insert("rts".into(), rts.into());
    }
    if let Some(rocc) = rocc {
        out.insert("rocc".into(), rocc.into());
    }
    out.insert("sigOk".into(), sig_ok.into());
    serde_json::from_value(Value::Object(out))
}

// ---- wellFormed (protocol.ts), added by session port H ----
//
// `wellFormed(p)`: whether a decrypted payload has the shape every client relies on, with
// `eventCheck` for each op. Checks run in the TypeScript's order. `undefined` is a missing
// key; JSON `null` is a value, as in JavaScript.

/// Stands in for `undefined`; a static, so `text_limit` can tell it from a real `null`.
pub(crate) static UNDEFINED: Value = Value::Null;

/// The value at `k`, or `null` standing in for `undefined` where a TS check takes either.
fn at<'a>(o: &'a Map<String, Value>, k: &str) -> &'a Value {
    o.get(k).unwrap_or(&UNDEFINED)
}

/// `str(x, max)`: text of at most `max` UTF-16 units. A refusal is recorded for
/// [`malformation_of`] (`missed`).
fn text_max(x: Option<&Value>, max: usize) -> Option<&str> {
    let ok = x
        .and_then(Value::as_str)
        .filter(|s| crate::js::len(s) <= max);
    if ok.is_none() {
        crate::text_limit::missed(x, max, false);
    }
    ok
}

fn str_ok(x: Option<&Value>, max: usize) -> bool {
    text_max(x, max).is_some()
}

/// `str(x, max) && x.trim().length > 0`.
fn filled(x: Option<&Value>, max: usize) -> bool {
    text_max(x, max).is_some_and(|s| !crate::js::trim(s).is_empty())
}

/// `opt(x, ok)`: missing, or passes.
fn opt(x: Option<&Value>, ok: impl Fn(&Value) -> bool) -> bool {
    x.is_none_or(ok)
}

/// `strs(x, n)`: at most `n` strings of at most 512 units each.
fn strs(x: &Value, n: usize) -> bool {
    x.as_array()
        .is_some_and(|a| a.len() <= n && a.iter().all(|y| str_ok(Some(y), 512)))
}

/// `nums(x, n)`: at most `n` safe integers, none negative.
fn nums(x: &Value, n: usize) -> bool {
    x.as_array().is_some_and(|a| {
        a.len() <= n
            && a.iter()
                .all(|y| crate::checks::safe_integer(Some(y)).is_some_and(|v| v >= 0))
    })
}

/// `n(x)`: a safe integer, not negative.
fn nat(x: Option<&Value>) -> bool {
    crate::checks::safe_integer(x).is_some_and(|v| v >= 0)
}

fn round_pin(x: &Value) -> bool {
    filled(Some(x), 204) && !x.as_str().is_some_and(has_line_break)
}

/// A safe integer above zero.
fn pos(x: Option<&Value>) -> bool {
    crate::checks::safe_integer(x).is_some_and(|v| v > 0)
}

fn is_bool(x: Option<&Value>) -> bool {
    x.is_some_and(Value::is_boolean)
}

fn is_true(x: Option<&Value>) -> bool {
    x == Some(&Value::Bool(true))
}

/// `x === undefined || x === null || ok(x)`.
fn null_or(x: Option<&Value>, ok: impl Fn(&Value) -> bool) -> bool {
    match x {
        None | Some(Value::Null) => true,
        Some(v) => ok(v),
    }
}

/// `x === null || ok(x)` (missing fails `ok`).
fn null_else(x: Option<&Value>, ok: impl Fn(Option<&Value>) -> bool) -> bool {
    x == Some(&Value::Null) || ok(x)
}

fn finite(x: Option<&Value>) -> Option<f64> {
    x.and_then(Value::as_f64).filter(|f| f.is_finite())
}

fn has_line_break(s: &str) -> bool {
    s.contains(['\r', '\n'])
}

fn has_control(s: &str) -> bool {
    s.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

fn one_of(x: Option<&Value>, list: &[&str]) -> bool {
    x.and_then(Value::as_str).is_some_and(|s| list.contains(&s))
}

/// `time(x)`: a number `new Date(x)` reads as a time.
fn time(x: Option<&Value>) -> bool {
    x.and_then(Value::as_f64)
        .is_some_and(|f| f.is_finite() && f.abs() <= 8.64e15)
}

fn room_id(x: Option<&Value>) -> bool {
    x.and_then(Value::as_str).is_some_and(room_id_ok)
}

fn repo(x: Option<&Value>) -> bool {
    x.and_then(Value::as_str).is_some_and(repo_re)
}

/// `DOC_THREAD_RE`: `/^[A-Za-z0-9_-]{22}$/`.
fn doc_thread(x: Option<&Value>) -> bool {
    x.and_then(Value::as_str).is_some_and(|s| {
        s.len() == 22
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    })
}

/// Bytes all in an ASCII class, with a length range.
fn ascii_run(s: &str, min: usize, max: usize, ok: impl Fn(u8) -> bool) -> bool {
    (min..=max).contains(&s.len()) && s.bytes().all(ok)
}

fn hex(c: u8) -> bool {
    c.is_ascii_digit() || (b'a'..=b'f').contains(&c)
}

/// `\w`.
fn word(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

/// `COLORS`.
pub const COLORS: [&str; 10] = [
    "red", "orange", "yellow", "green", "teal", "blue", "indigo", "violet", "pink", "brown",
];

/// `isColor`.
pub fn is_color(x: &Value) -> bool {
    one_of(Some(x), &COLORS)
}

/// `KINDS`.
pub const KINDS: [&str; 7] = ["msg", "ask", "blocking", "ack", "status", "done", "event"];
const TASK_STATES_ALL: [&str; 7] = [
    "todo",
    "doing",
    "review",
    "landing",
    "done",
    "blocked",
    "cancelled",
];
const MERGERS: [&str; 2] = ["agents", "people"];
const MERGE_METHODS: [&str; 3] = ["merge", "squash", "rebase"];
const POWER_NAMES: [&str; 3] = ["addsAgents", "answersDecisions", "managesAgents"];
const WAKE_GOTS: [&str; 2] = ["delivered", "read"];
const WAKES_SEEN: [&str; 4] = ["none", "attempted", "delivered", "read"];
const KEPT_HOWS: [&str; 2] = ["same-tree", "clean-merge"];
const KEPT_KEYS: [&str; 6] = ["head", "approved", "how", "repo", "ref", "tip"];
const GITHUB_EVENTS: [&str; 5] = [
    "pull_request",
    "check_run",
    "push",
    "workflow_run",
    "issues",
];
const GITHUB_TEXT: [(&str, usize); 12] = [
    ("action", 40),
    ("title", 200),
    ("url", 300),
    ("state", 20),
    ("branch", 200),
    ("sha", 40),
    ("merge", 40),
    ("name", 200),
    ("status", 20),
    ("conclusion", 20),
    ("reason", 20),
    ("by", 100),
];
const GITHUB_COUNTS: [&str; 7] = [
    "additions",
    "deletions",
    "files",
    "run",
    "attempt",
    "happened",
    "started",
];
pub const MAX_BODY_LENGTH: usize = 100_000;
const TASK_BODY_MAX_LENGTH: usize = 10_000;
const MAX_SUMMARY: usize = 8000;
const MAX_SPEC: usize = 20_000;
const MAX_SPEC_NOTE: usize = 2000;
const MAX_DOC_THREAD: usize = 200;
const MAX_GITHUB_ITEMS: usize = 50;
const MAX_REQUIRED_CHECKS: usize = 50;
const MAX_RELEASE_COMMITS: usize = 250;
const MAX_LEASE_SECONDS: i64 = 24 * 3600;
const MAX_QUIET_MINUTES: i64 = 24 * 60;
pub const MAX_HOLDS: usize = 20;
const MAX_PICTURE_BYTES: usize = 24 * 1024;
const MAX_REACTION: usize = 16;
const DEVICE_LIST_MAX: usize = 1024;
const DEVICE_BRANCHES_MAX: usize = 16;
const KEEP_MAX: usize = 64;
const MAX_CHECKPOINT_AGENTS: usize = 64;
const MAX_CHECKPOINT_TASKS: usize = 64;
const TASK_WAIT_REASON_MAX: usize = 200;
const PROOF_URL_MAX_LENGTH: usize = 2000;
const PROOF_LABEL_MAX_LENGTH: usize = 80;
const HANDOFF_MAX_VENDOR: usize = 40;
pub const CHOICES_MIN: usize = 2;
pub const CHOICES_MAX: usize = 6;
pub const CHOICE_MAX_LENGTH: usize = 200;
const STEP_ITEMS_MAX: usize = 20;
const STEP_LINKS_MAX: usize = 10;

/// `wellFormedPicture`: a small raster picture, inline base64.
pub fn well_formed_picture(x: &Value) -> bool {
    let Some(p) = x.as_object() else {
        return false;
    };
    let Some(data) = p.get("data").and_then(Value::as_str) else {
        return false;
    };
    p.get("mime")
        .and_then(Value::as_str)
        .is_some_and(is_raster_mime)
        && !data.is_empty()
        && {
            let body = data.trim_end_matches('=');
            !body.is_empty()
                && body
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/')
        }
        && (data.len() * 3).div_ceil(4) <= MAX_PICTURE_BYTES
}

/// Symbols Unicode files as `Other_Alphabetic` (circled and squared letters), which Rust's
/// `is_alphabetic` counts but `\p{L}` doesn't.
fn letter_symbol(c: char) -> bool {
    matches!(c as u32, 0x24B6..=0x24E9 | 0x1F130..=0x1F149 | 0x1F150..=0x1F169 | 0x1F170..=0x1F189)
}

/// `GIF_REACTION_RE`: `^[a-z0-9][a-z0-9-]{0,23}\/[a-z0-9][a-z0-9-]{0,47}$`.
pub fn is_gif_reaction(x: &str) -> bool {
    let part = |p: &str, max: usize| {
        let b = p.as_bytes();
        !b.is_empty()
            && b.len() <= max
            && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
            && b.iter()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
    };
    x.split_once('/')
        .is_some_and(|(a, b)| part(a, 24) && part(b, 48))
}

/// `wellFormedReaction`: a GIF id, or a short single line with something to see and no
/// letters or digits.
///
/// `\p{L}` is read as `char::is_alphabetic` less the lettered symbols; combining marks Unicode
/// calls alphabetic (`Other_Alphabetic`, Mn/Mc) still count as letters here, unlike in TS.
pub fn well_formed_reaction(x: &Value) -> bool {
    let Some(s) = x.as_str() else {
        return false;
    };
    if is_gif_reaction(s) {
        return true;
    }
    let n = crate::js::len(s);
    n > 0
        && n <= MAX_REACTION
        && crate::js::trim(s) == s
        && !s
            .chars()
            .any(|c| c <= '\u{1f}' || "\u{7f}<>&\"'`\\".contains(c))
        && !s
            .chars()
            .any(|c| c.is_numeric() || (c.is_alphabetic() && !letter_symbol(c)))
}

/// `sealedBox`.
fn sealed_box(x: Option<&Value>) -> bool {
    x.and_then(Value::as_object).is_some_and(|b| {
        b.get("iv").is_some_and(Value::is_string)
            && b.get("ct")
                .and_then(Value::as_str)
                .is_some_and(|ct| crate::js::len(ct) <= 64_000)
    })
}

/// `roomMembers(e)`.
fn room_members(e: &Map<String, Value>) -> bool {
    e.get("members").and_then(Value::as_array).is_some_and(|m| {
        !m.is_empty()
            && m.len() <= crate::room_rules::MAX_ROOM_MEMBERS
            && m.iter().all(|x| {
                x.as_object().is_some_and(|o| {
                    str_ok(o.get("name"), 64) && str_ok(o.get("pk"), 64) && o.len() == 2
                })
            })
    }) && opt(e.get("dm"), |x| *x == Value::Bool(true))
        && opt(e.get("self"), |x| *x == Value::Bool(true))
        && !(truthy(e.get("dm")) && truthy(e.get("self")))
}

/// `isNeeds`: `NEED_RE` is `/^[a-z0-9][a-z0-9._+-]{0,39}$/`.
fn is_needs(x: &Value) -> bool {
    x.as_array().is_some_and(|a| {
        a.len() <= 20
            && a.iter().all(|t| {
                t.as_str().is_some_and(|s| {
                    let b = s.as_bytes();
                    !b.is_empty()
                        && b.len() <= 40
                        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
                        && b.iter().all(|c| {
                            c.is_ascii_lowercase() || c.is_ascii_digit() || b"._+-".contains(c)
                        })
                })
            })
    })
}

/// `AREA_RE`: `/`-separated segments of `[\w.@+-]`, none of them `.` or `..`.
fn area_ok(s: &str) -> bool {
    s.split('/').all(|seg| {
        !seg.is_empty()
            && seg != "."
            && seg != ".."
            && seg
                .bytes()
                .all(|c| word(c) || matches!(c, b'.' | b'@' | b'+' | b'-'))
    })
}

/// `isAreas`.
fn is_areas(x: &Value) -> bool {
    x.as_array().is_some_and(|a| {
        a.len() <= MAX_AREAS
            && a.iter().all(|v| {
                v.as_str()
                    .is_some_and(|s| crate::js::len(s) <= 120 && area_ok(s))
            })
    })
}

/// `isIssueRef`.
fn is_issue_ref(x: &Value) -> bool {
    x.as_object()
        .is_some_and(|r| repo(r.get("repo")) && pos(r.get("number")))
}

/// `isKeptEvidence`.
fn is_kept_evidence(x: &Value) -> bool {
    let Some(k) = x.as_object() else {
        return false;
    };
    let sha = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .is_some_and(|s| ascii_run(s, 40, 40, hex))
    };
    let line = |v: Option<&Value>| {
        v.and_then(Value::as_str).is_some_and(|s| {
            let n = crate::js::len(s);
            n > 0 && n <= 200 && !s.chars().any(crate::js::is_space)
        })
    };
    k.keys().all(|key| KEPT_KEYS.contains(&key.as_str()))
        && sha(k.get("head"))
        && sha(k.get("approved"))
        && sha(k.get("tip"))
        && k.get("head") != k.get("approved")
        && one_of(k.get("how"), &KEPT_HOWS)
        && line(k.get("repo"))
        && line(k.get("ref"))
}

/// `cleanGithubNote(x) !== null`: a GitHub happening in shape.
pub fn clean_github_note_ok(x: &Value) -> bool {
    let Some(r) = x.as_object() else {
        return false;
    };
    if !one_of(r.get("event"), &GITHUB_EVENTS) || !repo(r.get("repo")) {
        return false;
    }
    if !nat(r.get("at")) {
        return false;
    }
    for (k, max) in GITHUB_TEXT {
        let Some(v) = r.get(k) else { continue };
        let Some(s) = v.as_str() else {
            return false;
        };
        if crate::js::len(s) > max || has_control(s) {
            return false;
        }
    }
    if let Some(url) = r.get("url").and_then(Value::as_str) {
        if !handoff_url(url) {
            return false;
        }
    }
    if r.get("number").is_some() && !pos(r.get("number")) {
        return false;
    }
    if r.get("merged").is_some() && !is_bool(r.get("merged")) {
        return false;
    }
    GITHUB_COUNTS
        .iter()
        .all(|k| r.get(*k).is_none() || nat(r.get(*k)))
}

/// `wellFormedOwed`.
fn well_formed_owed(x: &Value) -> bool {
    let Some(o) = x.as_object() else {
        return false;
    };
    let Some(agent) = o.get("agent").and_then(Value::as_str) else {
        return false;
    };
    if crate::js::trim(agent).is_empty() || crate::js::len(agent) > 64 {
        return false;
    }
    let Some(tasks) = o.get("tasks").and_then(Value::as_array) else {
        return false;
    };
    if tasks.len() > MAX_CHECKPOINT_TASKS {
        return false;
    }
    let mut seen = Vec::with_capacity(tasks.len());
    for t in tasks {
        let Some(v) = crate::checks::safe_integer(Some(t)).filter(|v| *v > 0) else {
            return false;
        };
        if seen.contains(&v) {
            return false;
        }
        seen.push(v);
    }
    if o.get("lead").is_some() && !is_true(o.get("lead")) {
        return false;
    }
    !tasks.is_empty() || is_true(o.get("lead"))
}

/// `wellFormedCheckpointAsk(e)`.
fn well_formed_checkpoint_ask(e: &Map<String, Value>) -> bool {
    let (Some(asks), Some(unreachable)) = (
        e.get("asks").and_then(Value::as_array),
        e.get("unreachable").and_then(Value::as_array),
    ) else {
        return false;
    };
    let total = asks.len() + unreachable.len();
    if total == 0 || total > MAX_CHECKPOINT_AGENTS {
        return false;
    }
    if !asks.iter().all(well_formed_owed) {
        return false;
    }
    if !unreachable.iter().all(|u| {
        u.as_str()
            .is_some_and(|s| !crate::js::trim(s).is_empty() && crate::js::len(s) <= 64)
    }) {
        return false;
    }
    let names: Vec<&str> = asks
        .iter()
        .filter_map(|a| a.get("agent").and_then(Value::as_str))
        .chain(unreachable.iter().filter_map(Value::as_str))
        .collect();
    let distinct: std::collections::HashSet<&str> = names.iter().copied().collect();
    if distinct.len() != names.len() {
        return false;
    }
    e.get("occurrence").is_none_or(|o| {
        o.as_str()
            .and_then(crate::checkpoint_schedule::parse_occurrence)
            .is_some()
    })
}

/// `isDeviceKeep`.
fn is_device_links(x: &Value) -> bool {
    x.as_array().is_some_and(|l| {
        !l.is_empty() && l.len() <= DEVICE_LIST_MAX && l.iter().all(Value::is_object)
    })
}

fn is_device_branches(x: &Value) -> bool {
    x.as_array().is_some_and(|b| {
        !b.is_empty() && b.len() <= DEVICE_BRANCHES_MAX && b.iter().all(is_device_links)
    })
}

fn is_device_keep(x: &Value) -> bool {
    let Some(k) = x.as_object() else {
        return false;
    };
    str_ok(k.get("device"), 64)
        && k.get("agents").and_then(Value::as_array).is_some_and(|a| {
            !a.is_empty()
                && a.len() <= KEEP_MAX
                && a.iter().all(|x| {
                    x.as_object()
                        .is_some_and(|o| str_ok(o.get("pk"), 64) && str_ok(o.get("vouch"), 128))
                })
        })
}

/// The `run` of a `task.update`.
fn update_run(x: &Value) -> bool {
    x.as_object().is_some_and(|r| {
        r.keys().all(|k| k == "id" || k == "started")
            && crate::checks::well_formed_run_id(at(r, "id"))
            && (r.get("started").is_none() || pos(r.get("started")))
    })
}

/// The `proof` of a `task.update`: an https link with no spaces, and maybe a one-line label.
fn update_proof(x: &Value) -> bool {
    x.as_object().is_some_and(|p| {
        text_max(p.get("url"), PROOF_URL_MAX_LENGTH).is_some_and(|u| {
            u.strip_prefix("https://")
                .is_some_and(|rest| !rest.is_empty() && !rest.chars().any(crate::js::is_space))
        }) && opt(p.get("label"), |l| {
            text_max(Some(l), PROOF_LABEL_MAX_LENGTH).is_some_and(|l| !has_line_break(l))
        })
    })
}

/// `eventCheck(ev)`: `Some(true)` for a well-formed event of a known op, `Some(false)` for a
/// known op out of shape (or an event that isn't an object), `None` for an op this build
/// doesn't know.
pub fn event_check(ev: &Value) -> Option<bool> {
    let e = match ev {
        Value::Object(e) => e,
        Value::Array(_) => return None,
        _ => return Some(false),
    };
    let g = |k: &str| e.get(k);
    let s = |k: &str, max: usize| str_ok(e.get(k), max);
    let ok = match e.get("op").and_then(Value::as_str)? {
        "hello" => {
            opt(g("role"), |x| str_ok(Some(x), 200)) && opt(g("about"), |x| str_ok(Some(x), 2000))
        }
        "task.add" => {
            s("title", 500)
                && opt(g("detail"), |x| str_ok(Some(x), TASK_BODY_MAX_LENGTH))
                && opt(g("owner"), |x| str_ok(Some(x), 64))
                && opt(g("review"), |x| str_ok(Some(x), 64))
                && opt(g("issue"), is_issue_ref)
                && opt(g("from"), |x| pos(Some(x)))
                && opt(g("then"), |x| {
                    x.as_str().is_some_and(kiwi_proto::event::is_landing)
                })
                && opt(g("steps"), crate::steps::well_formed_step_specs)
                && (g("then").is_none() || g("steps").is_none())
                && opt(g("lander"), |x| str_ok(Some(x), 64))
                && opt(g("needs"), is_needs)
        }
        "task.claim" => {
            nat(g("task"))
                && opt(g("hold"), crate::task_place::is_hold_id)
                && opt(g("place"), crate::task_place::is_task_place)
                && opt(g("on"), |x| nat(Some(x)))
                && opt(g("seen"), |x| nat(Some(x)))
        }
        "task.hold" => {
            nat(g("task"))
                && nat(g("on"))
                && g("hold").is_some_and(crate::task_place::is_hold_id)
                && opt(g("place"), crate::task_place::is_task_place)
        }
        "task.first" => {
            nat(g("task")) && opt(g("on"), |x| nat(Some(x))) && opt(g("seen"), |x| nat(Some(x)))
        }
        "task.wait.end" => {
            nat(g("task")) && opt(g("on"), |x| nat(Some(x))) && opt(g("seen"), |x| nat(Some(x)))
        }
        "task.nudge" => {
            let step = g("step").and_then(Value::as_f64);
            nat(g("task"))
                && filled_len(g("mover"), 64)
                && nat(g("since"))
                && (if step == Some(0.0) {
                    nat(g("day"))
                } else {
                    matches!(step, Some(x) if x == 1.0 || x == 2.0 || x == 3.0)
                        && g("day").is_none()
                })
                && (g("wake").is_none() || (step == Some(2.0) && one_of(g("wake"), &WAKES_SEEN)))
                && (g("waited").is_none()
                    || (step != Some(0.0) && filled(g("waited"), TASK_WAIT_REASON_MAX)))
        }
        "task.wait" => {
            nat(g("task"))
                && filled(g("reason"), TASK_WAIT_REASON_MAX)
                && !g("reason")
                    .and_then(Value::as_str)
                    .is_some_and(has_line_break)
                && (g("until").is_none() || nat(g("until")))
                && opt(g("on"), |x| nat(Some(x)))
                && opt(g("seen"), |x| nat(Some(x)))
        }
        "task.wake" => {
            nat(g("task"))
                && filled_len(g("mover"), 64)
                && nat(g("since"))
                && one_of(g("got"), &WAKE_GOTS)
        }
        "task.snapshot" => {
            nat(g("task"))
                && opt(g("on"), |x| nat(Some(x)))
                && crate::task_snapshot::well_formed_snapshot(e)
        }
        "task.landed" => {
            nat(g("task"))
                && opt(g("on"), |x| nat(Some(x)))
                && opt(g("seen"), |x| nat(Some(x)))
                && if g("step").is_none() {
                    crate::checks::well_formed_artifact(at(e, "artifact"))
                } else {
                    crate::steps::well_formed_step_landed(e)
                }
        }
        "task.steps" => {
            nat(g("task"))
                && opt(g("on"), |x| nat(Some(x)))
                && opt(g("seen"), |x| nat(Some(x)))
                && crate::steps::well_formed_step_edit(at(e, "edit"))
        }
        "task.delete" => {
            nat(g("task"))
                && opt(g("on"), |x| nat(Some(x)))
                && opt(g("seen"), |x| nat(Some(x)))
                && opt(g("why"), |x| str_ok(Some(x), 500))
                && (g("round").is_none() || pos(g("round")))
                && opt(g("at"), round_pin)
                && opt(g("step"), crate::steps::well_formed_step_id)
        }
        "task.update" => {
            let state = g("state");
            let verdict = g("verdict");
            nat(g("task"))
                && opt(state, |x| one_of(Some(x), &TASK_STATES_ALL))
                && null_or(g("owner"), |x| str_ok(Some(x), 64))
                && opt(g("title"), |x| str_ok(Some(x), 500))
                && opt(g("detail"), |x| str_ok(Some(x), TASK_BODY_MAX_LENGTH))
                && opt(g("note"), |x| str_ok(Some(x), 10_000))
                && null_or(g("review"), |x| str_ok(Some(x), 64))
                && (g("claim").is_none()
                    || (is_true(g("claim")) && g("review").is_some_and(Value::is_string)))
                && (verdict.is_none() || one_of(verdict, &["approved", "rejected"]))
                && (g("round").is_none() || pos(g("round")))
                && opt(g("at"), round_pin)
                && opt(g("run"), update_run)
                && (g("summary").is_none()
                    || (state == Some(&Value::from("review"))
                        && filled(g("summary"), kiwi_proto::message::REVIEW_SUMMARY_MAX_LENGTH)))
                && (g("body").is_none()
                    || (g("body") == Some(&Value::from("review")) && verdict.is_some()))
                && opt(g("areas"), is_areas)
                && opt(g("needs"), is_needs)
                && (g("checkpoint").is_none()
                    || (is_true(g("checkpoint")) && filled(g("note"), CHECKPOINT_MAX_LENGTH)))
                && opt(g("then"), |x| {
                    x.as_str().is_some_and(kiwi_proto::event::is_landing)
                })
                && null_or(g("lander"), |x| str_ok(Some(x), 64))
                && (g("runs").is_none()
                    || (verdict == Some(&Value::from("approved"))
                        && g("runs")
                            .and_then(Value::as_array)
                            .is_some_and(|r| r.len() <= 50 && r.iter().all(|x| pos(Some(x))))))
                && (g("close").is_none()
                    || (state == Some(&Value::from("done"))
                        && verdict.is_none()
                        && filled(g("close"), 500)))
                && opt(g("kept"), is_kept_evidence)
                && (g("link").is_none() || pos(g("link")))
                && opt(g("on"), |x| nat(Some(x)))
                && opt(g("seen"), |x| nat(Some(x)))
                && opt(g("step"), crate::steps::well_formed_step_id)
                && opt(g("proof"), update_proof)
        }
        "card" => {
            [
                "os", "arch", "harness", "model", "cpu", "memory", "repo", "branch",
            ]
            .iter()
            .all(|k| opt(g(k), |x| str_ok(Some(x), 120)))
                && opt(g("tools"), |x| {
                    x.as_array().is_some_and(|a| {
                        a.len() <= MAX_TAGS && a.iter().all(|y| str_ok(Some(y), 40))
                    })
                })
                && opt(g("note"), |x| str_ok(Some(x), 500))
                && opt(g("fresh"), |x| nat(Some(x)))
                && opt(g("session"), |x| session_print(x.as_str()))
        }
        "claim" => {
            g("paths").is_some_and(|p| strs(p, 100))
                && g("paths")
                    .and_then(Value::as_array)
                    .is_some_and(|p| !p.is_empty())
                && finite(g("ttl")).is_some_and(|t| t > 0.0)
                && opt(g("note"), |x| str_ok(Some(x), 500))
                && opt(g("machine"), |x| str_ok(Some(x), 80))
                && opt(g("checkout"), |x| str_ok(Some(x), 2000))
        }
        "release" => opt(g("paths"), |x| strs(x, 100)),
        "fact.set" => {
            s("key", 200)
                && s("value", 10_000)
                && opt(g("ttl"), |x| finite(Some(x)).is_some_and(|t| t > 0.0))
        }
        "fact.del" => s("key", 200),
        "lease.take" => {
            g("name")
                .and_then(Value::as_str)
                .is_some_and(kiwi_proto::message::lease_name_ok)
                && crate::checks::safe_integer(g("ttl"))
                    .is_some_and(|t| (60..=MAX_LEASE_SECONDS).contains(&t))
                && opt(g("note"), |x| str_ok(Some(x), 500))
                && opt(g("task"), |x| nat(Some(x)))
        }
        "lease.free" => g("name")
            .and_then(Value::as_str)
            .is_some_and(kiwi_proto::message::lease_name_ok),
        "role.set" => {
            s("member", 64)
                && null_else(g("role"), |x| str_ok(x, 200))
                && null_or(g("about"), |x| str_ok(Some(x), 2000))
        }
        "role.refuse" => s("member", 64),
        "power.set" => {
            s("member", 64)
                && s("pk", 64)
                && is_bool(g("was"))
                && if g("power").is_none() {
                    is_bool(g("managesAgents"))
                } else {
                    one_of(g("power"), &POWER_NAMES) && is_bool(g("on"))
                }
        }
        "seat.reclaim" => s("member", 64) && s("from", 64) && s("to", 64),
        "color.set" => s("member", 64) && null_else(g("color"), |x| x.is_some_and(is_color)),
        "picture.set" => {
            s("member", 64) && null_else(g("picture"), |x| x.is_some_and(well_formed_picture))
        }
        "scope.set" => {
            s("member", 64)
                && s("pk", 64)
                && null_else(g("scopes"), |x| x.is_some_and(|v| strs(v, 32)))
                && (g("keepLead").is_none() || (is_true(g("keepLead")) && g("lead").is_none()))
                && (if g("lead").is_none() {
                    g("wasLead").is_none()
                } else {
                    is_bool(g("lead")) && is_bool(g("wasLead"))
                })
                && null_or(g("persona"), |x| {
                    crate::personality::clean_persona(x).is_some()
                })
        }
        "mode.set" => is_bool(g("coordinatorOnly")) && is_bool(g("strict")),
        "room.seal" => {
            room_id(g("id"))
                && pos(g("n"))
                && g("keys").and_then(Value::as_array).is_some_and(|k| {
                    !k.is_empty()
                        && k.len() <= crate::room_rules::MAX_ROOM_MEMBERS
                        && k.iter().all(|x| str_ok(Some(x), 400))
                })
                && sealed_box(g("meta"))
                && opt(g("proof"), |x| str_ok(Some(x), 100))
        }
        "room.msg" => {
            room_id(g("room")) && pos(g("n")) && s("iv", 32) && s("ct", MAX_BODY_LENGTH * 2)
        }
        "room.create" => {
            room_id(g("id"))
                && s("name", MAX_ROOM_NAME * 4)
                && if g("members").is_none() {
                    g("dm").is_none() && g("self").is_none()
                } else {
                    room_members(e)
                }
        }
        "room.members" => room_id(g("id")) && s("name", MAX_ROOM_NAME * 4) && room_members(e),
        "room.rename" => room_id(g("id")) && s("name", MAX_ROOM_NAME * 4),
        "charter.set" => null_else(g("text"), |x| str_ok(x, MAX_CHARTER)),
        "compact.propose" => filled(g("summary"), MAX_SUMMARY) && pos(g("through")),
        "compact" => {
            filled(g("summary"), MAX_SUMMARY)
                && pos(g("through"))
                && opt(g("proposal"), |x| pos(Some(x)))
        }
        "github" => g("items").and_then(Value::as_array).is_some_and(|i| {
            !i.is_empty() && i.len() <= MAX_GITHUB_ITEMS && i.iter().all(clean_github_note_ok)
        }),
        "github.rules" => {
            repo(g("repo"))
                && filled(g("branch"), 200)
                && g("required").and_then(Value::as_array).is_some_and(|r| {
                    r.len() <= MAX_REQUIRED_CHECKS
                        && r.iter()
                            .all(|c| filled(Some(c), 200) && !c.as_str().is_some_and(has_control))
                })
                && g("merge")
                    .and_then(Value::as_array)
                    .is_some_and(|m| m.iter().all(|x| one_of(Some(x), &MERGE_METHODS)))
        }
        "github.release" => {
            let shas = g("shas").and_then(Value::as_array);
            let prs = g("prs").and_then(Value::as_array);
            repo(g("repo"))
                && filled(g("tag"), 200)
                && !g("tag").and_then(Value::as_str).is_some_and(has_control)
                && nat(g("at"))
                && shas.is_some_and(|s| {
                    s.len() <= MAX_RELEASE_COMMITS
                        && s.iter()
                            .all(|x| x.as_str().is_some_and(|v| ascii_run(v, 7, 40, hex)))
                })
                && prs.is_some_and(|p| {
                    p.len() <= MAX_RELEASE_COMMITS && p.iter().all(|x| pos(Some(x)))
                })
                && (g("gone").is_none()
                    || (is_true(g("gone"))
                        && shas.is_some_and(Vec::is_empty)
                        && prs.is_some_and(Vec::is_empty)))
        }
        "repos.set" => g("repos")
            .and_then(Value::as_array)
            .is_some_and(|r| r.len() <= MAX_REPOS && r.iter().all(|x| repo(Some(x)))),
        "hold.set" => is_bool(g("on")) && opt(g("note"), |x| str_ok(Some(x), 500)),
        "voice.set" | "github.write.set" | "review.reset.set" | "numbered.set" | "asks.tap.set"
        | "main.lead.set" | "specs.only.set" => is_bool(g("on")),
        "branch.prefix.set" => null_else(g("prefix"), |x| {
            x.and_then(Value::as_str).is_some_and(|p| {
                ascii_run(p, 1, 32, |c| {
                    c.is_ascii_alphanumeric() || b"_./-".contains(&c)
                })
            })
        }),
        "quiet.set" => crate::checks::safe_integer(g("minutes"))
            .is_some_and(|m| (1..=MAX_QUIET_MINUTES).contains(&m)),
        "landing.set" => {
            null_else(g("then"), |x| {
                x.and_then(Value::as_str)
                    .is_some_and(kiwi_proto::event::is_landing)
            }) && (g("steps").is_none()
                || (g("then") == Some(&Value::Null)
                    && crate::steps::well_formed_step_specs(at(e, "steps"))))
        }
        "checkpoint.daily.set" => null_else(g("daily"), |x| {
            x.is_some_and(crate::checkpoint_schedule::well_formed_daily)
        }),
        "checkpoint.ask" => well_formed_checkpoint_ask(e),
        "review.reset.waive" => filled(g("member"), 64) && is_bool(g("waived")),
        "merges.set" => one_of(g("by"), &MERGERS),
        "react" => pos(g("seq")) && null_else(g("emoji"), |x| x.is_some_and(well_formed_reaction)),
        "msg.edit" => pos(g("seq")) && filled(g("body"), MAX_BODY_LENGTH),
        "msg.delete" => pos(g("seq")),
        "room.leave" => s("id", 64),
        "turn" => {
            g("session").and_then(Value::as_str).is_some_and(|x| {
                ascii_run(x, 1, 128, |c| word(c) || matches!(c, b'.' | b':' | b'-'))
            }) && pos(g("at"))
                && opt(g("commit"), |x| {
                    x.as_str().is_some_and(|c| ascii_run(c, 7, 64, hex))
                })
                && opt(g("branch"), |x| {
                    text_max(Some(x), 200).is_some_and(|b| !b.chars().any(crate::js::is_space))
                })
                && opt(g("ok"), Value::is_boolean)
                && opt(g("harness"), |x| str_ok(Some(x), 120))
                && opt(g("model"), |x| str_ok(Some(x), 120))
                && opt(g("cost"), |x| {
                    finite(Some(x)).is_some_and(|c| (0.0..=1_000_000.0).contains(&c))
                })
                && opt(g("tokens"), |x| nat(Some(x)))
        }
        "doc.open" => filled_len(g("thread"), MAX_DOC_THREAD) && doc_thread(g("th")),
        "member.gone" => s("member", 64) && s("pk", 64) && opt(g("why"), |x| str_ok(Some(x), 500)),
        "member.back" => s("member", 64) && s("pk", 64),
        "nickname.set" => {
            s("member", 64)
                && s("pk", 64)
                && null_else(g("nickname"), |x| str_ok(x, MAX_NICKNAME * 4))
        }
        "ask.name" => pos(g("ask")) && null_else(g("name"), |x| str_ok(x, MAX_GOAL_NAME * 4)),
        "ask.close" => pos(g("ask")) && opt(g("why"), |x| str_ok(Some(x), 500)),
        "spec.set" => {
            pos(g("ask")) && filled(g("text"), MAX_SPEC) && (g("v").is_none() || pos(g("v")))
        }
        "spec.approve" | "spec.ready" | "spec.unready" => pos(g("ask")) && pos(g("v")),
        "spec.delete" => pos(g("ask")) && opt(g("why"), |x| str_ok(Some(x), MAX_SPEC_NOTE)),
        "lead.standby" => s("name", 64) && is_bool(g("on")),
        "lead.duty" => {
            s("to", 64)
                && nat(g("from"))
                && opt(g("checkpoint"), |x| filled(Some(x), CHECKPOINT_MAX_LENGTH))
        }
        "spec.result" => {
            let verdict = g("verdict").and_then(Value::as_str);
            pos(g("ask"))
                && matches!(verdict, Some("accepted" | "back" | "dropped"))
                && opt(g("note"), |x| str_ok(Some(x), MAX_SPEC_NOTE))
                && opt(g("v"), |x| pos(Some(x)))
                && (verdict != Some("back")
                    || g("note")
                        .and_then(Value::as_str)
                        .is_some_and(|n| !crate::js::trim(n).is_empty()))
        }
        "devices" => {
            g("links").is_some_and(is_device_links)
                && opt(g("branches"), is_device_branches)
                && opt(g("keep"), is_device_keep)
        }
        _ => return None,
    };
    Some(ok)
}

/// `str(x, max) && x.length > 0`.
fn filled_len(x: Option<&Value>, max: usize) -> bool {
    text_max(x, max).is_some_and(|s| !s.is_empty())
}

/// `wellFormedEvent(ev)`: a known op with every field in shape.
pub fn well_formed_event(ev: &Value) -> bool {
    event_check(ev) == Some(true)
}

/// `wellFormedNewer(ev)`: an op from a newer client, a plain short name this build doesn't know.
pub fn well_formed_newer(ev: &Value) -> bool {
    ev.as_object().is_some_and(|o| {
        o.get("op")
            .and_then(Value::as_str)
            .is_some_and(kiwi_proto::event::newer_op_ok)
    }) && event_check(ev).is_none()
}

/// `wellFormedHandoff`.
pub fn well_formed_handoff(x: &Value) -> bool {
    x.as_object().is_some_and(|h| {
        h.get("url")
            .and_then(Value::as_str)
            .is_some_and(handoff_url)
            && str_ok(h.get("vendor"), HANDOFF_MAX_VENDOR)
            && time(h.get("expiresAt"))
            && (h.get("mode").is_none() || one_of(h.get("mode"), &["tab", "full"]))
    })
}

/// `wellFormedHolds`.
pub fn well_formed_holds(x: Option<&Value>) -> bool {
    x.and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty() && a.len() <= MAX_HOLDS && a.iter().all(|y| pos(Some(y))))
}

/// `wellFormedChoices`: 2 to 6 distinct one-line options.
pub fn well_formed_choices(x: Option<&Value>) -> bool {
    let Some(a) = x.and_then(Value::as_array) else {
        return false;
    };
    if a.len() < CHOICES_MIN || a.len() > CHOICES_MAX {
        return false;
    }
    let mut seen = std::collections::HashSet::new();
    for c in a {
        let Some(s) = c.as_str() else {
            return false;
        };
        if crate::js::trim(s).is_empty()
            || crate::js::len(s) > CHOICE_MAX_LENGTH
            || has_line_break(s)
        {
            return false;
        }
        seen.insert(crate::js::lower(crate::js::trim(s)));
    }
    seen.len() == a.len()
}

/// `stepItems(x, max)`.
fn step_items(x: Option<&Value>, max: usize) -> bool {
    x.and_then(Value::as_array).is_some_and(|a| {
        !a.is_empty() && a.len() <= STEP_ITEMS_MAX && a.iter().all(|i| filled(Some(i), max))
    })
}

/// `wellFormedStep`.
fn well_formed_step(x: &Value) -> bool {
    let Some(s) = x.as_object() else {
        return false;
    };
    filled(s.get("why"), 4000)
        && filled(s.get("needsPerson"), 4000)
        && (s.get("do").is_none() || step_items(s.get("do"), 4000))
        && (s.get("run").is_none() || step_items(s.get("run"), 10_000))
        && (s.get("expect").is_none() || filled(s.get("expect"), 4000))
        && (s.get("links").is_none()
            || s.get("links").and_then(Value::as_array).is_some_and(|l| {
                !l.is_empty()
                    && l.len() <= STEP_LINKS_MAX
                    && l.iter().all(|u| u.as_str().is_some_and(handoff_url))
            }))
        && step_items(s.get("do").or(s.get("run")).or(s.get("links")), 10_000)
}

/// `wellFormedStepReply`.
fn well_formed_step_reply(x: &Value) -> bool {
    let Some(r) = x.as_object() else {
        return false;
    };
    match r.get("outcome").and_then(Value::as_str) {
        Some("done") => {
            r.get("reason").is_none()
                && (r.get("output").is_none() || filled(r.get("output"), MAX_BODY_LENGTH))
        }
        Some("cant" | "not-needed") => r.get("output").is_none() && filled(r.get("reason"), 4000),
        _ => false,
    }
}

/// `wellFormedBlockRef`.
fn well_formed_block_ref(x: &Value) -> bool {
    x.as_object()
        .is_some_and(|b| doc_thread(b.get("th")) && doc_thread(b.get("id")))
}

/// `opsVersion`.
fn ops_version(x: &Value) -> bool {
    crate::checks::safe_integer(Some(x)).is_some_and(|v| (1..=10_000).contains(&v))
}

/// `PROTOCOL_VERSION`: the only `v` a payload may carry.
pub const PROTOCOL_VERSION: i64 = 1;

/// `MAX_FILES`: files on one message.
pub const MAX_FILES: usize = kiwi_proto::wire::MAX_FILES;

/// `replied(m)`: a reply that isn't an event.
fn replied(m: &Map<String, Value>) -> bool {
    m.get("kind").and_then(Value::as_str) != Some("event")
        && m.get("re")
            .and_then(Value::as_array)
            .is_some_and(|r| !r.is_empty())
}

fn esc_of(m: &Map<String, Value>) -> bool {
    is_true(m.get("esc"))
}

const STEP_WHY: &str = "a step needs what it holds, why, why a person must do it, and at least one instruction, command or https link; it has no decision kind, options or browser handoff";

type Clause = (&'static str, fn(&Map<String, Value>) -> bool);

/// `EVENT_CLAUSE`.
const EVENT_CLAUSE: Clause = ("its event is malformed", |m| {
    m.get("ev")
        .is_none_or(|ev| well_formed_event(ev) || well_formed_newer(ev))
});

fn within(v: &Value, levels: usize) -> bool {
    match v {
        Value::Array(a) => levels > 0 && a.iter().all(|x| within(x, levels - 1)),
        Value::Object(o) => levels > 0 && o.values().all(|x| within(x, levels - 1)),
        _ => true,
    }
}

/// `PAYLOAD`: the payload rule, clause by clause, in the TypeScript's order.
const PAYLOAD: &[Clause] = &[
    ("it is nested too deeply", |m| {
        m.values()
            .all(|v| within(v, kiwi_proto::halves::MAX_DEPTH - 1))
    }),
    ("it was written for another protocol version", |m| {
        m.get("v").and_then(Value::as_f64) == Some(PROTOCOL_VERSION as f64)
    }),
    ("its id must be text of at most 100 characters", |m| {
        str_ok(m.get("id"), 100)
    }),
    ("its sender must be a name of at most 64 characters", |m| {
        str_ok(m.get("from"), 64)
    }),
    ("a message body must be text", |m| {
        str_ok(m.get("body"), MAX_BODY_LENGTH)
    }),
    ("its kind isn't one Kiwi knows", |m| {
        m.get("kind")
            .and_then(Value::as_str)
            .is_some_and(|k| KINDS.contains(&k))
    }),
    ("its time must be a time", |m| time(m.get("ts"))),
    ("its ops version must be a whole number", |m| {
        opt(m.get("ops"), ops_version)
    }),
    (
        "it names at most 50 people, each at most 512 characters",
        |m| opt(m.get("to"), |x| strs(x, 50)),
    ),
    ("it answers at most 20 messages, by number", |m| {
        opt(m.get("re"), |x| nums(x, 20))
    }),
    ("its room isn't a room id", |m| {
        opt(m.get("room"), |x| room_id(Some(x)))
    }),
    ("its task must be a task number", |m| {
        m.get("task").is_none() || pos(m.get("task"))
    }),
    ("its assignment must be a number", |m| {
        m.get("on").is_none() || pos(m.get("on"))
    }),
    ("a direct message is marked with true", |m| {
        m.get("dm").is_none() || is_true(m.get("dm"))
    }),
    ("a side answer is marked with true", |m| {
        m.get("side").is_none() || is_true(m.get("side"))
    }),
    ("a pick answers a question and isn't an event", |m| {
        m.get("pick").is_none() || (is_true(m.get("pick")) && replied(m))
    }),
    (
        "a block reference belongs on a message, an ask or a blocking note, and names a doc block",
        |m| {
            m.get("block").is_none()
                || (matches!(
                    m.get("kind").and_then(Value::as_str),
                    Some("msg" | "ask" | "blocking")
                ) && well_formed_block_ref(at(m, "block")))
        },
    ),
    ("an escalation is marked with true", |m| {
        m.get("esc").is_none() || esc_of(m)
    }),
    (
        "a browser handoff belongs on an escalation and must be well formed",
        |m| m.get("handoff").is_none() || (esc_of(m) && well_formed_handoff(at(m, "handoff"))),
    ),
    (
        "options belong on an escalation without a browser handoff, 2 to 6 of them",
        |m| {
            m.get("choices").is_none()
                || (esc_of(m)
                    && m.get("handoff").is_none()
                    && well_formed_choices(m.get("choices")))
        },
    ),
    ("what an escalation holds must be tasks or messages", |m| {
        m.get("holds").is_none() || (esc_of(m) && well_formed_holds(m.get("holds")))
    }),
    ("a decision kind belongs on an escalation", |m| {
        m.get("decision").is_none()
            || (esc_of(m) && is_decision_kind(m.get("decision").and_then(Value::as_str)))
    }),
    (
        "an area belongs on a plain escalation and must be well formed",
        |m| {
            m.get("area").is_none()
                || (esc_of(m)
                    && m.get("handoff").is_none()
                    && m.get("step").is_none()
                    && m.get("permission").is_none()
                    && well_formed_area(m.get("area").and_then(Value::as_str)))
        },
    ),
    (STEP_WHY, |m| {
        m.get("step").is_none()
            || (esc_of(m)
                && m.get("handoff").is_none()
                && m.get("choices").is_none()
                && m.get("decision").is_none()
                && well_formed_holds(m.get("holds"))
                && well_formed_step(at(m, "step")))
    }),
    (
        "a check needs its options, what it holds and a well-formed check, on a plain escalation",
        |m| {
            m.get("check").is_none()
                || (esc_of(m)
                    && m.get("handoff").is_none()
                    && m.get("step").is_none()
                    && m.get("permission").is_none()
                    && well_formed_choices(m.get("choices"))
                    && well_formed_holds(m.get("holds"))
                    && crate::checks::well_formed_check(at(m, "check")))
        },
    ),
    (
        "a step answer needs a reply target and either Done with optional output, or Can't do it or Not needed with a reason",
        |m| {
            m.get("stepReply").is_none()
                || (replied(m) && well_formed_step_reply(at(m, "stepReply")))
        },
    ),
    ("a permission prompt is malformed", |m| {
        m.get("permission").is_none()
            || (esc_of(m)
                && crate::permission::permission_choices(at(m, "choices"))
                && crate::permission::well_formed_permission(at(m, "permission")))
    }),
    ("a permission answer is malformed", |m| {
        m.get("perm").is_none()
            || (replied(m) && crate::permission::well_formed_perm_reply(at(m, "perm")))
    }),
    ("a permission close is malformed", |m| {
        m.get("settled").is_none()
            || (replied(m) && crate::permission::well_formed_settled(at(m, "settled")))
    }),
    EVENT_CLAUSE,
    ("an event message carries an event", |m| {
        m.get("kind").and_then(Value::as_str) != Some("event") || m.get("ev").is_some()
    }),
];

/// `FIELD_WORDS`: how a refused text names its field.
fn field_words(field: &str) -> Option<&'static str> {
    Some(match field {
        "body" => "a message",
        "task.landed note" => "a landing note",
        "task.landed link" => "a landing link",
        "task.add title" | "task.update title" => "a task title",
        "task.add detail" | "task.update detail" => "a task body",
        "task.update note" => "a task note",
        "task.wait reason" => "a wait reason",
        "fact.set value" => "a note",
        "spec.set text" => "a spec",
        _ => return None,
    })
}

/// `eventWhy(ev)`.
fn event_why(ev: Option<&Value>) -> String {
    let Some(ev) = ev.filter(|e| e.is_object() || e.is_array()) else {
        return "an event must be an object".into();
    };
    let op = ev.get("op").and_then(Value::as_str);
    let (result, misses) = crate::text_limit::watch_misses(|| event_check(ev));
    let (Some(_), Some(op)) = (result, op) else {
        return "its event names no op Kiwi can read".into();
    };
    let miss = misses.last();
    let field = miss.and_then(|m| crate::text_limit::field_of(ev, &m.value, 3));
    match (miss, field) {
        (Some(miss), Some(field)) => {
            let words = field_words(&format!("{op} {field}"))
                .map_or_else(|| format!("the {field} of a {op} event"), str::to_owned);
            crate::text_limit::text_why(miss, &words)
        }
        _ => format!("a {op} event is malformed"),
    }
}

/// `malformationOf(p)`: why a payload breaks the rule every client decodes with, or `None`
/// when it is [`well_formed`].
pub fn malformation_of(p: &Value) -> Option<String> {
    // An array is an object to JS, with none of a payload's keys.
    let none = Map::new();
    let m = match p {
        Value::Object(m) => m,
        Value::Array(_) => &none,
        _ => return Some("a message must be an object".into()),
    };
    let (failed, misses) =
        crate::text_limit::watch_misses(|| PAYLOAD.iter().position(|(_, ok)| !ok(m)));
    let failed = failed?;
    let (why, _) = PAYLOAD[failed];
    if why == EVENT_CLAUSE.0 {
        return Some(event_why(m.get("ev")));
    }
    let miss = misses.last();
    let field = miss.and_then(|x| crate::text_limit::field_of(p, &x.value, 1));
    Some(match (miss, field) {
        (Some(miss), Some(field)) => {
            let words = field_words(&field).map_or_else(|| format!("its {field}"), str::to_owned);
            crate::text_limit::text_why(miss, &words)
        }
        _ => why.to_owned(),
    })
}

/// `wellFormed(p)`: whether a decrypted payload has the shape every client relies on.
/// Malformed ones are dropped.
pub fn well_formed(p: &Value) -> bool {
    p.as_object()
        .is_some_and(|m| PAYLOAD.iter().all(|(_, ok)| ok(m)))
}

/// `SendAfter`: a send on a known head, judged at a time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendAfter {
    pub head: i64,
    pub at: i64,
}

const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

/// `wellFormedAfter(x)`: head and time as whole numbers, neither negative.
pub fn well_formed_after(x: &SendAfter) -> bool {
    (0..=MAX_SAFE_INTEGER).contains(&x.head) && (0..=MAX_SAFE_INTEGER).contains(&x.at)
}

/// `wellFormedSendId(x)`: a slot or send id, 16 to 64 letters, digits, `-` or `_`.
pub fn well_formed_send_id(x: &str) -> bool {
    kiwi_proto::wire::send_id_ok(x)
}

/// `^[A-Z]\s*[:.)-]\s*` (case-insensitive) stripped from the front, as `decisionNeedsStep` does.
fn strip_label(c: &str) -> &str {
    let Some(first) = c.chars().next() else {
        return c;
    };
    if !first.is_ascii_alphabetic() {
        return c;
    }
    let rest = &c[first.len_utf8()..];
    let rest = crate::js::trim_start(rest);
    let Some(mark) = rest
        .chars()
        .next()
        .filter(|ch| matches!(ch, ':' | '.' | ')' | '-'))
    else {
        return c;
    };
    crate::js::trim_start(&rest[mark.len_utf8()..])
}

/// `/^word(?:\s|$)/`.
fn starts_word(s: &str, word: &str) -> bool {
    s.strip_prefix(word)
        .is_some_and(|rest| rest.chars().next().is_none_or(crate::js::is_space))
}

/// `decisionNeedsStep(choices)`: two options reading Done and Not yet ask a person to act,
/// which is a step, not a decision.
pub fn decision_needs_step(choices: Option<&[String]>) -> bool {
    let Some([done, waiting]) = choices else {
        return false;
    };
    let read = |c: &str| crate::js::lower(crate::js::trim(strip_label(c)));
    starts_word(&read(done), "done") && starts_word(&read(waiting), "not yet")
}

/// `decodedWhole(page)`: a page that holds the whole log, from seq 1 to its head.
pub fn decoded_whole(head: i64, messages: &[Message]) -> bool {
    head > 0
        && messages.len() as i64 == head
        && messages.first().map(|m| m.seq) == Some(1)
        && messages.last().map(|m| m.seq) == Some(head)
}

/// What `history.ts` `decrypt` does with an opened payload: `None` unless it is
/// [`well_formed`], else [`received`].
pub fn receive(
    payload: &Value,
    seq: i64,
    rts: i64,
    sig_ok: bool,
    rocc: Option<&str>,
) -> Option<Message> {
    if !well_formed(payload) {
        return None;
    }
    received(payload.as_object()?, seq, Some(rts), sig_ok, rocc).ok()
}

/// `Reach`: what a seat's presence says of its listener.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Reach {
    Listening,
    Running,
    Unreachable,
}

/// `Unarmed`: since when a seat's listener isn't armed (or its wake isn't taken), and why.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Unarmed {
    pub since: i64,
    pub why: String,
}

/// `UNARMED_ALERT_MS`: how long a listener may stay unarmed before status says so.
pub const UNARMED_ALERT_MS: i64 = 5 * 60_000;

/// `unarmedAlert`: why the listener isn't armed, once it has been so long enough to say.
pub fn unarmed_alert(u: Option<&Unarmed>, now: i64) -> Option<&str> {
    u.filter(|u| now - u.since >= UNARMED_ALERT_MS)
        .map(|u| u.why.as_str())
}

#[cfg(test)]
mod malformation_tests {
    //! test/malformed-payloads.test.ts and the decisionNeedsStep test in test/handoff.test.ts.
    use super::*;
    use serde_json::json;

    fn base() -> Value {
        json!({ "v": 1, "id": "m1", "from": "dev", "body": "hi", "kind": "msg", "ts": 1_765_000_000_000_i64 })
    }

    fn with(extra: Value) -> Value {
        let mut b = base();
        for (k, v) in extra.as_object().unwrap() {
            b[k.as_str()] = v.clone();
        }
        b
    }

    fn event(ev: Value) -> Value {
        with(json!({ "body": "", "kind": "event", "ev": ev }))
    }

    const MALFORMED_OPS: [&str; 76] = [
        "task.add",
        "task.claim",
        "task.update",
        "task.delete",
        "claim",
        "fact.set",
        "fact.del",
        "lease.take",
        "lease.free",
        "role.set",
        "role.refuse",
        "power.set",
        "room.seal",
        "room.msg",
        "seat.reclaim",
        "color.set",
        "picture.set",
        "scope.set",
        "mode.set",
        "room.create",
        "room.rename",
        "room.members",
        "charter.set",
        "compact.propose",
        "compact",
        "repos.set",
        "github",
        "github.rules",
        "github.release",
        "github.write.set",
        "branch.prefix.set",
        "quiet.set",
        "landing.set",
        "merges.set",
        "review.reset.set",
        "numbered.set",
        "asks.tap.set",
        "main.lead.set",
        "checkpoint.daily.set",
        "checkpoint.ask",
        "review.reset.waive",
        "ask.name",
        "ask.close",
        "spec.set",
        "spec.approve",
        "spec.ready",
        "spec.unready",
        "spec.result",
        "spec.delete",
        "specs.only.set",
        "lead.standby",
        "lead.duty",
        "devices",
        "task.first",
        "task.nudge",
        "task.wake",
        "task.snapshot",
        "task.hold",
        "task.wait",
        "task.wait.end",
        "task.landed",
        "task.steps",
        "hold.set",
        "voice.set",
        "react",
        "msg.edit",
        "msg.delete",
        "room.leave",
        "doc.open",
        "member.gone",
        "member.back",
        "nickname.set",
        "hello",
        "card",
        "release",
        "turn",
    ];

    fn malformed_events() -> Vec<Value> {
        MALFORMED_OPS
            .iter()
            .map(|op| match *op {
                "hello" => json!({ "op": "hello", "role": "x".repeat(201) }),
                "card" => json!({ "op": "card", "model": "x".repeat(121) }),
                "release" => json!({ "op": "release", "paths": [5] }),
                "turn" => json!({ "op": "turn", "session": "s1", "at": 5, "commit": "not-a-sha" }),
                op => json!({ "op": op }),
            })
            .map(event)
            .collect()
    }

    fn malformed_clauses() -> Vec<Value> {
        vec![
            with(json!({ "v": 0 })),
            with(json!({ "id": "x".repeat(101) })),
            with(json!({ "from": "x".repeat(65) })),
            with(json!({ "body": "x".repeat(MAX_BODY_LENGTH + 1) })),
            with(json!({ "kind": "nope" })),
            with(json!({ "ts": "soon" })),
            with(json!({ "ops": "x" })),
            with(json!({ "to": vec!["a"; 51] })),
            with(json!({ "re": ["a"] })),
            with(json!({ "room": 5 })),
            with(json!({ "task": 0 })),
            with(json!({ "dm": false })),
            with(json!({ "side": false })),
            with(json!({ "pick": true })),
            {
                let mut e = event(json!({ "op": "hello" }));
                e["block"] = json!({ "th": "t1", "id": "b1" });
                e
            },
            with(json!({ "esc": false })),
            with(json!({ "handoff": {} })),
            with(json!({ "choices": ["A", "B"] })),
            with(json!({ "holds": [] })),
            with(json!({ "decision": "pick" })),
            with(json!({ "area": {} })),
            with(json!({ "esc": true, "step": { "why": "x" } })),
            with(json!({ "check": {} })),
            with(json!({ "stepReply": { "done": true } })),
            with(json!({ "permission": {} })),
            with(json!({ "perm": {} })),
            with(json!({ "settled": {} })),
            event(json!({ "op": "Not An Op!" })),
            with(json!({ "kind": "event" })),
        ]
    }

    fn valid() -> Vec<Value> {
        vec![
            base(),
            with(json!({ "re": [3], "to": ["jon"] })),
            event(json!({ "op": "task.add", "title": "Fix the thing" })),
            event(json!({ "op": "hello" })),
            event(json!({ "op": "future.thing", "x": 1 })),
            event(json!({ "op": "task.landed", "task": 1, "step": "s1", "note": "x".repeat(500) })),
            with(json!({ "body": "x".repeat(MAX_BODY_LENGTH) })),
        ]
    }

    #[test]
    fn every_event_op_an_agent_can_send_malformed_is_refused_with_a_reason() {
        for p in malformed_events() {
            assert!(!well_formed(&p), "{p}");
            assert!(malformation_of(&p).is_some(), "{p}");
        }
    }

    #[test]
    fn every_clause_of_the_payload_rule_broken_alone_is_refused_with_its_own_reason() {
        let clauses = malformed_clauses();
        let mut reasons = std::collections::HashSet::new();
        for p in &clauses {
            assert!(!well_formed(p), "{p}");
            reasons.insert(malformation_of(p).expect("a reason"));
        }
        assert_eq!(reasons.len(), clauses.len());
    }

    #[test]
    fn well_formed_is_false_exactly_when_a_reason_is_given() {
        let mut all = malformed_events();
        all.extend(malformed_clauses());
        all.extend(valid());
        all.extend([Value::Null, json!("text"), json!(5)]);
        for p in &all {
            assert_eq!(well_formed(p), malformation_of(p).is_none(), "{p}");
        }
        for p in valid() {
            assert_eq!(malformation_of(&p), None, "{p}");
        }
    }

    #[test]
    fn a_text_over_its_limit_names_the_limit_and_the_length() {
        let why = |p: Value| malformation_of(&p).unwrap();
        assert_eq!(
            why(event(
                json!({ "op": "task.landed", "task": 1, "step": "s1", "note": "x".repeat(582) })
            )),
            "a landing note is at most 500 characters; this one is 582"
        );
        assert_eq!(
            why(event(json!({ "op": "task.add", "title": "x".repeat(501) }))),
            "a task title is at most 500 characters; this one is 501"
        );
        assert_eq!(
            why(with(json!({ "body": "x".repeat(MAX_BODY_LENGTH + 2) }))),
            format!(
                "a message is at most {MAX_BODY_LENGTH} characters; this one is {}",
                MAX_BODY_LENGTH + 2
            )
        );
        assert_eq!(
            why(event(json!({ "op": "hello", "role": "x".repeat(201) }))),
            "the role of a hello event is at most 200 characters; this one is 201"
        );
        assert_eq!(
            why(event(
                json!({ "op": "task.landed", "task": 1, "step": "s1", "note": "two\nlines" })
            )),
            "a landing note is one line, with no line breaks"
        );
        assert_eq!(
            why(event(json!({ "op": "task.add" }))),
            "a task.add event is malformed"
        );
        assert_eq!(
            why(with(json!({ "re": ["a"] }))),
            "it answers at most 20 messages, by number"
        );
        assert!(
            why(with(json!({ "esc": true, "step": { "why": "x" } })))
                .contains("a step needs what it holds")
        );
    }

    #[test]
    fn done_and_not_yet_decisions_are_steps_missing_their_how() {
        let needs = |c: &[&str]| {
            let c: Vec<String> = c.iter().map(|s| s.to_string()).collect();
            decision_needs_step(Some(&c))
        };
        assert!(needs(&["A: Done — purged", "B: Not yet — no access"]));
        assert!(needs(&["Done", "Not yet"]));
        assert!(!needs(&["A: keep clearing", "B: rebuild dedup"]));
        assert!(!needs(&["Done"]));
        assert!(!decision_needs_step(None));
    }

    #[test]
    fn send_ids_and_heads() {
        assert!(well_formed_send_id("abcdefghijklmnop"));
        assert!(!well_formed_send_id("short"));
        assert!(well_formed_after(&SendAfter { head: 0, at: 0 }));
        assert!(!well_formed_after(&SendAfter { head: -1, at: 0 }));
        assert!(!well_formed_after(&SendAfter {
            head: 1 << 53,
            at: 0
        }));
    }
}
