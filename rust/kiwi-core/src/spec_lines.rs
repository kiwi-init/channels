//! Port of packages/core/src/spec-lines.ts: specs in words.

use crate::membership::inline_text;
use crate::state::asks::ask_words;
use crate::state::specs::{
    Reaches, SpecStage, changed_since_approval, done_when, free_agents, hears_about_spec,
    spec_planner, spec_queue, spec_stage, spec_tasks, spec_title_of, unanswered_comments,
};
use crate::state::tasks::task_id;
use crate::state::{ChannelState, Spec, Task};
use crate::wire::TaskState;

fn ordinal(n: i64) -> String {
    if n == 1 {
        return "next".to_owned();
    }
    let suffix = if n % 10 == 2 && n % 100 != 12 {
        "nd"
    } else if n % 10 == 3 && n % 100 != 13 {
        "rd"
    } else {
        "th"
    };
    format!("{n}{suffix} in line")
}

fn task_states(tasks: &[&Task]) -> String {
    tasks
        .iter()
        .map(|t| {
            format!(
                "{} {}{}",
                task_id(t.id),
                t.state.as_str(),
                match t.owner.as_deref().filter(|o| !o.is_empty()) {
                    Some(o) => format!(" ({o})"),
                    None => String::new(),
                }
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn spec_stage_text(state: &ChannelState, spec: &Spec, reaches: Option<Reaches>) -> String {
    let stage = spec_stage(&state.tasks, spec);
    let asker = state.ask_heads.get(&spec.ask).map(|h| h.by.as_str());
    let ready = spec.ready.as_ref().is_some_and(|r| r.v == spec.v);
    match stage {
        SpecStage::Draft => {
            let who = match asker.filter(|a| !a.is_empty()) {
                Some(a) => format!("{a} or another person"),
                None => "a person".to_owned(),
            };
            if ready {
                format!("ready: {who} approves it, then it starts by itself")
            } else {
                format!(
                    "draft: once its reviews pass, mark it ready (kiwi spec ready {}) so {who} is asked to approve it",
                    spec.ask
                )
            }
        }
        SpecStage::Queued => {
            if changed_since_approval(spec) {
                return if ready {
                    "approved, then changed: it waits for a person to approve the changes"
                        .to_owned()
                } else {
                    format!(
                        "approved, then changed: once its reviews pass, mark it ready (kiwi spec ready {}) so a person approves the changes",
                        spec.ask
                    )
                };
            }
            if let Some(planner) = spec_planner(state, spec.ask).filter(|p| !p.is_empty()) {
                return format!("approved: {planner} is planning it");
            }
            let place = spec_queue(state)
                .iter()
                .position(|s| s.ask == spec.ask)
                .map_or(0, |i| i as i64 + 1);
            if reaches.is_none() {
                return format!(
                    "approved: starts when an agent is free ({})",
                    ordinal(place)
                );
            }
            let free = free_agents(state, reaches).len();
            format!(
                "approved: starts when an agent is free ({}; {} free)",
                ordinal(place),
                if free == 1 {
                    "1 agent is".to_owned()
                } else {
                    format!("{free} agents are")
                }
            )
        }
        SpecStage::Working => {
            let open: Vec<&Task> = spec_tasks(&state.tasks, spec.ask)
                .into_iter()
                .filter(|t| {
                    t.state != TaskState::Done
                        && t.archived != Some(true)
                        && t.cancelled != Some(true)
                })
                .collect();
            format!("working: {}", task_states(&open))
        }
        SpecStage::Delivered => format!(
            "delivered: waiting on {}'s verdict",
            asker.unwrap_or("a person")
        ),
        SpecStage::Accepted => {
            if spec.result.as_ref().is_some_and(|r| r.auto) {
                "closed by itself: every box ticked and its tasks done".to_owned()
            } else {
                format!(
                    "accepted by {}",
                    spec.result.as_ref().map_or("a person", |r| r.by.as_str())
                )
            }
        }
        SpecStage::Dropped => {
            let r = spec.result.as_ref();
            format!(
                "dropped by {}{}",
                r.map_or("a person", |r| r.by.as_str()),
                match r.and_then(|r| r.note.as_deref()).filter(|n| !n.is_empty()) {
                    Some(n) => format!(": {}", inline_text(n, 120)),
                    None => String::new(),
                }
            )
        }
    }
}

fn done_line(spec: &Spec) -> String {
    let boxes = done_when(&spec.text);
    if boxes.is_empty() {
        String::new()
    } else {
        format!(
            " · {}/{} done when",
            boxes.iter().filter(|b| b.done).count(),
            boxes.len()
        )
    }
}

pub(crate) fn quoted_title(spec: &Spec) -> String {
    spec_title_of(&spec.text)
        .map(|t| format!(" “{}”", inline_text(&t, 120)))
        .unwrap_or_default()
}

pub fn spec_line(state: &ChannelState, spec: &Spec, reaches: Option<Reaches>) -> String {
    format!(
        "#{}{} · {}{}",
        spec.ask,
        spec_title_of(&spec.text)
            .map(|t| format!(" {}", inline_text(&t, 80)))
            .unwrap_or_default(),
        spec_stage_text(state, spec, reaches),
        done_line(spec)
    )
}

/// The specs with comments waiting on `me`, and those comments.
pub fn comments_waiting<'a>(state: &'a ChannelState, me: &str) -> Vec<(&'a Spec, Vec<i64>)> {
    let mut out: Vec<(&Spec, Vec<i64>)> = state
        .specs
        .values()
        .filter(|sp| sp.result.is_none() && hears_about_spec(state, sp.ask, me))
        .map(|spec| (spec, unanswered_comments(spec, me)))
        .filter(|w| !w.1.is_empty())
        .collect();
    out.sort_by_key(|w| w.0.ask);
    out
}

pub fn comments_line(ask: i64, seqs: &[i64], mc: &str) -> String {
    let shown: Vec<String> = seqs[seqs.len().saturating_sub(5)..]
        .iter()
        .map(|n| format!("#{n}"))
        .collect();
    let more = if seqs.len() > shown.len() {
        format!(" and {} earlier", seqs.len() - shown.len())
    } else {
        String::new()
    };
    format!(
        "{} for your answer: {}{more} ({mc} show {ask}; answer with {mc} reply {} \"…\")",
        if seqs.len() == 1 {
            "a message about it waits".to_owned()
        } else {
            format!("{} messages about it wait", seqs.len())
        },
        shown.join(", "),
        seqs.last().copied().unwrap_or(ask)
    )
}

pub fn format_specs(state: &ChannelState, all: bool, reaches: Option<Reaches>) -> String {
    let mut list: Vec<&Spec> = state
        .specs
        .values()
        .filter(|s| all || s.result.is_none())
        .collect();
    list.sort_by_key(|s| s.ask);
    if list.is_empty() {
        return if all {
            "no specs yet".to_owned()
        } else {
            "no open specs (kiwi specs --all shows accepted and dropped ones)".to_owned()
        };
    }
    list.iter()
        .map(|s| spec_line(state, s, reaches))
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn format_spec(
    state: &ChannelState,
    spec: &Spec,
    reaches: Option<Reaches>,
    me: Option<&str>,
) -> String {
    let head = state.ask_heads.get(&spec.ask);
    let tasks = spec_tasks(&state.tasks, spec.ask);
    let stage = spec_stage_text(state, spec, reaches);
    let mut lines: Vec<Option<String>> = vec![
        Some(format!("#{} · {}", spec.ask, stage)),
        head.map(|h| match ask_words(state, h, me) {
            Some(words) => format!("asked by {}: “{}”", h.by, inline_text(words, 200)),
            None => format!("asked by {}", h.by),
        }),
        Some(format!(
            "version {} by {}{}",
            spec.v,
            spec.by,
            if spec.edits > 1 {
                format!(" ({} edits by {})", spec.edits, spec.editors.join(", "))
            } else {
                String::new()
            }
        )),
        spec.approved.as_ref().map(|a| {
            format!(
                "approved by {} at version {}{}",
                a.by,
                a.v,
                if changed_since_approval(spec) {
                    ", changed since: a person approves the changes before new work starts on them"
                } else {
                    ""
                }
            )
        }),
    ];
    lines.extend(spec.backs.iter().map(|b| {
        Some(format!(
            "sent back by {}: {}",
            b.by,
            inline_text(&b.note, 300)
        ))
    }));
    lines.push((!tasks.is_empty()).then(|| format!("tasks: {}", task_states(&tasks))));
    lines.push(Some(String::new()));
    lines.push(Some(spec.text.clone()));
    lines.push(
        spec.title_only
            .then(|| "(closed long ago: only its title is still kept here)".to_owned()),
    );
    lines.into_iter().flatten().collect::<Vec<_>>().join("\n")
}

pub fn planning_text(state: &ChannelState, spec: &Spec, mc: &str, lead: bool) -> String {
    let back = spec.backs.last();
    let done = spec_tasks(&state.tasks, spec.ask)
        .iter()
        .filter(|t| t.state == TaskState::Done)
        .count();
    let why = match back {
        Some(b) => format!(
            "{} sent it back: “{}”. Read the note, then file the tasks that answer it.",
            b.by,
            inline_text(&b.note, 400)
        ),
        None if done > 0 => "Its tasks are done but some boxes under Done when aren't ticked: prove each one (tick it with its proof), or file the task that does.".to_owned(),
        None => "Nobody has started it yet.".to_owned(),
    };
    let ask = spec.ask;
    let title = quoted_title(spec);
    let split = format!(
        "Read it with `{mc} spec show {ask}`. Split what's left into tasks filed under it (`{mc} task add \"…\" --ask {ask}`), each small enough for one session"
    );
    if lead {
        return [
            format!(
                "Spec #{ask}{title} is approved, and that is the go-ahead: start it now, without asking anyone again. {why}"
            ),
            format!(
                "{split}. Then get agents on every task that can start: give it to a free one (`{mc} task assign T… NAME \"what to know\"`), or start one for it (`{mc} spawn --role coder`)."
            ),
            format!(
                "When a box under Done when is proven, tick it with `{mc} spec tick {ask} \"words of its line\"`. Anything outside the spec needs a person's yes in the orchestrator's chat first; then write it in with `{mc} spec write {ask} --file spec.md`."
            ),
        ]
        .join("\n\n");
    }
    [
        format!(
            "Spec #{ask}{title} is approved and you're free, so it's yours to start. {why}"
        ),
        format!(
            "{split}, take the first with `{mc} task start T…`, and leave the rest open: free agents take them by themselves."
        ),
        format!(
        "Work to the approved spec. When a box under Done when is proven, tick it with `{mc} spec tick {ask} \"words of its line\"`. Anything outside the spec is a change to it: edit it with `{mc} spec write {ask} --file spec.md` and a person approves the change. If something in it looks wrong, say so in your task's thread."
        ),
    ]
    .join("\n\n")
}
