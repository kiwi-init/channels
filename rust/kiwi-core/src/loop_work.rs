//! What a seat's loop works on next, and what its session is told (loop/work.ts): the
//! choice among coding, review, messages and spec planning, when a session is over, and the
//! first prompt it starts with. Pure: the loop driver reads the state and acts on it.

use crate::membership::inline_text;
use crate::reentry::reentry_text;
use crate::spec_lines::planning_text;
use crate::state::specs::{
    SpecStage, changed_since_approval, set_aside_by_spec, spec_planner, spec_queue, spec_stage,
};
use crate::state::tasks::{lander_of, open_round, task_id};
use crate::state::{ChannelState, Task};
use crate::steps::current_step;
use crate::wire::TaskState;
use std::collections::HashMap;

/// One thing a session works on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Work {
    Coding { task: i64 },
    Reviewing { task: i64, round: i64 },
    Answering,
    Planning { ask: i64 },
}

fn live(t: &Task) -> bool {
    t.state != TaskState::Done && t.archived != Some(true)
}

/// Live tasks not set aside by their spec, by id.
fn open_tasks(state: &ChannelState) -> Vec<&Task> {
    let mut out: Vec<&Task> = state
        .tasks
        .values()
        .filter(|t| live(t) && !set_aside_by_spec(state, t.id))
        .collect();
    out.sort_by_key(|t| t.id);
    out
}

fn awaiting_verdict(t: &Task) -> bool {
    open_round(t).is_some()
}

fn works_on(t: &Task, me: &str) -> bool {
    let who = if t.state == TaskState::Landing {
        lander_of(t)
    } else {
        t.owner.as_deref()
    };
    who == Some(me)
}

fn takes(state: &ChannelState, id: i64, me: &str) -> bool {
    state.tasks.get(&id).is_some_and(|t| works_on(t, me))
}

fn owes_review(t: &Task, me: &str) -> bool {
    t.owner.as_deref() != Some(me)
        && (t.review.as_deref() == Some(me)
            || (t.review.as_deref() == Some("*") && !t.worked_by.iter().any(|w| w == me)))
}

fn owed_review(state: &ChannelState, me: &str, set_aside: &[String]) -> Option<Work> {
    for t in open_tasks(state) {
        let Some(round) = open_round(t) else { continue };
        let work = Work::Reviewing {
            task: t.id,
            round: round.n,
        };
        if owes_review(t, me)
            && !(t.review.as_deref() == Some("*") && set_aside.contains(&work_name(&work)))
        {
            return Some(work);
        }
    }
    None
}

fn open_spec_task(state: &ChannelState, me: &str, set_aside: &[String]) -> Option<i64> {
    open_tasks(state).into_iter().find_map(|t| {
        let spec = state.specs.get(&t.ask?)?;
        if spec.approved.is_none() || spec.result.is_some() || changed_since_approval(spec) {
            return None;
        }
        let free = t.owner.is_none()
            && t.state == TaskState::Todo
            && open_round(t).is_none()
            && !set_aside.contains(&task_id(t.id))
            && t.review.as_deref().is_none_or(|r| r != me);
        free.then_some(t.id)
    })
}

fn spec_to_plan(state: &ChannelState, me: &str, set_aside: &[String]) -> Option<i64> {
    spec_queue(state)
        .into_iter()
        .find(|s| {
            let planner = spec_planner(state, s.ask);
            (planner.is_none() || planner.as_deref() == Some(me))
                && !set_aside.contains(&format!("#{}'s spec", s.ask))
        })
        .map(|s| s.ask)
}

