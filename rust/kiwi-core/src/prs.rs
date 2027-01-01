//! Port of packages/core/src/prs.ts (the pure parts).
//!
//! Which PR is a task's, and what its checks say.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::membership::inline_text;
use crate::serde_util::OMap;
use crate::state::github::{pr_checks, pr_key, rules_of};
use crate::state::types::{
    ChannelState, GithubPr, GithubState, MergeMethod, PrState, Task, TaskProof,
};
use crate::steps::{current_step, step_text};
use crate::wire::{IssueRef, TaskState};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrChecks {
    pub passed: i64,
    pub failed: Vec<String>,
    pub running: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting: Option<Vec<String>>,
}

pub const FAILED: &[&str] = &[
    "failure",
    "timed_out",
    "cancelled",
    "action_required",
    "startup_failure",
];

fn failed(conclusion: &str) -> bool {
    FAILED.contains(&conclusion)
}

/// Reads `github`.
pub fn checks_of(state: &ChannelState, pr: &GithubPr) -> Option<PrChecks> {
    let runs = pr_checks(&state.github, pr);
    let required = rules_of(&state.github, &pr.repo).map(|r| &r.required);
    if let Some(required) = required.filter(|r| !r.is_empty()) {
        let ran: OMap<&str, Option<&str>> = runs
            .iter()
            .map(|r| (r.name.as_str(), r.conclusion.as_deref()))
            .collect();
        let got = |n: &String| ran.get(n.as_str()).copied().flatten();
        let failed_: Vec<String> = required
            .iter()
            .filter(|n| failed(got(n).unwrap_or("")))
            .cloned()
            .collect();
        let waiting: Vec<String> = required
            .iter()
            .filter(|n| got(n).is_none_or(str::is_empty))
            .cloned()
            .collect();
        return Some(PrChecks {
            passed: (required.len() - failed_.len() - waiting.len()) as i64,
            failed: failed_,
            running: waiting.len() as i64,
            required: Some(required.clone()),
            waiting: Some(waiting),
        });
    }
    if runs.is_empty() {
        return None;
    }
    let failed_: Vec<String> = runs
        .iter()
        .filter(|r| {
            r.conclusion
                .as_deref()
                .is_some_and(|c| !c.is_empty() && failed(c))
        })
        .map(|r| r.name.clone())
        .collect();
    let running = runs
        .iter()
        .filter(|r| r.conclusion.as_deref().is_none_or(str::is_empty))
        .count();
    Some(PrChecks {
        passed: (runs.len() - failed_.len() - running) as i64,
        failed: failed_,
        running: running as i64,
        required: None,
        waiting: None,
    })
}

impl MergeMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            MergeMethod::Merge => "merge",
            MergeMethod::Squash => "squash",
            MergeMethod::Rebase => "rebase",
        }
    }
}

pub fn rules_text(required: &[String], merge: &[MergeMethod]) -> String {
    let checks = if required.is_empty() {
        "no required checks".to_owned()
    } else {
        let names: Vec<String> = required.iter().map(|c| inline_text(c, 60)).collect();
        format!("{} must pass", names.join(", "))
    };
    let by = if merge.is_empty() {
        "no method GitHub allows".to_owned()
    } else {
        merge
            .iter()
            .map(|m| m.as_str())
            .collect::<Vec<_>>()
            .join(" or ")
    };
    format!("{checks}; merges by {by}")
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrLink {
    pub url: String,
    pub repo: String,
    pub number: i64,
}

/// `[\w.-]+` from `at`: where the run ends.
fn name_run(b: &[u8], at: usize) -> usize {
    let mut i = at;
    while i < b.len() && (b[i].is_ascii_alphanumeric() || matches!(b[i], b'_' | b'.' | b'-')) {
        i += 1;
    }
    i
}

/// `/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g`, each link once.
pub fn pr_links(text: &str) -> Vec<PrLink> {
    const HEAD: &str = "https://github.com/";
    let b = text.as_bytes();
    let mut seen: OMap<String, PrLink> = OMap::new();
    let mut from = 0;
    while let Some(off) = text[from..].find(HEAD) {
        let start = from + off;
        let owner = start + HEAD.len();
        let link = (|| {
            let owner_end = name_run(b, owner);
            if owner_end == owner || b.get(owner_end) != Some(&b'/') {
                return None;
            }
            let repo_end = name_run(b, owner_end + 1);
            if repo_end == owner_end + 1 || !text[repo_end..].starts_with("/pull/") {
                return None;
            }
            let digits = repo_end + "/pull/".len();
            let mut end = digits;
            while end < b.len() && b[end].is_ascii_digit() {
                end += 1;
            }
            (end > digits).then_some((owner_end, repo_end, digits, end))
        })();
        match link {
            Some((_, repo_end, digits, end)) => {
                let url = text[start..end].to_owned();
                let number = text[digits..end].parse::<f64>().unwrap_or(f64::NAN) as i64;
                seen.insert(
                    url.clone(),
                    PrLink {
                        url,
                        repo: text[owner..repo_end].to_owned(),
                        number,
                    },
                );
                from = end;
            }
            None => from = start + 1,
        }
    }
    seen.into_iter().map(|(_, v)| v).collect()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskPr<'a> {
    pub pr: &'a GithubPr,
    pub checks: Option<PrChecks>,
}

fn rank_pr(p: &GithubPr) -> i32 {
    i32::from(p.state == PrState::Open)
}

fn better_pr(p: &GithubPr, held: Option<&GithubPr>) -> bool {
    match held {
        None => true,
        Some(h) => rank_pr(p) > rank_pr(h) || (rank_pr(p) == rank_pr(h) && p.at > h.at),
    }
}

/// The newest proof link that names a PR the channel knows.
pub fn proof_pr<'a>(github: &'a GithubState, proof: Option<&[TaskProof]>) -> Option<&'a GithubPr> {
    for p in proof.unwrap_or(&[]).iter().rev() {
        for l in pr_links(&p.url) {
            if let Some(pr) = github.prs.get(&pr_key(&l.repo, l.number)) {
                return Some(pr);
            }
        }
    }
    None
}

