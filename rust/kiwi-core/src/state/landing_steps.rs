//! Port of packages/core/src/state/landing-steps.ts.
//!
//! Where TS hands a step object that lives in `task.steps`, these take the step's index
//! in `task.steps`, so the task and its step can change together.

use crate::checks::CheckArtifact;
use crate::js;
use crate::serde_util::OMap;
use crate::stage::{approved_at, judged_head};
use crate::state::github::{release_of, run_start, runs_unknown_since, sha_key, succeeded_by};
use crate::state::types::{
    CheckPhase, CheckState, GithubPr, GithubState, LandingStep, PrState, ReviewRound, RoundResult,
    StepDetector, StepEnd, StepFrom, StepHoldTimes, StepProgress, StepRun, StepSeen, StepSpec,
    StepWait, Task, TaskNote,
};
use crate::steps::{
    RunSight, STEPS_MAX, StepEdit, arm, current_step, current_step_index, hold_of, mint_steps,
    step_by_id, step_text, steps_of_then,
};
use crate::wire_tmp::{TaskState, is_review_check};

/// Who moved a step, when, and what to call when that closes the task.
pub struct StepMark<'a> {
    pub seq: i64,
    pub by: &'a str,
    pub at: i64,
    pub closed: &'a dyn Fn(&Task, i64),
}

/// `unnoted`: a `closed` that notes nothing.
pub fn unnoted(_: &Task, _: i64) {}

/// What a step reads about GitHub.
pub struct StepView<'a> {
    pub github: &'a GithubState,
    pub pr_of: &'a dyn Fn(&Task) -> Option<&'a GithubPr>,
}

fn id(t: &Task) -> String {
    format!("T{}", t.id)
}

fn text_of(step: &LandingStep) -> String {
    step_text(&step.id, &step.words)
}

fn note(task: &mut Task, seq: i64, by: &str, ts: i64, text: String) {
    task.notes.push(TaskNote {
        seq,
        by: by.to_owned(),
        ts,
        text,
        checkpoint: false,
        assign: false,
    });
}

fn is_open(s: &LandingStep) -> bool {
    matches!(s.progress, StepProgress::Open { .. })
}

fn seen_of(s: &LandingStep) -> Option<&StepSeen> {
    match &s.progress {
        StepProgress::Open { seen } => seen.as_ref(),
        StepProgress::Ended { .. } => None,
    }
}

pub fn artifact_words(a: &CheckArtifact) -> String {
    match a {
        CheckArtifact::Pr { repo, pr, sha } => format!("{repo}#{pr} at {}", js::slice_to(sha, 7)),
        CheckArtifact::Run { id } => format!("run {id}"),
        CheckArtifact::Npm { pkg, version } => format!("{pkg}@{version}"),
    }
}

/// `seedSteps`: `from_then` is `from === "then"`.
pub fn seed_steps(task: &mut Task, specs: &[StepSpec], from_then: bool) {
    let made: Vec<LandingStep> = mint_steps(&mut task.step_count, specs)
        .into_iter()
        .map(|mut s| {
            if from_then {
                s.from = Some(StepFrom::Then);
            }
            s
        })
        .collect();
    if !made.is_empty() {
        task.steps.get_or_insert_with(Vec::new).extend(made);
    }
}

pub fn reseed_then(task: &mut Task, then: Option<&str>) {
    let steps = task.steps.take().unwrap_or_default();
    let is_then = |s: &LandingStep| s.from == Some(StepFrom::Then);
    let at = steps.iter().position(|s| is_then(s) && is_open(s));
    let keep: Vec<bool> = steps.iter().map(|s| !is_then(s) || !is_open(s)).collect();
    let before = match at {
        None => keep.iter().filter(|k| **k).count(),
        Some(at) => keep[..at].iter().filter(|k| **k).count(),
    };
    let kept: Vec<LandingStep> = steps
        .into_iter()
        .zip(keep)
        .filter_map(|(s, k)| k.then_some(s))
        .collect();
    let specs = match then {
        Some(t) if !t.is_empty() => steps_of_then(t),
        _ => vec![],
    };
    let made = mint_steps(&mut task.step_count, &specs)
        .into_iter()
        .map(|mut s| {
            s.from = Some(StepFrom::Then);
            s
        });
    let mut rest = kept;
    let tail = rest.split_off(before);
    let next: Vec<LandingStep> = rest.into_iter().chain(made).chain(tail).collect();
    task.steps = if next.is_empty() { None } else { Some(next) };
}