/// nextWork: the work this seat takes now, or None.
pub fn next_work(
    state: &ChannelState,
    me: &str,
    unread_for_me: i64,
    set_aside: &[String],
) -> Option<Work> {
    let mine: Vec<&Task> = open_tasks(state)
        .into_iter()
        .filter(|t| works_on(t, me))
        .collect();
    let mut first: Vec<&Task> = mine
        .iter()
        .copied()
        .filter(|t| t.first.is_some() && !awaiting_verdict(t))
        .collect();
    first.sort_by_key(|t| std::cmp::Reverse(t.first));
    if let Some(t) = first.first() {
        return Some(Work::Coding { task: t.id });
    }
    if let Some(t) = mine
        .iter()
        .find(|t| t.state == TaskState::Doing && !awaiting_verdict(t))
    {
        return Some(Work::Coding { task: t.id });
    }
    if let Some(w) = owed_review(state, me, set_aside) {
        return Some(w);
    }
    let coding = mine.iter().find(|t| !awaiting_verdict(t)).or(mine.first());
    if let Some(t) = coding {
        return Some(Work::Coding { task: t.id });
    }
    if unread_for_me > 0 {
        return Some(Work::Answering);
    }
    if let Some(s) = spec_queue(state)
        .into_iter()
        .find(|s| spec_planner(state, s.ask).as_deref() == Some(me))
    {
        return Some(Work::Planning { ask: s.ask });
    }
    if let Some(id) = open_spec_task(state, me, set_aside) {
        return Some(Work::Coding { task: id });
    }
    spec_to_plan(state, me, set_aside).map(|ask| Work::Planning { ask })
}

/// waitingBehind: the work a waiting session has queued behind the current one.
pub fn waiting_behind(
    work: &Work,
    state: &ChannelState,
    me: &str,
    set_aside: &[String],
) -> Vec<Work> {
    let held = match work {
        Work::Coding { task } | Work::Reviewing { task, .. } => Some(*task),
        _ => None,
    };
    let open: Vec<&Task> = open_tasks(state)
        .into_iter()
        .filter(|t| Some(t.id) != held)
        .collect();
    let reviews: Vec<Work> = open
        .iter()
        .filter_map(|t| {
            let round = open_round(t)?;
            let review = Work::Reviewing {
                task: t.id,
                round: round.n,
            };
            (owes_review(t, me)
                && !(t.review.as_deref() == Some("*") && set_aside.contains(&work_name(&review))))
            .then_some(review)
        })
        .collect();
    if matches!(work, Work::Answering | Work::Planning { .. }) {
        return reviews;
    }
    let mut out: Vec<Work> = open
        .iter()
        .filter(|t| works_on(t, me) && !awaiting_verdict(t))
        .map(|t| Work::Coding { task: t.id })
        .collect();
    out.extend(reviews);
    out
}

/// A session's wait on one piece of work: since when, and when to tell the one it waits on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Wait {
    pub since: i64,
    pub tell_at: Option<i64>,
}

/// waitsDue: drop waits on work no longer queued, record new ones, and report those due a tell.
pub fn waits_due(
    waits: &mut HashMap<String, Wait>,
    behind: &[Work],
    now: i64,
    tell_after: i64,
) -> (Vec<Work>, Vec<Work>) {
    let names: Vec<String> = behind.iter().map(work_name).collect();
    waits.retain(|k, _| names.contains(k));
    let mut fresh = Vec::new();
    let mut due = Vec::new();
    for w in behind {
        let name = work_name(w);
        match waits.get(&name) {
            None => {
                waits.insert(
                    name,
                    Wait {
                        since: now,
                        tell_at: Some(now + tell_after),
                    },
                );
                fresh.push(w.clone());
            }
            Some(wait) => {
                if wait.tell_at.is_some_and(|at| now >= at) {
                    due.push(w.clone());
                }
            }
        }
    }
    (fresh, due)
}

/// waitTellsTo: the lead when there is an active one, else every active owner.
pub fn wait_tells_to(state: &ChannelState, me: &str) -> Vec<String> {
    if let Some(lead) = state.lead.as_deref() {
        if lead != me && state.members.get(lead).is_some_and(|m| m.active) {
            return vec![lead.to_string()];
        }
    }
    state
        .members
        .values()
        .filter(|m| m.owner && m.active && m.name != me)
        .map(|m| m.name.clone())
        .collect()
}

