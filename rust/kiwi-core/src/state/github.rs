//! Port of packages/core/src/state/github.ts.
//!
//! What the channel knows of its GitHub repos: PRs, checks, issues, merge rules, releases
//! and workflow runs, folded from the owner's app's `github` notes. The record types live
//! in `state::types` (`GithubState`, `GithubPr`, …).

use std::collections::BTreeMap;

use crate::js;
use crate::serde_util::OMap;
use crate::state::types::{
    GithubCheck, GithubIssue, GithubPr, GithubRelease, GithubRules, GithubRun, GithubState,
    IssueState, PastPr, PastPrs, PrState, RunAttempt,
};
use crate::wire::{GithubEvent, GithubNote, handoff_url};

const MAX_RELEASES: usize = 30;
const MAX_SHAS: usize = 300;
const MAX_RUNS: usize = 500;
const MAX_ATTEMPTS: usize = 8;

/// JavaScript truthiness of an optional string.
fn truthy(s: &Option<String>) -> bool {
    s.as_deref().is_some_and(|s| !s.is_empty())
}

/// JavaScript truthiness of an optional number.
fn set(n: Option<i64>) -> Option<i64> {
    n.filter(|&n| n != 0)
}

/// Only a non-empty string, as `...(x ? { x } : {})` keeps it.
fn kept(s: &Option<String>) -> Option<String> {
    s.clone().filter(|s| !s.is_empty())
}

pub fn pr_key(repo: &str, number: i64) -> String {
    format!("{}#{number}", js::lower(repo))
}

pub fn past_from(kept: &[PastPrs]) -> OMap<String, PastPr> {
    let mut past = OMap::new();
    for r in kept {
        for &n in &r.merged {
            past.insert(pr_key(&r.repo, n), PastPr::Merged);
        }
        for &(n, seq, happened) in &r.closed {
            past.insert(pr_key(&r.repo, n), PastPr::Closed { seq, happened });
        }
    }
    past
}

/// Every pull request a base leaves out, by repo, in order.
pub fn past_of(g: &GithubState, keeps: impl Fn(&GithubPr) -> bool) -> Vec<PastPrs> {
    let mut repos: BTreeMap<&str, BTreeMap<i64, PastPr>> = BTreeMap::new();
    let known = g.past.iter().map(|(key, p)| (key, Some(p.clone())));
    let now = g.prs.iter().map(|(key, p)| {
        let past = (!keeps(p)).then_some(match p.state {
            PrState::Merged => PastPr::Merged,
            _ => PastPr::Closed {
                seq: p.seq,
                happened: p.happened,
            },
        });
        (key, past)
    });
    for (key, past) in known.chain(now) {
        let Some((repo, number)) = key.rsplit_once('#') else {
            continue;
        };
        let Ok(number) = number.parse::<i64>() else {
            continue;
        };
        match past {
            Some(p) => {
                repos.entry(repo).or_default().insert(number, p);
            }
            None => {
                if let Some(r) = repos.get_mut(repo) {
                    r.remove(&number);
                }
            }
        }
    }
    repos
        .into_iter()
        .filter(|(_, prs)| !prs.is_empty())
        .map(|(repo, prs)| {
            let mut kept = PastPrs {
                repo: repo.to_string(),
                ..PastPrs::default()
            };
            for (n, p) in prs {
                match p {
                    PastPr::Merged => kept.merged.push(n),
                    PastPr::Closed { seq, happened } => kept.closed.push((n, seq, happened)),
                }
            }
            kept
        })
        .collect()
}

pub fn sha_key(repo: &str, sha: &str) -> String {
    format!("{}@{sha}", js::lower(repo))
}

pub fn run_key(repo: &str, run: i64) -> String {
    format!("{}/{run}", js::lower(repo))
}

