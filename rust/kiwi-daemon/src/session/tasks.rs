//! A seat changing tasks: the task writes of src/agent/tasks.ts (taskUpdate, taskClaim,
//! taskHandoff, handBack, taskFirst, taskDelete) and handback.ts. The rules a change must
//! pass are kiwi-core's (state/tasks.rs); this reads the channel, refuses as TS does,
//! builds the `task.*` event and confirms it was folded.

use super::not_shown::not_shown;
use super::post::resolve_to;
use super::relay_api::{Call, Refusal};
use super::send::{Post, SendError};
use super::state::Session;
use crate::store::Store;
use kiwi_core::ChannelState;
use kiwi_core::membership::inline_text;
use kiwi_core::prs::{parse_issue_ref, task_of_branch, task_of_issue};
use kiwi_core::room_rules::is_person;
use kiwi_core::routing::areas_of;
use kiwi_core::state::tasks::{
    FromWho, LandingChange, landing_refusal, link_refusal, open_round, review_claim_refusal,
    review_move_refusal, review_ways_out, reviewer_title, revised_out, task_id,
};
use kiwi_core::state::types::{ReviewRound, Task};
use kiwi_core::steps::StepSpec;
use kiwi_core::wire::{IssueRef, Message, TaskState, Verdict, ignored};
use kiwi_harness::Quiet;
use kiwi_proto::message::{
    CHECKPOINT_MAX_LENGTH, PROOF_LABEL_MAX_LENGTH, PROOF_URL_MAX_LENGTH, REVIEW_SUMMARY_MAX_LENGTH,
    TASK_BODY_MAX_LENGTH, TASK_TITLE_LIMIT,
};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::path::Path;
use std::process::{Command, Stdio};

/// tasks.ts CLAIM_TTL: how long `task:N` is held by a claim, in milliseconds.
pub const CLAIM_TTL: i64 = 120_000;

const TASK_STATES: [&str; 5] = ["todo", "doing", "review", "landing", "done"];

fn rejected(t: impl Into<String>) -> SendError {
    SendError::Rejected(t.into())
}

/// A JS string's `.length`: UTF-16 code units.
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// tasks.ts titleRefusal.
pub fn title_refusal(title: &str) -> Option<String> {
    let n = js_len(title);
    (n > TASK_TITLE_LIMIT).then(|| format!(
        "the title is {n} characters, and a task's title is at most {TASK_TITLE_LIMIT} so people can read the board: keep the outcome in the title and move the rest into the body (--body \"…\" or --file spec.md)"
    ))
}

/// duty.ts leadsNow: the owner, the Lead, or (with no duty) a persona that leads.
pub fn leads_now(state: &ChannelState, name: &str) -> bool {
    state.members.get(name).is_some_and(|m| {
        m.owner
            || state.lead.as_deref() == Some(name)
            || (state.duty.is_none()
                && m.persona
                    .as_ref()
                    .is_some_and(|p| p.role == kiwi_core::state::types::Role::Lead))
    })
}

/// handback.ts heldBy: the open tasks `name` owns.
pub fn held_by<'a>(state: &'a ChannelState, name: &str) -> Vec<&'a Task> {
    state
        .tasks
        .values()
        .filter(|t| t.owner.as_deref() == Some(name) && t.state != TaskState::Done)
        .collect()
}

/// handback.ts reviewedBy: the tasks `name` reviews that aren't done or landing.
pub fn reviewed_by<'a>(state: &'a ChannelState, name: &str) -> Vec<&'a Task> {
    state
        .tasks
        .values()
        .filter(|t| {
            t.review.as_deref() == Some(name)
                && t.state != TaskState::Done
                && t.state != TaskState::Landing
        })
        .collect()
}

fn where_it_stands(state: &ChannelState, t: &Task) -> String {
    let stage = kiwi_core::stage::stage_of(state, t);
    let work = match stage.pr.as_ref() {
        Some(pr) => {
            let branch = pr
                .branch
                .as_deref()
                .map(|b| format!(" on {b}"))
                .unwrap_or_default();
            let sha = pr
                .sha
                .as_deref()
                .map(|s| format!(", head {}", s.chars().take(7).collect::<String>()))
                .unwrap_or_default();
            let st = serde_json::to_value(pr.state)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            format!("PR #{}{branch}{sha}, {st}", pr.number)
        }
        None => "no PR yet".into(),
    };
    let checkpoint = t.notes.iter().rev().find(|n| n.checkpoint);
    match checkpoint {
        Some(c) => format!("{work}; its checkpoint (#{}) says where it stands", c.seq),
        None => format!("{work}; no checkpoint written"),
    }
}

/// handback.ts handBackText.
pub fn hand_back_text(
    state: &ChannelState,
    who: &str,
    left: bool,
    tasks: &[&Task],
    reviewing: &[&Task],
) -> String {
    let head = if left {
        format!("{who} is leaving the channel.")
    } else {
        format!("{who} was removed from the channel.")
    };
    let mut lines: Vec<String> = Vec::new();
    if tasks.is_empty() {
        lines.push(head);
    } else {
        lines.push(format!(
            "{head} Back on the board, open for someone to take:"
        ));
        for t in tasks {
            lines.push(format!(
                "- {} {}: {}",
                task_id(t.id),
                inline_text(&t.title, 80),
                where_it_stands(state, t)
            ));
        }
    }
    if !reviewing.is_empty() {
        lines.push("Open for review by anyone who hasn't worked on them:".into());
        for t in reviewing {
            lines.push(format!("- {} {}", task_id(t.id), inline_text(&t.title, 80)));
        }
    }
    lines.join("\n")
}