fn opened_after(pr: &GithubPr, id: i64, created_at: i64) -> bool {
    pr.seq > id && !pr.merged_at.is_some_and(|m| m < created_at)
}

/// Whether a PR's branch names task `id` (filed at `created_at`) and came after it.
pub fn branch_links(pr: &GithubPr, prefix: Option<&str>, id: i64, created_at: i64) -> bool {
    task_of_branch(pr.branch.as_deref(), prefix) == Some(id) && opened_after(pr, id, created_at)
}

pub fn tasks_named_by<'a>(pr: &GithubPr, tasks: &'a OMap<i64, Task>) -> Vec<&'a Task> {
    let branch = pr.branch.as_deref().unwrap_or_default();
    let b = branch.as_bytes();
    let number_ends = |end: usize| end == b.len() || matches!(b[end], b'-' | b'_' | b'/' | b'.');
    let id_at = |at: usize| {
        let digits = b[at..].iter().take_while(|c| c.is_ascii_digit()).count();
        let whole = digits > 0 && number_ends(at + digits);
        whole.then(|| branch[at..at + digits].parse::<i64>().ok())?
    };
    (1..b.len())
        .filter_map(id_at)
        .filter_map(|id| tasks.get(&id))
        .filter(|t| pr.seq > t.id)
        .collect()
}

/// Reads `branchPrefix` and `tasks`.
pub fn task_of_pr(
    pr: &GithubPr,
    branch_prefix: Option<&str>,
    tasks: &OMap<i64, Task>,
) -> Option<i64> {
    let id = task_of_branch(pr.branch.as_deref(), branch_prefix)?;
    let t = tasks.get(&id)?;
    opened_after(pr, t.id, t.created_at).then_some(t.id)
}

pub fn pr_of_task<'a>(
    github: &'a GithubState,
    prefix: Option<&str>,
    t: &Task,
) -> Option<&'a GithubPr> {
    let mut best: Option<&GithubPr> = None;
    for p in github.prs.values() {
        if branch_links(p, prefix, t.id, t.created_at) && better_pr(p, best) {
            best = Some(p);
        }
    }
    best.or_else(|| proof_pr(github, t.proof.as_deref()))
}

pub fn open_heads(github: &GithubState, prefix: Option<&str>, t: &Task) -> Vec<String> {
    let heads_of = |prs: Vec<&GithubPr>| -> Vec<String> {
        let open = prs.into_iter().filter(|p| p.state == PrState::Open);
        let shas = open.filter_map(|p| p.sha.clone()).filter(|s| !s.is_empty());
        shas.collect::<BTreeSet<_>>().into_iter().collect()
    };
    let by_branch = heads_of(
        github
            .prs
            .values()
            .filter(|p| branch_links(p, prefix, t.id, t.created_at))
            .collect(),
    );
    if !by_branch.is_empty() {
        return by_branch;
    }
    let proof = t.proof.iter().flatten().flat_map(|p| pr_links(&p.url));
    heads_of(
        proof
            .filter_map(|l| github.prs.get(&pr_key(&l.repo, l.number)))
            .collect(),
    )
}

