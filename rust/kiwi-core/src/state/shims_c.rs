//! TEMPORARY: faithful ports of the functions state port C's modules call from modules
//! other agents are porting in parallel. The lead deletes this file when merging and
//! points each use at the real module. Every item names where it comes from.

use indexmap::IndexSet;
use serde::{Deserialize, Serialize};

use crate::js;
use crate::serde_util::OMap;
use crate::state::types::{
    GithubCheck, GithubPr, GithubRelease, GithubRun, GithubState, KeptHead, LandingStep, Lease,
    LeaseWaiter, Member, Persona, PrState, Role, StepDetector, StepFrom, StepProgress, StepSpec,
    StepWait, Task,
};
use crate::wire_tmp::Message;

// ---------------------------------------------------------------- steps.ts

// SHIM: from steps.ts
pub const STEPS_MAX: usize = 20;

// SHIM: from steps.ts
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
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
        ms: i64,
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
        expected: Option<i64>,
    },
}

// SHIM: from steps.ts
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunSight {
    Blind,
    Unseen,
    Running,
    Failed,
    Succeeded,
}

// SHIM: from steps.ts
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StepMove {
    Member {
        name: String,
        why: Option<&'static str>,
    },
    Run {
        behind: String,
        due: i64,
    },
    Waiting {
        until: i64,
        reason: String,
    },
    Held {
        by: String,
        reason: String,
    },
    Nobody,
}

// SHIM: from steps.ts
/// `holdOf`: the hold on a step, as (reason, by, seq).
pub fn hold_of(step: &LandingStep) -> Option<(&str, &str, i64)> {
    match &step.wait {
        Some(StepWait::Hold { reason, by, seq }) => Some((reason, by, *seq)),
        _ => None,
    }
}

// SHIM: from steps.ts
/// `timedOf`: the timed wait on a step, as (reason, ms, until).
pub fn timed_of(step: &LandingStep) -> Option<(&str, i64, Option<i64>)> {
    match &step.wait {
        Some(StepWait::Timed { reason, ms, until }) => Some((reason, *ms, *until)),
        _ => None,
    }
}

fn is_open(s: &LandingStep) -> bool {
    matches!(s.progress, StepProgress::Open { .. })
}

// SHIM: from steps.ts
pub fn current_step(t: &Task) -> Option<&LandingStep> {
    t.steps.as_ref()?.iter().find(|s| is_open(s))
}

// SHIM: from steps.ts (the index form of `currentStep`, for callers that change the step)
pub fn current_step_index(t: &Task) -> Option<usize> {
    t.steps.as_ref()?.iter().position(is_open)
}

// SHIM: from steps.ts
pub fn step_by_id<'a>(t: &'a Task, id: &str) -> Option<&'a LandingStep> {
    t.steps.as_ref()?.iter().find(|s| s.id == id)
}

// SHIM: from steps.ts
pub fn mint_steps(t: &mut Task, specs: &[StepSpec]) -> Vec<LandingStep> {
    specs
        .iter()
        .map(|spec| {
            let n = t.step_count.unwrap_or(0) + 1;
            t.step_count = Some(n);
            LandingStep {
                id: format!("s{n}"),
                words: spec.words.clone(),
                by: spec.by.clone(),
                detector: spec.detector.clone(),
                wait: spec.wait.as_ref().map(|w| StepWait::Timed {
                    reason: w.reason.clone(),
                    ms: w.ms,
                    until: None,
                }),
                run: spec.run.as_ref().map(|r| crate::state::types::StepRun {
                    id: r.id.clone(),
                    expected: r.expected,
                    due: None,
                }),
                hold: None,
                from: None,
                progress: StepProgress::Open { seen: None },
            }
        })
        .collect()
}

// SHIM: from steps.ts
pub fn arm(step: &mut LandingStep, at: i64) {
    if let Some(StepWait::Timed { ms, until, .. }) = &mut step.wait {
        if until.is_none() {
            *until = Some(at + *ms);
        }
    }
    if let Some(run) = &mut step.run {
        if run.due.is_none() {
            run.due = Some(at + run.expected);
        }
    }
}