fn add_run(g: &mut GithubState, i: &GithubNote, seq: i64) {
    if i.event != GithubEvent::WorkflowRun {
        return;
    }
    let (Some(run), Some(started)) = (set(i.run), i.started) else {
        return;
    };
    let key = run_key(&i.repo, run);
    let was = g.runs.get(&key);
    let title = was
        .and_then(|w| w.title.clone())
        .or_else(|| i.title.clone());
    let i_attempt = i.attempt.unwrap_or(1);
    let was_attempt = was.and_then(|w| w.attempt).unwrap_or(1);
    let attempt = i_attempt.max(was_attempt);
    let rerun = i_attempt > was_attempt;
    let conclusion = if i_attempt < was_attempt {
        was.and_then(|w| w.conclusion.clone())
    } else {
        i.conclusion.clone().or_else(|| {
            if rerun {
                None
            } else {
                was.and_then(|w| w.conclusion.clone())
            }
        })
    };
    let started = started.min(was.map_or(started, |w| w.started));
    if g.runs_since.is_none() {
        g.runs_since = Some(seq);
    }
    g.runs.reinsert(
        key,
        GithubRun {
            repo: i.repo.clone(),
            run,
            title: title.filter(|t| !t.is_empty()),
            started,
            attempt: (attempt > 1).then_some(attempt),
            conclusion: conclusion.filter(|c| !c.is_empty()),
        },
    );
    let over = g.runs.len().saturating_sub(MAX_RUNS);
    let old: Vec<GithubRun> = g.runs.values().take(over).cloned().collect();
    for old in old {
        g.runs.delete(&run_key(&old.repo, old.run));
        g.runs_forgotten = Some(g.runs_forgotten.unwrap_or(old.started).max(old.started));
    }
}

/// Whether the runs the channel knows can't tell what ran for this task: none recorded
/// since before it, or some forgotten from after it was filed.
pub fn runs_unknown_since(g: &GithubState, task_id: i64, created_rts: Option<i64>) -> bool {
    let Some(created) = created_rts else {
        return true;
    };
    match g.runs_since {
        None => true,
        Some(since) if since > task_id => true,
        _ => g.runs_forgotten.is_some_and(|f| f >= created),
    }
}

pub fn run_start<'a>(g: &'a GithubState, id: &str, since: i64) -> Option<&'a GithubRun> {
    let mut first: Option<&GithubRun> = None;
    for r in g.runs.values() {
        if (r.title.as_deref() == Some(id) || r.run.to_string() == id)
            && r.started >= since
            && first.is_none_or(|f| r.started < f.started)
        {
            first = Some(r);
        }
    }
    first
}

fn behind(i: &GithubNote, was: &GithubCheck) -> bool {
    let order = match (set(i.run), set(was.run)) {
        (Some(a), Some(b)) => match a - b {
            0 => i.attempt.unwrap_or(1) - was.attempt.unwrap_or(1),
            d => d,
        },
        _ => 0,
    };
    order < 0 || (order == 0 && truthy(&was.conclusion) && !truthy(&i.conclusion))
}

fn older(i: &GithubNote, was_happened: Option<i64>) -> bool {
    matches!((i.happened, was_happened), (Some(a), Some(b)) if a < b)
}

fn attempts_with(attempts: Option<&[RunAttempt]>, i: &GithubNote) -> Option<Vec<RunAttempt>> {
    let Some(run) = set(i.run) else {
        return attempts.map(<[RunAttempt]>::to_vec);
    };
    let attempt = i.attempt.unwrap_or(1);
    let list = attempts.unwrap_or(&[]);
    let was = list
        .iter()
        .position(|a| a.run == run && a.attempt == attempt);
    let mut next = match was {
        Some(w) => list[w].clone(),
        None => RunAttempt {
            run,
            attempt,
            started: None,
            conclusion: None,
            completed: None,
        },
    };
    if truthy(&i.conclusion) {
        next.conclusion = i.conclusion.clone();
        if let Some(h) = i.happened {
            next.completed = Some(h);
        }
    } else if let Some(h) = i.happened {
        if next.started.is_none_or(|s| h < s) {
            next.started = Some(h);
        }
    }
    let mut out: Vec<RunAttempt> = list
        .iter()
        .enumerate()
        .filter(|(k, _)| Some(*k) != was)
        .map(|(_, a)| a.clone())
        .collect();
    out.push(next);
    out.sort_by(|a, b| a.run.cmp(&b.run).then(a.attempt.cmp(&b.attempt)));
    let cut = out.len().saturating_sub(MAX_ATTEMPTS);
    Some(out.split_off(cut))
}

/// Whether `run` was the check's current attempt at `x` and had passed by then.
pub fn succeeded_by(check: &GithubCheck, run: i64, x: i64) -> bool {
    let attempts = match &check.attempts {
        Some(a) => a.clone(),
        None => match check.run {
            Some(r) => vec![RunAttempt {
                run: r,
                attempt: check.attempt.unwrap_or(1),
                started: None,
                conclusion: kept(&check.conclusion),
                completed: check.completed_at,
            }],
            None => vec![],
        },
    };
    let current = attempts.iter().rfind(|a| a.started.is_none_or(|s| s <= x));
    current.is_some_and(|c| {
        c.run == run
            && c.conclusion.as_deref() == Some("success")
            && c.completed.is_some_and(|d| d <= x)
    })
}