/// Every task's PR. TypeScript caches this per `github` object; it's rebuilt here.
fn task_pr_index(state: &ChannelState) -> OMap<i64, TaskPr<'_>> {
    let mut best: OMap<i64, &GithubPr> = OMap::new();
    for p in state.github.prs.values() {
        let Some(id) = task_of_pr(p, state.branch_prefix.as_deref(), &state.tasks) else {
            continue;
        };
        if better_pr(p, best.get(&id).copied()) {
            best.insert(id, p);
        }
    }
    best.into_iter()
        .map(|(id, pr)| {
            (
                id,
                TaskPr {
                    pr,
                    checks: checks_of(state, pr),
                },
            )
        })
        .collect()
}

pub fn task_pr(state: &ChannelState, id: i64) -> Option<TaskPr<'_>> {
    task_pr_index(state).delete(&id)
}

/// Whether `a` and `b` are the same letter under the `i` flag without `u`.
fn same_letter(a: char, b: char) -> bool {
    fn canon(c: char) -> char {
        let mut up = c.to_uppercase();
        match (up.next(), up.next()) {
            (Some(u), None) if !((c as u32) >= 128 && (u as u32) < 128) => u,
            _ => c,
        }
    }
    a == b || canon(a) == canon(b)
}

/// The task a branch names: `[owner/]PREFIX<1–9 digits>` and then the end or one of `-_/.`.
pub fn task_of_branch(branch: Option<&str>, prefix: Option<&str>) -> Option<i64> {
    let branch = branch.filter(|b| !b.is_empty())?;
    let prefix = prefix.filter(|p| !p.is_empty())?;
    let after_prefix = |at: usize| -> Option<usize> {
        let mut rest = branch[at..].chars();
        let mut used = 0;
        for p in prefix.chars() {
            let c = rest.next()?;
            if !same_letter(c, p) {
                return None;
            }
            used += c.len_utf8();
        }
        Some(at + used)
    };
    let number_at = |at: usize| -> Option<i64> {
        let b = branch.as_bytes();
        let mut end = at;
        while end < b.len() && b[end].is_ascii_digit() {
            end += 1;
        }
        let ends = end == b.len() || matches!(b[end], b'-' | b'_' | b'/' | b'.');
        (end > at && end - at <= 9 && ends).then(|| branch[at..end].parse().unwrap_or(0))
    };
    let owner_end = name_run(branch.as_bytes(), 0);
    let owned =
        (owner_end > 0 && branch.as_bytes().get(owner_end) == Some(&b'/')).then_some(owner_end + 1);
    owned
        .into_iter()
        .chain([0])
        .find_map(|start| after_prefix(start).and_then(number_at))
}

/// The connected repos whose merge rules still require `check`. Reads `repos` and `github`.
pub fn review_still_required(state: &ChannelState, check: &str) -> Vec<String> {
    state
        .repos
        .iter()
        .filter(|repo| {
            rules_of(&state.github, repo).is_some_and(|r| r.required.iter().any(|c| c == check))
        })
        .cloned()
        .collect()
}

pub fn task_of_issue<'a>(state: &'a ChannelState, ref_: &IssueRef) -> Option<&'a Task> {
    let key = pr_key(&ref_.repo, ref_.number);
    state.tasks.values().find(|t| {
        t.state != TaskState::Done
            && t.issue
                .as_ref()
                .is_some_and(|i| pr_key(&i.repo, i.number) == key)
    })
}