// SHIM: from steps.ts
pub fn step_move(step: &LandingStep, lander: Option<&str>, now: i64, run: RunSight) -> StepMove {
    if let Some(StepWait::Hold { reason, by, .. }) = &step.wait {
        return StepMove::Held {
            by: by.clone(),
            reason: reason.clone(),
        };
    }
    if let Some(StepWait::Timed {
        until: Some(until),
        reason,
        ..
    }) = &step.wait
    {
        if now < *until {
            return StepMove::Waiting {
                until: *until,
                reason: reason.clone(),
            };
        }
    }
    let by = step.by.as_deref().filter(|b| !b.is_empty());
    if let (Some(r), Some(by)) = (&step.run, by) {
        if run == RunSight::Failed {
            return StepMove::Member {
                name: by.to_owned(),
                why: Some("run failed"),
            };
        }
        if run == RunSight::Blind || r.id.is_none() {
            return StepMove::Member {
                name: by.to_owned(),
                why: Some("run can't be seen"),
            };
        }
        if let Some(due) = r.due {
            if now >= due {
                return StepMove::Member {
                    name: by.to_owned(),
                    why: Some("run overran"),
                };
            }
            return StepMove::Run {
                behind: by.to_owned(),
                due,
            };
        }
    }
    match step.by.as_deref().or(lander).filter(|n| !n.is_empty()) {
        Some(name) => StepMove::Member {
            name: name.to_owned(),
            why: None,
        },
        None => StepMove::Nobody,
    }
}

// SHIM: from steps.ts
pub fn step_text(id: &str, words: &str) -> String {
    if words.is_empty() {
        id.to_owned()
    } else {
        format!("{id} “{words}”")
    }
}

// SHIM: from steps.ts
pub fn steps_of_then(then: &str) -> Vec<StepSpec> {
    let spec = |words: String, detector: Option<StepDetector>| StepSpec {
        words,
        by: None,
        detector,
        wait: None,
        run: None,
    };
    let merge = || spec("merge".into(), Some(StepDetector::PrMerged));
    if then == "merge" {
        return vec![merge()];
    }
    if then == "release:tag" {
        return vec![merge(), spec("release".into(), None)];
    }
    if let Some(pkg) = then.strip_prefix("release:npm:") {
        return vec![merge(), spec(format!("publish {pkg}"), None)];
    }
    if then == "run" {
        return vec![spec("run".into(), None)];
    }
    vec![]
}

// SHIM: from steps.ts
pub fn then_changed(t: &Task, then: &str) -> bool {
    let have: Vec<&str> = t
        .steps
        .iter()
        .flatten()
        .filter(|s| s.from == Some(StepFrom::Then))
        .map(|s| s.words.as_str())
        .collect();
    let want: Vec<String> = steps_of_then(then).into_iter().map(|s| s.words).collect();
    have.len() != want.len() || have.iter().zip(&want).any(|(a, b)| a != b)
}

// ---------------------------------------------------------------- checks.ts

// SHIM: from checks.ts
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CheckArtifact {
    Pr { repo: String, pr: i64, sha: String },
    Run { id: String },
    Npm { pkg: String, version: String },
}

// SHIM: from checks.ts
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckAsk {
    pub phase: crate::state::types::CheckPhase,
    pub decider: String,
    pub artifact: CheckArtifact,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<i64>,
}

fn letter_then(s: &str, ends: bool) -> Option<char> {
    let mut cs = s.chars();
    let first = cs.next().filter(|c| c.is_ascii_uppercase())?;
    let rest = cs.as_str().trim_start_matches(js::is_space);
    let sep = rest.starts_with([':', '.', ')', '-']);
    (sep || (ends && rest.is_empty())).then_some(first)
}

// SHIM: from checks.ts
pub fn choice_in(body: &str, choices: &[String]) -> Option<String> {
    let said = js::trim(body);
    if let Some(exact) = choices.iter().find(|c| js::trim(c) == said) {
        if !exact.is_empty() {
            return Some(exact.clone());
        }
    }
    let letter = letter_then(said, true)?;
    choices
        .iter()
        .find(|c| letter_then(c, false) == Some(letter))
        .cloned()
}

// ---------------------------------------------------------------- stage.ts

const SHA_MIN: usize = 7;

// SHIM: from stage.ts
pub fn same_head(at: &str, head: &str) -> bool {
    at == head
        || (js::len(at) >= SHA_MIN
            && js::len(head) >= SHA_MIN
            && (head.starts_with(at) || at.starts_with(head)))
}

// SHIM: from stage.ts (`round` as its `kept`)
pub fn judged_head(kept: Option<&[KeptHead]>, head: &str) -> String {
    kept.and_then(|k| k.iter().find(|k| same_head(&k.head, head)))
        .map(|k| k.approved.clone())
        .unwrap_or_else(|| head.to_owned())
}

// SHIM: from stage.ts (`round` as its `at` and `kept`)
pub fn approved_at(at: Option<&str>, kept: Option<&[KeptHead]>, head: &str) -> bool {
    match at {
        Some(at) if !at.is_empty() => same_head(at, &judged_head(kept, head)),
        _ => false,
    }
}