/// The pull request as the channel last knew it: its state, first message and time.
fn known_pr(g: &GithubState, key: &str) -> Option<(PrState, Option<i64>, Option<i64>)> {
    if let Some(p) = g.prs.get(key) {
        return Some((p.state, Some(p.seq), p.happened));
    }
    g.past.get(key).map(|p| match p {
        PastPr::Merged => (PrState::Merged, None, None),
        PastPr::Closed { seq, happened } => (PrState::Closed, Some(*seq), *happened),
    })
}

fn stale_pr(i: &GithubNote, was: Option<(PrState, Option<i64>, Option<i64>)>) -> bool {
    was.is_some_and(|(state, _, happened)| {
        (state == PrState::Merged && i.merged != Some(true)) || older(i, happened)
    })
}

fn note_pr_state(i: &GithubNote) -> Option<PrState> {
    if i.merged == Some(true) {
        Some(PrState::Merged)
    } else {
        match i.state.as_deref() {
            Some("closed") => Some(PrState::Closed),
            Some("open") => Some(PrState::Open),
            _ => None,
        }
    }
}

fn note_issue_state(i: &GithubNote) -> Option<IssueState> {
    match i.state.as_deref() {
        Some("closed") => Some(IssueState::Closed),
        Some("open") => Some(IssueState::Open),
        _ => None,
    }
}

fn apply_pr(g: &mut GithubState, i: &GithubNote, number: i64, seq: i64) {
    let key = pr_key(&i.repo, number);
    let known = known_pr(g, &key);
    if stale_pr(i, known) {
        return;
    }
    let was = g.prs.get(&key);
    let state = note_pr_state(i).unwrap_or(known.map_or(PrState::Open, |(state, _, _)| state));
    let happened = i.happened.or(known.and_then(|(_, _, happened)| happened));
    let seq = known.and_then(|(_, first, _)| first).unwrap_or(seq);
    let merged_at = if i.merged == Some(true) {
        i.happened.or(was.and_then(|w| w.merged_at))
    } else {
        None
    };
    let was_by = was.is_some_and(|w| truthy(&w.by));
    let mut pr = match was {
        Some(w) => w.clone(),
        None => GithubPr {
            repo: String::new(),
            number,
            title: None,
            url: None,
            state,
            branch: None,
            sha: None,
            merge: None,
            by: None,
            additions: None,
            deletions: None,
            files: None,
            at: i.at,
            happened: None,
            merged_at: None,
            seq,
        },
    };
    pr.repo = i.repo.clone();
    pr.number = number;
    pr.state = state;
    pr.at = i.at;
    if happened.is_some() {
        pr.happened = happened;
    }
    if merged_at.is_some() {
        pr.merged_at = merged_at;
    }
    if truthy(&i.title) {
        pr.title = i.title.clone();
    }
    if truthy(&i.url) {
        pr.url = i.url.clone();
    }
    if truthy(&i.branch) {
        pr.branch = i.branch.clone();
    }
    if truthy(&i.sha) {
        pr.sha = i.sha.clone();
    }
    if truthy(&i.merge) && i.merged == Some(true) {
        pr.merge = i.merge.clone();
    }
    if truthy(&i.by) && !was_by {
        pr.by = i.by.clone();
    }
    if i.additions.is_some() {
        pr.additions = i.additions;
    }
    if i.deletions.is_some() {
        pr.deletions = i.deletions;
    }
    if i.files.is_some() {
        pr.files = i.files;
    }
    g.prs.insert(key, pr);
}