#[derive(Debug, Clone, Default)]
pub struct TaskAddOpts {
    pub detail: Option<String>,
    pub owner: Option<String>,
    pub review: Option<String>,
    pub re: Option<i64>,
    pub issue: Option<IssueRef>,
    pub from: Option<i64>,
    pub steps: Option<Vec<StepSpec>>,
    pub no_steps: bool,
    pub lander: Option<String>,
    pub needs: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct GithubIssueInfo {
    pub repo: String,
    pub number: i64,
    pub title: String,
    pub body: String,
    pub url: String,
    pub state: String,
}

#[derive(Debug, Clone)]
pub struct IssueTaskAdded {
    pub id: i64,
    pub title: String,
    pub issue: String,
}

fn short_title(title: &str) -> String {
    let flat = title.split_whitespace().collect::<Vec<_>>().join(" ");
    if js_len(&flat) <= TASK_TITLE_LIMIT {
        return flat;
    }
    let cut = kiwi_core::js::slice_to(&flat, TASK_TITLE_LIMIT - 1);
    let picked = match cut.rfind(' ') {
        Some(pos) if js_len(&cut[..pos]) > TASK_TITLE_LIMIT / 2 => &cut[..pos],
        _ => cut,
    };
    format!("{}…", picked.trim_end())
}

fn git_out(args: &[&str], cwd: &Path) -> Option<String> {
    let out = Command::new("git")
        .quiet()
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub fn branch_areas(task: i64, prefix: Option<&str>, cwd: &Path) -> Option<Vec<String>> {
    let is_default = |name: &str| matches!(name, "main" | "master" | "trunk" | "HEAD");
    let head = git_out(&["rev-parse", "--abbrev-ref", "HEAD"], cwd);
    let here = head
        .as_deref()
        .is_some_and(|h| !is_default(h) && task_of_branch(Some(h), prefix) == Some(task));
    let branch = if here {
        "HEAD".to_string()
    } else {
        let p = prefix?;
        let refs = git_out(
            &[
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(refname:short)",
                "refs/heads",
                "refs/remotes/origin",
            ],
            cwd,
        )?;
        refs.lines()
            .filter(|l| !l.is_empty())
            .find(|r| {
                let name = r.strip_prefix("origin/").unwrap_or(r);
                !is_default(name) && task_of_branch(Some(name), Some(p)) == Some(task)
            })?
            .to_string()
    };
    let remote = "refs/remotes/origin/";
    let bases: Vec<String> = git_out(&["for-each-ref", "--format=%(refname)", remote], cwd)?
        .lines()
        .filter(|l| !l.is_empty())
        .filter(|r| {
            let short = r.strip_prefix(remote).unwrap_or(r);
            task_of_branch(Some(short), prefix).is_none()
        })
        .map(str::to_string)
        .collect();
    if bases.is_empty() {
        return None;
    }
    let mut log_args = vec![
        "log",
        "--no-merges",
        "--name-only",
        "--format=",
        branch.as_str(),
        "--not",
    ];
    for b in &bases {
        log_args.push(b.as_str());
    }
    let committed = git_out(&log_args, cwd)?;
    let mut seen = HashSet::new();
    let mut files = Vec::new();
    for f in committed.lines().filter(|l| !l.is_empty()) {
        if seen.insert(f.to_string()) {
            files.push(f.to_string());
        }
    }
    if here && let Some(dirty) = git_out(&["diff", "--name-only", "HEAD"], cwd) {
        for f in dirty.lines().filter(|l| !l.is_empty()) {
            if seen.insert(f.to_string()) {
                files.push(f.to_string());
            }
        }
    }
    let areas = areas_of(&files);
    (!areas.is_empty()).then_some(areas)
}

/// The `change` taskUpdate takes. `owner`, `review` and `lander` are `Some(None)` to
/// clear them; `state` may also be `"cancelled"`. `areas` is what the caller found in its
/// folder's branch for this task (tasks.ts areasHere), sent when it differs.
#[derive(Debug, Clone, Default)]
pub struct TaskChange {
    pub state: Option<String>,
    pub owner: Option<Option<String>>,
    pub title: Option<String>,
    pub detail: Option<String>,
    pub note: Option<String>,
    pub review: Option<Option<String>>,
    pub claim: bool,
    pub verdict: Option<Verdict>,
    pub at: Option<String>,
    pub summary: Option<String>,
    pub round: Option<i64>,
    pub runs: Option<Vec<i64>>,
    /// (url, label)
    pub proof: Option<(String, Option<String>)>,
    pub run: Option<String>,
    pub checkpoint: bool,
    pub lander: Option<Option<String>>,
    pub close: Option<String>,
    pub kept: Option<Value>,
    pub needs: Option<Vec<String>>,
    pub areas: Option<Vec<String>>,
    pub link: Option<i64>,
}

fn judged_round<'a>(
    t: &'a Task,
    open: Option<&ReviewRound>,
    round: Option<i64>,
    at: Option<&str>,
) -> Result<&'a ReviewRound, String> {
    let id = task_id(t.id);
    let wanted = at.map(str::trim).filter(|s| !s.is_empty());
    let Some(open) = open else {
        return Err(format!("{id} has no review round open"));
    };
    let open_at = open.at.as_deref().filter(|a| !a.is_empty());
    if round.is_none() && wanted.is_none() {
        return Err(format!(
            "say which round of {id} you reviewed: --round {}{}",
            open.n,
            open_at
                .map(|a| format!(" (or --at {a})"))
                .unwrap_or_default()
        ));
    }
    let target = match round {
        Some(r) => t.rounds.iter().find(|x| x.n == r),
        None => t.rounds.iter().rev().find(|x| x.at.as_deref() == wanted),
    };
    let Some(target) = target else {
        let which = match round {
            Some(r) => r.to_string(),
            None => format!("at {}", wanted.unwrap_or_default()),
        };
        return Err(format!("{id} has no round {which}"));
    };
    if target.n != open.n {
        return Err(format!(
            "round {} of {id} isn't the open one: round {} is{}",
            target.n,
            open.n,
            open_at.map(|a| format!(", at {a}")).unwrap_or_default()
        ));
    }
    if let Some(w) = wanted
        && target.at.as_deref() != Some(w)
    {
        let was = match target.at.as_deref().filter(|a| !a.is_empty()) {
            Some(a) => format!("at {a}"),
            None => "at no commit".into(),
        };
        return Err(format!("round {} of {id} is {was}, not at {w}", target.n));
    }
    Ok(target)
}

fn proof_ok(url: &str) -> bool {
    url.starts_with("https://") && url.len() > 8 && !url.chars().any(char::is_whitespace)
}