// ---------------------------------------------------------------- state/github.ts

// SHIM: from state/github.ts
pub fn pr_key(repo: &str, number: i64) -> String {
    format!("{}#{number}", js::lower(repo))
}

// SHIM: from state/github.ts
pub fn sha_key(repo: &str, sha: &str) -> String {
    format!("{}@{sha}", js::lower(repo))
}

// SHIM: from state/github.ts
pub fn repo_key(repo: &str) -> String {
    js::lower(repo)
}

// SHIM: from state/github.ts
pub fn runs_unknown_since(g: &GithubState, id: i64, created_rts: Option<i64>) -> bool {
    let Some(created) = created_rts else {
        return true;
    };
    match g.runs_since {
        None => true,
        Some(since) => since > id || g.runs_forgotten.is_some_and(|f| f >= created),
    }
}

// SHIM: from state/github.ts (`since` as f64 so -Infinity reads as TS does)
pub fn run_start<'a>(g: &'a GithubState, id: &str, since: f64) -> Option<&'a GithubRun> {
    let mut first: Option<&GithubRun> = None;
    for r in g.runs.values() {
        if (r.title.as_deref() == Some(id) || r.run.to_string() == id)
            && r.started as f64 >= since
            && first.is_none_or(|f| r.started < f.started)
        {
            first = Some(r);
        }
    }
    first
}

// SHIM: from state/github.ts
pub fn succeeded_by(check: &GithubCheck, run: i64, x: i64) -> bool {
    let attempts: Vec<crate::state::types::RunAttempt> = match (&check.attempts, check.run) {
        (Some(a), _) => a.clone(),
        (None, Some(r)) => vec![crate::state::types::RunAttempt {
            run: r,
            attempt: check.attempt.unwrap_or(1),
            started: None,
            conclusion: check.conclusion.clone().filter(|c| !c.is_empty()),
            completed: check.completed_at,
        }],
        (None, None) => vec![],
    };
    let current = attempts.iter().rfind(|a| a.started.is_none_or(|s| s <= x));
    current.is_some_and(|c| {
        c.run == run
            && c.conclusion.as_deref() == Some("success")
            && c.completed.is_some_and(|d| d <= x)
    })
}

fn same_commit(a: &str, b: &str) -> bool {
    js::len(a) >= 7 && js::len(b) >= 7 && (a.starts_with(b) || b.starts_with(a))
}

// SHIM: from state/github.ts
pub fn release_of<'a>(g: &'a GithubState, pr: &GithubPr) -> Option<&'a GithubRelease> {
    if pr.state != PrState::Merged {
        return None;
    }
    g.releases.get(&repo_key(&pr.repo))?.iter().find(|r| {
        r.prs.contains(&pr.number)
            || pr
                .merge
                .as_deref()
                .is_some_and(|m| !m.is_empty() && r.shas.iter().any(|s| same_commit(s, m)))
    })
}

// ---------------------------------------------------------------- prs.ts

/// `Number(digits)` for a run of ASCII digits: past i64 it saturates, as a JS number
/// would have lost precision anyway.
pub fn js_number(digits: &str) -> i64 {
    digits
        .parse::<i64>()
        .unwrap_or_else(|_| digits.parse::<f64>().map_or(0, |f| f as i64))
}

fn repo_part(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-'
}

/// A PR link found in text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrLink {
    pub url: String,
    pub repo: String,
    pub number: i64,
}

