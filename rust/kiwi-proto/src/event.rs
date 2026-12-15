//! Coordination events (`Event` in protocol.ts): what a message with kind
//! `event` carries in `ev`. Clients fold these, in sequence order, into shared
//! state (kiwi-core).
//!
//! Every op this build knows is a variant; an op it doesn't know reads as
//! [`Event::Unknown`] (TypeScript's `NewerEvent`) instead of failing, so a
//! newer client's events are skipped, not refused. A known op with a field of
//! the wrong type fails to read, as TypeScript's `wellFormed` refuses it.
//!
//! Numbers: whole numbers are `u64`/`i64`; the few fields TypeScript lets be
//! fractional (`ttl`, `cost`) are `f64`, written back the JavaScript way.

use crate::json::serialize_num;
use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

fn is_false(b: &bool) -> bool {
    !*b
}

fn some_num<S: Serializer>(x: &Option<f64>, s: S) -> Result<S::Ok, S::Error> {
    match x {
        Some(x) => serialize_num(x, s),
        None => s.serialize_none(),
    }
}

/// `Option<Option<T>>` for fields where absent and `null` mean different things
/// (`owner?: string | null`: absent leaves it, `null` clears it).
pub mod nullable {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<T: Serialize, S: Serializer>(
        v: &Option<Option<T>>,
        s: S,
    ) -> Result<S::Ok, S::Error> {
        match v {
            Some(inner) => inner.serialize(s),
            None => s.serialize_none(),
        }
    }

    pub fn deserialize<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
        d: D,
    ) -> Result<Option<Option<T>>, D::Error> {
        Option::<T>::deserialize(d).map(Some)
    }
}

/// Task states, the old ones included (logs from older clients still carry them).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskState {
    Todo,
    Doing,
    Review,
    Landing,
    Done,
    /// Older clients only.
    Blocked,
    /// Older clients only.
    Cancelled,
}

impl TaskState {
    /// Whether this build still writes it.
    pub fn current(self) -> bool {
        !matches!(self, TaskState::Blocked | TaskState::Cancelled)
    }
}