pub fn has_open_steps(task: &Task) -> bool {
    current_step(task.steps.as_deref()).is_some()
}

fn before_approval(task: &Task) -> bool {
    task.state != TaskState::Landing && task.state != TaskState::Done && task.archived != Some(true)
}

pub fn held_step(task: &Task) -> Option<&LandingStep> {
    let step = if before_approval(task) {
        current_step(task.steps.as_deref())
    } else {
        None
    };
    step.filter(|s| s.hold.is_some())
}

/// Why a step pauses its task's clock.
#[derive(Clone, Debug, PartialEq)]
pub enum Pause<'a> {
    Hold {
        step: &'a LandingStep,
        until: i64,
        reason: String,
    },
    Run {
        step: &'a LandingStep,
        due: i64,
        behind: String,
    },
}

fn wait_reason(step: &LandingStep) -> Option<&str> {
    match &step.wait {
        Some(StepWait::Timed { reason, .. }) | Some(StepWait::Hold { reason, .. }) => Some(reason),
        None => None,
    }
}

pub fn pausing_step<'a>(github: &GithubState, task: &'a Task, now: i64) -> Option<Pause<'a>> {
    let step = held_step(task)?;
    let hold = step.hold.as_ref()?;
    if !is_open(step) || seen_of(step).is_some() {
        return None;
    }
    let sight = if step.run.is_some() {
        run_sight(github, task, step)
    } else {
        RunSight::Blind
    };
    if sight == RunSight::Succeeded {
        return None;
    }
    if let Some(until) = hold.until {
        if now < until {
            return Some(Pause::Hold {
                step,
                until,
                reason: wait_reason(step).unwrap_or(&step.words).to_owned(),
            });
        }
    }
    let running = sight == RunSight::Running || sight == RunSight::Unseen;
    if let Some(due) = hold.due {
        let by = step.by.as_deref().filter(|b| !b.is_empty());
        if now < due && running && step.run.as_ref().is_some_and(|r| r.id.is_some()) {
            if let Some(by) = by {
                return Some(Pause::Run {
                    step,
                    due,
                    behind: by.to_owned(),
                });
            }
        }
    }
    None
}

pub fn advance(task: &mut Task, mark: &StepMark) {
    while task.state == TaskState::Landing {
        let Some(i) = current_step_index(task.steps.as_deref()) else {
            task.state = TaskState::Done;
            task.closed_seq = Some(mark.seq);
            task.updated_at = mark.at;
            (mark.closed)(task, mark.seq);
            return;
        };
        let Some(steps) = task.steps.as_mut() else {
            return;
        };
        let step = &mut steps[i];
        arm(step, mark.at);
        let Some(seen) = seen_of(step).cloned() else {
            return;
        };
        if matches!(step.wait, Some(StepWait::Hold { .. })) {
            return;
        }
        step.progress = StepProgress::Ended {
            end: StepEnd::Detected {
                by: seen.by.clone(),
                seq: mark.seq,
                ts: mark.at,
                saw: seen.saw.clone(),
            },
        };
        let words = text_of(step);
        task.updated_at = mark.at;
        let late = if merged_unapproved(task, seen.merged) {
            ", which merged before its approval"
        } else {
            ""
        };
        note(
            task,
            mark.seq,
            &seen.by,
            mark.at,
            format!("step {words} ended: {}{late}", seen.saw),
        );
    }
}

fn merged_unapproved(task: &Task, merged: Option<i64>) -> bool {
    let approved = match task.rounds.last().map(|r| &r.result) {
        Some(RoundResult::Approved { rts, .. }) => *rts,
        _ => None,
    };
    matches!((merged, approved), (Some(m), Some(a)) if m < a)
}

/// `see`: step `i` of the task was seen to end.
pub fn see(task: &mut Task, i: usize, mark: &StepMark, saw: &str, merged: Option<i64>) {
    let Some(step) = task.steps.as_mut().and_then(|s| s.get_mut(i)) else {
        return;
    };
    if !is_open(step) || seen_of(step).is_some() {
        return;
    }
    step.progress = StepProgress::Open {
        seen: Some(StepSeen {
            seq: mark.seq,
            by: mark.by.to_owned(),
            saw: saw.to_owned(),
            at: Some(mark.at),
            merged,
        }),
    };
    advance(task, mark);
}