// SHIM: from prs.ts
pub fn pr_links(text: &str) -> Vec<PrLink> {
    const HEAD: &str = "https://github.com/";
    let mut seen: OMap<String, PrLink> = OMap::new();
    let mut from = 0;
    while let Some(off) = text[from..].find(HEAD) {
        let start = from + off;
        let at = start + HEAD.len();
        let rest = &text[at..];
        let owner = rest.find(|c: char| !repo_part(c)).unwrap_or(rest.len());
        let hit = (|| {
            if owner == 0 || !rest[owner..].starts_with('/') {
                return None;
            }
            let r2 = &rest[owner + 1..];
            let name = r2.find(|c: char| !repo_part(c)).unwrap_or(r2.len());
            if name == 0 || !r2[name..].starts_with("/pull/") {
                return None;
            }
            let r3 = &r2[name + 6..];
            let digits = r3.find(|c: char| !c.is_ascii_digit()).unwrap_or(r3.len());
            if digits == 0 {
                return None;
            }
            let end = at + owner + 1 + name + 6 + digits;
            Some((
                end,
                rest[..owner + 1 + name].to_owned(),
                js_number(&r3[..digits]),
            ))
        })();
        match hit {
            Some((end, repo, number)) => {
                let url = text[start..end].to_owned();
                seen.insert(url.clone(), PrLink { url, repo, number });
                from = end;
            }
            None => from = start + 1,
        }
    }
    seen.into_iter().map(|(_, v)| v).collect()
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

// SHIM: from prs.ts
pub fn proof_pr<'a>(github: &'a GithubState, t: &Task) -> Option<&'a GithubPr> {
    for p in t.proof.iter().flatten().rev() {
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

// SHIM: from prs.ts
pub fn branch_links(pr: &GithubPr, prefix: Option<&str>, id: i64, created_at: i64) -> bool {
    task_of_branch(pr.branch.as_deref(), prefix) == Some(id) && opened_after(pr, id, created_at)
}

/// The canonical form a case-insensitive (non-unicode) JS regex compares.
fn canon(c: char) -> char {
    let mut up = c.to_uppercase();
    match (up.next(), up.next()) {
        (Some(u), None) if !(c as u32 >= 128 && (u as u32) < 128) => u,
        _ => c,
    }
}

fn same_ci(a: char, b: char) -> bool {
    canon(a) == canon(b)
}

// SHIM: from prs.ts
/// `^(?:[\w.-]+\/)?PREFIX(\d{1,9})(?:$|[-_/.])`, case-insensitive.
pub fn task_of_branch(branch: Option<&str>, prefix: Option<&str>) -> Option<i64> {
    let branch = branch.filter(|b| !b.is_empty())?;
    let prefix = prefix.filter(|p| !p.is_empty())?;
    let at = |start: &str| -> Option<i64> {
        let mut rest = start.chars();
        for p in prefix.chars() {
            if !same_ci(rest.next()?, p) {
                return None;
            }
        }
        let tail = rest.as_str();
        let n = tail
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(tail.len());
        if n == 0 || n > 9 {
            return None;
        }
        let next = tail[n..].chars().next();
        if next.is_none_or(|c| matches!(c, '-' | '_' | '/' | '.')) {
            Some(js_number(&tail[..n]))
        } else {
            None
        }
    };
    let seg = branch.find(|c: char| !repo_part(c)).unwrap_or(branch.len());
    if seg > 0 && branch[seg..].starts_with('/') {
        if let Some(id) = at(&branch[seg + 1..]) {
            return Some(id);
        }
    }
    at(branch)
}

// SHIM: from prs.ts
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
    best.or_else(|| proof_pr(github, t))
}

// ---------------------------------------------------------------- changes.ts

fn mention_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')
}

fn without_quoted_lines(body: &str) -> String {
    let mut out = String::with_capacity(body.len());
    let mut line = String::new();
    let flush = |line: &mut String, out: &mut String| {
        let quoted = line.trim_start_matches([' ', '\t']).starts_with('>');
        if !quoted {
            out.push_str(line);
        }
        line.clear();
    };
    for c in body.chars() {
        if matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
            flush(&mut line, &mut out);
            out.push(c);
        } else {
            line.push(c);
        }
    }
    flush(&mut line, &mut out);
    out
}

// SHIM: from changes.ts
pub fn mentions_of(body: &str) -> IndexSet<String> {
    let text = without_quoted_lines(body);
    let cs: Vec<char> = text.chars().collect();
    let mut out = IndexSet::new();
    let name_at = |i: usize| -> Option<(usize, String)> {
        if cs.get(i) != Some(&'@') {
            return None;
        }
        let first = *cs.get(i + 1)?;
        if !first.is_ascii_alphanumeric() {
            return None;
        }
        let mut end = i + 2;
        while end < cs.len() && mention_char(cs[end]) {
            end += 1;
        }
        while !cs[end - 1].is_ascii_alphanumeric() {
            end -= 1;
        }
        Some((end, cs[i + 1..end].iter().collect()))
    };
    let mut p = 0;
    while p < cs.len() {
        let hit = if p == 0 { name_at(0) } else { None }.or_else(|| {
            let c = cs[p];
            let outside = !(c.is_ascii_alphanumeric() || matches!(c, '_' | '@' | '/' | '.' | '-'));
            if outside { name_at(p + 1) } else { None }
        });
        match hit {
            Some((end, name)) => {
                out.insert(name.to_ascii_lowercase());
                p = end;
            }
            None => p += 1,
        }
    }
    out
}

// ---------------------------------------------------------------- state/people.ts