fn apply_check(g: &mut GithubState, i: &GithubNote, sha: &str, name: &str) {
    let key = sha_key(&i.repo, sha);
    let mut runs = g.checks.delete(&key).unwrap_or_default();
    let was = runs.get(name);
    let attempts = attempts_with(was.and_then(|w| w.attempts.as_deref()), i);
    match was {
        Some(w) if behind(i, w) => {
            if let Some(attempts) = attempts {
                let mut c = w.clone();
                c.attempts = Some(attempts);
                runs.insert(name.to_owned(), c);
            }
        }
        _ => {
            runs.insert(
                name.to_owned(),
                GithubCheck {
                    name: name.to_owned(),
                    status: kept(&i.status),
                    conclusion: kept(&i.conclusion),
                    url: kept(&i.url),
                    run: set(i.run),
                    attempt: set(i.attempt),
                    at: i.at,
                    completed_at: if truthy(&i.conclusion) {
                        i.happened
                    } else {
                        None
                    },
                    attempts,
                },
            );
        }
    }
    g.checks.insert(key, runs);
    while g.checks.len() > MAX_SHAS {
        g.checks.shift_remove_index(0);
    }
}

fn apply_issue(g: &mut GithubState, i: &GithubNote, number: i64, seq: i64) {
    let key = pr_key(&i.repo, number);
    let was = g.issues.get(&key);
    if older(i, was.and_then(|w| w.happened)) {
        return;
    }
    let state = note_issue_state(i).unwrap_or(was.map_or(IssueState::Open, |w| w.state));
    let same = was.filter(|w| w.state == state);
    let by = match same {
        Some(w) => w.by.clone(),
        None => i.by.clone(),
    };
    let reason = if state == IssueState::Closed {
        match same {
            Some(w) => w.reason.clone(),
            None => i.reason.clone(),
        }
    } else {
        None
    };
    let title = i
        .title
        .clone()
        .or_else(|| was.and_then(|w| w.title.clone()));
    let url = i.url.clone().or_else(|| was.and_then(|w| w.url.clone()));
    let happened = i.happened.or(was.and_then(|w| w.happened));
    let issue = GithubIssue {
        repo: i.repo.clone(),
        number,
        title: kept(&title),
        url: kept(&url),
        state,
        reason: kept(&reason),
        by: kept(&by),
        at: i.at,
        happened,
        seq: same.map_or(seq, |w| w.seq),
    };
    g.issues.insert(key, issue);
}

fn apply_push(g: &mut GithubState, i: &GithubNote, branch: &str, sha: &str) {
    let repo = js::lower(&i.repo);
    for pr in g.prs.values_mut() {
        if pr.state == PrState::Open
            && pr.branch.as_deref() == Some(branch)
            && js::lower(&pr.repo) == repo
            && !older(i, pr.happened)
        {
            pr.sha = Some(sha.to_owned());
            pr.at = i.at;
            if i.happened.is_some() {
                pr.happened = i.happened;
            }
        }
    }
}

pub fn apply_github(g: &mut GithubState, items: &[GithubNote], seq: i64) {
    for i in items {
        add_run(g, i, seq);
        let number = set(i.number);
        let sha = i.sha.as_deref().filter(|s| !s.is_empty());
        let name = i.name.as_deref().filter(|s| !s.is_empty());
        let branch = i.branch.as_deref().filter(|s| !s.is_empty());
        match i.event {
            GithubEvent::PullRequest if number.is_some() => {
                apply_pr(g, i, number.unwrap_or_default(), seq)
            }
            GithubEvent::CheckRun | GithubEvent::WorkflowRun if sha.is_some() && name.is_some() => {
                apply_check(g, i, sha.unwrap_or_default(), name.unwrap_or_default())
            }
            GithubEvent::Issues if number.is_some() => {
                apply_issue(g, i, number.unwrap_or_default(), seq)
            }
            GithubEvent::Push if branch.is_some() && sha.is_some() => {
                apply_push(g, i, branch.unwrap_or_default(), sha.unwrap_or_default())
            }
            _ => {}
        }
    }
}