pub fn see_then_steps(task: &mut Task, mark: &StepMark, saw: &str) {
    for s in task.steps.iter_mut().flatten() {
        if s.from == Some(StepFrom::Then) && is_open(s) && seen_of(s).is_none() {
            s.progress = StepProgress::Open {
                seen: Some(StepSeen {
                    seq: mark.seq,
                    by: mark.by.to_owned(),
                    saw: saw.to_owned(),
                    at: Some(mark.at),
                    merged: None,
                }),
            };
        }
    }
}

/// What a member said when it ended a step.
#[derive(Clone, Debug, Default)]
pub struct Said<'a> {
    pub link: Option<&'a str>,
    pub note: Option<&'a str>,
}

/// `say`: step `i` of the task ends on its mover's word.
pub fn say(task: &mut Task, i: usize, mark: &StepMark, said: &Said) {
    let link = said.link.filter(|l| !l.is_empty());
    let said_note = said.note.filter(|n| !n.is_empty());
    let Some(step) = task.steps.as_mut().and_then(|s| s.get_mut(i)) else {
        return;
    };
    step.progress = StepProgress::Ended {
        end: StepEnd::Said {
            by: mark.by.to_owned(),
            seq: mark.seq,
            ts: mark.at,
            link: link.map(str::to_owned),
            note: said_note.map(str::to_owned),
        },
    };
    let words = text_of(step);
    task.updated_at = mark.at;
    let text = format!(
        "step {words} done{}{}",
        said_note.map(|n| format!(": {n}")).unwrap_or_default(),
        link.map(|l| format!(" ({l})")).unwrap_or_default()
    );
    note(task, mark.seq, mark.by, mark.at, text);
    advance(task, mark);
}

pub fn run_sight(github: &GithubState, task: &Task, step: &LandingStep) -> RunSight {
    let Some(run) = step.run.as_ref().and_then(|r| r.id.as_deref()) else {
        return RunSight::Blind;
    };
    if runs_unknown_since(github, task.id, task.created_rts) {
        return RunSight::Blind;
    }
    let since = task.created_rts.unwrap_or(i64::MIN);
    match run_start(github, run, since) {
        None => RunSight::Unseen,
        Some(seen) => match seen.conclusion.as_deref() {
            None => RunSight::Running,
            Some("success") => RunSight::Succeeded,
            Some(_) => RunSight::Failed,
        },
    }
}

pub fn observed_refusal(
    view: &StepView,
    task: &Task,
    step: &LandingStep,
    artifact: &CheckArtifact,
) -> Option<String> {
    match artifact {
        CheckArtifact::Pr {
            repo, pr: number, ..
        } => {
            if step.detector != Some(StepDetector::PrMerged) {
                return Some(format!(
                    "step {} of {} doesn't end on a merged PR",
                    text_of(step),
                    id(task)
                ));
            }
            let pr = (view.pr_of)(task);
            match pr {
                Some(pr) if js::lower(&pr.repo) == js::lower(repo) && pr.number == *number => {
                    (pr.state != PrState::Merged)
                        .then(|| format!("{}'s PR #{} hasn't merged", id(task), pr.number))
                }
                _ => Some(format!(
                    "{} isn't {}'s PR",
                    artifact_words(artifact),
                    id(task)
                )),
            }
        }
        CheckArtifact::Run { id: run } => {
            if step.run.as_ref().and_then(|r| r.id.as_deref()) != Some(run.as_str()) {
                return Some(format!(
                    "step {} of {} doesn't wait on run {run}",
                    text_of(step),
                    id(task)
                ));
            }
            (run_sight(view.github, task, step) != RunSight::Succeeded)
                .then(|| format!("run {run} hasn't succeeded where Kiwi can see it"))
        }
        CheckArtifact::Npm { .. } => Some(format!(
            "step {} of {} doesn't end on {}",
            text_of(step),
            id(task),
            artifact_words(artifact)
        )),
    }
}