/// workOver: whether this session's work has ended.
pub fn work_over(work: &Work, state: &ChannelState, me: &str, set_aside: &[String]) -> bool {
    match work {
        Work::Coding { task } => match state.tasks.get(task) {
            None => true,
            Some(t) => {
                !live(t)
                    || !works_on(t, me)
                    || (awaiting_verdict(t) && owed_review(state, me, set_aside).is_some())
            }
        },
        Work::Reviewing { task, round } => match state.tasks.get(task) {
            None => true,
            Some(t) => {
                !live(t)
                    || t.review.as_deref() != Some(me)
                    || open_round(t).map(|r| r.n) != Some(*round)
            }
        },
        Work::Answering => false,
        Work::Planning { ask } => match state.specs.get(ask) {
            None => true,
            Some(spec) => {
                spec_stage(&state.tasks, spec) != SpecStage::Queued
                    || spec_planner(state, *ask).as_deref() != Some(me)
            }
        },
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FreshWhy {
    Took,
    Checkpoint,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    Keep(Work),
    Over,
    Fresh { work: Work, why: FreshWhy },
}

/// step: what the session does next, given the state and its checkpoint request.
pub fn step(
    work: &Work,
    state: &ChannelState,
    me: &str,
    fresh_for: Option<i64>,
    set_aside: &[String],
) -> Step {
    let took = |state: &ChannelState| match next_work(state, me, 0, set_aside) {
        Some(w @ Work::Coding { task }) if takes(state, task, me) => Some(w),
        _ => None,
    };
    match work {
        Work::Answering => match took(state) {
            Some(w) => Step::Fresh {
                work: w,
                why: FreshWhy::Took,
            },
            None => Step::Keep(work.clone()),
        },
        Work::Planning { .. } if work_over(work, state, me, set_aside) => match took(state) {
            Some(w) => Step::Fresh {
                work: w,
                why: FreshWhy::Took,
            },
            None => Step::Over,
        },
        _ if work_over(work, state, me, set_aside) => Step::Over,
        Work::Coding { task } if fresh_for == Some(*task) => Step::Fresh {
            work: work.clone(),
            why: FreshWhy::Checkpoint,
        },
        _ => Step::Keep(work.clone()),
    }
}

/// workName: how people read a piece of work ("T5", "T5 round 2", "messages", "#7's spec").
pub fn work_name(work: &Work) -> String {
    match work {
        Work::Coding { task } => task_id(*task),
        Work::Reviewing { task, round } => format!("{} round {round}", task_id(*task)),
        Work::Answering => "messages".to_string(),
        Work::Planning { ask } => format!("#{ask}'s spec"),
    }
}

/// waitingText: what a waiting session is told about the one it waits behind.
pub fn waiting_text(
    waiting: &Work,
    session: &Work,
    minutes: i64,
    mc: &str,
    landing: bool,
) -> String {
    let held = work_name(session);
    let free = match session {
        Work::Coding { .. } if landing => format!(
            "land it, close it with a reason, or name another lander with `{mc} task edit {held} --lander NAME` (the lead or a person)"
        ),
        Work::Coding { .. } => {
            format!("approve it, mark it done, or hand it on with `{mc} task assign {held} NAME`")
        }
        Work::Reviewing { round, .. } => {
            format!("give round {round}'s verdict or move its review to someone else")
        }
        Work::Planning { .. } => "file its tasks and take one".to_string(),
        Work::Answering => "answer what's waiting".to_string(),
    };
    format!(
        "{} has waited {minutes} minutes behind my {} session, which is still running: my loop starts it only when that work is over. To start {} now, {free}.",
        work_name(waiting),
        work_name(session),
        work_name(waiting)
    )
}

fn focus(work: &Work, state: &ChannelState, me: &str, mc: &str) -> String {
    match work {
        Work::Coding { task } => {
            let id = task_id(*task);
            let t = state.tasks.get(task);
            let title = t
                .map(|t| format!(" “{}”", inline_text(&t.title, 160)))
                .unwrap_or_default();
            let head = format!(
                "This session is for {id}{title}, which you own. Answer messages for you as they come; only other tasks and reviews wait for their own session."
            );
            let send = format!(
                "write where it stands with `{mc} task checkpoint {id} --file note.md`, then send it for review with `{mc} task review {id} --at SHA` (the commit it's at)"
            );
            let self_reviewed = if t.and_then(|t| t.review.as_deref()) == Some(me) {
                " You're also its reviewer, so nobody else will give its verdict: ask the lead or a person to name another reviewer."
            } else {
                ""
            };
            if let Some(t) = t {
                if t.state == TaskState::Landing {
                    return landing_focus(t, me, mc);
                }
            }
            let round = t.and_then(open_round);
            if let (Some(t), Some(round)) = (t, round) {
                if let Some(review) = &t.review {
                    return format!(
                        "{head} Its round {} is with {}: wait here for the verdict, and don't run `{mc} task start {id}`, which would withdraw that round. On a rejection, fix what it says, {send}. The session ends when the review approves {id}, or sooner if a review you owe comes up while you wait (a rejection then gets a fresh session).{self_reviewed}",
                        round.n,
                        inline_text(review, 40),
                    );
                }
            }
            let finish = if t.and_then(|t| t.review.as_ref()).is_some() {
                format!(
                    "When the work is ready, {send}, then wait here for the verdict: on a rejection, fix what it says and send a new round the same way. The session ends when the review approves {id}, or sooner if a review you owe comes up while you wait (a rejection then gets a fresh session).{self_reviewed}"
                )
            } else {
                format!(
                    "When it's finished, mark it with `{mc} task done {id}`. The session ends then."
                )
            };
            let fresh = format!(
                " If this session grows long, save where it stands with `{mc} task checkpoint {id} --fresh --file note.md` and end your turn: a fresh session picks {id} up from that checkpoint."
            );
            format!(
                "{head} Start with `{mc} task show {id}`, and `{mc} task start {id}` if it isn't doing yet. {finish}{fresh}"
            )
        }
        Work::Reviewing { task, round } => {
            let id = task_id(*task);
            format!(
                "This session is for reviewing round {round} of {id}. Read it with `{mc} task show {id}`, check the work at the round's commit, and give your verdict with `{mc} task approve {id} --round {round} \"note\"` or `{mc} task reject {id} --round {round} \"what to fix\"`. Answer messages for you as they come; your own tasks wait for their own session, even if one of them is rejected meanwhile. The session ends when the round closes."
            )
        }
        Work::Planning { ask } => {
            let plan = match state.specs.get(ask) {
                Some(spec) => planning_text(state, spec, mc, state.lead.as_deref() == Some(me)),
                None => format!(
                    "Spec #{ask} is approved and waiting for an agent: read it with `{mc} spec show {ask}`."
                ),
            };
            format!(
                "{plan}\n\nThis session is for planning it. It ends once the spec has tasks and you've taken one with `{mc} task start T…`: your task then gets a fresh session of its own. Answer messages for you as they come."
            )
        }
        Work::Answering => format!(
            "This session is for messages waiting on you. Read them with `{mc} listen --now --for-me`. Reply only to a message that asks you something or needs something from you; react with 👍 (`{mc} react N 👍`) to one you've only noted, and never post an acknowledgement or thanks. The session ends when you're idle with nothing unread; if you take on a task, end your turn once it's yours, and a fresh session starts for it."
        ),
    }
}

fn step_focus(t: &Task, step: &crate::state::LandingStep, me: &str, mc: &str) -> String {
    let id = task_id(t.id);
    let mover = step.by.clone().or_else(|| lander_of(t).map(str::to_string));
    let who = match &mover {
        Some(m) if m == me => "yours".to_string(),
        Some(m) => format!("{}'s", inline_text(m, 40)),
        None => format!("{}'s", inline_text("its owner", 40)),
    };
    [
        format!(
            "This session is for landing {id} “{}”. Its review already approved it, and it lands step by step: the current one is {} “{}”, {who}.",
            inline_text(&t.title, 160),
            step.id,
            inline_text(&step.words, 160),
        ),
        format!(
            "Don't run `{mc} task start {id}` or send another `{mc} task review {id}`: that reopens approved work. When the step is done, say so with `{mc} task landed {id} --step {}`, with a note or `--link` to where it shows; `{mc} task steps {id}` lists them all. {id} is done when its last step ends.",
            step.id
        ),
        format!(
            "If a step can't be done, say why in {id}'s thread, and ask the lead or a person to change its steps (`{mc} task steps {id}`) or close it with a reason. Answer messages for you as they come."
        ),
    ]
    .join(" ")
}

fn landing_focus(t: &Task, me: &str, mc: &str) -> String {
    if let Some(step) = current_step(t.steps.as_deref()) {
        return step_focus(t, step, me, mc);
    }
    let id = task_id(t.id);
    format!(
        "This session is for landing {id} “{}”. Its review already approved it and no step is left, so it finishes on its own. Don't run `{mc} task start {id}` or send another `{mc} task review {id}`: that reopens approved work. Answer messages for you as they come.",
        inline_text(&t.title, 160)
    )
}

/// firstPrompt: the prompt a fresh session starts with.
pub fn first_prompt(
    work: &Work,
    state: &ChannelState,
    me: &str,
    alias: &str,
    now: i64,
    mc: &str,
    messages: Option<&[crate::wire::Message]>,
) -> String {
    let mut parts = vec![
        format!(
            "You're {me} in the Kiwi Channels channel \"{alias}\", started by your seat's loop in a fresh session."
        ),
        focus(work, state, me, mc),
    ];
    if let Some(r) = reentry_text(state, me, now, crate::reentry::REENTRY_MAX, mc, messages) {
        parts.push(r);
    }
    parts.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn task(id: i64, owner: &str, state: &str, extra: serde_json::Value) -> Task {
        let mut v = json!({
            "id": id, "title": format!("task {id}"), "state": state,
            "owner": owner, "createdBy": "lead", "createdAt": 1, "updatedAt": 1,
            "notes": [], "workedBy": [], "rounds": [],
        });
        for (k, val) in extra.as_object().cloned().unwrap_or_default() {
            v[k] = val;
        }
        serde_json::from_value(v).expect("task")
    }

    fn state_with(tasks: Vec<Task>) -> ChannelState {
        let mut s = ChannelState::default();
        for t in tasks {
            s.tasks.insert(t.id, t);
        }
        s
    }

    #[test]
    fn a_marked_first_task_comes_before_doing_work() {
        let s = state_with(vec![
            task(1, "me", "doing", json!({})),
            task(2, "me", "todo", json!({"first": 5})),
        ]);
        assert_eq!(next_work(&s, "me", 0, &[]), Some(Work::Coding { task: 2 }));
    }

    #[test]
    fn unread_messages_come_after_own_tasks() {
        let s = state_with(vec![]);
        assert_eq!(next_work(&s, "me", 3, &[]), Some(Work::Answering));
        assert_eq!(next_work(&s, "me", 0, &[]), None);
    }

    #[test]
    fn work_names_read_like_the_cli() {
        assert_eq!(work_name(&Work::Coding { task: 5 }), "T5");
        assert_eq!(
            work_name(&Work::Reviewing { task: 5, round: 2 }),
            "T5 round 2"
        );
        assert_eq!(work_name(&Work::Planning { ask: 7 }), "#7's spec");
        assert_eq!(work_name(&Work::Answering), "messages");
    }

    #[test]
    fn a_wait_is_recorded_then_due_after_its_tell_time() {
        let mut waits = HashMap::new();
        let behind = vec![Work::Coding { task: 4 }];
        let (fresh, due) = waits_due(&mut waits, &behind, 100, 50);
        assert_eq!((fresh.len(), due.len()), (1, 0));
        let (fresh, due) = waits_due(&mut waits, &behind, 151, 50);
        assert_eq!((fresh.len(), due.len()), (0, 1));
    }
}
