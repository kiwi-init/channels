//! Port of `formatTask` (packages/core/src/format.ts): one task in full, as `kiwi task show T<id>`
//! prints it. It calls the landing-step rules (steps.rs), the mover, clock, stage and snapshot
//! helpers, which are ported already. Pure: callers pass `now` as Unix milliseconds.

use crate::clock::{clock_of, quiet_text};
use crate::format::{ago, ask_line, marked_text, state_word};
use crate::js;
use crate::membership::inline_text;
use crate::mover::{mover_of, mover_text};
use crate::prs::landing_waits;
use crate::request::{request_lines, task_words};
use crate::stage::{evidence_of, pr_lines, ref_text, stage_of, stage_text};
use crate::state::github::issue_of;
use crate::state::landing_steps::run_sight;
use crate::state::tasks::{open_round, task_id};
use crate::state::types::{
    ChannelState, IssueState, LandingStep, ReviewRound, RoundResult, StepEnd, StepProgress, Task,
};
use crate::status::{status_of, status_word};
use crate::steps::{StepMove, hold_of, span_text, step_move, timed_of};
use crate::task_snapshot::{SnapshotFacts, snapshot_lines};
use crate::wire::{Message, TaskState};

/// `formatTask`: the whole task, as `kiwi task show` prints it. `messages` is the channel's
/// messages (for the evidence line).
pub fn format_task(
    state: &ChannelState,
    t: &Task,
    now: i64,
    messages: &[Message],
    me: Option<&str>,
) -> String {
    let mut out: Vec<String> = Vec::new();
    let status = status_of(state, t);
    let owner_part = if let Some(o) = some_text(t.owner.as_deref()) {
        format!(" · owner: {}", inline_text(o, 40))
    } else if let Some(l) = some_text(t.left_by.as_deref()) {
        format!(" · unassigned: {} left the channel", inline_text(l, 40))
    } else {
        " · unassigned".to_owned()
    };
    out.push(format!("{} {}", task_id(t.id), inline_text(&t.title, 200)));
    out.push(format!(
        "  status: {} ({}){} · created by {} {}",
        status_word(status.status, status.release.as_deref()),
        state_word(t.state),
        owner_part,
        inline_text(&t.created_by, 40),
        ago(t.created_at, now)
    ));
    if let Some(m) = mover_of(state, t, now) {
        out.push(format!("  move: {}", mover_text(&m)));
    }
    if let Some(q) = clock_of(state, t, now).and_then(|c| quiet_text(&c, state.quiet_ms)) {
        out.push(format!("  {q}"));
    }
    let stage = stage_of(state, t);
    out.push(format!("  stage: {}", stage_text(state, &stage)));
    if let Some(pr) = &stage.pr {
        out.extend(pr_lines(state, pr));
    }
    let evidence = evidence_of(state, t, messages);
    if !evidence.is_empty() {
        let refs: Vec<String> = evidence.iter().map(|r| ref_text(state, r)).collect();
        out.push(format!("  evidence: {}", refs.join(" · ")));
    }
    out.push(format!(
        "  ask: {}",
        ask_line(state, t.ask.and_then(|a| state.ask_heads.get(&a)), me)
    ));
    if let Some(me) = me {
        let words = task_words(state, t, me, messages);
        out.extend(request_lines(&words, state, me, now, "kiwi"));
    }
    if let Some(f) = t.from {
        let title = state
            .tasks
            .get(&f)
            .map(|x| format!(": {}", inline_text(&x.title, 120)))
            .unwrap_or_default();
        out.push(format!("  from {}{}", task_id(f), title));
    }
    let follow_ups: Vec<String> = state
        .tasks
        .values()
        .filter(|x| x.from == Some(t.id))
        .map(|x| task_id(x.id))
        .collect();
    if !follow_ups.is_empty() {
        out.push(format!("  follow-ups: {}", follow_ups.join(", ")));
    }
    if let Some(needs) = t.needs.as_ref().filter(|n| !n.is_empty()) {
        out.push(format!("  needs: {}", needs.join(", ")));
    }
    if let Some(areas) = t.areas.as_ref().filter(|a| !a.is_empty()) {
        let areas: Vec<String> = areas.iter().map(|a| inline_text(a, 120)).collect();
        out.push(format!("  folders it changed: {}", areas.join(", ")));
    }
    if let Some(issue) = &t.issue {
        let closed = issue_of(&state.github, &issue.repo, issue.number)
            .is_some_and(|i| i.state == IssueState::Closed);
        out.push(format!(
            "  issue: {}#{}{}; {}",
            issue.repo,
            issue.number,
            if closed { " (closed)" } else { "" },
            issue_link_text(state)
        ));
    }
    if let Some(review) = some_text(t.review.as_deref()) {
        let gone = review != "*" && state.members.get(review).is_some_and(|m| !m.active);
        let approved = match some_text(t.approved_by.as_deref()) {
            Some(a) => format!("; approved by {}", inline_text(a, 40)),
            None if t.state == TaskState::Review => "; waiting for it".to_owned(),
            None => String::new(),
        };
        out.push(format!(
            "  {}{}{}",
            review_phrase(review),
            if gone { " (they left the channel)" } else { "" },
            approved
        ));
    }
    if let Some(w) = landing_waits(t) {
        out.push(format!("  {w}"));
    }
    out.extend(step_lines(state, t, now));
    if let Some(c) = some_text(t.closed_with.as_deref()) {
        out.push(format!("  closed without landing: {}", inline_text(c, 200)));
    }
    let open = open_round(t);
    if let Some(summary) = open.and_then(|o| some_text(o.summary.as_deref()).map(|s| (o.n, s))) {
        out.push(String::new());
        out.push(format!("round {} summary:", summary.0));
        out.push(marked_text(summary.1));
    }
    if !t.rounds.is_empty() {
        out.push(String::new());
        out.push("review rounds:".to_owned());
        for r in &t.rounds {
            let at = some_text(r.at.as_deref())
                .map(|a| format!(" @ {}", inline_text(a, 200)))
                .unwrap_or_default();
            out.push(format!(
                "  round {}{}, asked by {} in #{} {}: {}",
                r.n,
                at,
                inline_text(&r.by, 40),
                r.seq,
                ago(r.ts, now),
                round_result(r)
            ));
            let is_open = open.is_some_and(|o| o.n == r.n);
            if let Some(s) = some_text(r.summary.as_deref()).filter(|_| !is_open) {
                out.push(format!("  {}", marked_text(s)));
            }
        }
    }
    if let Some(d) = some_text(t.detail.as_deref()) {
        out.push(String::new());
        out.push(marked_text(d));
    }
    if !t.notes.is_empty() {
        out.push(String::new());
        out.push("notes:".to_owned());
        for n in &t.notes {
            out.push(format!(
                "  #{} {}, {}{}: {}",
                n.seq,
                inline_text(&n.by, 40),
                ago(n.ts, now),
                if n.checkpoint { " (checkpoint)" } else { "" },
                marked_text(&n.text)
            ));
        }
    }
    if let Some(snap) = &t.snapshot {
        out.push(String::new());
        out.push(format!(
            "on disk at the end of a turn, {} (#{}), {}:",
            ago(snap.ts, now),
            snap.seq,
            inline_text(&snap.path, 200)
        ));
        for l in snapshot_lines(&SnapshotFacts::from(snap)) {
            out.push(format!("  {l}"));
        }
    }
    out.join("\n")
}