// SHIM: from state/people.ts
pub fn is_person(m: &Member) -> bool {
    m.kind == Some(crate::state::types::MemberKind::Human) || m.owner
}

fn author_root(m: &Member) -> String {
    if is_person(m) {
        format!(
            "person:{}",
            m.sponsor
                .as_ref()
                .map_or(m.name.as_str(), |s| s.user.as_str())
        )
    } else {
        format!("seat:{}", m.name)
    }
}

// SHIM: from state/people.ts
pub fn same_author(author: Option<&Member>, editor: Option<&Member>) -> bool {
    match (author, editor) {
        (Some(a), Some(e)) => author_root(a) == author_root(e),
        _ => false,
    }
}

// SHIM: from state/people.ts
pub fn answers_decisions(members: &OMap<String, Member>, name: &str) -> bool {
    members
        .get(name)
        .is_some_and(|m| m.active && m.answers_decisions == Some(true))
}

// SHIM: from state/people.ts
pub fn answers_ask(members: &OMap<String, Member>, m: &Message, name: &str) -> bool {
    let to: &[String] = m.to.as_deref().unwrap_or(&[]);
    let plain = !m.has_handoff() && !m.has_step();
    if m.is_esc() {
        to.iter().any(|n| n == name) || (plain && answers_decisions(members, name))
    } else {
        name != m.from
    }
}

// ---------------------------------------------------------------- personality.ts

// SHIM: from personality.ts
pub fn asks_people(p: &Persona) -> bool {
    use crate::state::types::Capability;
    p.capabilities.contains(&Capability::Write)
        && p.ask_people.unwrap_or(matches!(
            p.role,
            Role::Explorer | Role::Releaser | Role::Lead
        ))
}

// ---------------------------------------------------------------- membership.ts

fn inline_control(c: char) -> bool {
    matches!(c as u32,
        0x0000..=0x001f | 0x007f..=0x009f | 0x200b..=0x200f | 0x2028..=0x202e | 0x2060..=0x2069 | 0xfeff)
}

// SHIM: from membership.ts (`s` is a string; TS gives "" for anything else)
pub fn inline_text(s: &str, max: usize) -> String {
    let mut flat = String::with_capacity(s.len());
    let mut space = false;
    for c in s.chars() {
        let c = if inline_control(c) { ' ' } else { c };
        if js::is_space(c) {
            space = true;
        } else {
            if space {
                flat.push(' ');
                space = false;
            }
            flat.push(c);
        }
    }
    if space {
        flat.push(' ');
    }
    let flat = js::trim(&flat);
    if js::len(flat) > max {
        format!("{}…", js::slice_to(flat, max.saturating_sub(1)))
    } else {
        flat.to_owned()
    }
}

// ---------------------------------------------------------------- state/leases.ts

// SHIM: from state/leases.ts
pub const LEASE_WAIT_MS: i64 = 2 * 3_600_000;

fn expire(
    queue: Vec<LeaseWaiter>,
    at: i64,
    left: &mut dyn FnMut(&LeaseWaiter, i64),
) -> Vec<LeaseWaiter> {
    let (kept, gone): (Vec<_>, Vec<_>) = queue
        .into_iter()
        .partition(|q| q.joined + LEASE_WAIT_MS > at);
    for q in &gone {
        left(q, q.joined + LEASE_WAIT_MS);
    }
    kept
}

// SHIM: from state/leases.ts
pub fn settle(lease: &mut Lease, t: i64, left: &mut dyn FnMut(&LeaseWaiter, i64)) {
    while lease.holder.is_some() && lease.until <= t {
        let ended = lease.until;
        lease.queue = expire(std::mem::take(&mut lease.queue), ended, left);
        if lease.queue.is_empty() {
            lease.holder = None;
            lease.note = None;
            break;
        }
        let next = lease.queue.remove(0);
        left(&next, ended);
        lease.holder = Some(next.name);
        lease.note = next.note;
        lease.since = ended;
        lease.until = ended + next.ttl;
    }
    lease.queue = expire(std::mem::take(&mut lease.queue), t, left);
}

// SHIM: from state/leases.ts
pub fn left_at(lease: &Lease, who: &str, now: i64) -> Option<i64> {
    let mut left = None;
    settle(&mut lease.clone(), now, &mut |q, at| {
        if q.name == who {
            left = Some(at);
        }
    });
    left
}

// ---------------------------------------------------------------- state/lead.ts

// SHIM: from state/lead.ts
pub fn lead_checkpoint_key(name: &str) -> String {
    format!("lead checkpoint/{name}")
}