fn missing_at_merge(
    github: &GithubState,
    task: &Task,
    pr: &GithubPr,
    sha: &str,
    merged: i64,
) -> Option<String> {
    let round = task
        .rounds
        .iter()
        .rfind(|r| r.rts.is_none_or(|rts| rts <= merged));
    let (round, runs) = match round {
        Some(
            r @ crate::state::types::ReviewRound {
                result:
                    RoundResult::Approved {
                        rts: Some(rts),
                        runs,
                        ..
                    },
                ..
            },
        ) if *rts <= merged => (r, runs),
        _ => return Some("an approval before the merge".to_owned()),
    };
    let kept: Option<Vec<_>> = round.kept.as_ref().map(|k| {
        k.iter()
            .filter(|k| k.rts.is_some_and(|r| r <= merged))
            .cloned()
            .collect()
    });
    let round = ReviewRound {
        kept,
        ..round.clone()
    };
    if !approved_at(&round, sha) {
        return Some(format!("an approval at {}", js::slice_to(sha, 7)));
    }
    let key = sha_key(&pr.repo, judged_head(&round, sha));
    let checks: Vec<_> = github
        .checks
        .get(&key)
        .map(|m| m.values().filter(|c| !is_review_check(&c.name)).collect())
        .unwrap_or_default();
    let late = runs
        .iter()
        .flatten()
        .find(|run| !checks.iter().any(|c| succeeded_by(c, **run, merged)));
    late.map(|late| format!("CI run {late} green before the merge"))
}

pub fn landed_refusal(view: &StepView, task: &Task, artifact: &CheckArtifact) -> Option<String> {
    let tid = id(task);
    if task.state != TaskState::Landing {
        return Some(format!(
            "{tid} isn't approved and landing: it's {}",
            task.state.as_str()
        ));
    }
    if let CheckArtifact::Run { id: run } = artifact {
        return (task.run.as_ref().map(|r| r.id.as_str()) != Some(run.as_str()))
            .then(|| format!("{} isn't {tid}'s run", artifact_words(artifact)));
    }
    let pr = (view.pr_of)(task);
    let (pr, sha) = match pr {
        Some(pr) if pr.state == PrState::Merged => match pr.sha.as_deref() {
            Some(sha) if !sha.is_empty() => (pr, sha),
            _ => return Some(format!("{tid} hasn't landed: its PR hasn't merged")),
        },
        _ => return Some(format!("{tid} hasn't landed: its PR hasn't merged")),
    };
    let missing = match pr.merged_at {
        None => Some(format!("GitHub's time for the merge of PR #{}", pr.number)),
        Some(merged) => missing_at_merge(view.github, task, pr, sha, merged),
    };
    if let Some(missing) = missing {
        return Some(format!(
            "{tid}'s PR #{} merged without {missing}: a person closes it with a reason",
            pr.number
        ));
    }
    let then_words = || {
        task.steps
            .iter()
            .flatten()
            .filter(|s| s.from == Some(StepFrom::Then))
            .map(|s| s.words.as_str())
    };
    match artifact {
        CheckArtifact::Npm { pkg, .. } => {
            let publishes = then_words().any(|w| w.starts_with(&format!("publish {pkg}@")));
            (!publishes).then(|| format!("{tid} doesn't publish {pkg}"))
        }
        CheckArtifact::Pr {
            repo,
            pr: number,
            sha: asha,
        } => {
            let own = js::lower(&pr.repo) == js::lower(repo) && pr.number == *number && sha == asha;
            if !own {
                return Some(format!(
                    "{tid} lands at {}#{} at {}, not {}",
                    pr.repo,
                    pr.number,
                    js::slice_to(sha, 7),
                    artifact_words(artifact)
                ));
            }
            if then_words().any(|w| w.starts_with("publish ")) {
                return Some(format!(
                    "{tid} hasn't landed: it waits for its package on npm"
                ));
            }
            if then_words().any(|w| w == "release") && release_of(view.github, pr).is_none() {
                return Some(format!(
                    "{tid} hasn't landed: it waits for a release that contains PR #{}",
                    pr.number
                ));
            }
            None
        }
        CheckArtifact::Run { .. } => None,
    }
}

/// A step Kiwi can see has ended, by what ended it.
#[derive(Clone, Debug, PartialEq)]
pub struct StepObservation<'a> {
    pub task: &'a Task,
    pub step: &'a LandingStep,
    pub artifact: CheckArtifact,
    pub key: String,
}