/// A string that is present and not empty (JS truthiness for a string).
fn some_text(s: Option<&str>) -> Option<&str> {
    s.filter(|x| !x.is_empty())
}

pub fn issue_link_text(state: &ChannelState) -> &'static str {
    if state.github_write.is_none() {
        "the issue closing on GitHub closes the task; Kiwi never writes to the issue while Write to GitHub is off"
    } else {
        "closing either one closes the other"
    }
}

/// `reviewPhrase`: "review by mac" or "review by anyone who hasn't worked on it".
fn review_phrase(review: &str) -> String {
    if review == "*" {
        "review by anyone who hasn't worked on it".to_owned()
    } else {
        format!("review by {}", inline_text(review, 40))
    }
}

fn round_result(r: &ReviewRound) -> String {
    match &r.result {
        RoundResult::Open => "open".to_owned(),
        RoundResult::Approved { by, seq, .. } => {
            format!("approved by {} in #{seq}", inline_text(by, 40))
        }
        RoundResult::Rejected { by, seq, .. } => {
            format!("rejected by {} in #{seq}", inline_text(by, 40))
        }
        RoundResult::Withdrawn { seq } => format!("withdrawn in #{seq}"),
    }
}

/// `padEnd` on a JS string: pads to `n` UTF-16 units.
fn pad_end(s: &str, n: usize) -> String {
    let len = js::len(s);
    if len >= n {
        s.to_owned()
    } else {
        format!("{s}{}", " ".repeat(n - len))
    }
}