pub fn parse_issue_ref(s: &str, repos: &[String]) -> Result<IssueRef, String> {
    let t = s.trim();
    let parsed: Option<(Option<&str>, i64)> = (|| {
        if let Some(rest) = t.strip_prefix("https://github.com/").or_else(|| {
            t.get(..19)
                .filter(|p| p.eq_ignore_ascii_case("https://github.com/"))
                .map(|_| &t[19..])
        }) {
            let cut = rest.find(['?', '#']).unwrap_or(rest.len());
            let path = rest[..cut].trim_end_matches('/');
            let mut parts = path.split('/');
            let owner = parts.next()?;
            let repo = parts.next()?;
            let issues = parts.next()?;
            let num = parts.next()?;
            if parts.next().is_none()
                && !owner.is_empty()
                && !repo.is_empty()
                && !owner.chars().any(char::is_whitespace)
                && !repo.chars().any(char::is_whitespace)
                && issues.eq_ignore_ascii_case("issues")
                && !num.is_empty()
                && num.len() <= 9
                && num.bytes().all(|b| b.is_ascii_digit())
            {
                let full_repo = &path[..owner.len() + 1 + repo.len()];
                return Some((Some(full_repo), num.parse().unwrap_or(0)));
            }
            return None;
        }
        if let Some((repo_part, num_part)) = t.split_once('#') {
            if repo_part.is_empty() {
                if !num_part.is_empty()
                    && num_part.len() <= 9
                    && num_part.bytes().all(|b| b.is_ascii_digit())
                {
                    return Some((None, num_part.parse().unwrap_or(0)));
                }
                return None;
            }
            let mut slash = repo_part.split('/');
            let owner = slash.next()?;
            let repo = slash.next()?;
            if slash.next().is_none()
                && !owner.is_empty()
                && !repo.is_empty()
                && !owner.chars().any(|c| c.is_whitespace() || c == '#')
                && !repo.chars().any(|c| c.is_whitespace() || c == '#')
                && !num_part.is_empty()
                && num_part.len() <= 9
                && num_part.bytes().all(|b| b.is_ascii_digit())
            {
                return Some((Some(repo_part), num_part.parse().unwrap_or(0)));
            }
            return None;
        }
        if !t.is_empty() && t.len() <= 9 && t.bytes().all(|b| b.is_ascii_digit()) {
            return Some((None, t.parse().unwrap_or(0)));
        }
        None
    })();
    let Some((repo_opt, number)) = parsed else {
        return Err(format!(
            "\"{t}\" isn't an issue: say 12, owner/repo#12 or its GitHub link"
        ));
    };
    let repo = match repo_opt {
        Some(r) => r,
        None => {
            if repos.len() == 1 {
                repos[0].as_str()
            } else if !repos.is_empty() {
                return Err(format!(
                    "say which repo: {}",
                    repos
                        .iter()
                        .map(|r| format!("{r}#{number}"))
                        .collect::<Vec<_>>()
                        .join(" or ")
                ));
            } else {
                return Err(
                    "the channel has no repo connected: the owner connects one in the app's GitHub settings"
                        .into(),
                );
            }
        }
    };
    let Some(known) = repos.iter().find(|r| r.eq_ignore_ascii_case(repo)) else {
        let suffix = if repos.is_empty() {
            String::new()
        } else {
            format!(" ({})", repos.join(", "))
        };
        return Err(format!("{repo} isn't one of the channel's repos{suffix}"));
    };
    if number == 0 {
        return Err(format!("\"{t}\" has no issue number"));
    }
    Ok(IssueRef {
        repo: known.clone(),
        number,
    })
}

pub fn landing_waits(task: &Task) -> Option<String> {
    let step = if task.state == TaskState::Landing {
        current_step(task.steps.as_deref())
    } else {
        None
    }?;
    let mover = step
        .by
        .as_deref()
        .or(task.lander.as_deref())
        .or(task.owner.as_deref())
        .filter(|m| !m.is_empty());
    Some(format!(
        "waits for step {}{}",
        step_text(&step.id, &step.words),
        mover.map(|m| format!(", {m}'s")).unwrap_or_default()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    // github-branch.test.ts: "a branch names its task by the channel's prefix"
    #[test]
    fn a_branch_names_its_task() {
        let t = |b: Option<&str>, p: Option<&str>| task_of_branch(b, p);
        assert_eq!(t(Some("T72-branch-prs"), Some("T")), Some(72));
        assert_eq!(t(Some("bus/T11-voice-desktop"), Some("T")), Some(11));
        assert_eq!(t(Some("grok1/t101-daemon-sigterm"), Some("T")), Some(101));
        assert_eq!(t(Some("T5"), Some("T")), Some(5));
        assert_eq!(t(Some("main"), Some("T")), None);
        assert_eq!(t(Some("T5x-thing"), Some("T")), None);
        assert_eq!(t(Some("fix-T5"), Some("T")), None);
        assert_eq!(t(None, Some("T")), None);
        assert_eq!(t(Some("T72-branch-prs"), None), None);
        assert_eq!(
            t(Some("feature/KW-12-login"), Some("feature/KW-")),
            Some(12)
        );
        assert_eq!(t(Some("kw-12"), Some("KW-")), Some(12));
        assert_eq!(t(Some("T72-branch-prs"), Some("KW-")), None);
        assert_eq!(t(Some("t.5-x"), Some("t.")), Some(5));
        assert_eq!(t(Some("tx5-x"), Some("t.")), None);
    }

    // work.test.ts: a PR link is read once
    #[test]
    fn pr_links_are_read_once() {
        assert_eq!(
            pr_links("see https://github.com/o/r/pull/49 and https://github.com/o/r/pull/49 again"),
            [PrLink {
                url: "https://github.com/o/r/pull/49".into(),
                repo: "o/r".into(),
                number: 49
            }]
        );
    }

    #[test]
    fn inline_text_flattens_and_cuts() {
        assert_eq!(inline_text(" a\u{200b}b\n\tc ", 120), "a b c");
        assert_eq!(inline_text("abcdef", 4), "abc…");
    }
}