pub fn step_observations<'a>(
    view: &StepView<'a>,
    tasks: &'a OMap<i64, Task>,
) -> Vec<StepObservation<'a>> {
    let mut out = Vec::new();
    for t in tasks.values() {
        if t.state == TaskState::Done || t.archived == Some(true) {
            continue;
        }
        for s in t.steps.iter().flatten() {
            if !is_open(s) || seen_of(s).is_some() {
                continue;
            }
            let pr = if s.detector == Some(StepDetector::PrMerged) {
                (view.pr_of)(t)
            } else {
                None
            };
            let merged = pr.and_then(|pr| match pr.sha.as_deref() {
                Some(sha) if pr.state == PrState::Merged && !sha.is_empty() => {
                    Some(CheckArtifact::Pr {
                        repo: pr.repo.clone(),
                        pr: pr.number,
                        sha: sha.to_owned(),
                    })
                }
                _ => None,
            });
            let artifact = merged.or_else(|| {
                let run = s.run.as_ref()?.id.as_ref()?;
                (run_sight(view.github, t, s) == RunSight::Succeeded)
                    .then(|| CheckArtifact::Run { id: run.clone() })
            });
            if let Some(artifact) = artifact {
                let key = format!("T{}:{}:{}", t.id, s.id, artifact_words(&artifact));
                out.push(StepObservation {
                    task: t,
                    step: s,
                    artifact,
                    key,
                });
            }
        }
    }
    out
}

fn asks(step: &LandingStep, ask: i64) -> bool {
    matches!(step.detector, Some(StepDetector::Answered { ask: a }) if a == ask)
}

pub fn migrate_checks(tasks: &mut OMap<i64, Task>, checks: &OMap<i64, CheckState>) {
    for check in checks.values() {
        if check.phase != CheckPhase::PreShip
            || check.closed.is_some()
            || check.superseded_by.is_some()
        {
            continue;
        }
        for held in &check.holds {
            let Some(task) = tasks.get_mut(held) else {
                continue;
            };
            if task.steps.iter().flatten().any(|s| asks(s, check.seq)) {
                continue;
            }
            check_step(
                task,
                &CheckState {
                    replaces: None,
                    ..check.clone()
                },
            );
        }
        let passed = match (&check.answers, &check.answer) {
            (Some(all), _) => all.iter().find(|a| a.pass),
            (None, Some(a)) => Some(a).filter(|a| a.pass),
            (None, None) => None,
        };
        if let Some(passed) = passed {
            // A CheckAnswer carries no time, so `"at" in passed` is false: at 0.
            let mark = StepMark {
                seq: passed.seq,
                by: &passed.by,
                at: 0,
                closed: &unnoted,
            };
            check_answered(
                tasks,
                &CheckState {
                    answer: Some(passed.clone()),
                    ..check.clone()
                },
                &mark,
            );
        }
    }
}

pub fn question_watched(tasks: &OMap<i64, Task>, ask: i64) -> bool {
    tasks.values().any(|t| {
        t.state != TaskState::Done && t.steps.iter().flatten().any(|s| is_open(s) && asks(s, ask))
    })
}

/// `questionAnswered`: the ids of the tasks that watched the question.
pub fn question_answered(
    tasks: &mut OMap<i64, Task>,
    ask: i64,
    choice: &str,
    mark: &StepMark,
) -> Vec<i64> {
    let mut seen = Vec::new();
    for task in tasks.values_mut() {
        if task.state == TaskState::Done {
            continue;
        }
        let watching: Vec<usize> = task
            .steps
            .iter()
            .flatten()
            .enumerate()
            .filter(|(_, s)| asks(s, ask))
            .map(|(i, _)| i)
            .collect();
        for &i in &watching {
            see(task, i, mark, &format!("#{ask} answered “{choice}”"), None);
        }
        if !watching.is_empty() {
            seen.push(task.id);
        }
    }
    seen
}

pub fn see_answered(task: &mut Task, passed: &OMap<i64, String>, mark: &StepMark) {
    let n = task.steps.as_ref().map_or(0, Vec::len);
    for i in 0..n {
        let ask = match task
            .steps
            .as_ref()
            .and_then(|s| s.get(i))
            .map(|s| &s.detector)
        {
            Some(Some(StepDetector::Answered { ask })) => *ask,
            _ => continue,
        };
        if let Some(choice) = passed.get(&ask) {
            let saw = format!("#{ask} answered “{choice}”");
            see(task, i, mark, &saw, None);
        }
    }
}