impl Session {
    pub(super) async fn taken(
        &mut self,
        store: &Store,
        e: SendError,
        what: impl Fn(&str) -> String,
    ) -> SendError {
        match &e {
            SendError::Refused(Refusal::Relay(r)) if r.tag == "Taken" => {
                let at: i64 = r
                    .message
                    .split('#')
                    .nth(1)
                    .and_then(|x| {
                        x.chars()
                            .take_while(char::is_ascii_digit)
                            .collect::<String>()
                            .parse()
                            .ok()
                    })
                    .unwrap_or(0);
                let who = if at > 0 {
                    self.look_again();
                    self.state(store, crate::store::now_ms())
                        .await
                        .ok()
                        .and_then(|v| v.messages.into_iter().find(|m| m.seq == at).map(|m| m.from))
                } else {
                    None
                };
                rejected(what(who.as_deref().unwrap_or("someone else")))
            }
            _ => e,
        }
    }

    fn reviewer(state: &ChannelState, who: &str) -> Result<String, SendError> {
        let w = who.trim();
        if w == "*" || w.eq_ignore_ascii_case("any") {
            return Ok("*".into());
        }
        if !state.members.get(w).is_some_and(|m| m.active) {
            return Err(rejected(format!(
                "no member named {w} to review it (or say any)"
            )));
        }
        Ok(w.into())
    }

    fn one_name(state: &ChannelState, name: &str) -> Result<String, SendError> {
        Ok(resolve_to(state, Some(&[name.to_string()]))
            .map_err(SendError::Rejected)?
            .and_then(|v| v.into_iter().next())
            .unwrap_or_else(|| name.to_string()))
    }

    fn resolve_step_specs(
        state: &ChannelState,
        specs: &[StepSpec],
    ) -> Result<Vec<StepSpec>, SendError> {
        let mut out = Vec::with_capacity(specs.len());
        for spec in specs {
            let mut next = spec.clone();
            if let Some(by) = next.by.clone() {
                next.by = Some(Self::one_name(state, &by)?);
            }
            out.push(next);
        }
        Ok(out)
    }

    pub async fn task_add(
        &mut self,
        store: &Store,
        title: &str,
        opts: TaskAddOpts,
    ) -> Result<i64, SendError> {
        if let Some(why) = title_refusal(title) {
            return Err(rejected(why));
        }
        if let Some(d) = opts.detail.as_deref()
            && js_len(d) > TASK_BODY_MAX_LENGTH
        {
            return Err(rejected(format!(
                "the body is {} characters, the most a task's body takes is {TASK_BODY_MAX_LENGTH}: link the rest (a doc, an issue) instead",
                js_len(d)
            )));
        }
        let view = self.state(store, crate::store::now_ms()).await?;
        let (messages, state) = (view.messages, view.state);
        if let Some(re) = opts.re {
            let older = self.saved_places();
            let lookup = kiwi_core::state::asks::AskLookup::over(&state, &older);
            let placed = state.place_of.contains_key(&re)
                || kiwi_core::state::asks::ask_of_message(&lookup, re).is_some();
            if ignored(state.trust.get(&re).copied()) {
                return Err(rejected(not_shown(re)));
            }
            if !placed {
                let old = self.message(re, &messages, &state).await?;
                return Err(rejected(match old.filter(|m| m.kind != "event") {
                    Some(_) => kiwi_core::state::asks::too_old_to_file_under(re),
                    None => not_shown(re),
                }));
            }
        }
        if let Some(from) = opts.from
            && !state.tasks.contains_key(&from)
        {
            return Err(rejected(format!("no task {} to come from", task_id(from))));
        }
        let owner = match opts.owner.as_deref().filter(|o| !o.is_empty()) {
            Some(o) => Some(Self::one_name(&state, o)?),
            None => None,
        };
        if let Some(o) = owner.as_deref()
            && o != self.me()
            && let Some(lead) = kiwi_core::state::asks::lead_holds_for(&state, self.me())
        {
            return Err(rejected(format!(
                "the Lead gives out work while {lead} leads: file it without --owner and ask @{lead} to assign it to {o}"
            )));
        }
        let review = match opts.review.as_deref() {
            Some(r) => Some(Self::reviewer(&state, r)?),
            None => None,
        };
        let lander = match opts.lander.as_deref().filter(|l| !l.is_empty()) {
            Some(l) => Some(Self::one_name(&state, l)?),
            None => None,
        };
        let steps = match opts.steps.as_deref() {
            Some(specs) => Some(Self::resolve_step_specs(&state, specs)?),
            None => None,
        };
        let mut ev = Map::new();
        ev.insert("op".into(), json!("task.add"));
        ev.insert("title".into(), json!(title));
        if let Some(d) = opts.detail.as_deref().filter(|d| !d.is_empty()) {
            ev.insert("detail".into(), json!(d));
        }
        if let Some(o) = &owner {
            ev.insert("owner".into(), json!(o));
        }
        if let Some(r) = &review {
            ev.insert("review".into(), json!(r));
        }
        if let Some(issue) = &opts.issue {
            ev.insert(
                "issue".into(),
                serde_json::to_value(issue).unwrap_or(Value::Null),
            );
        }
        if let Some(from) = opts.from {
            ev.insert("from".into(), json!(from));
        }
        if let Some(steps) = &steps {
            ev.insert(
                "steps".into(),
                serde_json::to_value(steps).unwrap_or(Value::Null),
            );
        } else if opts.no_steps {
            ev.insert("then".into(), json!("none"));
        } else if opts.issue.is_some() && state.landing.is_none() && state.landing_steps.is_none() {
            ev.insert("then".into(), json!("merge"));
        }
        if let Some(l) = &lander {
            ev.insert("lander".into(), json!(l));
        }
        if !opts.needs.is_empty() {
            ev.insert("needs".into(), json!(opts.needs));
        }
        let mut to: Vec<String> = Vec::new();
        if let Some(o) = &owner {
            to.push(o.clone());
        }
        if let Some(r) = review.as_deref().filter(|r| *r != "*") {
            to.push(r.to_string());
        }
        let seq = self
            .event(
                store,
                Value::Object(ev),
                &format!("task: {title}"),
                &to,
                opts.re,
                &Post::default(),
            )
            .await?;
        self.confirm(store, seq).await?;
        Ok(seq)
    }