/// The notes that would change what the channel shows: new, or different from what it holds.
pub fn github_news(g: &GithubState, notes: &[GithubNote]) -> Vec<GithubNote> {
    notes
        .iter()
        .filter(|i| {
            let number = set(i.number);
            match i.event {
                GithubEvent::PullRequest if number.is_some() => {
                    let key = pr_key(&i.repo, number.unwrap_or_default());
                    if stale_pr(i, known_pr(g, &key)) {
                        return false;
                    }
                    let was = g.prs.get(&key);
                    let state = note_pr_state(i).unwrap_or(PrState::Open);
                    match was {
                        None => true,
                        Some(w) => {
                            w.state != state
                                || (truthy(&i.title) && w.title != i.title)
                                || (state == PrState::Open && truthy(&i.sha) && w.sha != i.sha)
                        }
                    }
                }
                GithubEvent::Issues if number.is_some() => {
                    let was = g.issues.get(&pr_key(&i.repo, number.unwrap_or_default()));
                    if older(i, was.and_then(|w| w.happened)) {
                        return false;
                    }
                    let state = if i.state.as_deref() == Some("closed") {
                        IssueState::Closed
                    } else {
                        IssueState::Open
                    };
                    match was {
                        None => true,
                        Some(w) => w.state != state || (truthy(&i.title) && w.title != i.title),
                    }
                }
                GithubEvent::CheckRun | GithubEvent::WorkflowRun
                    if truthy(&i.sha) && truthy(&i.name) =>
                {
                    let was = g
                        .checks
                        .get(&sha_key(&i.repo, i.sha.as_deref().unwrap_or_default()))
                        .and_then(|c| c.get(i.name.as_deref().unwrap_or_default()));
                    match was {
                        None => true,
                        Some(w) => {
                            !behind(i, w) && (w.status != i.status || w.conclusion != i.conclusion)
                        }
                    }
                }
                _ => false,
            }
        })
        .cloned()
        .collect()
}

pub fn repo_key(repo: &str) -> String {
    js::lower(repo)
}

pub fn rules_of<'a>(g: &'a GithubState, repo: &str) -> Option<&'a GithubRules> {
    g.rules.get(&repo_key(repo))
}

/// A record with a link that `link_safe` may drop.
pub trait HasUrl {
    fn url_mut(&mut self) -> &mut Option<String>;
}

impl HasUrl for GithubPr {
    fn url_mut(&mut self) -> &mut Option<String> {
        &mut self.url
    }
}

impl HasUrl for GithubIssue {
    fn url_mut(&mut self) -> &mut Option<String> {
        &mut self.url
    }
}

impl HasUrl for GithubCheck {
    fn url_mut(&mut self) -> &mut Option<String> {
        &mut self.url
    }
}

impl HasUrl for GithubNote {
    fn url_mut(&mut self) -> &mut Option<String> {
        &mut self.url
    }
}

/// The record with its link only when the link is a plain https one. (TypeScript's
/// `omit(x, "url")` is clearing the field here.)
pub fn link_safe<T: HasUrl + Clone>(x: &T) -> T {
    let mut out = x.clone();
    let url = out.url_mut();
    if url.as_deref().is_some_and(|u| !handoff_url(u)) {
        *url = None;
    }
    out
}

pub fn releases_from(list: Option<&[GithubRelease]>) -> OMap<String, Vec<GithubRelease>> {
    let mut releases = OMap::new();
    for r in list.unwrap_or(&[]) {
        add_release(&mut releases, r.clone());
    }
    releases
}

/// Reads and writes `releases`.
pub fn add_release(releases: &mut OMap<String, Vec<GithubRelease>>, r: GithubRelease) {
    let key = repo_key(&r.repo);
    let mut kept: Vec<GithubRelease> = releases
        .get(&key)
        .map(|l| l.iter().filter(|x| x.tag != r.tag).cloned().collect())
        .unwrap_or_default();
    kept.push(r);
    kept.sort_by_key(|x| x.at);
    let cut = kept.len().saturating_sub(MAX_RELEASES);
    releases.insert(key, kept.split_off(cut));
}

/// Reads and writes `releases`.
pub fn drop_release(releases: &mut OMap<String, Vec<GithubRelease>>, repo: &str, tag: &str) {
    let key = repo_key(repo);
    let kept: Vec<GithubRelease> = releases
        .get(&key)
        .map(|l| l.iter().filter(|x| x.tag != tag).cloned().collect())
        .unwrap_or_default();
    if kept.is_empty() {
        releases.delete(&key);
    } else {
        releases.insert(key, kept);
    }
}

fn same_commit(a: &str, b: &str) -> bool {
    js::len(a) >= 7 && js::len(b) >= 7 && (a.starts_with(b) || b.starts_with(a))
}

pub fn release_of<'a>(g: &'a GithubState, pr: &GithubPr) -> Option<&'a GithubRelease> {
    if pr.state != PrState::Merged {
        return None;
    }
    let merge = pr.merge.as_deref().filter(|m| !m.is_empty());
    g.releases.get(&repo_key(&pr.repo))?.iter().find(|r| {
        r.prs.contains(&pr.number)
            || merge.is_some_and(|m| r.shas.iter().any(|s| same_commit(s, m)))
    })
}

