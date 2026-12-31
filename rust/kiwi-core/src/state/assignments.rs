use serde_json::Value;

use crate::js;
use crate::state::fold::Ev;
use crate::state::landing_steps::has_open_steps;
use crate::state::tasks::{open_round, revised_out, task_id};
use crate::state::types::{Assigned, LandingStep, PastAssignment, RoundResult, Task, TaskSnapshot};
use crate::steps::{current_step, step_text};
use crate::task_place::TaskPlace;
use crate::wire::TaskState;

pub const PAST_ASSIGNMENTS_KEPT: usize = 5;

#[derive(Clone, Copy)]
pub struct Sender<'a> {
    pub name: &'a str,
    pub person: bool,
    pub lead: bool,
}

const NOTE_FIELDS: [&str; 5] = ["op", "task", "on", "seen", "note"];
const VERDICT_FIELDS: [&str; 6] = ["state", "verdict", "round", "at", "body", "runs"];
const REVIEW_FIELDS: [&str; 2] = ["review", "claim"];
const WAY_OUT_FIELDS: [&str; 2] = ["state", "round"];

fn only(ev: &Ev, extra: &[&str]) -> bool {
    ev.0.as_object().is_some_and(|e| {
        e.keys()
            .all(|k| NOTE_FIELDS.contains(&k.as_str()) || extra.contains(&k.as_str()))
    })
}

fn owner_of(task: &Task) -> Option<&str> {
    task.owner.as_deref().filter(|o| !o.is_empty())
}

pub fn assignment_of(numbered: Option<i64>, task: &Task) -> Option<i64> {
    let switch = numbered?;
    owner_of(task)?;
    Some(task.assigned.as_ref().map_or(switch, |a| a.seq))
}

pub fn seen_by(numbered: i64, task: &Task) -> i64 {
    task.assigned
        .as_ref()
        .map(|a| a.since)
        .or(task.freed)
        .unwrap_or(task.id.max(numbered))
}

fn moved_on(numbered: i64, task: &Task) -> String {
    format!(
        "{}: look at it again before you change it",
        with_whom(numbered, task)
    )
}

fn with_whom(numbered: i64, task: &Task) -> String {
    let id = task_id(task.id);
    match owner_of(task) {
        Some(owner) => format!(
            "{id} is with {owner} since #{}",
            task.assigned.as_ref().map_or(numbered, |a| a.since)
        ),
        None => format!("{id} is with nobody now"),
    }
}

fn outsider_may(task: &Task, ev: &Ev, from: &str) -> bool {
    if ev.op() != "task.update" {
        return true;
    }
    let reviewer = task.review.as_deref();
    let reviews = reviewer == Some(from)
        || (reviewer == Some("*") && !task.worked_by.iter().any(|w| w == from));
    if ev.truthy("claim") || (ev.has("review") && reviewer == Some(from)) {
        return only(ev, &REVIEW_FIELDS);
    }
    if reviews && (ev.has("verdict") || ev.str("state") == Some("done")) {
        return only(ev, &VERDICT_FIELDS);
    }
    ev.str("state") == Some("cancelled")
        && ev.has("round")
        && revised_out(task, from, open_round(task)) == ev.i64("round")
        && only(ev, &WAY_OUT_FIELDS)
}

pub fn decides(ev: &Ev) -> bool {
    match ev.op() {
        "task.delete" => true,
        "task.landed" => !(ev.has("step") && ev.truthy("artifact")),
        "task.update" => {
            ev.has("verdict") || matches!(ev.str("state"), Some("landing" | "done" | "cancelled"))
        }
        _ => false,
    }
}

fn decision_refusal(numbered: i64, task: &Task, ev: &Ev) -> Option<String> {
    if !decides(ev) {
        return None;
    }
    let open = open_round(task);
    let at = ev.str("at").map(js::trim).filter(|a| !a.is_empty());
    let same_round = ev.op() == "task.landed"
        || match open {
            Some(o) => ev.i64("round") == Some(o.n) && at == o.at.as_deref(),
            None => !ev.has("round"),
        };
    if ev.i64("seen") == Some(seen_by(numbered, task)) && same_round {
        return None;
    }
    let round = open.map_or_else(String::new, |o| {
        let at =
            o.at.as_deref()
                .map_or_else(|| "at no commit".to_owned(), |a| format!("at {a}"));
        format!(", with round {} open {at}", o.n)
    });
    Some(format!(
        "{}{round}: nothing changed, look at it again and decide",
        with_whom(numbered, task)
    ))
}

pub fn landing_step(task: &Task) -> Option<&LandingStep> {
    current_step(task.steps.as_deref()).filter(|_| task.state == TaskState::Landing)
}

pub fn ends(ev: &Ev) -> bool {
    ev.op() == "task.delete"
        || (ev.op() == "task.update" && matches!(ev.str("state"), Some("done" | "cancelled")))
}

