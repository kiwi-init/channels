//! Channel state as the fold builds it. Port of `packages/core/src/state/types.ts`
//! and the record types it names from other modules.
//!
//! JSON shape matches the TypeScript vectors writer (`vectors/state-json.ts`):
//! camelCase fields, absent optionals left out, `Map` as entries, `Set` as arrays.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::serde_util::{OMap, OSet, is_false};
use crate::task_place::TaskPlace;
use crate::wire::{
    Card, CheckpointOwed, Color, ForkedFrom, IssueRef, KeptHow, Landing, MemberPicture, Message,
    Power, RoomMember, RoomMeta, RoomSeal, SpecVerdict, TaskState, Trust, Verdict,
};

pub use crate::checkpoint_schedule::CheckpointDaily;

// ---- scopes.ts ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Post,
    Ask,
    Tasks,
    Facts,
}

pub const SCOPES: [Scope; 4] = [Scope::Post, Scope::Ask, Scope::Tasks, Scope::Facts];

// ---- personality.ts ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Role {
    Builder,
    Reviewer,
    BugHunter,
    Explorer,
    Releaser,
    Lead,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Capability {
    Write,
    Tasks,
    Prs,
    Merge,
    Review,
    Release,
    Assign,
    Notes,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Persona {
    pub name: String,
    pub role: Role,
    pub capabilities: Vec<Capability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_people: Option<bool>,
    pub areas: Vec<String>,
    pub instructions: String,
}

// ---- membership.ts ----

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Runs {
    pub harness: String,
    pub model: String,
}

// ---- steps.ts ----

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum StepDetector {
    PrMerged,
    Answered { ask: i64 },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepWaitSpec {
    pub reason: String,
    pub ms: i64,
    /// Not part of a spec, but `mintSteps` spreads a spec as given, so one that
    /// carries it keeps it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepRunSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub expected: i64,
    /// Not part of a spec, but `mintSteps` spreads a spec as given, so one that
    /// carries it keeps it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "how", rename_all = "lowercase")]
pub enum StepEnd {
    Said {
        by: String,
        seq: i64,
        ts: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        link: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    Detected {
        by: String,
        seq: i64,
        ts: i64,
        saw: String,
    },
    Skipped {
        by: String,
        seq: i64,
        ts: i64,
        why: String,
    },
    Landed {
        by: String,
        seq: i64,
        ts: i64,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepSeen {
    pub seq: i64,
    pub by: String,
    pub saw: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum StepWait {
    Timed {
        reason: String,
        ms: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        until: Option<i64>,
    },
    Hold {
        reason: String,
        by: String,
        seq: i64,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum StepProgress {
    Open {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seen: Option<StepSeen>,
    },
    Ended {
        end: StepEnd,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepRun {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub expected: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<i64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepHoldTimes {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StepFrom {
    Then,
    Check,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LandingStep {
    pub id: String,
    pub words: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detector: Option<StepDetector>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait: Option<StepWait>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<StepRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold: Option<StepHoldTimes>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<StepFrom>,
    pub progress: StepProgress,
}

// ---- task-snapshot.ts ----

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotBase {
    pub name: String,
    pub ahead: i64,
    pub behind: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskSnapshot {
    pub path: String,
    pub branch: Option<String>,
    pub head: String,
    pub subject: String,
    pub dirty: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<SnapshotBase>,
    pub seq: i64,
    pub by: String,
    pub ts: i64,
}

// ---- state/github.ts ----

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunAttempt {
    pub run: i64,
    pub attempt: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubCheck {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<i64>,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempts: Option<Vec<RunAttempt>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrState {
    Open,
    Closed,
    Merged,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubPr {
    pub repo: String,
    pub number: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub state: PrState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<i64>,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub happened: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_at: Option<i64>,
    pub seq: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IssueState {
    Open,
    Closed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GithubIssue {
    pub repo: String,
    pub number: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub state: IssueState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub happened: Option<i64>,
    pub seq: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MergeMethod {
    Merge,
    Squash,
    Rebase,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GithubRules {
    pub repo: String,
    pub branch: String,
    pub required: Vec<String>,
    pub merge: Vec<MergeMethod>,
    pub seq: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GithubRelease {
    pub repo: String,
    pub tag: String,
    pub at: i64,
    pub shas: Vec<String>,
    pub prs: Vec<i64>,
    pub seq: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GithubRun {
    pub repo: String,
    pub run: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub started: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MergedBefore {
    pub repo: String,
    pub numbers: Vec<i64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubState {
    pub prs: OMap<String, GithubPr>,
    #[serde(default, skip_serializing_if = "indexmap::IndexSet::is_empty")]
    pub merged_before: OSet<String>,
    pub checks: OMap<String, OMap<String, GithubCheck>>,
    pub issues: OMap<String, GithubIssue>,
    pub rules: OMap<String, GithubRules>,
    pub releases: OMap<String, Vec<GithubRelease>>,
    pub runs: OMap<String, GithubRun>,
    pub runs_since: Option<i64>,
    pub runs_forgotten: Option<i64>,
}

// ---- state/checks.ts ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CheckPhase {
    PreShip,
    Post,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckAnswer {
    pub choice: String,
    pub pass: bool,
    pub by: String,
    pub seq: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckState {
    pub seq: i64,
    pub by: String,
    pub phase: CheckPhase,
    pub decider: String,
    pub choices: Vec<String>,
    pub holds: Vec<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<CheckAnswer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<Vec<CheckAnswer>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<i64>,
}

// ---- state/types.ts ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemberKind {
    Human,
    Agent,
    Computer,
}

impl MemberKind {
    pub fn as_str(self) -> &'static str {
        match self {
            MemberKind::Human => "human",
            MemberKind::Agent => "agent",
            MemberKind::Computer => "computer",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sponsor {
    pub user: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnMark {
    pub session: String,
    pub at: i64,
    pub seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ok: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ResetMark {
    Waived,
    Needs { verdict: i64, session: String },
}

/// A card as the fold keeps it: what the member said, and when.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HeldCard {
    #[serde(flatten)]
    pub card: Card,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<MemberKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sponsor: Option<Sponsor>,
    pub pk: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<Color>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<MemberPicture>,
    pub scopes: Vec<Scope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<HeldCard>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runs: Option<Runs>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona: Option<Persona>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adds_agents: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers_decisions: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manages_agents: Option<bool>,
    pub owner: bool,
    pub joined: i64,
    pub active: bool,
    pub last_seen: i64,
    pub messages: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ops: Option<OMapStr<i64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset: Option<ResetMark>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<TurnMark>,
    /// FoldMember extras.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<String>,
}

/// A `Record<string, T>`: a plain JSON object, insertion-ordered.
pub type OMapStr<T> = indexmap::IndexMap<String, T>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Nickname {
    pub seq: i64,
    pub nickname: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskNote {
    pub seq: i64,
    pub by: String,
    pub ts: i64,
    pub text: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub checkpoint: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub assign: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskProof {
    pub seq: i64,
    pub by: String,
    pub ts: i64,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum RoundResult {
    Open,
    Approved {
        by: String,
        seq: i64,
        ts: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rts: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        runs: Option<Vec<i64>>,
    },
    Rejected {
        by: String,
        seq: i64,
        ts: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rts: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        runs: Option<Vec<i64>>,
    },
    Withdrawn {
        seq: i64,
    },
}

impl RoundResult {
    /// The verdict, when the round has one.
    pub fn verdict(&self) -> Option<Verdict> {
        match self {
            RoundResult::Approved { .. } => Some(Verdict::Approved),
            RoundResult::Rejected { .. } => Some(Verdict::Rejected),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeptHead {
    pub head: String,
    pub approved: String,
    pub how: KeptHow,
    pub repo: String,
    #[serde(rename = "ref")]
    pub ref_: String,
    pub tip: String,
    pub seq: i64,
    pub by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rts: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewRound {
    pub n: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub by: String,
    pub seq: i64,
    pub ts: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rts: Option<i64>,
    pub result: RoundResult,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kept: Option<Vec<KeptHead>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepQuestion {
    pub seq: i64,
    pub from: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub esc: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<Vec<String>>,
    pub choices: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Woke {
    pub since: i64,
    pub seq: i64,
    pub by: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read: Option<i64>,
}

/// `[name, seq, at, step?]`
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClockAct {
    pub name: String,
    pub seq: i64,
    pub at: i64,
    pub step: Option<u8>,
}

impl Serialize for ClockAct {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self.step {
            Some(step) => (&self.name, self.seq, self.at, step).serialize(s),
            None => (&self.name, self.seq, self.at).serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for ClockAct {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let v: Vec<Value> = Vec::deserialize(d)?;
        let bad = || serde::de::Error::custom("clock act");
        Ok(ClockAct {
            name: v
                .first()
                .and_then(Value::as_str)
                .ok_or_else(bad)?
                .to_owned(),
            seq: v.get(1).and_then(Value::as_i64).ok_or_else(bad)?,
            at: v.get(2).and_then(Value::as_i64).ok_or_else(bad)?,
            step: v.get(3).and_then(Value::as_u64).map(|s| s as u8),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskClock {
    pub key: String,
    pub seq: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub day: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acts: Option<Vec<ClockAct>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub woke: Option<Woke>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskRun {
    pub id: String,
    pub seq: i64,
    pub by: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandedOff {
    pub seq: i64,
    pub from: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskWait {
    pub reason: String,
    pub by: String,
    pub seq: i64,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: i64,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub state: TaskState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    pub created_by: String,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_rts: Option<i64>,
    pub updated_at: i64,
    pub notes: Vec<TaskNote>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proof: Option<Vec<TaskProof>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<TaskRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_with: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<LandingStep>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lander: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<IssueRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub areas: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<Vec<i64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub touched: Option<OMapStr<i64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clock: Option<TaskClock>,
    pub worked_by: Vec<String>,
    pub rounds: Vec<ReviewRound>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub posters: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handed_off: Option<HandedOff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<TaskSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait: Option<TaskWait>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assigned: Option<Assigned>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub freed: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub past: Option<Vec<PastAssignment>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Assigned {
    pub seq: i64,
    pub since: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<TaskPlace>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PastAssignment {
    pub seq: i64,
    pub owner: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<TaskPlace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<TaskSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub late: Option<TaskSnapshot>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskHead {
    pub id: i64,
    pub by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pk: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub on_issue: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub words: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_by: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpecMark {
    pub seq: i64,
    pub by: String,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpecReady {
    pub seq: i64,
    pub by: String,
    pub at: i64,
    pub v: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpecApproved {
    pub seq: i64,
    pub by: String,
    pub at: i64,
    pub v: i64,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpecResult {
    pub seq: i64,
    pub by: String,
    pub at: i64,
    pub verdict: SpecVerdict,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub auto: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpecBack {
    pub seq: i64,
    pub by: String,
    pub at: i64,
    pub note: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpecComment {
    pub seq: i64,
    pub by: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Spec {
    pub ask: i64,
    pub text: String,
    pub v: i64,
    pub by: String,
    pub at: i64,
    pub started: SpecMark,
    pub edits: i64,
    pub editors: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready: Option<SpecReady>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved: Option<SpecApproved>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<SpecResult>,
    pub backs: Vec<SpecBack>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comments: Option<Vec<SpecComment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changes: Option<Vec<i64>>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "wordsAt")]
    pub words_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    #[serde(default, skip_serializing_if = "is_false", rename = "titleOnly")]
    pub title_only: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Edit {
    pub body: String,
    pub at: i64,
    pub seq: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reaction {
    pub emoji: String,
    pub seq: i64,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseWaiter {
    pub name: String,
    pub ttl: i64,
    pub joined: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Lease {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holder: Option<String>,
    pub since: i64,
    pub until: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub queue: Vec<LeaseWaiter>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckpointAsk {
    pub seq: i64,
    pub at: i64,
    pub by: String,
    pub asks: Vec<CheckpointOwed>,
    pub unreachable: Vec<String>,
    pub occurrence: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fact {
    pub key: String,
    pub value: String,
    pub by: String,
    pub ts: i64,
    pub seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires: Option<i64>,
}

impl crate::schedules::FactLike for Fact {
    fn value(&self) -> &str {
        &self.value
    }
    fn ts(&self) -> Option<i64> {
        Some(self.ts)
    }
    fn by(&self) -> Option<&str> {
        Some(&self.by)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Place {
    Main,
    Task { task: i64 },
    Dm { with: [String; 2] },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlaceSummary {
    pub place: Place,
    pub last: i64,
    pub count: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScopeSet {
    pub seq: i64,
    pub scopes: Vec<Scope>,
    /// `undefined` (absent), `null` (cleared) or a persona.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub persona: Option<Option<Persona>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoleSet {
    pub seq: i64,
    pub role: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub about: Option<Option<String>>,
}

/// `field?: T | null`: absent, null and a value are three different things.
pub mod double_option {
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Compact {
    pub summary: String,
    pub through: i64,
    pub by: String,
    pub at: i64,
    pub seq: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Charter {
    pub text: String,
    pub by: String,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hold {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub by: String,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Room {
    pub id: String,
    pub name: String,
    pub created_by: Option<String>,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub posters: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<RoomMember>>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub dm: bool,
    #[serde(default, skip_serializing_if = "is_false", rename = "self")]
    pub self_: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spec: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<ForkedFrom>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretRoom {
    pub n: i64,
    pub seals: Vec<RoomSeal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<RoomMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leaving: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Duty {
    pub lead: String,
    pub since: i64,
    pub by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pk: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeadCheckpoint {
    pub text: String,
    pub by: String,
    pub seq: i64,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DutyNote {
    Answer {
        ask: i64,
        by: String,
        seq: i64,
        said: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        room: Option<String>,
    },
    Hold {
        task: i64,
        step: String,
        by: String,
        seq: i64,
        reason: String,
    },
    Unhold {
        task: i64,
        step: String,
        by: String,
        seq: i64,
    },
    Ticked {
        ask: i64,
        boxes: i64,
        seq: i64,
    },
    Closed {
        task: i64,
        title: String,
        seq: i64,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OffDuty {
    pub left: Vec<(String, i64)>,
    pub notes: Vec<DutyNote>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Standby {
    pub since: i64,
    pub by: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnswerMark {
    pub by: String,
    pub seq: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeadAsk {
    pub sent_to: String,
    pub from: String,
    pub plain: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<AnswerMark>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OwnedAnswer {
    pub by: String,
    pub seq: i64,
    pub to: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeadOwned {
    pub author: String,
    pub to: Vec<String>,
    pub esc: bool,
    pub plain: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<OwnedAnswer>,
}

/// Everything kiwi knows about one channel, folded from its messages.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelState {
    pub members: OMap<String, Member>,
    pub tasks: OMap<i64, Task>,
    pub facts: OMap<String, Fact>,
    pub docs: OMap<String, String>,
    pub leases: OMap<String, Lease>,
    pub trust: OMap<i64, Trust>,
    pub rejected: OMap<i64, String>,
    pub scope_sets: OMap<String, ScopeSet>,
    pub role_sets: OMap<String, RoleSet>,
    pub gone: OMap<String, i64>,
    pub nicknames: OMap<String, Nickname>,
    pub open_asks: Vec<Message>,
    pub ask_heads: OMap<i64, AskHead>,
    pub specs: OMap<i64, Spec>,
    pub specs_only: Option<i64>,
    pub duty: Option<Duty>,
    #[serde(default)]
    pub duty_seq: i64,
    pub checkpoint: Option<LeadCheckpoint>,
    pub off_duty: Option<OffDuty>,
    pub standbys: OMap<String, Standby>,
    pub home_lead: Option<String>,
    pub lead_asks: OMap<i64, LeadAsk>,
    pub lead_owned: OMap<i64, LeadOwned>,
    pub checks: OMap<i64, CheckState>,
    pub thread_of: OMap<i64, i64>,
    pub thread_people: OMap<i64, OSet<String>>,
    pub lead: Option<String>,
    pub rooms: OMap<String, Room>,
    pub secret: OMap<String, SecretRoom>,
    pub room_of: OMap<i64, String>,
    pub place_of: OMap<i64, Place>,
    pub places: OMap<String, PlaceSummary>,
    pub charter: Option<Charter>,
    pub repos: Vec<String>,
    pub github: GithubState,
    pub hold: Option<Hold>,
    pub github_write: Option<i64>,
    pub branch_prefix: Option<String>,
    pub quiet_ms: i64,
    pub review_reset: bool,
    pub numbered: Option<i64>,
    pub tap_to_answer: bool,
    pub main_lead_only: bool,
    pub checkpoint_daily: Option<CheckpointDaily>,
    pub checkpoint_asks: Vec<CheckpointAsk>,
    pub landing: Option<Landing>,
    pub landing_steps: Option<Vec<StepSpec>>,
    pub compact: Option<Compact>,
    pub compact_proposal: Option<Compact>,
    pub reactions: OMap<i64, OMap<String, Reaction>>,
    pub edits: OMap<i64, Edit>,
    pub older_edits: OMap<i64, i64>,
    pub chat_by: OMap<i64, String>,
    pub deleted: OMap<i64, i64>,
    pub head: i64,
}

/// Powers a member may hold, as a partial record.
pub type PowerFlags = OMapStr<bool>;

/// Keeps `Power` reachable from this module for callers matching on names.
pub fn power_name(p: Power) -> &'static str {
    match p {
        Power::AddsAgents => "addsAgents",
        Power::AnswersDecisions => "answersDecisions",
        Power::ManagesAgents => "managesAgents",
    }
}

// ---- fold inputs and the base a fold resumes from (state/types.ts) ----

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LaterScopes {
    pub scopes: Vec<Scope>,
    pub since: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LaterRole {
    pub role: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub about: Option<Option<String>>,
    pub since: i64,
}

/// One entry of `Roster`: a member's signed record as the fold reads it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterMember {
    pub name: String,
    pub pk: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<String>,
    pub owner: bool,
    pub at: i64,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<MemberKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sponsor: Option<Sponsor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<Color>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<Scope>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub later: Option<LaterScopes>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub later_role: Option<LaterRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runs: Option<Runs>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona: Option<Persona>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adds_agents: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers_decisions: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manages_agents: Option<bool>,
}

impl RosterMember {
    /// The power flag a record carries (`r[power]`).
    pub fn power(&self, p: Power) -> bool {
        match p {
            Power::AddsAgents => self.adds_agents,
            Power::AnswersDecisions => self.answers_decisions,
            Power::ManagesAgents => self.manages_agents,
        }
        .unwrap_or(false)
    }
}

pub type Roster = Vec<RosterMember>;

/// A member record as the client holds it once opened (`Member` in membership.ts, which
/// types.ts imports as `MemberRecord`): what `rosterOf` reads. Fields it doesn't read
/// (`person`, `from`, `device`, `readOnly`, `signedBy`…) ride in `rest`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberRecord {
    pub name: String,
    pub pk: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub xpk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<String>,
    pub owner: bool,
    pub at: i64,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<MemberKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sponsor: Option<Sponsor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<Color>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<Scope>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub later: Option<LaterScopes>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub later_role: Option<LaterRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runs: Option<Runs>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona: Option<Persona>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adds_agents: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers_decisions: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manages_agents: Option<bool>,
    /// The relay lists this key as a member, but there's no record the owner signed for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unverified: Option<bool>,
    #[serde(flatten)]
    pub rest: serde_json::Map<String, Value>,
}

/// `toRoster(m)`: a record as the fold reads it. Powers are kept only when given.
pub fn to_roster(m: &MemberRecord) -> RosterMember {
    let power = |p: Option<bool>| p.unwrap_or(false).then_some(true);
    RosterMember {
        name: m.name.clone(),
        pk: m.pk.clone(),
        role: m.role.clone(),
        about: m.about.clone(),
        owner: m.owner,
        at: m.at,
        active: m.active,
        kind: m.kind,
        display: m.display.clone(),
        sponsor: m.sponsor.clone(),
        color: m.color.clone(),
        scopes: m.scopes.clone(),
        later: m.later.clone(),
        later_role: m.later_role.clone(),
        runs: m.runs.clone(),
        persona: m.persona.clone(),
        adds_agents: power(m.adds_agents),
        answers_decisions: power(m.answers_decisions),
        manages_agents: power(m.manages_agents),
    }
}

/// `rosterOf(members)`: the roster a fold checks signatures against, from the records the
/// owner signed. A key the relay lists without a signed record (`unverified`) is left out.
pub fn roster_of(members: &[MemberRecord]) -> Roster {
    members
        .iter()
        .filter(|m| !m.unverified.unwrap_or(false))
        .map(to_roster)
        .collect()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FloorRoom {
    pub id: String,
    pub name: Value,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoomsFloor {
    pub list: Vec<FloorRoom>,
    pub since: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CharterFloor {
    pub text: Option<String>,
    pub since: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HoldFloor {
    pub on: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub since: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReposFloor {
    pub list: Vec<Value>,
    pub since: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GuardFloor {
    pub charter: Option<CharterFloor>,
    pub hold: Option<HoldFloor>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub repos: Option<Option<ReposFloor>>,
}

/// Whether a member leads by its persona: true, false, or "roster" (as its record says).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PersonaLead {
    Is(bool),
    Roster,
}

impl Serialize for PersonaLead {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            PersonaLead::Is(b) => s.serialize_bool(*b),
            PersonaLead::Roster => s.serialize_str("roster"),
        }
    }
}

impl<'de> Deserialize<'de> for PersonaLead {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        match Value::deserialize(d)? {
            Value::Bool(b) => Ok(PersonaLead::Is(b)),
            Value::String(s) if s == "roster" => Ok(PersonaLead::Roster),
            _ => Err(serde::de::Error::custom("persona lead")),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseMember {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<Color>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<MemberPicture>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<HeldCard>,
    pub last_seen: i64,
    pub messages: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ops: Option<OMapStr<i64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset: Option<ResetMark>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseGithub {
    pub prs: Vec<GithubPr>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub merged_before: Vec<MergedBefore>,
    pub checks: Vec<(String, Vec<GithubCheck>)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issues: Option<Vec<GithubIssue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<Vec<GithubRules>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub releases: Option<Vec<GithubRelease>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runs: Option<Vec<GithubRun>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub runs_since: Option<Option<i64>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub runs_forgotten: Option<Option<i64>>,
}

/// A task as a base keeps it; an older base may still carry `then` and `landed`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BaseTask {
    #[serde(flatten)]
    pub task: Task,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub then: Option<Landing>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub landed: Option<Value>,
}

/// `[id, seq]` from an older base, or `[id, seq, ts, key index]`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SentMark {
    pub id: String,
    pub seq: i64,
    pub ts: Option<i64>,
    pub key: Option<i64>,
}

impl Serialize for SentMark {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match (self.ts, self.key) {
            (Some(ts), Some(k)) => (&self.id, self.seq, ts, k).serialize(s),
            _ => (&self.id, self.seq).serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for SentMark {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let v: Vec<Value> = Vec::deserialize(d)?;
        let bad = || serde::de::Error::custom("sent mark");
        Ok(SentMark {
            id: v
                .first()
                .and_then(Value::as_str)
                .ok_or_else(bad)?
                .to_owned(),
            seq: v.get(1).and_then(Value::as_i64).ok_or_else(bad)?,
            ts: v.get(2).and_then(Value::as_i64),
            key: v.get(3).and_then(Value::as_i64),
        })
    }
}

/// `{ names, runs }`: chat authors packed as runs of sequence numbers.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Authors {
    pub names: Vec<String>,
    pub runs: Vec<i64>,
}

/// What a fold keeps so the next one resumes after `n` instead of from the start.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FoldBase {
    pub n: i64,
    pub members: Vec<BaseMember>,
    pub lead: Option<String>,
    pub charter: Option<Charter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repos: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github: Option<BaseGithub>,
    pub hold: Option<Hold>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub github_write: Option<Option<i64>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub branch_prefix: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiet_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_reset: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub numbered: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tap_to_answer: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_lead_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_daily: Option<CheckpointDaily>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_asks: Option<Vec<CheckpointAsk>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub landing: Option<Option<Landing>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub landing_steps: Option<Option<Vec<StepSpec>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passed_asks: Option<Vec<(i64, String)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_questions: Option<Vec<StepQuestion>>,
    pub compact: Option<Compact>,
    pub compact_proposal: Option<Compact>,
    pub scopes_by_key: Vec<(String, Vec<Scope>)>,
    pub scope_sets: Vec<(String, ScopeSet)>,
    pub role_sets: Vec<(String, RoleSet)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gone: Option<Vec<(String, i64)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nicknames: Option<Vec<(String, Nickname)>>,
    pub tasks: Vec<BaseTask>,
    pub facts: Vec<Fact>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs: Option<Vec<(String, String)>>,
    pub leases: Vec<Lease>,
    pub reactions: Vec<(i64, Vec<(String, Reaction)>)>,
    pub react_seqs: Vec<i64>,
    pub chat_by: Vec<(i64, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authors: Option<Value>,
    pub edits: Vec<(i64, Edit)>,
    pub deleted: Vec<(i64, i64)>,
    pub trust: Vec<(i64, Trust)>,
    pub rejected: Vec<(i64, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent: Option<Vec<SentMark>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_sent: Option<Vec<(i64, i64)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_keys: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_floors: Option<Vec<(String, i64)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hw: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub places_before: Option<Vec<(Place, i64, i64)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona_leads: Option<Vec<(String, PersonaLead)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_keys: Option<Vec<(String, PersonaLead)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub powers: Option<Vec<(String, PowerFlags)>>,
    pub asks: Vec<Message>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_heads: Option<Vec<AskHead>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub older_asks: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asked_by: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub specs: Option<Vec<Spec>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub specs_only: Option<Option<i64>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub duty: Option<Option<Duty>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub checkpoint: Option<Option<LeadCheckpoint>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "double_option"
    )]
    pub off_duty: Option<Option<OffDuty>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub standbys: Option<Vec<(String, Standby)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_asks: Option<Vec<(i64, LeadAsk)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_owned: Option<Vec<(i64, LeadOwned)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<Vec<CheckState>>,
    pub answered: Vec<(i64, Vec<String>)>,
    pub thread_of: Vec<(i64, i64)>,
    pub thread_people: Vec<(i64, Vec<String>)>,
    pub rooms: Vec<Room>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<Vec<(String, SecretRoom)>>,
    pub room_of: Vec<(i64, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_unknown: Option<Vec<i64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub older_places: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub older_edits: Option<Value>,
    pub place_of: Vec<(i64, Place)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folded: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_only: Option<bool>,
}
