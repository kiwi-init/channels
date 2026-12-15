//! Port of packages/core/src/stage.ts.
//!
//! Where a task stands on its way to merged: open, building, proving, red, yours (a review
//! owed), done or dropped, read from its PR, its checks and its review rounds.

use indexmap::IndexSet;
use serde::{Deserialize, Serialize};

use crate::js;
use crate::membership::inline_text;
use crate::prs::{checks_of, pr_links, proof_pr, rules_text, task_pr};
use crate::serde_util::is_false;
use crate::state::github::{pr_key, rules_of};
use crate::state::types::{ChannelState, GithubPr, Place, PrState, ReviewRound, RoundResult, Task};
use crate::wire_tmp::{Message, TaskState, ignored};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Open,
    Building,
    Proving,
    Red,
    Yours,
    Done,
    Dropped,
}

impl Stage {
    pub fn as_str(self) -> &'static str {
        match self {
            Stage::Open => "open",
            Stage::Building => "building",
            Stage::Proving => "proving",
            Stage::Red => "red",
            Stage::Yours => "yours",
            Stage::Done => "done",
            Stage::Dropped => "dropped",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStage {
    pub stage: Stage,
    #[serde(default, skip_serializing_if = "is_false")]
    pub declared: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<GithubPr>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_on: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub judged_at: Option<String>,
}

impl TaskStage {
    fn new(stage: Stage, pr: Option<&GithubPr>) -> Self {
        TaskStage {
            stage,
            declared: false,
            pr: pr.cloned(),
            waiting_on: None,
            judged_at: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Ref {
    Pr {
        repo: String,
        number: i64,
    },
    Sha {
        repo: String,
        sha: String,
    },
    File {
        hash: String,
        name: String,
    },
    Link {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
}

const SHA_MIN: usize = 7;

pub fn same_head(at: &str, head: &str) -> bool {
    at == head
        || (js::len(at) >= SHA_MIN
            && js::len(head) >= SHA_MIN
            && (head.starts_with(at) || at.starts_with(head)))
}

/// The head a round judged, for `head`: the approved head a kept head stands for, or itself.
pub fn judged_head<'a>(round: &'a ReviewRound, head: &'a str) -> &'a str {
    round
        .kept
        .as_ref()
        .and_then(|k| k.iter().find(|k| same_head(&k.head, head)))
        .map_or(head, |k| k.approved.as_str())
}

pub fn approved_at(round: &ReviewRound, head: &str) -> bool {
    round
        .at
        .as_deref()
        .is_some_and(|at| !at.is_empty() && same_head(at, judged_head(round, head)))
}

fn short(sha: &str) -> &str {
    js::slice_to(sha, SHA_MIN)
}

fn last_verdict(t: &Task) -> Option<&ReviewRound> {
    t.rounds.iter().rev().find(|r| {
        matches!(
            r.result,
            RoundResult::Approved { .. } | RoundResult::Rejected { .. }
        )
    })
}

// TODO(core): move to state/tasks
fn open_round(t: &Task) -> Option<&ReviewRound> {
    t.rounds
        .last()
        .filter(|r| matches!(r.result, RoundResult::Open))
}

pub fn linked_pr<'a>(state: &'a ChannelState, t: &Task) -> Option<&'a GithubPr> {
    task_pr(state, t.id)
        .map(|p| p.pr)
        .or_else(|| proof_pr(&state.github, t.proof.as_deref()))
}

fn failed_at(state: &ChannelState, pr: &GithubPr) -> Vec<String> {
    checks_of(state, pr).map(|c| c.failed).unwrap_or_default()
}

fn nonempty(s: &Option<String>) -> Option<&str> {
    s.as_deref().filter(|s| !s.is_empty())
}

pub fn stage_of(state: &ChannelState, t: &Task) -> TaskStage {
    let pr = linked_pr(state, t);
    let head = pr
        .filter(|p| p.state == PrState::Open)
        .and_then(|p| nonempty(&p.sha));
    let owed = nonempty(&t.review).map(str::to_owned);
    let verdict = last_verdict(t);
    // The round's `at`, when the head has moved on since.
    let moved = |r: &ReviewRound| -> Option<String> {
        let at = nonempty(&r.at)?;
        let head = head?;
        (!approved_at(r, head)).then(|| at.to_owned())
    };
    let pr_state = pr.map(|p| p.state);
    if t.state == TaskState::Done && t.cancelled == Some(true) {
        return TaskStage::new(Stage::Dropped, pr);
    }
    if pr_state == Some(PrState::Merged) && failed_at(state, pr.expect("merged")).is_empty() {
        return TaskStage::new(Stage::Done, pr);
    }
    if matches!(t.state, TaskState::Done | TaskState::Landing) {
        if let Some(v) = verdict.filter(|v| matches!(v.result, RoundResult::Approved { .. })) {
            if let Some(at) = moved(v) {
                return TaskStage {
                    waiting_on: owed,
                    judged_at: Some(at),
                    ..TaskStage::new(Stage::Yours, pr)
                };
            }
        }
    }
    if t.state == TaskState::Done {
        return TaskStage {
            declared: true,
            ..TaskStage::new(Stage::Done, pr)
        };
    }
    if pr_state == Some(PrState::Open) && !failed_at(state, pr.expect("open")).is_empty() {
        return TaskStage::new(Stage::Red, pr);
    }
    if let Some(round) = open_round(t) {
        return TaskStage {
            waiting_on: owed,
            judged_at: moved(round),
            ..TaskStage::new(Stage::Yours, pr)
        };
    }
    if let Some(v) = verdict.filter(|v| matches!(v.result, RoundResult::Rejected { .. })) {
        if let (Some(at), Some(head)) = (nonempty(&v.at), head) {
            if same_head(at, head) {
                return TaskStage {
                    judged_at: Some(at.to_owned()),
                    ..TaskStage::new(Stage::Building, pr)
                };
            }
        }
    }
    if pr_state == Some(PrState::Open) {
        return TaskStage::new(Stage::Proving, pr);
    }
    let stage = if nonempty(&t.owner).is_some() {
        Stage::Building
    } else {
        Stage::Open
    };
    TaskStage::new(stage, pr)
}

fn names(list: &[String]) -> String {
    list.iter()
        .map(|n| inline_text(n, 60))
        .collect::<Vec<_>>()
        .join(", ")
}

fn checks_text(state: &ChannelState, pr: &GithubPr) -> String {
    let Some(c) = checks_of(state, pr) else {
        return "none yet".into();
    };
    let mut parts = vec![];
    if c.passed != 0 {
        parts.push(format!("{} passed", c.passed));
    }
    if !c.failed.is_empty() {
        parts.push(format!("{} failed ({})", c.failed.len(), names(&c.failed)));
    }
    if c.running != 0 {
        let word = if c.waiting.is_some() {
            "waiting"
        } else {
            "running"
        };
        let which = c
            .waiting
            .as_ref()
            .map(|w| format!(" ({})", names(w)))
            .unwrap_or_default();
        parts.push(format!("{} {word}{which}", c.running));
    }
    let of = match &c.required {
        Some(r) => format!(", of the required {}", names(r)),
        None => ", of every check (no merge rules read)".into(),
    };
    format!("{}{of}", parts.join(", "))
}

pub fn pr_lines(state: &ChannelState, pr: &GithubPr) -> Vec<String> {
    let mut out = vec![
        format!(
            "  pr: {}#{} {}{}{}",
            pr.repo,
            pr.number,
            pr_state_text(pr.state),
            nonempty(&pr.branch)
                .map(|b| format!(" from {}", inline_text(b, 120)))
                .unwrap_or_default(),
            nonempty(&pr.url)
                .map(|u| format!(" · {}", inline_text(u, 300)))
                .unwrap_or_default(),
        ),
        format!("  checks: {}", checks_text(state, pr)),
    ];
    if let Some(rules) = rules_of(&state.github, &pr.repo) {
        out.push(format!(
            "  merge rules ({}): {}",
            inline_text(&rules.branch, 60),
            rules_text(&rules.required, &rules.merge)
        ));
    }
    out
}

fn pr_state_text(s: PrState) -> &'static str {
    match s {
        PrState::Open => "open",
        PrState::Closed => "closed",
        PrState::Merged => "merged",
    }
}

/// What backs a task's claim to be done: its PR and head, its proof links, and the files
/// posted in its thread. Reads `github`, `placeOf` and `trust`.
pub fn evidence_of(state: &ChannelState, t: &Task, messages: &[Message]) -> Vec<Ref> {
    let mut refs = vec![];
    let mut seen = IndexSet::new();
    let mut add = |key: String, r: Ref| {
        if seen.insert(key) {
            refs.push(r);
        }
    };
    if let Some(pr) = linked_pr(state, t) {
        add(
            format!("pr:{}", pr_key(&pr.repo, pr.number)),
            Ref::Pr {
                repo: pr.repo.clone(),
                number: pr.number,
            },
        );
        if let Some(sha) = nonempty(&pr.sha) {
            add(
                format!("sha:{sha}"),
                Ref::Sha {
                    repo: pr.repo.clone(),
                    sha: sha.to_owned(),
                },
            );
        }
    }
    for p in t.proof.as_deref().unwrap_or(&[]) {
        let links = pr_links(&p.url);
        for l in &links {
            add(
                format!("pr:{}", pr_key(&l.repo, l.number)),
                Ref::Pr {
                    repo: l.repo.clone(),
                    number: l.number,
                },
            );
        }
        if links.is_empty() {
            add(
                format!("link:{}", p.url),
                Ref::Link {
                    url: p.url.clone(),
                    label: nonempty(&p.label).map(str::to_owned),
                },
            );
        }
    }
    for m in messages {
        let in_task =
            matches!(state.place_of.get(&m.seq), Some(Place::Task { task }) if *task == t.id);
        if !in_task || ignored(state.trust.get(&m.seq).copied()) {
            continue;
        }
        let imgs = m.rest.get("imgs").and_then(|v| v.as_array());
        for i in imgs.map(Vec::as_slice).unwrap_or(&[]) {
            let id = i
                .get("ref")
                .and_then(|r| r.get("id"))
                .and_then(|v| v.as_str());
            if let Some(id) = id {
                let name = i.get("name").and_then(|v| v.as_str()).unwrap_or_default();
                add(
                    format!("file:{id}"),
                    Ref::File {
                        hash: id.to_owned(),
                        name: name.to_owned(),
                    },
                );
            }
        }
    }
    refs
}

pub fn ref_text(state: &ChannelState, r: &Ref) -> String {
    match r {
        Ref::Pr { repo, number } => {
            let merged = state
                .github
                .prs
                .get(&pr_key(repo, *number))
                .is_some_and(|p| p.state == PrState::Merged);
            format!(
                "PR {repo}#{number}{}",
                if merged { " (merged)" } else { "" }
            )
        }
        Ref::Sha { sha, .. } => format!("head {}", short(sha)),
        Ref::File { hash, name } => format!("{} (file {})", inline_text(name, 80), short(hash)),
        Ref::Link { url, label } => format!(
            "{}{}",
            inline_text(url, 200),
            nonempty(label)
                .map(|l| format!(" ({})", inline_text(l, 40)))
                .unwrap_or_default()
        ),
    }
}

pub fn stage_text(state: &ChannelState, s: &TaskStage) -> String {
    let pr = s.pr.as_ref();
    let r = pr.map(|p| format!("#{}", p.number)).unwrap_or_default();
    let checks = pr.and_then(|p| checks_of(state, p));
    let paren = |r: &str| {
        if r.is_empty() {
            String::new()
        } else {
            format!(" ({r})")
        }
    };
    match s.stage {
        Stage::Dropped => "dropped".into(),
        Stage::Done => {
            if !s.declared {
                return format!("done: {r} merged");
            }
            let why = match pr {
                None => "no merged PR".to_owned(),
                Some(p) if p.state == PrState::Merged => format!("{r} merged with a failed check"),
                Some(_) => format!("{r} not merged"),
            };
            format!("done, declared ({why})")
        }
        Stage::Red => format!(
            "red: {r} failed {}",
            pr.map(|p| failed_at(state, p).join(", "))
                .unwrap_or_default()
        ),
        Stage::Yours => {
            let who = match nonempty(&s.waiting_on) {
                Some("*") => " by anyone who hasn't worked on it".to_owned(),
                Some(w) => format!(" by {}", inline_text(w, 40)),
                None => String::new(),
            };
            let moved = match (nonempty(&s.judged_at), pr.and_then(|p| nonempty(&p.sha))) {
                (Some(j), Some(sha)) => format!("judged at {}, head now {}", short(j), short(sha)),
                _ => String::new(),
            };
            let why: Vec<&str> = [r.as_str(), moved.as_str()]
                .into_iter()
                .filter(|x| !x.is_empty())
                .collect();
            format!("review owed{who}{}", paren(&why.join("; ")))
        }
        Stage::Building => match nonempty(&s.judged_at) {
            Some(j) => format!("building: changes asked at {}{}", short(j), paren(&r)),
            None => format!("building{}", paren(&r)),
        },
        Stage::Proving => {
            if let Some(c) = &checks {
                if let (Some(waiting), Some(required)) = (&c.waiting, &c.required) {
                    let what = if waiting.is_empty() {
                        format!("{} green, not merged", required.join(", "))
                    } else {
                        format!("waiting on {}", waiting.join(", "))
                    };
                    return format!("proving: {r} {what}");
                }
            }
            let running = checks.as_ref().map_or(0, |c| c.running);
            let what = if running != 0 {
                format!(
                    "{running} check{} running",
                    if running == 1 { "" } else { "s" }
                )
            } else if checks.is_some() {
                "checks green, not merged".into()
            } else {
                "no checks yet".into()
            };
            format!("proving: {r} {what}")
        }
        Stage::Open => format!("{}{}", s.stage.as_str(), paren(&r)),
    }
}