fn step_refusal(task: &Task, ev: &Ev) -> Option<String> {
    let open = landing_step(task);
    let said = ev.str("step");
    if !ends(ev) || said == open.map(|s| s.id.as_str()) {
        return None;
    }
    let id = task_id(task.id);
    let Some(open) = open else {
        return Some(format!(
            "{id} was at step {} and has no step open now: nothing changed, look at it again and decide",
            said.unwrap_or_default()
        ));
    };
    let now = format!("{id} is at step {} now", step_text(&open.id, &open.words));
    Some(match said {
        None => format!(
            "{now}, and this command names no step: nothing changed. Look at it again and decide, and update Kiwi there if this comes back"
        ),
        Some(said) => format!("{now}, not at {said}: nothing changed, look at it again and decide"),
    })
}

pub fn first_approval(task: &Task, ev: &Ev) -> bool {
    ev.op() == "task.update"
        && ev.str("verdict") == Some("approved")
        && open_round(task).is_none()
        && has_open_steps(task)
        && landing_step(task).is_none()
}

pub fn first_approval_refusal(
    numbered: Option<i64>,
    task: &Task,
    ev: &Ev,
    person: bool,
    open_heads: impl FnOnce() -> Vec<String>,
) -> Option<String> {
    let switch = numbered.filter(|_| person && first_approval(task, ev))?;
    let at = ev.str("at").map(js::trim).filter(|a| !a.is_empty());
    let heads = open_heads();
    match (at, heads.as_slice()) {
        (Some(_), []) => None,
        (Some(a), _) if heads.iter().any(|h| h == a) => None,
        (_, [head]) => Some(format!(
            "{}, with its pull request at {head}: nothing changed, look at it again and decide",
            with_whom(switch, task)
        )),
        (_, [_, _, ..]) => Some(format!(
            "{}, with open pull requests at {}: nothing changed, name the commit you approve",
            with_whom(switch, task),
            heads.join(" and ")
        )),
        (None, []) => Some(format!(
            "{} lands in steps and no commit is known for it: nothing changed, open a review round at the commit first",
            task_id(task.id)
        )),
    }
}

pub fn holder_refusal(numbered: Option<i64>, task: &Task, ev: &Ev, from: Sender) -> Option<String> {
    let switch = numbered?;
    assignment_refusal(switch, task, ev, from).or_else(|| step_refusal(task, ev))
}

fn assignment_refusal(switch: i64, task: &Task, ev: &Ev, from: Sender) -> Option<String> {
    let numbered = Some(switch);
    if from.person {
        return decision_refusal(switch, task, ev);
    }
    if ev.op() == "task.update" && ev.has("note") && only(ev, &[]) {
        return None;
    }
    if owner_of(task) == Some(from.name) {
        return (ev.i64("on") != assignment_of(numbered, task)).then(|| {
            format!(
                "{}, held by another session or none yet",
                with_whom(switch, task)
            )
        });
    }
    if ev.has("on") {
        return Some(with_whom(switch, task));
    }
    if !from.lead && !outsider_may(task, ev, from.name) {
        return Some(match owner_of(task) {
            Some(_) => with_whom(switch, task),
            None => format!("{} has no owner: claim it first", task_id(task.id)),
        });
    }
    (ev.i64("seen") != Some(seen_by(switch, task))).then(|| moved_on(switch, task))
}

pub fn message_counts(
    numbered: Option<i64>,
    task: &Task,
    on: Option<i64>,
    from: &str,
    person: bool,
) -> bool {
    numbered.is_none()
        || person
        || owner_of(task) != Some(from)
        || on == assignment_of(numbered, task)
}

pub fn event_counts(numbered: Option<i64>, task: &Task, ev: &Ev, from: &str, person: bool) -> bool {
    let Some(switch) = numbered.filter(|_| !person) else {
        return true;
    };
    if owner_of(task) == Some(from) {
        return ev.i64("on") == assignment_of(numbered, task);
    }
    ev.i64("seen") == Some(seen_by(switch, task))
}

pub fn moves(task: &Task, owner: Option<Option<&str>>) -> bool {
    owner.is_some_and(|o| o.filter(|x| !x.is_empty()) != owner_of(task))
}

pub fn move_refusal(
    numbered: Option<i64>,
    task: &Task,
    ev: &Ev,
    owner: Option<Option<&str>>,
    from: Sender,
) -> Option<String> {
    numbered?;
    if !moves(task, owner) {
        return None;
    }
    let id = task_id(task.id);
    let next = owner.flatten().filter(|o| !o.is_empty());
    if let Some(next) = next.filter(|_| !from.person && !from.lead) {
        return Some(if next == from.name {
            format!("{id} is taken with a claim")
        } else {
            format!("only the lead or a person gives {id} to {next}")
        });
    }
    let judges = matches!(
        ev.str("state"),
        Some("review" | "landing" | "done" | "cancelled")
    );
    (ev.has("verdict") || ev.has("kept") || judges)
        .then(|| format!("nothing changed: {id}'s owner and its state or review change in two steps, one after the other"))
}