pub fn check_step(task: &mut Task, check: &CheckState) {
    if task.state == TaskState::Done || check.phase != CheckPhase::PreShip {
        return;
    }
    if let Some(replaced) = check.replaces {
        let was = task
            .steps
            .iter_mut()
            .flatten()
            .find(|s| asks(s, replaced) && is_open(s));
        if let Some(was) = was {
            was.detector = Some(StepDetector::Answered { ask: check.seq });
            was.words = format!("check #{}", check.seq);
            was.by = Some(check.decider.clone());
            was.progress = StepProgress::Open { seen: None };
            return;
        }
    }
    let spec = StepSpec {
        words: format!("check #{}", check.seq),
        by: Some(check.decider.clone()),
        detector: Some(StepDetector::Answered { ask: check.seq }),
        wait: None,
        run: None,
    };
    let Some(mut made) = mint_steps(&mut task.step_count, &[spec]).into_iter().next() else {
        return;
    };
    made.from = Some(StepFrom::Check);
    let steps = task.steps.get_or_insert_with(Vec::new);
    let place = steps.iter().position(is_open).unwrap_or(steps.len());
    steps.insert(place, made);
}

pub fn check_answered(tasks: &mut OMap<i64, Task>, check: &CheckState, mark: &StepMark) {
    let Some(answer) = check.answer.as_ref().filter(|a| a.pass) else {
        return;
    };
    for held in &check.holds {
        let Some(task) = tasks.get_mut(held) else {
            continue;
        };
        let step = task.steps.iter().flatten().position(|s| asks(s, check.seq));
        if let Some(i) = step {
            let saw = format!("#{} answered “{}”", check.seq, answer.choice);
            see(task, i, mark, &saw, None);
        }
    }
}

pub fn check_closed(tasks: &mut OMap<i64, Task>, check: &CheckState, mark: &StepMark) {
    for held in &check.holds {
        let Some(task) = tasks.get_mut(held) else {
            continue;
        };
        let Some(steps) = task.steps.as_ref() else {
            continue;
        };
        let kept: Vec<LandingStep> = steps
            .iter()
            .filter(|s| !(asks(s, check.seq) && is_open(s)))
            .cloned()
            .collect();
        if kept.len() == steps.len() {
            continue;
        }
        task.steps = if kept.is_empty() { None } else { Some(kept) };
        advance(task, mark);
    }
}

/// Who asks to change a task's steps.
#[derive(Clone, Copy, Debug)]
pub struct Editor<'a> {
    pub name: &'a str,
    pub person: bool,
    pub lead: bool,
}

fn open_before(task: &Task, before: Option<&str>) -> bool {
    match before {
        None => true,
        Some(b) => step_by_id(task.steps.as_deref(), b).is_some_and(is_open),
    }
}