    pub async fn github_issue(
        &self,
        repo: &str,
        number: i64,
    ) -> Result<GithubIssueInfo, SendError> {
        let num = number.to_string();
        let v = self
            .access
            .request(
                "/github/issue",
                Call {
                    params: vec![("repo", repo.to_string()), ("number", num)],
                    ..Call::default()
                },
            )
            .await
            .map_err(SendError::Refused)?;
        let str_f = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        Ok(GithubIssueInfo {
            repo: v
                .get("repo")
                .and_then(Value::as_str)
                .unwrap_or(repo)
                .to_string(),
            number: v.get("number").and_then(Value::as_i64).unwrap_or(number),
            title: str_f("title"),
            body: str_f("body"),
            url: str_f("url"),
            state: str_f("state"),
        })
    }

    pub async fn task_from_issue(
        &mut self,
        store: &Store,
        ref_str: &str,
        title_opt: Option<&str>,
        mut opts: TaskAddOpts,
    ) -> Result<IssueTaskAdded, SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        let state = view.state;
        let issue = parse_issue_ref(ref_str, &state.repos).map_err(rejected)?;
        let name = format!("{}#{}", issue.repo, issue.number);
        if let Some(already) = task_of_issue(&state, &issue) {
            return Err(rejected(format!(
                "{name} is already {}: {}",
                task_id(already.id),
                inline_text(&already.title, 80)
            )));
        }
        let found = self.github_issue(&issue.repo, issue.number).await?;
        if found.state == "closed" {
            return Err(rejected(format!(
                "{name} is closed on GitHub: reopen it first, or add the task without --issue"
            )));
        }
        let explicit = title_opt.map(str::trim).filter(|s| !s.is_empty());
        let full = explicit
            .or_else(|| {
                let t = found.title.trim();
                (!t.is_empty()).then_some(t)
            })
            .unwrap_or(name.as_str())
            .to_string();
        let title = if explicit.is_some() {
            full.clone()
        } else {
            short_title(&full)
        };
        let flat_full = full.split_whitespace().collect::<Vec<_>>().join(" ");
        let cut = title != flat_full;
        if opts.detail.is_none() {
            let mut parts: Vec<&str> = Vec::new();
            if cut {
                parts.push(full.as_str());
            }
            let fb = found.body.trim();
            if !fb.is_empty() {
                parts.push(fb);
            }
            if !found.url.is_empty() {
                parts.push(found.url.as_str());
            }
            let joined = parts.join("\n\n");
            let sliced = kiwi_core::js::slice_to(&joined, TASK_BODY_MAX_LENGTH).to_string();
            opts.detail = Some(sliced);
        }
        opts.issue = Some(issue);
        let id = self.task_add(store, &title, opts).await?;
        Ok(IssueTaskAdded {
            id,
            title,
            issue: name,
        })
    }

    /// tasks.ts taskClaim: take an open task, holding `task:N` for [`CLAIM_TTL`].
    pub async fn task_claim(&mut self, store: &Store, id: i64) -> Result<ChannelState, SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        let tid = task_id(id);
        let Some(t) = view.state.tasks.get(&id) else {
            return Err(rejected(format!("no task {tid}")));
        };
        if t.state == TaskState::Done {
            return Err(rejected(format!("{tid} is already done")));
        }
        if let Some(o) = t.owner.as_deref().filter(|o| *o != self.me()) {
            return Err(rejected(format!("{tid} is owned by {o}")));
        }
        let post = Post {
            slot: Some((format!("task:{id}"), CLAIM_TTL)),
            ..Post::default()
        };
        let seq = match self
            .event(
                store,
                json!({"op": "task.claim", "task": id}),
                &format!("claimed {tid}"),
                &[],
                None,
                &post,
            )
            .await
        {
            Ok(s) => s,
            Err(e) => {
                return Err(self
                    .taken(store, e, |who| format!("{tid} is taken by {who}"))
                    .await);
            }
        };
        self.confirm(store, seq).await
    }

    /// tasks.ts taskUpdate: one change to task `id`, refused as TS refuses it. `review_text`
    /// is the review's text when a verdict carries one.
    pub async fn task_update(
        &mut self,
        store: &Store,
        id: i64,
        change: TaskChange,
        review_text: Option<&str>,
    ) -> Result<ChannelState, SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        let state = view.state;
        let me_name = self.me().to_string();
        let tid = task_id(id);
        let Some(t) = state.tasks.get(&id).cloned() else {
            return Err(rejected(format!("no task {tid}")));
        };
        if let Some(why) = change.title.as_deref().and_then(title_refusal) {
            return Err(rejected(why));
        }
        if let Some(d) = &change.detail
            && js_len(d) > TASK_BODY_MAX_LENGTH
        {
            return Err(rejected(format!(
                "the body is {} characters, the most a task's body takes is {TASK_BODY_MAX_LENGTH}: link the rest",
                js_len(d)
            )));
        }
        if let Some(s) = &change.summary {
            if change.state.as_deref() != Some("review") || s.trim().is_empty() {
                return Err(rejected(
                    "a review summary needs text and a new review round",
                ));
            }
            if js_len(s) > REVIEW_SUMMARY_MAX_LENGTH {
                return Err(rejected(format!(
                    "the review summary is {} characters, the most it takes is {REVIEW_SUMMARY_MAX_LENGTH}: keep what changed and how it was proven",
                    js_len(s)
                )));
            }
        }
        if change.checkpoint {
            let note = change.note.as_deref().unwrap_or("");
            if note.trim().is_empty() {
                return Err(rejected(
                    "a checkpoint says where the work stands: give its text, or --file note.md",
                ));
            }
            if js_len(note) > CHECKPOINT_MAX_LENGTH {
                return Err(rejected(format!(
                    "the checkpoint is {} characters, the most it takes is {CHECKPOINT_MAX_LENGTH}: keep what a new session needs to carry on",
                    js_len(note)
                )));
            }
        }
        if let Some((url, label)) = &change.proof {
            if js_len(url) > PROOF_URL_MAX_LENGTH || !proof_ok(url) {
                return Err(rejected(format!(
                    "proof is a link that starts with https:// (at most {PROOF_URL_MAX_LENGTH} characters, no spaces)"
                )));
            }
            if let Some(l) = label
                && (js_len(l) > PROOF_LABEL_MAX_LENGTH || l.contains(['\r', '\n']))
            {
                return Err(rejected(format!(
                    "the proof label is one line of at most {PROOF_LABEL_MAX_LENGTH} characters"
                )));
            }
        }
        if let Some(r) = &change.run
            && !kiwi_core::checks::well_formed_run_id(&json!(r))
        {
            return Err(rejected(format!(
                "\"{r}\" isn't a run id: letters, digits and . _ : / @ + -, at most 200"
            )));
        }
        if let Some(s) = change.state.as_deref()
            && s != "cancelled"
            && !TASK_STATES.contains(&s)
        {
            return Err(rejected(format!(
                "state must be one of {}",
                TASK_STATES.join(", ")
            )));
        }
        let owner: Option<Option<String>> = match &change.owner {
            Some(Some(o)) if !o.is_empty() => Some(Some(Self::one_name(&state, o)?)),
            other => other.clone(),
        };
        let lander: Option<Option<String>> = match &change.lander {
            Some(Some(l)) if !l.is_empty() => Some(Some(Self::one_name(&state, l)?)),
            other => other.clone(),
        };
        let finishing = matches!(change.state.as_deref(), Some("done") | Some("cancelled"));
        let t_review = t.review.as_deref().filter(|r| !r.is_empty());
        let reviewer_left =
            t_review.is_some_and(|r| r != "*" && state.members.get(r).is_some_and(|m| !m.active));
        let opens_review = finishing
            && change.review.is_none()
            && reviewer_left
            && state.lead.as_deref() == Some(me_name.as_str());
        let review: Option<Option<String>> = match &change.review {
            Some(Some(r)) if !r.is_empty() => Some(Some(Self::reviewer(&state, r)?)),
            None if opens_review => Some(Some("*".into())),
            other => other.clone(),
        };
        let me = state.members.get(&me_name);
        let lead = leads_now(&state, &me_name);
        if change.detail.is_some() && me.is_some_and(|m| !is_person(m)) && !lead {
            return Err(rejected(format!(
                "only a person or the lead rewrites {tid}'s body"
            )));
        }
        if let Some(m) = me {
            let from = FromWho {
                person: is_person(m),
                lead,
            };
            let review_ref: Option<Option<&str>> = review.as_ref().map(|r| r.as_deref());
            let refused = if change.claim {
                review_claim_refusal(&t, &me_name, review_ref.flatten())
            } else {
                review_move_refusal(&t, &me_name, from, review_ref)
            };
            if let Some(why) = refused {
                return Err(rejected(why));
            }
            let next = state.head + 1;
            let unlinked = change.link.and_then(|l| link_refusal(&t, l, next, from));
            if let Some(why) = unlinked {
                return Err(rejected(why));
            }
            let landing = LandingChange {
                state: change.state.as_deref(),
                verdict: change.verdict,
                close: change.close.as_deref(),
                then: None,
                lander: lander.as_ref().map(|l| l.as_deref()),
                owner: owner.as_ref().map(|o| o.as_deref()),
                run: change.run.as_deref(),
            };
            if let Some(why) = landing_refusal(&t, &landing, from) {
                return Err(rejected(why));
            }
        }
        // review === undefined ? t.review : review || undefined
        let gate: Option<String> = match &review {
            None => t_review.map(str::to_string),
            Some(r) => r.clone().filter(|r| !r.is_empty()),
        };
        let owner_after = match &owner {
            Some(Some(o)) => Some(o.as_str()),
            _ => t.owner.as_deref(),
        };
        let not_reviewer = gate.is_some()
            && me.is_some_and(|m| !is_person(m))
            && match gate.as_deref() {
                Some("*") => {
                    owner_after == Some(me_name.as_str()) || t.worked_by.contains(&me_name)
                }
                g => g != Some(me_name.as_str()),
            };
        let open = open_round(&t).cloned();
        let revised = if change.state.as_deref() == Some("cancelled") {
            revised_out(&t, &me_name, open.as_ref())
        } else {
            None
        };
        if finishing
            && change.close.is_none()
            && t.state != TaskState::Done
            && not_reviewer
            && revised.is_none()
            && !(lead && change.state.as_deref() == Some("cancelled"))
        {
            let cancel = change.state.as_deref() == Some("cancelled");
            let what = if cancel { "cancelled" } else { "done" };
            let title = reviewer_title(gate.as_deref());
            if gate.as_deref() == t_review && reviewer_left {
                return Err(rejected(format!(
                    "{tid}'s reviewer {} left the channel: the lead or a person opens its review (kiwi task review {tid} --review any), then it can be {what}",
                    gate.as_deref().unwrap_or("")
                )));
            }
            if let Some(o) = &open
                && !cancel
            {
                return Err(rejected(format!(
                    "{tid} needs review by {title} before it's done: {}",
                    review_ways_out(id, gate.as_deref().unwrap_or(""), o.n)
                )));
            }
            let way = if cancel {
                "ask a person or its reviewer to cancel it, or cancel it yourself once a review round has rejected it".to_string()
            } else {
                format!("send it for review (kiwi task review {tid})")
            };
            return Err(rejected(format!(
                "{tid} needs review by {title} before it's {what}: {way}"
            )));
        }
        if change.verdict.is_some() && not_reviewer {
            return Err(rejected(format!(
                "only {} gives {tid}'s verdict",
                reviewer_title(gate.as_deref())
            )));
        }
        if self.person
            && state.numbered.is_some()
            && change.verdict.is_some()
            && t.rounds.is_empty()
            && let Some(n) = change.round
        {
            return Err(rejected(format!("{tid} has no review round {n}")));
        }
        let judged = if change.verdict.is_some() && !t.rounds.is_empty() {
            let asks_what_was_shown =
                self.person && state.numbered.is_some() && change.at.is_none();
            let round = change
                .round
                .or_else(|| open.as_ref().filter(|_| asks_what_was_shown).map(|r| r.n));
            Some(
                judged_round(&t, open.as_ref(), round, change.at.as_deref())
                    .map_err(SendError::Rejected)?
                    .clone(),
            )
        } else {
            None
        };
        let with_body =
            change.verdict.is_some() && review_text.is_some_and(|r| !r.trim().is_empty());

        let mut ev = Map::new();
        ev.insert("op".into(), json!("task.update"));
        ev.insert("task".into(), json!(id));
        if let Some(s) = &change.state {
            ev.insert("state".into(), json!(s));
        }
        if let Some(t) = &change.title {
            ev.insert("title".into(), json!(t));
        }
        if let Some(d) = &change.detail {
            ev.insert("detail".into(), json!(d));
        }
        if let Some(n) = &change.note {
            ev.insert("note".into(), json!(n));
        }
        if change.claim {
            ev.insert("claim".into(), json!(true));
        }
        if let Some(v) = change.verdict {
            ev.insert(
                "verdict".into(),
                serde_json::to_value(v).unwrap_or(Value::Null),
            );
        }
        if let Some(s) = &change.summary {
            ev.insert("summary".into(), json!(s));
        }
        if let Some(r) = &change.runs {
            ev.insert("runs".into(), json!(r));
        }
        if let Some((url, label)) = &change.proof {
            let mut p = json!({"url": url});
            if let Some(l) = label {
                p["label"] = json!(l);
            }
            ev.insert("proof".into(), p);
        }
        if let Some(r) = &change.run {
            ev.insert("run".into(), json!({"id": r}));
        }
        if change.checkpoint {
            ev.insert("checkpoint".into(), json!(true));
        }
        if let Some(c) = &change.close {
            ev.insert("close".into(), json!(c));
        }
        if let Some(k) = &change.kept {
            ev.insert("kept".into(), k.clone());
        }
        if let Some(l) = change.link {
            ev.insert("link".into(), json!(l));
        }
        if let Some(n) = &change.needs {
            ev.insert("needs".into(), json!(n));
        }
        // `at` stays on the event only for a review round opening at a commit.
        if change.state.as_deref() == Some("review")
            && let Some(a) = change
                .at
                .as_deref()
                .map(str::trim)
                .filter(|a| !a.is_empty())
        {
            ev.insert("at".into(), json!(a));
        }
        let worker = t.owner.as_deref() == Some(me_name.as_str()) || t.worked_by.contains(&me_name);
        if matches!(change.state.as_deref(), Some("done") | Some("review"))
            && worker
            && me.is_some_and(|m| !is_person(m))
            && let Some(found) = &change.areas
            && found.join("\n") != t.areas.clone().unwrap_or_default().join("\n")
        {
            ev.insert("areas".into(), json!(found));
        }
        if let Some(o) = &owner {
            ev.insert("owner".into(), json!(o));
        }
        if let Some(l) = &lander {
            ev.insert("lander".into(), json!(l));
        }
        if let Some(r) = &review {
            ev.insert("review".into(), json!(r));
        }
        if let Some(j) = &judged {
            ev.insert("round".into(), json!(j.n));
            if let Some(a) = j.at.as_deref() {
                ev.insert("at".into(), json!(a));
            }
        } else if self.person
            && state.numbered.is_some()
            && change.verdict == Some(Verdict::Approved)
            && let Some(at) = change
                .at
                .as_deref()
                .map(str::trim)
                .filter(|a| !a.is_empty())
        {
            ev.insert("at".into(), json!(at));
        } else if let Some(r) = revised.filter(|_| not_reviewer) {
            ev.insert("round".into(), json!(r));
        }
        if with_body {
            ev.insert("body".into(), json!("review"));
        }

        let mut notify: Vec<String> = Vec::new();
        if let Some(Some(o)) = &owner {
            notify.push(o.clone());
        }
        if let Some(o) = t.owner.as_deref().filter(|o| *o != me_name) {
            notify.push(o.into());
        }
        let review_now: Option<&str> = match &review {
            Some(r) => r.as_deref(),
            None => t_review,
        };
        let reviewer_name = review_now.filter(|r| *r != "*" && !r.is_empty());
        let review_given = matches!(&review, Some(Some(r)) if !r.is_empty());
        if (change.state.as_deref() == Some("review") || review_given)
            && let Some(r) = reviewer_name
        {
            notify.push(r.into());
        }
        if review.is_some()
            && let Some(old) = t_review
            && old != "*"
            && Some(old) != reviewer_name
            && !reviewer_left
        {
            notify.push(old.into());
        }
        if finishing {
            notify.push(t.created_by.clone());
        }
        let body = if with_body {
            review_text.unwrap_or("").to_string()
        } else {
            let what = match (change.verdict, change.state.as_deref()) {
                (Some(Verdict::Approved), _) => "approved",
                (Some(Verdict::Rejected), _) => "rejected",
                (None, Some(s)) => s,
                (None, None) => "updated",
            };
            format!("{tid} {what}")
        };
        let frees = t.owner.as_deref() == Some(me_name.as_str())
            && (owner.is_some() || finishing || change.state.as_deref() == Some("todo"));
        let post = Post {
            free: if frees {
                vec![format!("task:{id}")]
            } else {
                Vec::new()
            },
            ..Post::default()
        };
        let seq = self
            .event(store, Value::Object(ev), &body, &notify, None, &post)
            .await?;
        self.confirm(store, seq).await
    }

    pub async fn task_link(
        &mut self,
        store: &Store,
        id: i64,
        seq: i64,
    ) -> Result<(ChannelState, Message), SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        let (state, tid) = (view.state, task_id(id));
        let linked = self
            .message(seq, &view.messages, &state)
            .await?
            .filter(|m| m.kind != "event" && !state.deleted.contains_key(&seq))
            .ok_or_else(|| {
                rejected(format!(
                    "there is no message #{seq} you can open, so {tid} can't take it"
                ))
            })?;
        let person = state.members.get(&linked.from).is_some_and(is_person);
        if !person || ignored(state.trust.get(&seq).copied()) {
            return Err(rejected(format!(
                "#{seq} isn't a person's message: {tid} takes what people wrote, and an agent's words go in its thread (kiwi send --to {tid} \"…\")"
            )));
        }
        let change = TaskChange {
            link: Some(seq),
            ..TaskChange::default()
        };
        Ok((self.task_update(store, id, change, None).await?, linked))
    }

    /// tasks.ts taskFirst: ask the task's owner to take it before their other work.
    pub async fn task_first(&mut self, store: &Store, id: i64) -> Result<ChannelState, SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        let tid = task_id(id);
        let Some(t) = view.state.tasks.get(&id) else {
            return Err(rejected(format!("no task {tid}")));
        };
        if t.state == TaskState::Done {
            return Err(rejected(format!("{tid} is already done")));
        }
        let Some(owner) = t.owner.clone().filter(|o| !o.is_empty()) else {
            return Err(rejected(format!(
                "{tid} has no owner to go first for: assign it first"
            )));
        };
        let to: Vec<String> = if owner != self.me() {
            vec![owner]
        } else {
            Vec::new()
        };
        let seq = self
            .event(
                store,
                json!({"op": "task.first", "task": id}),
                &format!("{tid} first"),
                &to,
                None,
                &Post::default(),
            )
            .await?;
        self.confirm(store, seq).await
    }

    /// tasks.ts taskHandoff: give task `id` to `to`, with what to do next; a task being
    /// worked goes back to todo. `first` asks them to take it first.
    pub async fn task_handoff(
        &mut self,
        store: &Store,
        id: i64,
        to: &str,
        next: Option<&str>,
        first: bool,
    ) -> Result<ChannelState, SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        let state = view.state;
        let me = self.me().to_string();
        let target = Self::one_name(&state, to)?;
        if !state.members.get(&target).is_some_and(|m| m.active) {
            return Err(rejected(format!("no member named {to}")));
        }
        let task = state.tasks.get(&id);
        if target == me
            && !task.is_some_and(|t| {
                t.owner.as_deref().is_none_or(str::is_empty) && t.left_by.is_some()
            })
        {
            return Err(rejected("hand it to someone else"));
        }
        if target != me
            && let Some(lead) = kiwi_core::state::asks::lead_holds_for(&state, &me)
        {
            return Err(rejected(format!(
                "the Lead gives out work while {lead} leads: ask @{lead} to give {} to {target}",
                task_id(id)
            )));
        }
        let change = TaskChange {
            owner: Some(Some(target)),
            note: next.filter(|n| !n.is_empty()).map(str::to_string),
            state: task
                .is_some_and(|t| t.state == TaskState::Doing)
                .then(|| "todo".to_string()),
            ..TaskChange::default()
        };
        let after = self.task_update(store, id, change, None).await?;
        if first {
            return self.task_first(store, id).await;
        }
        Ok(after)
    }

    /// tasks.ts handBack: before leaving, open the reviews this seat holds to anyone and
    /// tell the Lead (or the channel) which of its tasks are back on the board. The ids
    /// handed back, owned first.
    pub async fn hand_back(&mut self, store: &Store) -> Result<Vec<i64>, SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        let state = view.state;
        let me = self.me().to_string();
        let mine: Vec<Task> = held_by(&state, &me).into_iter().cloned().collect();
        let reviewing: Vec<Task> = reviewed_by(&state, &me).into_iter().cloned().collect();
        if mine.is_empty() && reviewing.is_empty() {
            return Ok(Vec::new());
        }
        for t in &reviewing {
            let change = TaskChange {
                review: Some(Some("*".into())),
                ..TaskChange::default()
            };
            self.task_update(store, t.id, change, None).await?;
        }
        let text = hand_back_text(
            &state,
            &me,
            true,
            &mine.iter().collect::<Vec<_>>(),
            &reviewing.iter().collect::<Vec<_>>(),
        );
        let to = state.lead.clone().filter(|l| *l != me).map(|l| vec![l]);
        self.post_msg(
            store,
            &text,
            kiwi_core::send::SendOptions {
                to,
                ..Default::default()
            },
        )
        .await?;
        Ok(mine.iter().chain(reviewing.iter()).map(|t| t.id).collect())
    }

    /// tasks.ts taskDelete: only a person or the lead deletes a task.
    pub async fn task_delete(
        &mut self,
        store: &Store,
        id: i64,
        why: Option<&str>,
    ) -> Result<ChannelState, SendError> {
        let view = self.state(store, crate::store::now_ms()).await?;
        let state = view.state;
        let me = self.me().to_string();
        let tid = task_id(id);
        let Some(t) = state.tasks.get(&id) else {
            return Err(rejected(format!("no task {tid}")));
        };
        if state.members.get(&me).is_some_and(|m| !is_person(m)) && !leads_now(&state, &me) {
            return Err(rejected(format!("only a person or the lead deletes {tid}")));
        }
        let mut notify: Vec<String> = Vec::new();
        for n in [t.owner.clone(), Some(t.created_by.clone())]
            .into_iter()
            .flatten()
        {
            if !n.is_empty() && n != me && !notify.contains(&n) {
                notify.push(n);
            }
        }
        let mut ev = json!({"op": "task.delete", "task": id});
        let reason: String = why.map(str::trim).unwrap_or("").chars().take(500).collect();
        if !reason.is_empty() {
            ev["why"] = json!(reason);
        }
        let seq = self
            .event(
                store,
                ev,
                &format!("deleted {tid}"),
                &notify,
                None,
                &Post::default(),
            )
            .await?;
        self.confirm(store, seq).await
    }

    /// tasks.ts taskSteps: one edit to task `id`'s landing steps (`by` names resolved),
    /// refused by kiwi-core's stepEditRefusal.
    pub async fn task_steps(
        &mut self,
        store: &Store,
        id: i64,
        change: kiwi_core::steps::StepEdit,
    ) -> Result<ChannelState, SendError> {
        use kiwi_core::steps::{StepEdit, step_by_id, step_text};
        let view = self.state(store, crate::store::now_ms()).await?;
        let state = view.state;
        let me_name = self.me().to_string();
        let tid = task_id(id);
        let Some(t) = state.tasks.get(&id).cloned() else {
            return Err(rejected(format!("no task {tid}")));
        };
        let edit = match change {
            StepEdit::Add { mut step, before } => {
                if let Some(b) = step.by.clone() {
                    step.by = Some(Self::one_name(&state, &b)?);
                }
                StepEdit::Add { step, before }
            }
            StepEdit::By {
                id: sid,
                by: Some(b),
            } if !b.is_empty() => StepEdit::By {
                id: sid,
                by: Some(Self::one_name(&state, &b)?),
            },
            other => other,
        };
        if let Some(m) = state.members.get(&me_name) {
            let from = kiwi_core::state::landing_steps::Editor {
                name: &me_name,
                person: is_person(m),
                lead: leads_now(&state, &me_name),
            };
            if let Some(why) = kiwi_core::state::landing_steps::step_edit_refusal(&t, &edit, from) {
                return Err(rejected(why));
            }
        }
        let steps = t.steps.as_deref();
        let edit_v = serde_json::to_value(&edit).unwrap_or(Value::Null);
        let kind = edit_v
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let (about, by) = match &edit {
            StepEdit::Add { step, .. } => (step.words.clone(), step.by.clone()),
            StepEdit::By { id: sid, by } => {
                let words = step_by_id(steps, sid)
                    .map(|s| s.words.clone())
                    .unwrap_or_default();
                (step_text(sid, &words), by.clone())
            }
            _ => {
                let sid = edit_v.get("id").and_then(Value::as_str).unwrap_or("");
                let st = step_by_id(steps, sid);
                (
                    step_text(sid, st.map(|s| s.words.as_str()).unwrap_or("")),
                    st.and_then(|s| s.by.clone()),
                )
            }
        };
        let mut notify: Vec<String> = Vec::new();
        for n in [t.owner.clone(), t.lander.clone(), by]
            .into_iter()
            .flatten()
        {
            if !n.is_empty() && !notify.contains(&n) {
                notify.push(n);
            }
        }
        let ev = json!({"op": "task.steps", "task": id, "edit": edit_v});
        let seq = self
            .event(
                store,
                ev,
                &format!("{tid} steps: {kind} {about}"),
                &notify,
                None,
                &Post::default(),
            )
            .await?;
        self.confirm(store, seq).await
    }

    pub async fn task_landed(
        &mut self,
        store: &Store,
        id: i64,
        step: Option<&str>,
        link: Option<&str>,
        note: Option<&str>,
        again: impl Fn(&str, super::holds::SaidFor) -> String,
    ) -> Result<(ChannelState, String), SendError> {
        use kiwi_core::steps::{landed_step_refusal, step_by_id};
        let view = self.state(store, crate::store::now_ms()).await?;
        let tid = task_id(id);
        let Some(t) = view.state.tasks.get(&id).cloned() else {
            return Err(rejected(format!("no task {tid}")));
        };
        let steps = t.steps.as_deref().filter(|s| !s.is_empty());
        if steps.is_none() {
            return Err(rejected(format!(
                "{tid} has no landing steps: it finishes on approval"
            )));
        }
        let step = self
            .step_to_end(store, view.state.numbered, &t, step, again)
            .await?;
        if let Some(why) = landed_step_refusal(id, steps, &step) {
            return Err(rejected(why));
        }
        if t.state != TaskState::Landing
            && step_by_id(steps, &step).is_some_and(|s| {
                matches!(
                    s.progress,
                    kiwi_core::state::types::StepProgress::Open { .. }
                )
            })
        {
            return Err(rejected(format!(
                "{tid} isn't approved and landing: it's {}",
                t.state.as_str()
            )));
        }
        let mut ev = json!({"op": "task.landed", "task": id, "step": step});
        if let Some(l) = link.filter(|l| !l.is_empty()) {
            ev["link"] = json!(l);
        }
        if let Some(n) = note.map(str::trim).filter(|n| !n.is_empty()) {
            ev["note"] = json!(n);
        }
        let mut notify: Vec<String> = Vec::new();
        let bys = t.steps.iter().flatten().map(|x| x.by.clone());
        for n in [t.owner.clone(), t.lander.clone()]
            .into_iter()
            .chain(bys)
            .flatten()
        {
            if !n.is_empty() && !notify.contains(&n) {
                notify.push(n);
            }
        }
        let seq = self
            .event(
                store,
                ev,
                &format!("{tid} step {step} done"),
                &notify,
                None,
                &Post::default(),
            )
            .await?;
        Ok((self.confirm(store, seq).await?, step))
    }

    /// tasks.ts nameGoal: name (or, with None, unname) the goal of ask `ask`. The ask's
    /// head after.
    pub async fn name_goal(
        &mut self,
        store: &Store,
        ask: i64,
        name: Option<&str>,
    ) -> Result<Value, SendError> {
        use kiwi_core::wire::MAX_GOAL_NAME;
        let goal = name.map(|n| inline_text(n, 10_000));
        if goal.as_deref() == Some("") {
            return Err(rejected(
                "a goal needs a name: kiwi goal 18 \"0.27.7: the AppImage runs on Fedora\"",
            ));
        }
        if let Some(g) = &goal
            && js_len(g) > MAX_GOAL_NAME
        {
            return Err(rejected(format!(
                "a goal's name is at most {MAX_GOAL_NAME} characters: say the outcome, the rest goes in the tasks"
            )));
        }
        let view = self.state(store, crate::store::now_ms()).await?;
        if !view.state.ask_heads.contains_key(&ask) {
            return Err(rejected(format!(
                "#{ask} isn't a person's message that tasks are filed under"
            )));
        }
        let body = match &goal {
            Some(g) => format!("goal of #{ask}: {g}"),
            None => format!("#{ask}'s goal unnamed"),
        };
        let seq = self
            .event(
                store,
                json!({"op": "ask.name", "ask": ask, "name": goal}),
                &body,
                &[],
                None,
                &Post::default(),
            )
            .await?;
        let after = self.confirm(store, seq).await?;
        Ok(after
            .ask_heads
            .get(&ask)
            .and_then(|h| serde_json::to_value(h).ok())
            .unwrap_or(Value::Null))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_titles_are_refused_in_utf16_units() {
        assert!(title_refusal(&"a".repeat(TASK_TITLE_LIMIT)).is_none());
        let why = title_refusal(&"a".repeat(TASK_TITLE_LIMIT + 1)).unwrap();
        assert!(why.starts_with("the title is 61 characters"));
    }

    #[test]
    fn proof_links_are_https_without_spaces() {
        assert!(proof_ok("https://x.test/a"));
        assert!(!proof_ok("http://x.test"));
        assert!(!proof_ok("https://x .test"));
        assert!(!proof_ok("https://"));
    }

    #[test]
    fn a_hand_back_with_nothing_held_names_only_who_left() {
        let s = ChannelState::default();
        assert_eq!(
            hand_back_text(&s, "ash", true, &[], &[]),
            "ash is leaving the channel."
        );
        assert_eq!(
            hand_back_text(&s, "ash", false, &[], &[]),
            "ash was removed from the channel."
        );
    }
}