/// `stepLines`: the landing steps, with their state, who has each, and what they wait on.
/// Empty when the task has no steps.
pub fn step_lines(state: &ChannelState, t: &Task, now: i64) -> Vec<String> {
    let Some(steps) = t.steps.as_deref().filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let current: Option<usize> = if t.state == TaskState::Landing {
        steps
            .iter()
            .position(|s| matches!(s.progress, StepProgress::Open { .. }))
    } else {
        None
    };
    let ended = steps
        .iter()
        .filter(|s| matches!(s.progress, StepProgress::Ended { .. }))
        .count();
    let wide = steps
        .iter()
        .map(|s| js::len(&inline_text(&s.words, 80)))
        .max()
        .unwrap_or(0)
        .min(48);
    let header = format!(
        "  steps ({ended} of {} ended{}):",
        steps.len(),
        current.map_or(String::new(), |i| format!(", {} is current", steps[i].id))
    );
    let mut out = vec![header];
    for (i, step) in steps.iter().enumerate() {
        let who = inline_text(
            step.by
                .as_deref()
                .or(t.lander.as_deref())
                .or(t.owner.as_deref())
                .unwrap_or("nobody"),
            40,
        );
        let mark = match &step.progress {
            StepProgress::Ended { end } => {
                if matches!(end, StepEnd::Skipped { .. }) {
                    "–"
                } else {
                    "✓"
                }
            }
            StepProgress::Open { .. } if current == Some(i) => "→",
            StepProgress::Open { .. } => " ",
        };
        let words = pad_end(&inline_text(&step.words, 80), wide);
        let tail = step_tail(state, t, step, current == Some(i), now);
        out.push(format!(
            "    {mark} {} {words}  {who}{tail}",
            pad_end(&step.id, 3)
        ));
    }
    out
}