pub fn issue_of<'a>(g: &'a GithubState, repo: &str, number: i64) -> Option<&'a GithubIssue> {
    g.issues.get(&pr_key(repo, number))
}

pub fn pr_checks<'a>(g: &'a GithubState, pr: &GithubPr) -> Vec<&'a GithubCheck> {
    match pr.sha.as_deref().filter(|s| !s.is_empty()) {
        Some(sha) => g
            .checks
            .get(&sha_key(&pr.repo, sha))
            .map(|c| c.values().collect())
            .unwrap_or_default(),
        None => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::types::GithubState;

    fn note(event: GithubEvent) -> GithubNote {
        serde_json::from_value(serde_json::json!({"event": event, "repo": "o/r", "at": 999}))
            .unwrap()
    }

    // github-event-times.test.ts: "the earliest start GitHub reports for a run stays, with
    // the first run-name, found by name or by id (T2183)"
    #[test]
    fn the_earliest_start_and_first_name_stay() {
        let mut g = GithubState::default();
        let at = |s: &str| s.parse::<jiff::Timestamp>().unwrap().as_millisecond();
        let run = |started: i64, title: Option<&str>| GithubNote {
            run: Some(9),
            name: Some("Deploy".into()),
            sha: Some("a".repeat(40)),
            started: Some(started),
            title: title.map(str::to_owned),
            ..note(GithubEvent::WorkflowRun)
        };
        apply_github(
            &mut g,
            &[
                run(at("2026-11-06T10:20:00Z"), Some("job-1")),
                run(at("2026-11-06T09:40:00Z"), None),
                run(at("2026-11-06T10:30:00Z"), Some("job-2")),
            ],
            1,
        );
        let runs: Vec<&GithubRun> = g.runs.values().collect();
        assert_eq!(
            runs,
            [&GithubRun {
                repo: "o/r".into(),
                run: 9,
                title: Some("job-1".into()),
                started: at("2026-11-06T09:40:00Z"),
                attempt: None,
                conclusion: None,
            }]
        );
        assert_eq!(run_start(&g, "job-1", 0).map(|r| r.run), Some(9));
        assert_eq!(
            run_start(&g, "9", 0).and_then(|r| r.title.as_deref()),
            Some("job-1")
        );
        assert!(run_start(&g, "job-2", 0).is_none());
        assert!(run_start(&g, "job-1", at("2026-11-06T09:40:01Z")).is_none());
    }

    // github-relay.test.ts: "a PR's size rides along: a count of zero or more, kept on the
    // PR the channel folds"
    #[test]
    fn a_prs_size_rides_along() {
        let mut g = GithubState::default();
        let pr = GithubNote {
            number: Some(7),
            state: Some("open".into()),
            additions: Some(30),
            deletions: Some(0),
            files: Some(2),
            at: 1,
            ..note(GithubEvent::PullRequest)
        };
        apply_github(&mut g, &[pr], 5);
        let got = &g.prs[&pr_key("o/r", 7)];
        assert_eq!(
            (got.additions, got.deletions, got.files),
            (Some(30), Some(0), Some(2))
        );
    }

    // github-event-times.test.ts: a finished check with no completion time has none, so it
    // never counts as held before a ship
    #[test]
    fn a_check_without_a_completion_time_has_none() {
        let mut g = GithubState::default();
        let sha = "b".repeat(40);
        let pr = GithubNote {
            number: Some(8),
            state: Some("open".into()),
            sha: Some(sha.clone()),
            ..note(GithubEvent::PullRequest)
        };
        let check = GithubNote {
            name: Some("ci-ok".into()),
            sha: Some(sha),
            run: Some(3),
            status: Some("completed".into()),
            conclusion: Some("success".into()),
            ..note(GithubEvent::CheckRun)
        };
        apply_github(&mut g, &[pr, check], 2);
        let pull = &g.prs[&pr_key("o/r", 8)];
        let checks = pr_checks(&g, pull);
        assert_eq!(checks[0].conclusion.as_deref(), Some("success"));
        assert_eq!(checks[0].completed_at, None);
        assert!(!crate::state::times::held_before(
            checks[0].completed_at,
            Some(1)
        ));
    }

    #[test]
    fn keys_lowercase_the_repo() {
        assert_eq!(pr_key("O/R", 7), "o/r#7");
        assert_eq!(sha_key("O/R", "AbC"), "o/r@AbC");
        assert_eq!(run_key("O/R", 3), "o/r/3");
    }
}