pub fn step_edit_refusal(task: &Task, edit: &StepEdit, from: Editor) -> Option<String> {
    let tid = id(task);
    let trusted = from.person || from.lead;
    if task.state == TaskState::Done {
        return Some(format!("{tid} is already done"));
    }
    if let StepEdit::Add { before, .. } = edit {
        if !trusted {
            return Some(format!("only a person or the lead changes {tid}'s steps"));
        }
        if task.steps.as_ref().map_or(0, Vec::len) >= STEPS_MAX {
            return Some(format!("{tid} already has {STEPS_MAX} steps"));
        }
        if !open_before(task, before.as_deref()) {
            return Some(format!(
                "{tid} has no open step {} to go before",
                before.as_deref().unwrap_or_default()
            ));
        }
        return None;
    }
    let edit_id = match edit {
        StepEdit::Remove { id }
        | StepEdit::Move { id, .. }
        | StepEdit::By { id, .. }
        | StepEdit::Skip { id, .. }
        | StepEdit::Wait { id, .. }
        | StepEdit::Hold { id, .. }
        | StepEdit::Unhold { id }
        | StepEdit::Run { id, .. } => id,
        StepEdit::Add { .. } => return None,
    };
    let Some(step) = step_by_id(task.steps.as_deref(), edit_id) else {
        return Some(format!("{tid} has no step {edit_id}"));
    };
    let words = text_of(step);
    if !is_open(step) {
        return Some(format!("step {words} of {tid} has already ended"));
    }
    let hold = hold_of(step);
    match edit {
        StepEdit::Hold { .. } | StepEdit::Unhold { .. } => {
            let holding = matches!(edit, StepEdit::Hold { .. });
            if !trusted {
                return Some(format!(
                    "only the lead on duty or a person {} step {words} of {tid}",
                    if holding {
                        "holds"
                    } else {
                        "lifts the hold on"
                    }
                ));
            }
            if let (true, Some((reason, by, _))) = (holding, hold) {
                return Some(format!(
                    "step {words} of {tid} is already held by {by}: {reason}"
                ));
            }
            if !holding && hold.is_none() {
                return Some(format!("step {words} of {tid} isn't held"));
            }
            return None;
        }
        StepEdit::Wait { .. } => {
            if let Some((_, by, _)) = hold {
                return Some(format!(
                    "step {words} of {tid} is held by {by}; unhold it first"
                ));
            }
        }
        _ => {}
    }
    let timed = matches!(edit, StepEdit::Wait { .. } | StepEdit::Run { .. });
    let mover = step
        .by
        .as_deref()
        .or(task.lander.as_deref())
        .or(task.owner.as_deref());
    let own = timed && Some(from.name) == mover;
    if !trusted && !own {
        let this = if timed {
            format!(", or {} for this one", mover.unwrap_or("its mover"))
        } else {
            String::new()
        };
        return Some(format!(
            "only a person or the lead changes {tid}'s steps{this}"
        ));
    }
    if let StepEdit::Move { before, .. } = edit {
        if !open_before(task, before.as_deref()) {
            return Some(format!(
                "{tid} has no open step {} to go before",
                before.as_deref().unwrap_or_default()
            ));
        }
    }
    if let StepEdit::Run { expected, .. } = edit {
        if step.by.as_deref().is_none_or(str::is_empty) {
            return Some(format!(
                "step {words} of {tid} names nobody behind its run: name who first"
            ));
        }
        if expected.is_none() && step.run.is_none() {
            return Some(format!(
                "step {words} of {tid} needs how long its run is expected to take"
            ));
        }
    }
    None
}

fn placed(mut steps: Vec<LandingStep>, i: usize, before: Option<&str>) -> Vec<LandingStep> {
    let step = steps.remove(i);
    place_before(steps, step, before)
}

fn place_before(
    mut rest: Vec<LandingStep>,
    step: LandingStep,
    before: Option<&str>,
) -> Vec<LandingStep> {
    let at = before.and_then(|b| rest.iter().position(|s| s.id == b));
    match at {
        None => rest.push(step),
        Some(at) => rest.insert(at, step),
    }
    rest
}