/// The end of a step's row: how it ended, or what it waits on.
fn step_tail(
    state: &ChannelState,
    t: &Task,
    step: &LandingStep,
    current: bool,
    now: i64,
) -> String {
    let fallback = step
        .by
        .as_deref()
        .or(t.lander.as_deref())
        .or(t.owner.as_deref());
    if let StepProgress::Ended { end } = &step.progress {
        return match end {
            StepEnd::Skipped { by, ts, why, .. } => format!(
                "  skipped {} by {}: {}",
                ago(*ts, now),
                inline_text(by, 40),
                inline_text(why, 200)
            ),
            StepEnd::Said {
                by, ts, link, note, ..
            } => {
                let by_part = if Some(by.as_str()) != fallback {
                    format!(" by {}", inline_text(by, 40))
                } else {
                    String::new()
                };
                let note_part = some_text(note.as_deref())
                    .map(|n| format!(": {}", inline_text(n, 200)))
                    .unwrap_or_default();
                let link_part = some_text(link.as_deref())
                    .map(|l| format!(" {l}"))
                    .unwrap_or_default();
                format!("  done {}{by_part}{note_part}{link_part}", ago(*ts, now))
            }
            StepEnd::Detected { ts, saw, .. } => {
                format!("  done {}: {}", ago(*ts, now), inline_text(saw, 120))
            }
            StepEnd::Landed { ts, .. } => format!("  done {}", ago(*ts, now)),
        };
    }
    let seen = match &step.progress {
        StepProgress::Open { seen: Some(seen) } => {
            if hold_of(step).is_some() {
                let at = seen
                    .at
                    .map(|a| format!(" {}", ago(a, now)))
                    .unwrap_or_default();
                format!(
                    "; delivered outside Kiwi{at}: {}",
                    inline_text(&seen.saw, 120)
                )
            } else {
                format!("  seen early: {}", inline_text(&seen.saw, 120))
            }
        }
        _ => String::new(),
    };
    if let Some((reason, by, _)) = hold_of(step) {
        return format!(
            "  held by {}: {}{seen}",
            inline_text(by, 40),
            inline_text(reason, 120)
        );
    }
    if !current {
        let wait = timed_of(step)
            .map(|(reason, ms, _)| {
                format!(
                    "  not before +{}: {}",
                    span_text(ms),
                    inline_text(reason, 120)
                )
            })
            .unwrap_or_default();
        let run = step
            .run
            .as_ref()
            .map(|r| {
                let who = match some_text(r.id.as_deref()) {
                    Some(id) => format!("run {}", inline_text(id, 60)),
                    None => "a run".to_owned(),
                };
                format!("  waits on {who}, expected in {}", span_text(r.expected))
            })
            .unwrap_or_default();
        return format!("{wait}{run}{seen}");
    }
    let sight = run_sight(&state.github, t, step);
    let mv = step_move(step, t.lander.as_deref().or(t.owner.as_deref()), now, sight);
    match mv {
        StepMove::Waiting { until, reason } => format!(
            "  not before {} from now: {}",
            span_text((until - now).max(60_000)),
            inline_text(&reason, 120)
        ),
        StepMove::Run { due, .. } => {
            let id = step
                .run
                .as_ref()
                .and_then(|r| r.id.clone())
                .unwrap_or_default();
            format!(
                "  run {} is expected within {}; nobody is paged meanwhile",
                inline_text(&id, 60),
                span_text((due - now).max(60_000))
            )
        }
        StepMove::Member { name, why } => match why {
            Some(w) => format!("  {}: {} has the move", w.as_str(), inline_text(&name, 40)),
            None => "  current".to_owned(),
        },
        StepMove::Nobody => "  current, with nobody to move it".to_owned(),
        StepMove::Held { by, reason } => format!(
            "  held by {}: {}",
            inline_text(&by, 40),
            inline_text(&reason, 120)
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::test_util::{member, task};
    use serde_json::json;

    fn board() -> ChannelState {
        let mut s = ChannelState::default();
        s.members.insert("ann".into(), member("ann", "human"));
        s
    }

    #[test]
    fn heads_the_task_with_owner_and_age() {
        let mut s = board();
        let t = task(7, "ann", "todo");
        s.tasks.insert(7, t.clone());
        let text = format_task(&s, &t, 120_000, &[], None);
        let mut lines = text.lines();
        assert_eq!(lines.next(), Some("T7 task 7"));
        let status = lines.next().unwrap();
        assert!(status.starts_with("  status: "), "{status}");
        assert!(
            status.contains(" · owner: ann · created by ann 2m ago"),
            "{status}"
        );
        assert!(
            text.contains("\n  ask: unfiled (no person's message holds these)"),
            "{text}"
        );
    }

    #[test]
    fn unassigned_says_who_left() {
        let mut s = board();
        let mut t = task(8, "", "todo");
        t.owner = None;
        t.left_by = Some("bob".into());
        s.tasks.insert(8, t.clone());
        let text = format_task(&s, &t, 0, &[], None);
        assert!(
            text.contains(" · unassigned: bob left the channel · created by"),
            "{text}"
        );
    }

    #[test]
    fn lists_needs_areas_and_links() {
        let mut s = board();
        let mut t = task(7, "ann", "todo");
        t.needs = Some(vec!["xcode".into(), "macos".into()]);
        t.areas = Some(vec!["rust/kiwi-core".into()]);
        s.tasks.insert(7, t.clone());
        let text = format_task(&s, &t, 0, &[], None);
        assert!(text.contains("\n  needs: xcode, macos"), "{text}");
        assert!(
            text.contains("\n  folders it changed: rust/kiwi-core"),
            "{text}"
        );
    }

    #[test]
    fn follow_ups_and_origin() {
        let mut s = board();
        let parent = task(7, "ann", "todo");
        let mut child = task(9, "ann", "todo");
        child.from = Some(7);
        s.tasks.insert(7, parent.clone());
        s.tasks.insert(9, child.clone());
        let p = format_task(&s, &parent, 0, &[], None);
        assert!(p.contains("\n  follow-ups: T9"), "{p}");
        let c = format_task(&s, &child, 0, &[], None);
        assert!(c.contains("\n  from T7: task 7"), "{c}");
    }

    #[test]
    fn notes_are_listed_with_their_seq_and_age() {
        let mut s = board();
        let mut t = task(7, "ann", "todo");
        t.notes = vec![
            serde_json::from_value(json!({
                "seq": 3, "by": "ann", "ts": 60_000, "text": "hello",
                "checkpoint": false, "assign": false
            }))
            .unwrap(),
        ];
        s.tasks.insert(7, t.clone());
        let text = format_task(&s, &t, 120_000, &[], None);
        assert!(
            text.ends_with("\n\nnotes:\n  #3 ann, 1m ago: hello")
                || text.contains("\n\nnotes:\n  #3 ann, 1m ago: hello"),
            "{text}"
        );
    }

    #[test]
    fn no_optional_sections_without_data() {
        let mut s = board();
        let t = task(7, "ann", "todo");
        s.tasks.insert(7, t.clone());
        let text = format_task(&s, &t, 0, &[], None);
        for absent in [
            "needs:",
            "follow-ups:",
            "review rounds:",
            "notes:",
            "steps (",
        ] {
            assert!(!text.contains(absent), "unexpected {absent}: {text}");
        }
    }
}