pub fn judge_refusal(
    numbered: Option<i64>,
    task: &Task,
    ev: &Ev,
    review: Option<&str>,
    at: Option<&str>,
    from: Sender,
) -> Option<String> {
    numbered?;
    if from.person || owner_of(task) == Some(from.name) {
        return None;
    }
    let open = open_round(task);
    let named = |r: Option<&str>| r.is_some_and(|r| !r.is_empty());
    let settles = matches!(ev.str("state"), Some("done" | "landing"))
        && ev.undef("close")
        && (named(task.review.as_deref()) || named(review) || open.is_some());
    if !ev.has("verdict") && !settles {
        return None;
    }
    let id = task_id(task.id);
    let Some(round) = ev.i64("round") else {
        return Some(format!("a verdict on {id} names the round it judges"));
    };
    let Some(open) = open else {
        return Some(format!("{id} has no review round open"));
    };
    if open.n != round {
        return Some(format!(
            "round {round} of {id} isn't the open one: round {} is",
            open.n
        ));
    }
    let at = at
        .map(js::trim)
        .filter(|a| Some(*a) != open.at.as_deref())?;
    let was = match open.at.as_deref() {
        Some(a) if !a.is_empty() => format!("at {a}"),
        _ => "at no commit".to_owned(),
    };
    Some(format!("round {} of {id} is {was}, not at {at}", open.n))
}

pub fn claim_refusal(
    numbered: Option<i64>,
    task: &Task,
    ev: &Ev,
    from: &str,
    person: bool,
) -> Option<String> {
    let switch = numbered?;
    if owner_of(task) == Some(from) {
        return hold_refusal(numbered, task, ev.i64("on"), from);
    }
    if ev.has("on") {
        return Some(with_whom(switch, task));
    }
    (!person && ev.i64("seen") != Some(seen_by(switch, task))).then(|| moved_on(switch, task))
}

pub fn hold_refusal(
    numbered: Option<i64>,
    task: &Task,
    on: Option<i64>,
    from: &str,
) -> Option<String> {
    let Some(switch) = numbered else {
        return Some("this channel doesn't number its assignments".to_owned());
    };
    if task.state == TaskState::Done {
        return Some(format!("{} is already done", task_id(task.id)));
    }
    let current = assignment_of(numbered, task);
    (owner_of(task) != Some(from) || on.is_none() || current != on).then(|| with_whom(switch, task))
}

fn remember(numbered: i64, task: &mut Task) {
    let seq = assignment_of(Some(numbered), task);
    let snapshot = task.snapshot.take();
    let place = task.assigned.as_ref().and_then(|a| a.place.clone());
    let (Some(seq), Some(owner)) = (seq, task.owner.clone()) else {
        return;
    };
    if place.is_none() && snapshot.is_none() {
        return;
    }
    let past = task.past.get_or_insert_with(Vec::new);
    past.push(PastAssignment {
        seq,
        owner,
        place,
        snapshot,
        late: None,
    });
    let over = past.len().saturating_sub(PAST_ASSIGNMENTS_KEPT);
    past.drain(..over);
}

pub fn take_hold(numbered: i64, task: &mut Task, seq: i64, hold: String, place: Option<TaskPlace>) {
    let since = task.assigned.as_ref().map_or(numbered, |a| a.since);
    remember(numbered, task);
    task.assigned = Some(Assigned {
        seq,
        since,
        hold: Some(hold),
        place,
    });
}

pub fn reassign(
    numbered: i64,
    task: &mut Task,
    seq: i64,
    owner: Option<&str>,
    hold: Option<String>,
    place: Option<TaskPlace>,
) {
    remember(numbered, task);
    task.freed = owner.is_none().then_some(seq);
    task.assigned = owner.map(|_| Assigned {
        seq,
        since: seq,
        hold,
        place,
    });
    if task.state == TaskState::Done {
        return;
    }
    if let Some(last) = task.rounds.last_mut() {
        if matches!(
            last.result,
            RoundResult::Open | RoundResult::Approved { .. }
        ) {
            last.result = RoundResult::Withdrawn { seq };
        }
    }
    task.approved_by = None;
    if matches!(task.state, TaskState::Review | TaskState::Landing) {
        task.state = TaskState::Todo;
    }
}

pub fn save_snapshot(
    numbered: i64,
    task: &mut Task,
    on: Option<i64>,
    snapshot: TaskSnapshot,
) -> Option<String> {
    if owner_of(task) == Some(snapshot.by.as_str()) && assignment_of(Some(numbered), task) == on {
        task.snapshot = Some(snapshot);
        return None;
    }
    let refused = with_whom(numbered, task);
    let id = task_id(task.id);
    let past = task.past.as_mut().and_then(|all| {
        all.iter_mut()
            .find(|p| Some(p.seq) == on && p.owner == snapshot.by)
    });
    let Some(past) = past else {
        return Some(refused);
    };
    if past.late.is_some() {
        return Some(format!(
            "the work {} left on {id} was already saved again after it moved on",
            snapshot.by
        ));
    }
    past.late = Some(snapshot);
    None
}

pub(crate) fn place_in(ev: &Ev) -> Option<TaskPlace> {
    ev.get("place")
        .and_then(|p: &Value| serde_json::from_value(p.clone()).ok())
}