/// `"approved"` or `"rejected"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Approved,
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpecVerdict {
    Accepted,
    Back,
    Dropped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Power {
    #[serde(rename = "addsAgents")]
    AddsAgents,
    #[serde(rename = "answersDecisions")]
    AnswersDecisions,
    #[serde(rename = "managesAgents")]
    ManagesAgents,
}

/// `POWERS`, in order.
pub const POWERS: [Power; 3] = [
    Power::AddsAgents,
    Power::AnswersDecisions,
    Power::ManagesAgents,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Color {
    Red,
    Orange,
    Yellow,
    Green,
    Teal,
    Blue,
    Indigo,
    Violet,
    Pink,
    Brown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Merger {
    Agents,
    People,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MergeMethod {
    Merge,
    Squash,
    Rebase,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WakeGot {
    Delivered,
    Read,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WakeSeen {
    None,
    Attempted,
    Delivered,
    Read,
}

/// A landing: `merge`, `release:tag`, `release:npm:<pkg>@<version>`, `run` or `none`.
pub type Landing = String;

/// `isLanding`.
pub fn is_landing(x: &str) -> bool {
    if matches!(x, "merge" | "release:tag" | "run" | "none") {
        return true;
    }
    let Some(rest) = x.strip_prefix("release:npm:") else {
        return false;
    };
    // (@scope/)?name@\S+
    let name_ok = |s: &str| {
        let mut c = s.chars();
        c.next()
            .is_some_and(|f| f.is_ascii_lowercase() || f.is_ascii_digit())
            && c.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '.' || ch == '-')
    };
    let (pkg, version) = match rest.strip_prefix('@') {
        Some(scoped) => {
            let Some((scope, after)) = scoped.split_once('/') else {
                return false;
            };
            let Some((name, version)) = after.split_once('@') else {
                return false;
            };
            if !name_ok(scope) || !name_ok(name) {
                return false;
            }
            (name, version)
        }
        None => {
            let Some((name, version)) = rest.split_once('@') else {
                return false;
            };
            (name, version)
        }
    };
    name_ok(pkg) && !version.is_empty() && !version.chars().any(char::is_whitespace)
}

/// `hasLanding`.
pub fn has_landing(then: Option<&str>) -> bool {
    then.is_some_and(|t| t != "none")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IssueRef {
    pub repo: String,
    pub number: u64,
}

/// How a step finishes on its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum StepDetector {
    #[serde(rename = "pr-merged")]
    PrMerged,
    #[serde(rename = "answered")]
    Answered { ask: u64 },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StepWaitSpec {
    pub reason: String,
    pub ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepRunSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub expected: u64,
}

/// One landing step as a task or the channel names it (steps.ts).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StepSpec {
    pub words: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detector: Option<StepDetector>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait: Option<StepWaitSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<StepRunSpec>,
}

/// A change to a task's landing steps.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum StepEdit {
    Add {
        step: StepSpec,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before: Option<String>,
    },
    Remove {
        id: String,
    },
    Move {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before: Option<String>,
    },
    By {
        id: String,
        by: Option<String>,
    },
    Skip {
        id: String,
        why: String,
    },
    Wait {
        id: String,
        reason: String,
        ms: u64,
    },
    Hold {
        id: String,
        reason: String,
    },
    Unhold {
        id: String,
    },
    Run {
        id: String,
        run: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected: Option<u64>,
    },
}

/// What a check or a landing points at (checks.ts).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CheckArtifact {
    Pr { repo: String, pr: u64, sha: String },
    Run { id: String },
    Npm { pkg: String, version: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CheckPhase {
    PreShip,
    Post,
}

/// A check a person is asked to make (checks.ts).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckAsk {
    pub phase: CheckPhase,
    pub decider: String,
    pub artifact: CheckArtifact,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotBase {
    pub name: String,
    pub ahead: u64,
    pub behind: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeptEvidence {
    pub head: String,
    pub approved: String,
    pub how: KeptHow,
    pub repo: String,
    #[serde(rename = "ref")]
    pub ref_: String,
    pub tip: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum KeptHow {
    SameTree,
    CleanMerge,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Proof {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunRef {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct RoomMember {
    pub name: String,
    pub pk: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForkedFrom {
    pub room: String,
    pub at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedBox {
    pub iv: String,
    pub ct: String,
}

/// A person's face (`MemberPicture`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Picture {
    pub mime: String,
    pub data: String,
}

/// An agent's persona as the owner sets it (personality.ts, without id and glyph).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Persona {
    pub name: String,
    pub role: String,
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_people: Option<bool>,
    pub areas: Vec<String>,
    pub instructions: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckpointDaily {
    pub at: String,
    pub tz: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckpointOwed {
    pub agent: String,
    pub tasks: Vec<u64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub lead: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeepAgent {
    pub pk: String,
    pub vouch: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceKeep {
    pub device: String,
    pub agents: Vec<KeepAgent>,
}

/// One GitHub happening the owner's app relays (`GithubNote`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GithubNote {
    pub event: String,
    pub repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u64>,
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
    pub at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub happened: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started: Option<u64>,
}

/// `GITHUB_SYNCED`: the action of a note that only says a list was synced.
pub const GITHUB_SYNCED: &str = "synced";

impl GithubNote {
    /// `isRunning`: a check or workflow run with no conclusion yet.
    pub fn is_running(&self) -> bool {
        (self.event == "check_run" || self.event == "workflow_run") && self.conclusion.is_none()
    }
}

/// A coordination event. Serialized with its op as `"op"`, fields in camelCase.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", remote = "Self")]
pub enum Event {
    #[serde(rename = "hello")]
    Hello {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        about: Option<String>,
    },
    /// A task. Older clients may also carry `after` and `handoff`; they're kept in `older`.
    #[serde(rename = "task.add")]
    TaskAdd {
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        owner: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        review: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        issue: Option<IssueRef>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        then: Option<Landing>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        steps: Option<Vec<StepSpec>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lander: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        needs: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff: Option<Value>,
    },
    #[serde(rename = "task.claim")]
    TaskClaim { task: u64 },
    #[serde(rename = "task.update", rename_all = "camelCase")]
    TaskUpdate {
        task: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<TaskState>,
        #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
        owner: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
        review: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "is_false")]
        claim: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        verdict: Option<Verdict>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        round: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        at: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        /// Only ever `"review"`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        body: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        proof: Option<Proof>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run: Option<RunRef>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        areas: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        needs: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "is_false")]
        checkpoint: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        then: Option<Landing>,
        #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
        lander: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        close: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        runs: Option<Vec<u64>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kept: Option<KeptEvidence>,
    },
    #[serde(rename = "task.first")]
    TaskFirst { task: u64 },
    #[serde(rename = "task.nudge")]
    TaskNudge {
        task: u64,
        mover: String,
        since: u64,
        /// 0 to 3.
        step: u8,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        day: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wake: Option<WakeSeen>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        waited: Option<String>,
    },
    #[serde(rename = "task.wait")]
    TaskWait {
        task: u64,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        until: Option<u64>,
    },
    #[serde(rename = "task.wait.end")]
    TaskWaitEnd { task: u64 },
    #[serde(rename = "task.wake")]
    TaskWake {
        task: u64,
        mover: String,
        since: u64,
        got: WakeGot,
    },
    #[serde(rename = "task.snapshot")]
    TaskSnapshot {
        task: u64,
        path: String,
        branch: Option<String>,
        head: String,
        subject: String,
        dirty: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        more: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base: Option<SnapshotBase>,
    },
    /// A task landed: an artifact, or (with `step`) one of its landing steps.
    #[serde(rename = "task.landed")]
    TaskLanded {
        task: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        step: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        artifact: Option<CheckArtifact>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        link: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    #[serde(rename = "task.steps")]
    TaskSteps { task: u64, edit: StepEdit },
    #[serde(rename = "task.delete")]
    TaskDelete {
        task: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        why: Option<String>,
    },
    /// What a member is and has, said by itself (`Card`).
    #[serde(rename = "card")]
    Card {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        os: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        arch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        harness: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cpu: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        memory: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tools: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repo: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fresh: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session: Option<String>,
        /// Fields this build doesn't know; the fold keeps a card as said.
        #[serde(flatten)]
        rest: Map<String, Value>,
    },
    /// Claims are gone; older clients still send these and they fold to nothing.
    #[serde(rename = "claim")]
    Claim {
        paths: Vec<String>,
        #[serde(serialize_with = "serialize_num")]
        ttl: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        checkout: Option<String>,
    },
    #[serde(rename = "release")]
    Release {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        paths: Option<Vec<String>>,
    },
    #[serde(rename = "fact.set")]
    FactSet {
        key: String,
        value: String,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            serialize_with = "some_num"
        )]
        ttl: Option<f64>,
    },
    #[serde(rename = "fact.del")]
    FactDel { key: String },
    #[serde(rename = "lease.take")]
    LeaseTake {
        name: String,
        ttl: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task: Option<u64>,
    },
    #[serde(rename = "lease.free")]
    LeaseFree { name: String },
    #[serde(rename = "role.set")]
    RoleSet {
        member: String,
        role: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
        about: Option<Option<String>>,
    },
    #[serde(rename = "role.refuse")]
    RoleRefuse { member: String },
    /// Use [`Event::power_change`] to read it: older events carry only `managesAgents`.
    #[serde(rename = "power.set", rename_all = "camelCase")]
    PowerSet {
        member: String,
        pk: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        power: Option<Power>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        on: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        manages_agents: Option<bool>,
        was: bool,
    },
    #[serde(rename = "seat.reclaim")]
    SeatReclaim {
        member: String,
        from: String,
        to: String,
    },
    #[serde(rename = "color.set")]
    ColorSet {
        member: String,
        color: Option<Color>,
    },
    #[serde(rename = "picture.set")]
    PictureSet {
        member: String,
        picture: Option<Picture>,
    },
    #[serde(rename = "scope.set", rename_all = "camelCase")]
    ScopeSet {
        member: String,
        pk: String,
        scopes: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lead: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        was_lead: Option<bool>,
        #[serde(default, skip_serializing_if = "is_false")]
        keep_lead: bool,
        #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
        persona: Option<Option<Persona>>,
    },
    /// Coordinator-only mode is gone; older logs still carry these and they fold to nothing.
    #[serde(rename = "mode.set", rename_all = "camelCase")]
    ModeSet {
        coordinator_only: bool,
        strict: bool,
    },
    #[serde(rename = "room.create", rename_all = "camelCase")]
    RoomCreate {
        id: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        members: Option<Vec<RoomMember>>,
        #[serde(default, skip_serializing_if = "is_false")]
        dm: bool,
        #[serde(default, rename = "self", skip_serializing_if = "is_false")]
        self_: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        forked_from: Option<Value>,
    },
    #[serde(rename = "room.members")]
    RoomMembers {
        id: String,
        name: String,
        members: Vec<RoomMember>,
        #[serde(default, skip_serializing_if = "is_false")]
        dm: bool,
        #[serde(default, rename = "self", skip_serializing_if = "is_false")]
        self_: bool,
    },
    #[serde(rename = "room.seal")]
    RoomSeal {
        id: String,
        n: u64,
        keys: Vec<String>,
        meta: SealedBox,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        proof: Option<String>,
    },
    #[serde(rename = "room.msg")]
    RoomMsg {
        room: String,
        n: u64,
        iv: String,
        ct: String,
    },
    #[serde(rename = "room.rename")]
    RoomRename { id: String, name: String },
    #[serde(rename = "room.leave")]
    RoomLeave { id: String },
    #[serde(rename = "doc.open")]
    DocOpen { thread: String, th: String },
    #[serde(rename = "turn")]
    Turn {
        session: String,
        at: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        commit: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ok: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        harness: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            serialize_with = "some_num"
        )]
        cost: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tokens: Option<u64>,
    },
    #[serde(rename = "charter.set")]
    CharterSet { text: Option<String> },
    #[serde(rename = "compact.propose")]
    CompactPropose { summary: String, through: u64 },
    #[serde(rename = "compact")]
    Compact {
        summary: String,
        through: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        proposal: Option<u64>,
    },
    #[serde(rename = "repos.set")]
    ReposSet { repos: Vec<String> },
    #[serde(rename = "github")]
    Github { items: Vec<GithubNote> },
    #[serde(rename = "github.rules")]
    GithubRules {
        repo: String,
        branch: String,
        required: Vec<String>,
        merge: Vec<MergeMethod>,
    },
    #[serde(rename = "github.release")]
    GithubRelease {
        repo: String,
        tag: String,
        at: u64,
        shas: Vec<String>,
        prs: Vec<u64>,
        #[serde(default, skip_serializing_if = "is_false")]
        gone: bool,
    },
    #[serde(rename = "hold.set")]
    HoldSet {
        on: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    #[serde(rename = "voice.set")]
    VoiceSet { on: bool },
    #[serde(rename = "github.write.set")]
    GithubWriteSet { on: bool },
    #[serde(rename = "branch.prefix.set")]
    BranchPrefixSet { prefix: Option<String> },
    #[serde(rename = "quiet.set")]
    QuietSet { minutes: u64 },
    #[serde(rename = "landing.set")]
    LandingSet {
        then: Option<Landing>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        steps: Option<Vec<StepSpec>>,
    },
    #[serde(rename = "merges.set")]
    MergesSet { by: Merger },
    #[serde(rename = "review.reset.set")]
    ReviewResetSet { on: bool },
    #[serde(rename = "asks.tap.set")]
    AsksTapSet { on: bool },
    #[serde(rename = "main.lead.set")]
    MainLeadSet { on: bool },
    #[serde(rename = "checkpoint.daily.set")]
    CheckpointDailySet { daily: Option<CheckpointDaily> },
    #[serde(rename = "checkpoint.ask")]
    CheckpointAsk {
        asks: Vec<CheckpointOwed>,
        unreachable: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        occurrence: Option<String>,
    },
    #[serde(rename = "review.reset.waive")]
    ReviewResetWaive { member: String, waived: bool },
    #[serde(rename = "ask.name")]
    AskName { ask: u64, name: Option<String> },
    #[serde(rename = "ask.close")]
    AskClose {
        ask: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        why: Option<String>,
    },
    /// Device links are signed records checked by devices.ts; they stay JSON here.
    #[serde(rename = "devices")]
    Devices {
        links: Vec<Map<String, Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        keep: Option<DeviceKeep>,
    },
    #[serde(rename = "react")]
    React { seq: u64, emoji: Option<String> },
    #[serde(rename = "msg.edit")]
    MsgEdit { seq: u64, body: String },
    #[serde(rename = "msg.delete")]
    MsgDelete { seq: u64 },
    #[serde(rename = "member.gone")]
    MemberGone {
        member: String,
        pk: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        why: Option<String>,
    },
    #[serde(rename = "member.back")]
    MemberBack { member: String, pk: String },
    #[serde(rename = "nickname.set")]
    NicknameSet {
        member: String,
        pk: String,
        nickname: Option<String>,
    },
    #[serde(rename = "spec.set")]
    SpecSet {
        ask: u64,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        v: Option<u64>,
    },
    #[serde(rename = "spec.approve")]
    SpecApprove { ask: u64, v: u64 },
    #[serde(rename = "spec.ready")]
    SpecReady { ask: u64, v: u64 },
    #[serde(rename = "spec.unready")]
    SpecUnready { ask: u64, v: u64 },
    #[serde(rename = "spec.result")]
    SpecResult {
        ask: u64,
        verdict: SpecVerdict,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    #[serde(rename = "spec.delete")]
    SpecDelete {
        ask: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        why: Option<String>,
    },
    #[serde(rename = "specs.only.set")]
    SpecsOnlySet { on: bool },
    #[serde(rename = "lead.standby")]
    LeadStandby { name: String, on: bool },
    #[serde(rename = "lead.duty")]
    LeadDuty {
        to: String,
        from: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        checkpoint: Option<String>,
    },
    /// An op this build doesn't know (`NewerEvent`): its fields, `op` included, as sent.
    #[serde(skip)]
    Unknown(Map<String, Value>),
}

/// Every op this build reads, in the order protocol.ts lists them.
pub const KNOWN_OPS: &[&str] = &[
    "hello",
    "task.add",
    "task.claim",
    "task.update",
    "task.first",
    "task.nudge",
    "task.wait",
    "task.wait.end",
    "task.wake",
    "task.snapshot",
    "task.landed",
    "task.steps",
    "task.delete",
    "card",
    "claim",
    "release",
    "fact.set",
    "fact.del",
    "lease.take",
    "lease.free",
    "role.set",
    "role.refuse",
    "power.set",
    "seat.reclaim",
    "color.set",
    "picture.set",
    "scope.set",
    "mode.set",
    "room.create",
    "room.members",
    "room.seal",
    "room.msg",
    "room.rename",
    "room.leave",
    "doc.open",
    "turn",
    "charter.set",
    "compact.propose",
    "compact",
    "repos.set",
    "github",
    "github.rules",
    "github.release",
    "hold.set",
    "voice.set",
    "github.write.set",
    "branch.prefix.set",
    "quiet.set",
    "landing.set",
    "merges.set",
    "review.reset.set",
    "asks.tap.set",
    "main.lead.set",
    "checkpoint.daily.set",
    "checkpoint.ask",
    "review.reset.waive",
    "ask.name",
    "ask.close",
    "devices",
    "react",
    "msg.edit",
    "msg.delete",
    "member.gone",
    "member.back",
    "nickname.set",
    "spec.set",
    "spec.approve",
    "spec.ready",
    "spec.unready",
    "spec.result",
    "spec.delete",
    "specs.only.set",
    "lead.standby",
    "lead.duty",
];

/// `knownOp`.
pub fn known_op(op: &str) -> bool {
    KNOWN_OPS.contains(&op)
}

/// What a newer op must look like to be read as one (`NEWER_OP_RE`, at most 40 characters).
pub fn newer_op_ok(op: &str) -> bool {
    op.len() <= 40
        && op.split(['.', '-']).enumerate().all(|(i, part)| {
            let mut c = part.chars();
            match c.next() {
                Some(f) if i == 0 => {
                    f.is_ascii_lowercase()
                        && c.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
                }
                Some(f) => {
                    (f.is_ascii_lowercase() || f.is_ascii_digit())
                        && c.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
                }
                None => false,
            }
        })
}

impl Serialize for Event {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Event::Unknown(fields) => fields.serialize(s),
            known => Event::serialize(known, s),
        }
    }
}

impl<'de> Deserialize<'de> for Event {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Event, D::Error> {
        let fields = Map::<String, Value>::deserialize(d)?;
        let Some(Value::String(op)) = fields.get("op") else {
            return Err(D::Error::custom("an event names its op"));
        };
        if !known_op(op) {
            if !newer_op_ok(op) {
                return Err(D::Error::custom(format!("{op:?} is not an op")));
            }
            return Ok(Event::Unknown(fields));
        }
        Event::deserialize(Value::Object(fields)).map_err(D::Error::custom)
    }
}

impl Event {
    /// The op, as on the wire.
    pub fn op(&self) -> &str {
        match self {
            Event::Unknown(fields) => fields.get("op").and_then(Value::as_str).unwrap_or(""),
            Event::Hello { .. } => "hello",
            Event::TaskAdd { .. } => "task.add",
            Event::TaskClaim { .. } => "task.claim",
            Event::TaskUpdate { .. } => "task.update",
            Event::TaskFirst { .. } => "task.first",
            Event::TaskNudge { .. } => "task.nudge",
            Event::TaskWait { .. } => "task.wait",
            Event::TaskWaitEnd { .. } => "task.wait.end",
            Event::TaskWake { .. } => "task.wake",
            Event::TaskSnapshot { .. } => "task.snapshot",
            Event::TaskLanded { .. } => "task.landed",
            Event::TaskSteps { .. } => "task.steps",
            Event::TaskDelete { .. } => "task.delete",
            Event::Card { .. } => "card",
            Event::Claim { .. } => "claim",
            Event::Release { .. } => "release",
            Event::FactSet { .. } => "fact.set",
            Event::FactDel { .. } => "fact.del",
            Event::LeaseTake { .. } => "lease.take",
            Event::LeaseFree { .. } => "lease.free",
            Event::RoleSet { .. } => "role.set",
            Event::RoleRefuse { .. } => "role.refuse",
            Event::PowerSet { .. } => "power.set",
            Event::SeatReclaim { .. } => "seat.reclaim",
            Event::ColorSet { .. } => "color.set",
            Event::PictureSet { .. } => "picture.set",
            Event::ScopeSet { .. } => "scope.set",
            Event::ModeSet { .. } => "mode.set",
            Event::RoomCreate { .. } => "room.create",
            Event::RoomMembers { .. } => "room.members",
            Event::RoomSeal { .. } => "room.seal",
            Event::RoomMsg { .. } => "room.msg",
            Event::RoomRename { .. } => "room.rename",
            Event::RoomLeave { .. } => "room.leave",
            Event::DocOpen { .. } => "doc.open",
            Event::Turn { .. } => "turn",
            Event::CharterSet { .. } => "charter.set",
            Event::CompactPropose { .. } => "compact.propose",
            Event::Compact { .. } => "compact",
            Event::ReposSet { .. } => "repos.set",
            Event::Github { .. } => "github",
            Event::GithubRules { .. } => "github.rules",
            Event::GithubRelease { .. } => "github.release",
            Event::HoldSet { .. } => "hold.set",
            Event::VoiceSet { .. } => "voice.set",
            Event::GithubWriteSet { .. } => "github.write.set",
            Event::BranchPrefixSet { .. } => "branch.prefix.set",
            Event::QuietSet { .. } => "quiet.set",
            Event::LandingSet { .. } => "landing.set",
            Event::MergesSet { .. } => "merges.set",
            Event::ReviewResetSet { .. } => "review.reset.set",
            Event::AsksTapSet { .. } => "asks.tap.set",
            Event::MainLeadSet { .. } => "main.lead.set",
            Event::CheckpointDailySet { .. } => "checkpoint.daily.set",
            Event::CheckpointAsk { .. } => "checkpoint.ask",
            Event::ReviewResetWaive { .. } => "review.reset.waive",
            Event::AskName { .. } => "ask.name",
            Event::AskClose { .. } => "ask.close",
            Event::Devices { .. } => "devices",
            Event::React { .. } => "react",
            Event::MsgEdit { .. } => "msg.edit",
            Event::MsgDelete { .. } => "msg.delete",
            Event::MemberGone { .. } => "member.gone",
            Event::MemberBack { .. } => "member.back",
            Event::NicknameSet { .. } => "nickname.set",
            Event::SpecSet { .. } => "spec.set",
            Event::SpecApprove { .. } => "spec.approve",
            Event::SpecReady { .. } => "spec.ready",
            Event::SpecUnready { .. } => "spec.unready",
            Event::SpecResult { .. } => "spec.result",
            Event::SpecDelete { .. } => "spec.delete",
            Event::SpecsOnlySet { .. } => "specs.only.set",
            Event::LeadStandby { .. } => "lead.standby",
            Event::LeadDuty { .. } => "lead.duty",
        }
    }

    /// Whether this build knows the op (`isEvent`).
    pub fn is_known(&self) -> bool {
        !matches!(self, Event::Unknown(_))
    }

    /// `powerChange`: which power a `power.set` turns on or off (older events say only `managesAgents`).
    pub fn power_change(&self) -> Option<(Power, bool)> {
        match self {
            Event::PowerSet {
                power,
                on,
                manages_agents,
                ..
            } => Some((
                power.unwrap_or(Power::ManagesAgents),
                on.unwrap_or(manages_agents.unwrap_or(false)),
            )),
            _ => None,
        }
    }
}