pub fn edit_steps(task: &mut Task, edit: &StepEdit, mark: &StepMark) {
    let say = |task: &mut Task, text: String| note(task, mark.seq, mark.by, mark.at, text);
    if let StepEdit::Add { step, before } = edit {
        let Some(made) = mint_steps(&mut task.step_count, std::slice::from_ref(step))
            .into_iter()
            .next()
        else {
            return;
        };
        let words = text_of(&made);
        let steps = task.steps.take().unwrap_or_default();
        task.steps = Some(place_before(steps, made, before.as_deref()));
        say(task, format!("added step {words}"));
    } else {
        let edit_id = match edit {
            StepEdit::Remove { id }
            | StepEdit::Move { id, .. }
            | StepEdit::By { id, .. }
            | StepEdit::Skip { id, .. }
            | StepEdit::Wait { id, .. }
            | StepEdit::Hold { id, .. }
            | StepEdit::Unhold { id }
            | StepEdit::Run { id, .. } => id,
            StepEdit::Add { .. } => return,
        };
        let Some(i) = task
            .steps
            .as_ref()
            .and_then(|s| s.iter().position(|s| &s.id == edit_id))
        else {
            return;
        };
        let current = |task: &Task| {
            task.state == TaskState::Landing && current_step_index(task.steps.as_deref()) == Some(i)
        };
        let held = |task: &Task| {
            before_approval(task) && current_step_index(task.steps.as_deref()) == Some(i)
        };
        let words = task
            .steps
            .as_ref()
            .map(|s| text_of(&s[i]))
            .unwrap_or_default();
        match edit {
            StepEdit::Remove { .. } => {
                let mut steps = task.steps.take().unwrap_or_default();
                steps.remove(i);
                task.steps = if steps.is_empty() { None } else { Some(steps) };
                say(task, format!("removed step {words}"));
            }
            StepEdit::Move { before, .. } => {
                let steps = task.steps.take().unwrap_or_default();
                task.steps = Some(placed(steps, i, before.as_deref()));
                let to = match before.as_deref() {
                    Some(b) if !b.is_empty() => format!("before {b}"),
                    _ => "to the end".to_owned(),
                };
                say(task, format!("moved step {words} {to}"));
            }
            StepEdit::By { by, .. } => {
                if let Some(s) = task.steps.as_mut() {
                    s[i].by = by.clone();
                }
                say(
                    task,
                    format!(
                        "step {words} is {}'s now",
                        by.as_deref().unwrap_or("its lander")
                    ),
                );
            }
            StepEdit::Skip { why, .. } => {
                if let Some(s) = task.steps.as_mut() {
                    s[i].progress = StepProgress::Ended {
                        end: StepEnd::Skipped {
                            by: mark.by.to_owned(),
                            seq: mark.seq,
                            ts: mark.at,
                            why: why.clone(),
                        },
                    };
                }
                say(task, format!("skipped step {words}: {why}"));
            }
            StepEdit::Wait { reason, ms, .. } => {
                let until = current(task).then_some(mark.at + ms);
                let hold = held(task);
                if let Some(s) = task.steps.as_mut() {
                    s[i].wait = Some(StepWait::Timed {
                        reason: reason.clone(),
                        ms: *ms,
                        until,
                    });
                    if hold {
                        let was = s[i].hold.take().unwrap_or_default();
                        s[i].hold = Some(StepHoldTimes {
                            until: Some(mark.at + ms),
                            ..was
                        });
                    }
                }
                say(task, format!("step {words} waits: {reason}"));
            }
            StepEdit::Hold { reason, .. } => {
                if let Some(s) = task.steps.as_mut() {
                    s[i].wait = Some(StepWait::Hold {
                        reason: reason.clone(),
                        by: mark.by.to_owned(),
                        seq: mark.seq,
                    });
                }
                say(task, format!("step {words} is held: {reason}"));
            }
            StepEdit::Unhold { .. } => {
                let mut ended = None;
                if let Some(s) = task.steps.as_mut() {
                    s[i].wait = None;
                    if let Some(seen) = seen_of(&s[i]).cloned() {
                        s[i].progress = StepProgress::Ended {
                            end: StepEnd::Detected {
                                by: seen.by.clone(),
                                seq: seen.seq,
                                ts: seen.at.unwrap_or(mark.at),
                                saw: seen.saw.clone(),
                            },
                        };
                        ended = Some(seen.saw);
                    }
                }
                match ended {
                    Some(saw) => say(
                        task,
                        format!(
                            "step {words}'s hold is lifted; it ended with what was seen while held: {saw}"
                        ),
                    ),
                    None => say(task, format!("step {words}'s hold is lifted")),
                }
            }
            StepEdit::Run { run, expected, .. } => {
                let was_run = task.steps.as_ref().and_then(|s| s[i].run.clone());
                let Some(expected) = expected.or(was_run.as_ref().map(|r| r.expected)) else {
                    return;
                };
                if was_run.as_ref().and_then(|r| r.id.as_deref()) != Some(run.as_str()) {
                    if let Some(s) = task.steps.as_mut() {
                        s[i].progress = StepProgress::Open { seen: None };
                    }
                }
                let due = current(task).then_some(mark.at + expected);
                let hold = held(task);
                if let Some(s) = task.steps.as_mut() {
                    s[i].run = Some(StepRun {
                        id: Some(run.clone()),
                        expected,
                        due,
                    });
                    if hold {
                        let was = s[i].hold.take().unwrap_or_default();
                        s[i].hold = Some(StepHoldTimes {
                            due: Some(mark.at + expected),
                            ..was
                        });
                    }
                }
                say(task, format!("step {words} waits on run {run}"));
            }
            StepEdit::Add { .. } => return,
        }
    }
    task.updated_at = mark.at;
    advance(task, mark);
}
