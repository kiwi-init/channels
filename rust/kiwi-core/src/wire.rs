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
pub const EVENT_OPS_VERSION: i64 = 36;
pub const FOLD_RULES: i64 = 36;

/// `olderRules(base)`: a base folded under rules older than these.
pub fn older_rules(rules: Option<i64>) -> bool {
    rules.unwrap_or(0) < FOLD_RULES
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
